import type { Context } from '@deepseek-ai/cordis'
import { interruptedTurnClosers, SessionId, SessionLogOffset, SessionPreparation, ToolCallRecovery } from '@deepseek-ai/dsh-session'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { createToolResultMessage, LlmError, MessageId, ToolCallId, type LlmResolvedModelInfo, type ReasoningEffortId, type ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {
  AssistantMessage,
  Session,
  SessionEvent,
  SessionSeq,
  TurnEndCancelCause,
  TurnEndReason,
  UserMessage,
} from '@deepseek-ai/dsh-session'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentFactory,
  AgentHandle,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  CreateAgentOptions,
  Inbox,
  InboxTarget,
  Model,
  ModelSelection,
  ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent'
import { CodexHarnessRuntime, CodexHarnessStartError, type HarnessToolSpec } from './harness.ts'
import { readCodexModels } from './catalog.ts'
import { approvalRequest, harnessToolRequest, toolNotification } from './items.ts'
import { projectCodexContext } from './projection.ts'
import type { CodexInput, ThreadInfo, Turn, TurnStatus } from './types.ts'

/** Factory configuration shared by every agent it creates. */
export interface CodexFactoryConfig {
  /** Absolute path to the codex app server executable. */
  codexAppServer: string
  /** Optional CODEX_HOME value for the child environment. */
  codexHome?: string
  /** Spawn working directory; falls back to the session meta cwd, then process.cwd(). */
  cwd?: string
  /** Default model requested for new threads. */
  model?: string
  /** Approval policy forwarded verbatim to thread/start; wire values follow the app-server enum. */
  approvalPolicy: 'never' | 'on-request' | 'untrusted'
  /** Extra argv entries for the child. */
  args?: string[]
  /** Allowlisted Harness tools. Empty leaves execution entirely with Codex. */
  harnessTools?: string[]
}

/** Options accepted by {@link CodexFactory.resume} beyond the registry contract. */
export type CodexResumeAgentOptions = ResumeAgentOptions & { seed?: readonly SessionEvent[] }

/** Session-owned reads and cached model metadata supplied by the plugin. */
interface CodexModelRouting {
  readSelection(session: Session): () => Readonly<ModelSelection> | undefined
  defaultEffort(model: string): ReasoningEffortId | undefined
  supportsImages(model: string, signal: AbortSignal): Promise<boolean>
}

/** Mutable lifecycle slots one open agent shares with its teardown closure. */
interface CodexLifecycleState {
  agent: CodexAgent | undefined
  detachAgent: (() => void) | undefined
  detachSession: (() => void) | undefined
  preparation: SessionPreparation
  stored: SessionHandle | undefined
  ready: boolean
}

/** Store the constructor's seed markers before the backend routes live events to the writer. */
async function appendPreparedEvents(
  stored: SessionHandle, session: Session, offset: number, options?: { signal: AbortSignal },
): Promise<void> {
  if (session.seq === offset) return
  // oxlint-disable-next-line typescript/no-deprecated -- Unpublished Session suffix has not reached the persistence reader.
  await stored.append(session.snapshotEvents(SessionLogOffset(offset)), options)
}

/**
 * Build the idempotent teardown for one open agent: cancel and drain a live
 * driver, close its harness, then detach registrations and dispose the
 * session preparation, each exactly once.
 * @param state - the slots mutated by createAgent/resume and the owner effect.
 * @returns the teardown closure.
 */
function createCodexTeardown(state: CodexLifecycleState): () => Promise<void> {
  let disposing: Promise<void> | undefined
  return () => (disposing ??= (async () => {
    try {
      const { agent } = state
      if (agent !== undefined) {
        agent.cancel({ kind: 'disposed' }, { keepInbox: !state.ready })
        await agent.whenIdle()
        await agent.close()
      }
    } finally {
      try {
        try {
          await state.agent?.scope.dispose()
        } finally {
          await state.stored?.close()
        }
      } finally {
        state.detachAgent?.()
        state.detachSession?.()
        state.preparation[Symbol.dispose]()
      }
    }
  })())
}

/** Opens Codex-backed sessions and assigns one app-server process to each live agent. */
export class CodexFactory implements AgentFactory {
  private standby: CodexHarnessRuntime | undefined
  private catalogProbe: CodexHarnessRuntime | undefined

  constructor(
    private readonly config: CodexFactoryConfig,
    private readonly ctx: Context,
    private readonly routing?: CodexModelRouting,
  ) {}

  /**
   * Start the process reserved for the first session opened by this factory.
   * @returns A promise that settles after the handshake or rejects after startup cleanup.
   */
  async startStandby(): Promise<void> {
    const runtime = new CodexHarnessRuntime({
      ...this.config, cwd: this.config.cwd ?? process.cwd(), dynamicTools: Boolean(this.config.harnessTools?.length),
    })
    this.standby = runtime
    await runtime.start()
  }

  /**
   * Close the standby if a session has yet to claim it.
   * @returns A promise that settles after the standby process exits.
   */
  async closeStandby(): Promise<void> {
    const runtime = this.standby
    this.standby = undefined
    await runtime?.close()
  }

  /** Read the catalog over a live agent connection, the standby, or a temporary connection.
   * @returns all public models advertised by the current app-server.
   */
  async discoverModels(): Promise<readonly LlmResolvedModelInfo[]> {
    if (this.standby?.running) return readCodexModels(this.standby.client)
    const agent = this.ctx.agents.list().find(candidate => candidate instanceof CodexAgent && candidate.harness.running)
    if (agent instanceof CodexAgent) return readCodexModels(agent.harness.client)
    const probe = new CodexHarnessRuntime({ ...this.config, cwd: this.config.cwd ?? process.cwd() })
    this.catalogProbe = probe
    try {
      await probe.start()
      return await readCodexModels(probe.client)
    } finally {
      await probe.close()
      this.catalogProbe = undefined
    }
  }

  /** Close a temporary catalog connection when the plugin unloads.
   * @returns a promise fulfilled after the subprocess exits.
   */
  async closeCatalogProbe(): Promise<void> { await this.catalogProbe?.close() }

  private takeStandby(cwd: string): CodexHarnessRuntime | undefined {
    if (cwd !== (this.config.cwd ?? process.cwd()) || !this.standby?.running) return undefined
    const runtime = this.standby
    this.standby = undefined
    return runtime
  }

  private adoptScope(agent: CodexAgent, teardown: () => Promise<void>) {
    return this.ctx.effect(function* () {
      yield agent.scope.rawDispose
      yield teardown
    }, `codexHarness.scope(${agent.id})`)
  }

  /**
   * Create a new agent with a fresh codex thread.
   * @param ownerCtx The caller-bound context; its lifetime bounds the agent.
   * @param options The registry create options.
   * @returns The published handle; dispose terminates the child.
   */
  async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const id = options.sessionId
    using preparation = SessionPreparation.create(this.ctx.sessions.prepare(id, {
      ...(options.meta === undefined ? {} : { meta: options.meta }),
      ...(options.seed === undefined ? {} : { seed: options.seed }),
      ...(options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount }),
    }))
    const cwd = this.config.cwd ?? options.meta?.cwd ?? process.cwd()
    const session = preparation.session
    const stored = await this.ctx.get('sessionPersistence')?.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    try {
      if (stored !== undefined) await appendPreparedEvents(stored, session, 0)
      return await this.openAgent(ownerCtx, id, preparation, cwd, options, 'startup', stored)
    } catch (error: unknown) {
      await stored?.close()
      throw error
    }
  }

  /**
   * Resume the stored session and its Codex thread. Without persistence, use the supplied seed.
   * @param ownerCtx The caller-bound context; its lifetime bounds the agent.
   * @param options The registry resume options plus an optional event seed.
   * @returns The published handle; dispose terminates the child.
   */
  async resume(ownerCtx: Context, options: CodexResumeAgentOptions): Promise<AgentHandle> {
    const id = options.resumeSessionId
    const io = options.signal === undefined ? undefined : { signal: options.signal }
    const stored = await this.ctx.get('sessionPersistence')?.open(id, 'write', io)
    if (stored === undefined) {
      using preparation = SessionPreparation.create(this.ctx.sessions.prepare(id, {
        ...(options.seed === undefined ? {} : { seed: options.seed }),
      }))
      return await this.openAgent(ownerCtx, id, preparation, this.config.cwd ?? process.cwd(), options, 'resume', undefined)
    }
    try {
      const restored = await stored.read(0, undefined, io)
      const closers = interruptedTurnClosers(restored.events)
      using preparation = SessionPreparation.create(this.ctx.sessions.prepare(id, {
        seed: [...restored.events, ...closers],
        meta: structuredClone(stored.header),
        inheritedEventCount: stored.inheritedEventCount,
        eventState: restored.eventState,
      }))
      const session = preparation.session
      await appendPreparedEvents(stored, session, restored.events.length, io)
      const cwd = this.config.cwd ?? session.header.cwd ?? process.cwd()
      return await this.openAgent(ownerCtx, id, preparation, cwd, options, 'resume', stored)
    } catch (error: unknown) {
      await stored.close()
      throw error
    }
  }

  private async openAgent(
    ownerCtx: Context,
    id: SessionId,
    preparation: SessionPreparation,
    cwd: string,
    options: CreateAgentOptions | CodexResumeAgentOptions,
    source: 'startup' | 'resume',
    stored: SessionHandle | undefined,
  ): Promise<AgentHandle> {
    const loopCtx = this.ctx
    const session = preparation.session
    const factoryConfig = this.config
    const modelRouting = this.routing
    const state: CodexLifecycleState = {
      agent: undefined,
      detachAgent: undefined,
      detachSession: undefined,
      preparation,
      stored,
      ready: false,
    }
    const teardown = createCodexTeardown(state)
    let releaseScope: (() => void | Promise<void>) | undefined
    const dispose = async (): Promise<void> => {
      try {
        await teardown()
      } finally {
        await Promise.all([unfollowOwner(), releaseScope?.()])
      }
    }
    // The generator body runs synchronously up to the first yield, so the
    // agent exists before this effect returns.
    const takeStandby = () => this.takeStandby(cwd)
    const adoptScope = (agent: CodexAgent) => this.adoptScope(agent, teardown)
    const unfollowOwner = ownerCtx.effect(function* () {
      const agent = new CodexAgent(
        loopCtx, id, options.agentOptions ?? {}, session, factoryConfig, cwd, takeStandby(), modelRouting,
      )
      state.agent = agent
      releaseScope = adoptScope(agent)
      yield async () => {
        try {
          await teardown()
        } finally {
          await releaseScope?.()
        }
      }
    }, `codexHarness.lifecycle(${String(id)})`)
    try {
      /* v8 ignore next -- a synchronous effect exhausts the generator before returning */
      if (state.agent === undefined) throw new Error(`codex agent "${String(id)}" lifecycle did not construct its driver`)
      const agent = state.agent
      return await agent.runMaintenance(async (signal) => {
        options.signal?.throwIfAborted()
        state.detachSession = loopCtx.sessions.enter(session)
        loopCtx.sessions.announce(session)
        const setupCommit = await options.setup?.(agent.ctx, agent)
        options.signal?.throwIfAborted()
        await agent.start(options.signal === undefined ? signal : AbortSignal.any([signal, options.signal]))
        setupCommit?.commit()
        state.detachAgent = loopCtx.agents.enter(agent)
        await loopCtx.agents.announce(agent, source, options.signal)
        state.ready = true
        return { agent, dispose }
      })
    } catch (error: unknown) {
      await dispose()
      throw error
    }
  }
}

type CodexPhase =
  | { kind: 'idle' }
  | { kind: 'maintenance'; abort: AbortController; wakeRequested: boolean }
  | { kind: 'running'; abort: AbortController }

type CodexTurnOutcome =
  | { kind: 'text'; text: string }
  | { kind: 'aborted'; reason: TurnEndCancelCause }
  | { kind: 'error'; error: unknown }

interface CodexCompletion {
  turnId?: string
  early: Map<string, Turn>
  failure?: string
  resolve: (turn: Turn) => void
}

/**
 * A codex app server backed agent: one child process, one thread, turns
 * driven by the inbox. Session events mirror the agent-loop shape.
 */
export class CodexAgent implements Agent {
  readonly id: SessionId
  readonly options: AgentOptions
  readonly session: Session
  readonly ctx: Context
  readonly model: Model
  readonly inbox: CodexInbox
  /** The subprocess and transport assigned to this agent. */
  readonly harness: CodexHarnessRuntime
  /** Owns the preset and other registrations installed for this agent. */
  readonly scope: Scope
  private readonly dispatch: AgentEventDispatch
  private phase: CodexPhase = { kind: 'idle' }
  private lastTurn = 0
  private activityDone: Promise<void> = Promise.resolve()
  private disposed = false
  private closed = false
  private thread: ThreadInfo | undefined
  private activeTurnId: string | undefined
  private activeTurnText = ''
  private turnPending = false
  private completionWaiter: CodexCompletion | undefined
  private interruptedByUs = false
  private steerPending: Promise<void> | undefined
  private readonly harnessTools: ReadonlySet<string>
  private turnWork: { abort: AbortController; pending: Set<Promise<unknown>> } | undefined
  private readonly openToolItems = new Map<ToolCallId, SessionSeq>()
  private readonly configuredModel: string | undefined

  constructor(
    private readonly loopCtx: Context,
    id: SessionId,
    options: AgentOptions,
    session: Session,
    config: CodexFactoryConfig,
    cwd: string,
    standby?: CodexHarnessRuntime,
    private readonly routing?: CodexModelRouting,
  ) {
    this.id = id
    this.options = options
    this.session = session
    this.lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn
    this.dispatch = agentEvents(loopCtx, this)
    this.configuredModel = options.provider === 'codex' ? options.model ?? config.model : config.model ?? options.model
    this.harnessTools = new Set(config.harnessTools)
    this.harness = standby ?? new CodexHarnessRuntime({ ...config, cwd, dynamicTools: this.harnessTools.size > 0 })
    const readModel = routing?.readSelection(session)
    this.model = new CodexModel(() => {
      const recorded = readModel?.()
      if (recorded?.provider === 'codex') return recorded
      const model = this.thread?.model ?? this.configuredModel ?? ''
      if (model === '') return undefined
      return {
        provider: 'codex', model,
        ...(options.provider === 'codex' && options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      }
    }, (selection) => { session.append('model/selection', selection) })
    this.inbox = new CodexInbox(session)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
  }

  get status(): AgentStatus {
    return this.phase.kind === 'running' ? 'running' : 'idle'
  }

  /**
   * Queue a message as a new user turn and wake the driver.
   * @param message The user message to enqueue.
   */
  followup(message: UserMessage): void {
    this.send(message, 'next-turn', true)
  }

  /**
   * Steer the active Codex turn, or start a new turn from idle.
   * @param message The steer message to enqueue.
   */
  steer(message: UserMessage): void {
    const running = this.phase.kind === 'running'
    this.send(message, running ? 'next-step' : 'next-turn', true)
    if (running) this.flushSteering()
  }

  /**
   * Inject a message into the active turn without waking the driver.
   * @param message The injection message to enqueue.
   */
  inject(message: UserMessage): void {
    this.send(message, 'next-step', false)
  }

  /**
   * Cancel pending work: clear the inbox unless kept, abort the active turn,
   * and interrupt it on the server when its id is already known.
   * @param cause Why the work was cancelled.
   * @param options Optional keepInbox flag.
   */
  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    if (!options.keepInbox) this.inbox.clear()
    const phase = this.phase
    if (phase.kind === 'idle') return
    if (phase.kind === 'maintenance') {
      phase.wakeRequested = false
      phase.abort.abort(cause)
      return
    }
    phase.abort.abort(cause)
    const turnId = this.activeTurnId
    if (turnId !== undefined) this.interruptActiveTurn(turnId)
  }

  private interruptActiveTurn(turnId: string): void {
    if (this.interruptedByUs) return
    this.interruptedByUs = true
    void this.harness.interrupt(turnId).catch(async (error: unknown) => {
      this.ctx.logger.warn(`Codex could not confirm interruption: ${failureMessage(error)}`)
      await this.harness.close()
      this.failActiveTurn('Codex stopped after an unsuccessful interrupt. Reopen the session to continue.')
    })
  }

  /**
   * Resolve once no turn activity is in flight.
   * @returns A promise that settles when the driver returns to idle.
   */
  async whenIdle(): Promise<void> {
    let activity = this.activityDone
    do {
      await activity
      activity = this.activityDone
    } while (activity !== this.activityDone)
  }

  /**
   * Run a task while the agent reports idle; waking input stays queued until
   * the task settles.
   * @param task The maintenance task.
   * @returns The task result.
   */
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') {
      throw new Error(`agent "${String(this.id)}" already has active work`)
    }
    const abort = new AbortController()
    const done = Promise.withResolvers<void>()
    this.activityDone = done.promise
    this.setPhase({ kind: 'maintenance', abort, wakeRequested: false })
    const settle = (): void => {
      const phase = this.phase
      this.setPhase({ kind: 'idle' })
      done.resolve()
      if (phase.kind === 'maintenance' && phase.wakeRequested) this.wakeDriver()
    }
    return task(abort.signal).then(
      (result) => {
        settle()
        return result
      },
      (error: unknown) => {
        settle()
        throw error
      },
    )
  }

  /**
   * Queue a message and optionally wake the driver.
   * @param message The user message.
   * @param target Which inbox list receives the message.
   * @param wakeup Whether to wake the driver.
   */
  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    this.inbox.splice(target, Infinity, 0, [message])
    if (wakeup && !this.disposed) this.wakeDriver()
  }

  /**
   * Initialize the subprocess. Each turn creates its own temporary thread from Session history.
   * @param signal - cancellation for opening the agent.
   * @returns completion of the App-Server handshake.
   */
  async start(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    await this.harness.start()
    signal.throwIfAborted()
    this.registerNotifications()
  }

  private async resolveToolSpecs(signal: AbortSignal, modelSelection: Readonly<ModelSelection> | undefined): Promise<HarnessToolSpec[]> {
    if (this.harnessTools.size === 0) return []
    const tools = this.loopCtx.get('tools')
    if (tools === undefined) throw new CodexHarnessStartError('Load the Harness tools service to expose configured Codex tools.')
    if (modelSelection === undefined) throw new CodexHarnessStartError('Select a Codex model before exposing Harness tools.')
    const toolSet = await tools.resolve({ agent: this, modelSelection, signal })
    try {
      return tools.schemas(this, toolSet).filter(tool => this.harnessTools.has(tool.name)).map(tool => ({
        namespace: 'harness', name: tool.name, description: tool.description, inputSchema: tool.parameters,
      }))
    } finally {
      toolSet.dispose()
    }
  }

  /**
   * Interrupt the active turn if any, then close the harness and its child.
   * @returns A promise that resolves once the child is reaped.
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const turnId = this.activeTurnId
    if (turnId !== undefined) {
      try {
        await this.harness.interrupt(turnId)
      } catch (error: unknown) {
        this.ctx.logger.warn(`codex interrupt for turn ${turnId} failed: ${String(error)}`)
      }
    }
    await this.harness.close()
  }

  private setPhase(next: CodexPhase): void {
    const previous = this.phase
    this.phase = next
    if ((previous.kind === 'running') !== (next.kind === 'running')) {
      this.dispatch.emit('agent/status', { status: this.status })
    }
  }

  private wakeDriver(): void {
    const phase = this.phase
    if (phase.kind === 'maintenance') {
      phase.wakeRequested = true
      return
    }
    if (phase.kind === 'running') return
    const done = Promise.withResolvers<void>()
    this.activityDone = done.promise
    this.setPhase({ kind: 'running', abort: new AbortController() })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(
      () => { done.resolve() },
      (error: unknown) => { done.reject(error) },
    )
  }

  private async kick(): Promise<void> {
    while (true) {
      const phase = this.phase
      if (phase.kind !== 'running' || this.disposed) return
      const turn = this.lastTurn + 1
      const messages = this.inbox.claim('next-turn', turn)
      if (messages.length === 0) {
        this.setPhase({ kind: 'idle' })
        return
      }
      this.lastTurn = turn
      await this.runTurn(turn, [...this.inbox.claim('next-step', turn), ...messages])
    }
  }

  private async runTurn(turn: number, messages: UserMessage[]): Promise<void> {
    const step = 1
    const history = this.session.deriveMessages()
    let reason: TurnEndReason = { kind: 'error', error: { message: 'codex turn failed', code: 'UNKNOWN' } }
    let assistantText = ''
    let stepStarted = false
    const work = { abort: new AbortController(), pending: new Set<Promise<unknown>>() }
    this.turnWork = work
    const recovery = new ToolCallRecovery()
    const stopRecovery = this.ctx.on('session/event', (session, event) => {
      if (session === this.session) recovery.observe(event)
    })
    this.activeTurnId = undefined
    this.activeTurnText = ''
    this.turnPending = true
    this.interruptedByUs = false
    try {
      this.session.append('turn/start', { turn })
      this.session.append('step/start', { turn, step })
      stepStarted = true
      for (const message of messages) {
        this.session.append('user/message', message, { surfaceOp: 'append' })
      }
      const chosen = this.model.current()
      const effort = chosen?.reasoningEffort ?? (chosen === undefined ? undefined : this.routing?.defaultEffort(chosen.model))
      const selection = chosen === undefined || effort === undefined ? chosen : { ...chosen, reasoningEffort: effort }
      if (selection !== undefined) this.session.append('model/selection', selection)
      const phase = this.phase
      if (phase.kind === 'maintenance') {
        reason = { kind: 'aborted', reason: cancelCauseOf(phase.abort.signal) }
      } else if (phase.kind === 'idle') {
        reason = { kind: 'aborted', reason: { kind: 'disposed' } }
      } else {
        const outcome = await this.driveCodexTurn(history, messages, phase.abort.signal, selection)
        if (outcome.kind === 'text') {
          assistantText = outcome.text
          reason = { kind: 'completed' }
        } else if (outcome.kind === 'aborted') {
          reason = { kind: 'aborted', reason: outcome.reason }
        } else {
          const message = failureMessage(outcome.error)
          reason = { kind: 'error', error: { message, code: 'UNKNOWN' } }
          this.dispatch.emit('agent/error', { turn, step, error: { message, code: 'UNKNOWN' } })
        }
        if (assistantText !== '') {
          const model = selection?.model ?? this.thread?.model ?? this.configuredModel ?? ''
          const message: AssistantMessage = {
            id: `codex-${String(this.id)}-assistant-${turn}-${step}` as AssistantMessage['id'],
            role: 'assistant',
            content: [{ type: 'text', text: assistantText }],
            source: { kind: 'model', provider: 'codex', model },
          }
          this.session.append('assistant/message', { turn, step, message, stream: [] }, { surfaceOp: 'append' })
        }
      }
    } catch (error: unknown) {
      const message = failureMessage(error)
      reason = { kind: 'error', error: { message, code: 'UNKNOWN' } }
      this.dispatch.emit('agent/error', { turn, step, error: { message, code: 'UNKNOWN' } })
    } finally {
      work.abort.abort()
      this.turnWork = undefined
      await Promise.allSettled([...work.pending, this.steerPending])
      stopRecovery()
      for (const event of recovery.results()) {
        this.session.append('tool/result', event.data, {
          surfaceOp: 'append',
          ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs }),
        })
      }
      this.openToolItems.clear()
      try {
        await this.harness.releaseThread()
      } catch (error: unknown) {
        this.ctx.logger.warn(`Codex could not release its temporary thread: ${failureMessage(error)}`)
        await this.harness.close()
      } finally {
        this.thread = undefined
      }
      this.activeTurnId = undefined
      this.turnPending = false
      this.completionWaiter = undefined
      if (stepStarted) this.session.append('step/end', { turn, step })
      this.session.append('turn/end', { turn, reason })
    }
  }

  private async driveCodexTurn(
    history: ReturnType<Session['deriveMessages']>, messages: UserMessage[], signal: AbortSignal, selection: Readonly<ModelSelection> | undefined,
  ): Promise<CodexTurnOutcome> {
    if (cancelled(signal)) return { kind: 'aborted', reason: cancelCauseOf(signal) }
    const model = selection?.model ?? this.configuredModel
    const input = await this.encodeMessages(messages, signal, model)
    const context = await projectCodexContext(history, {
      fileText: ref => this.loopCtx.llm.fileRequestText(ref),
      imageUrl: async (ref) => {
        const attachments = this.loopCtx.get('attachments')
        if (attachments === undefined || model === undefined || !await this.routing?.supportsImages(model, signal)) return undefined
        const image = await attachments.readImage(ref, signal)
        return `data:${image.ref.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
      },
    })
    const dynamicTools = await this.resolveToolSpecs(signal, selection)
    if (cancelled(signal)) return { kind: 'aborted', reason: cancelCauseOf(signal) }
    this.thread = await this.harness.startThread({ ...(model === undefined ? {} : { model }), dynamicTools, ephemeral: true })
    if (context.length > 0 && !cancelled(signal)) await this.harness.importDialogue(context)
    if (cancelled(signal)) return { kind: 'aborted', reason: cancelCauseOf(signal) }
    const completion = Promise.withResolvers<Turn>()
    const waiter: CodexCompletion = { early: new Map(), resolve: completion.resolve }
    this.completionWaiter = waiter
    let started: Turn
    try {
      started = await this.harness.startTurn(input, selection === undefined ? undefined : {
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort }),
      })
    } catch (error: unknown) {
      if (cancelled(signal)) return { kind: 'aborted', reason: cancelCauseOf(signal) }
      return { kind: 'error', error }
    }
    this.activeTurnId = started.id
    if (started.status !== 'inProgress') return this.outcomeOf(started, signal)
    const early = waiter.early.get(started.id)
    if (early !== undefined) return this.outcomeOf(early, signal)
    if (waiter.failure !== undefined) return { kind: 'error', error: new Error(waiter.failure) }
    waiter.turnId = started.id
    if (cancelled(signal)) this.interruptActiveTurn(started.id)
    else this.flushSteering()
    return this.outcomeOf(await completion.promise, signal)
  }

  private outcomeOf(turn: Turn, signal: AbortSignal): CodexTurnOutcome {
    if (signal.aborted) return { kind: 'aborted', reason: cancelCauseOf(signal) }
    const status: TurnStatus = turn.status
    if (status === 'completed') return { kind: 'text', text: this.activeTurnText }
    if (status === 'failed') {
      return { kind: 'error', error: new Error(turn.error?.message ?? 'codex turn failed') }
    }
    if (status === 'interrupted') {
      return { kind: 'aborted', reason: { kind: 'parent' } }
    }
    return { kind: 'error', error: new Error(`unexpected codex turn status: ${status}`) }
  }

  private async encodeMessages(messages: readonly UserMessage[], signal: AbortSignal, model?: string): Promise<CodexInput[]> {
    const input: CodexInput[] = []
    const attachments = this.loopCtx.get('attachments')
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'text') {
          input.push({ type: 'text', text: block.text, text_elements: [] })
        } else if (block.type === 'file') {
          input.push({ type: 'text', text: this.loopCtx.llm.fileRequestText(block.attachment), text_elements: [] })
        } else if (block.type === 'image' && block.offloaded !== true && attachments !== undefined
          && model !== undefined && await this.routing?.supportsImages(model, signal)) {
          const image = await attachments.readImage(block.attachment, signal)
          input.push({ type: 'image', url: `data:${image.ref.mediaType};base64,${Buffer.from(image.data).toString('base64')}` })
        } else {
          throw new LlmError(`The selected Codex model cannot receive this content (${block.type}).`, 'UNSUPPORTED_CONTENT')
        }
      }
    }
    return input
  }

  private flushSteering(): void {
    const turnId = this.activeTurnId
    const work = this.turnWork
    if (turnId === undefined || work === undefined || this.steerPending !== undefined || this.inbox.nextStep.length === 0) return
    const turn = this.lastTurn
    const messages = this.inbox.claim('next-step', turn)
    this.steerPending = (async () => {
      try {
        const input = await this.encodeMessages(messages, work.abort.signal, this.model.current()?.model)
        await this.harness.steerTurn(turnId, input)
        for (const message of messages) this.session.append('user/message', message, { surfaceOp: 'append' })
      } catch (cause: unknown) {
        this.ctx.logger.warn(`Codex did not accept steering input: ${failureMessage(cause)}`)
        if (!this.disposed && !(this.phase.kind === 'running' && this.phase.abort.signal.aborted)) {
          this.inbox.splice('next-turn', 0, 0, messages)
        }
      }
    })().finally(() => {
      this.steerPending = undefined
      this.flushSteering()
    })
  }

  private advertiseToolCall(call: ToolCallBlock): void {
    const message: AssistantMessage = {
      id: MessageId(`codex-${this.id}-tool-${this.lastTurn}-${call.id}`),
      role: 'assistant',
      source: { kind: 'model', provider: 'codex', model: this.model.current()?.model ?? this.configuredModel ?? '' },
      content: [call],
    }
    this.session.append('assistant/message', { turn: this.lastTurn, step: 1, message, stream: [] }, { surfaceOp: 'append' })
  }

  private recordToolResult(callId: ToolCallId, callSeq: SessionSeq, text: string, isError: boolean): void {
    const message = createToolResultMessage({ callId, content: [{ type: 'text', text }], isError })
    this.session.append('tool/result', { turn: this.lastTurn, step: 1, message }, {
      surfaceOp: 'append', sourceEventSeqs: [callSeq],
    })
  }

  private recordToolItem(params: unknown, completed: boolean): void {
    const parsed = toolNotification.safeParse(params)
    if (!parsed.success || this.turnWork === undefined || parsed.data.threadId !== this.thread?.id) return
    if (this.activeTurnId !== undefined && parsed.data.turnId !== this.activeTurnId) return
    const { item } = parsed.data
    if (item.type === 'dynamicToolCall' && item.namespace === 'harness') return
    const callId = ToolCallId(item.id)
    const name = item.type === 'commandExecution' ? 'codex_command'
      : item.type === 'fileChange' ? 'codex_file_change'
        : item.server === undefined || item.server === null ? item.tool ?? 'codex_tool' : `${item.server}/${item.tool}`
    let callSeq = this.openToolItems.get(callId)
    if (callSeq === undefined) {
      const args = item.type === 'commandExecution' ? { command: item.command, cwd: item.cwd }
        : item.type === 'fileChange' ? { changes: item.changes } : item.arguments ?? {}
      const raw = JSON.stringify(args)
      this.advertiseToolCall({ type: 'tool-call', id: callId, name, arguments: raw })
      callSeq = this.session.append('tool/call', { turn: this.lastTurn, step: 1, callId, name, arguments: raw }).seq
      this.openToolItems.set(callId, callSeq)
    }
    if (!completed) return
    const isError = item.status !== 'completed' || (item.exitCode != null && item.exitCode !== 0)
    const text = item.aggregatedOutput ?? JSON.stringify(item.error ?? item.result ?? { status: item.status, exitCode: item.exitCode })
    this.recordToolResult(callId, callSeq, text, isError)
    this.openToolItems.delete(callId)
  }

  private async answerApproval(method: string, params: unknown, signal: AbortSignal) {
    const parsed = approvalRequest.safeParse(params)
    if (!parsed.success || parsed.data.threadId !== this.thread?.id
      || (this.activeTurnId !== undefined && parsed.data.turnId !== this.activeTurnId)
      || this.harness.approvalPolicy === 'never') return { decision: 'decline' }
    const request = parsed.data
    if (request.additionalPermissions != null || request.networkApprovalContext != null) return { decision: 'decline' }
    const toolName = method === 'item/commandExecution/requestApproval' ? 'codex_command' : 'codex_file_change'
    const reason = [request.reason, request.command, request.cwd].filter(value => value != null).join('\n')
    const outcome = await this.loopCtx.get('approval')?.request({
      agent: this, callId: ToolCallId(request.itemId), toolName, reason, signal,
    })
    if (outcome === 'cancelled') return { decision: 'cancel' }
    if (outcome === 'allowed-once' && (request.availableDecisions == null || request.availableDecisions.includes('accept'))) {
      return { decision: 'accept' }
    }
    return { decision: 'decline' }
  }

  private async executeHarnessTool(params: unknown, signal: AbortSignal) {
    const request = harnessToolRequest.safeParse(params)
    const tools = this.loopCtx.get('tools')
    if (!request.success || tools === undefined || request.data.threadId !== this.thread?.id
      || (this.activeTurnId !== undefined && request.data.turnId !== this.activeTurnId)
      || !this.harnessTools.has(request.data.tool)) {
      return { success: false, contentItems: [{ type: 'inputText', text: 'This Harness tool is unavailable in the current thread.' }] }
    }
    const { callId, tool, arguments: args } = request.data
    const modelSelection = this.model.current()
    if (modelSelection === undefined) throw new CodexHarnessStartError('Select a Codex model before calling Harness tools.')
    const toolSet = await tools.resolve({ agent: this, modelSelection, signal })
    try {
      const call: ToolCallBlock = { type: 'tool-call', id: ToolCallId(callId), name: tool, arguments: JSON.stringify(args ?? {}) }
      this.advertiseToolCall(call)
      const batch = await tools.execute({
        agent: this,
        signal,
        toolSet,
        log: { turn: this.lastTurn, step: 1 },
        calls: [call],
      })
      const result = batch.results[0]?.result
      if (result === undefined || !result.content.every(block => block.type === 'text')) {
        return { success: false, contentItems: [{ type: 'inputText', text: 'The Harness tool did not return a supported text result.' }] }
      }
      for (const context of batch.additionalContexts) this.inject(context)
      return { success: !result.isError, contentItems: result.content.map(block => ({ type: 'inputText', text: block.text })) }
    } finally {
      toolSet.dispose()
    }
  }

  private answerServerRequest(method: string, params: unknown): unknown {
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
    const isApproval = method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval'
    if (!isApproval && method !== 'item/tool/call') throw new Error(`Unsupported Codex server request '${method}'`)
    const work = this.turnWork
    const phase = this.phase
    if (work === undefined || phase.kind !== 'running') {
      if (isApproval) return { decision: 'decline' }
      return { success: false, contentItems: [{ type: 'inputText', text: 'The Codex turn is no longer active.' }] }
    }
    const signal = AbortSignal.any([work.abort.signal, phase.abort.signal])
    const pending = isApproval ? this.answerApproval(method, params, signal) : this.executeHarnessTool(params, signal)
    work.pending.add(pending)
    return pending.finally(() => { work.pending.delete(pending) })
  }

  private registerNotifications(): void {
    this.harness.client.onServerRequest((method, params) => this.answerServerRequest(method, params))
    // Accumulate assistant text deltas while a turn is pending. Deltas can
    // arrive before the turn/start response sets the turn id.
    this.harness.client.onNotification('item/agentMessage/delta', (params: unknown) => {
      if (!this.turnPending) return
      const delta = readDelta(params)
      if (delta !== undefined) this.activeTurnText += delta
    })
    // Settle the active turn with the server-reported final status. The
    // params accept either { threadId, turn } or a bare Turn record.
    this.harness.client.onNotification('turn/completed', (params) => {
      const turn = readTurn(params)
      const waiter = this.completionWaiter
      if (turn === undefined || waiter === undefined) return
      if (typeof params === 'object' && params !== null && 'threadId' in params && params.threadId !== this.thread?.id) return
      if (waiter.turnId === undefined) waiter.early.set(turn.id, turn)
      else if (waiter.turnId === turn.id) waiter.resolve(turn)
    })
    this.harness.client.onNotification('item/started', (params) => { this.recordToolItem(params, false) })
    this.harness.client.onNotification('item/completed', (params) => { this.recordToolItem(params, true) })
    // A server-reported error fails the active turn.
    this.harness.client.onNotification('error', (params: unknown) => {
      if (typeof params !== 'object' || params === null || ('willRetry' in params && params.willRetry === true)) return
      if ('threadId' in params && params.threadId !== this.thread?.id) return
      if ('turnId' in params && this.activeTurnId !== undefined && params.turnId !== this.activeTurnId) return
      const error = 'error' in params ? params.error : undefined
      const message = typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
        ? error.message : 'Codex App-Server reported a turn error.'
      this.failActiveTurn(message)
    })
    this.harness.client.on('disconnect', (error: Error) => {
      this.failActiveTurn(error.message)
    })
  }

  private failActiveTurn(message: string): void {
    const waiter = this.completionWaiter
    if (waiter === undefined) return
    if (waiter.turnId === undefined) waiter.failure = message
    else waiter.resolve({ id: waiter.turnId, items: [], status: 'failed', error: { message } })
  }
}

/** One local model-selection override on top of a thread-derived selection. */
export class CodexModel implements Model {
  private override: Readonly<ModelSelection> | undefined

  constructor(
    private readonly resolve: () => Readonly<ModelSelection> | undefined,
    private readonly persist?: (selection: Readonly<ModelSelection>) => void,
  ) {}

  /**
   * The locally selected model, falling back to the thread model.
   * @returns The selection, or undefined when no model is known.
   */
  current(): Readonly<ModelSelection> | undefined {
    return this.override ?? this.resolve()
  }

  /**
   * Select a Codex model for subsequent turns and record the choice when the agent owns a session log.
   * @param selection The selection to prefer.
   */
  select(selection: Readonly<ModelSelection>): void {
    if (selection.provider !== 'codex') throw new LlmError('Choose a Codex model for the Codex app-server Agent loop', 'MODEL_UNAVAILABLE')
    this.persist?.(selection)
    this.override = { ...selection }
  }
}

type InboxState = Record<InboxTarget, UserMessage[]>

/**
 * In-memory inbox mirroring the agent-loop inbox: two target lists, durable
 * 'agent/inbox/spliced' log events, and a claim primitive that drains
 * next-step input plus one next-turn message.
 */
export class CodexInbox implements Inbox {
  private readonly state: InboxState = { 'next-turn': [], 'next-step': [] }

  constructor(private readonly session: Session) {}

  /** Messages queued as new turns. */
  get nextTurn(): readonly UserMessage[] {
    return this.state['next-turn']
  }

  /** Messages queued into the active turn. */
  get nextStep(): readonly UserMessage[] {
    return this.state['next-step']
  }

  /** Whether any message is queued. */
  get hasPending(): boolean {
    return this.nextTurn.length > 0 || this.nextStep.length > 0
  }

  /** Drop every queued message. */
  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  /**
   * Drain the inbox for one turn: every next-step message plus, for a
   * next-turn claim, the first next-turn message.
   * @param target The claim target.
   * @param turn Unused; kept for symmetry with the agent-loop claim.
   * @returns The claimed messages in queue order.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    void turn
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') {
      claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    }
    return claimed
  }

  /**
   * Append one message to a target list.
   * @param target The list to append to.
   * @param message The message.
   */
  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, Infinity, 0, [message])
  }

  /**
   * Prepend one message to a target list.
   * @param target The list to prepend to.
   * @param message The message.
   */
  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  /**
   * Replace the queued message with the given id, if present.
   * @param messageId The id to find.
   * @param replacement The replacement message.
   * @returns Whether a message was replaced.
   */
  replace(messageId: UserMessage['id'], replacement: UserMessage): boolean {
    const target = this.targetOf(messageId)
    if (target === undefined) return false
    const index = this.state[target].findIndex(message => message.id === messageId)
    this.splice(target, index, 1, [replacement])
    return true
  }

  /**
   * Remove the queued message with the given id, if present.
   * @param messageId The id to find.
   * @returns Whether a message was removed.
   */
  remove(messageId: UserMessage['id']): boolean {
    const target = this.targetOf(messageId)
    if (target === undefined) return false
    const index = this.state[target].findIndex(message => message.id === messageId)
    this.splice(target, index, 1, [])
    return true
  }

  /**
   * Splice one target list, logging the durable 'agent/inbox/spliced' event.
   * @param target The list to edit.
   * @param start Start index; Infinity appends.
   * @param deleteCount Number of messages to remove.
   * @param inserted Replacement messages.
   * @returns The removed messages.
   */
  splice(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[]): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean,
  ): UserMessage[] {
    const list = this.state[target]
    const index = start === Infinity ? list.length : Math.min(start, list.length)
    const count = Math.max(0, Math.min(deleteCount, list.length - index))
    for (const message of inserted) {
      if (this.targetOf(message.id) !== undefined) {
        throw new Error(`message "${String(message.id)}" is already pending`)
      }
    }
    const removed = list.splice(index, count, ...inserted)
    this.session.append('agent/inbox/spliced', {
      target,
      start: index,
      ...(removed.length > 0 ? { removedCount: removed.length } : {}),
      inserted,
      ...(discardRemoved && removed.length > 0 ? { outcome: 'canceled' } : {}),
    })
    return removed
  }

  private targetOf(messageId: UserMessage['id']): InboxTarget | undefined {
    if (this.state['next-turn'].some(message => message.id === messageId)) return 'next-turn'
    if (this.state['next-step'].some(message => message.id === messageId)) return 'next-step'
    return undefined
  }
}

// AbortSignal.aborted can change during awaited work.
function cancelled(signal: AbortSignal): boolean {
  return signal.aborted
}

/** Map an abort reason to a typed cancel cause. */
function cancelCauseOf(signal: AbortSignal): TurnEndCancelCause {
  const reason: unknown = signal.reason
  if (
    typeof reason === 'object' && reason !== null && 'kind' in reason &&
    (reason.kind === 'user' || reason.kind === 'parent' || reason.kind === 'disposed' ||
      (reason.kind === 'hook' && 'reason' in reason && typeof reason.reason === 'string'))
  ) {
    return reason as TurnEndCancelCause
  }
  return { kind: 'parent' }
}

/** Human-readable failure message for any thrown value. */
function failureMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Read a text delta from an item/agentMessage/delta notification payload. */
function readDelta(params: unknown): string | undefined {
  if (typeof params !== 'object' || params === null) return undefined
  if ('textDelta' in params && typeof params.textDelta === 'string') return params.textDelta
  if ('delta' in params && typeof params.delta === 'string') return params.delta
  return undefined
}

/** Read a Turn from a turn/completed payload: { threadId, turn } or bare Turn. */
function readTurn(params: unknown): Turn | undefined {
  if (typeof params !== 'object' || params === null) return undefined
  if ('turn' in params && typeof params.turn === 'object' && params.turn !== null) {
    return params.turn as Turn
  }
  if ('id' in params && 'items' in params && 'status' in params) return params as Turn
  return undefined
}
