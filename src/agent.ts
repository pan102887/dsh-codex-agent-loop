import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord, interruptedTurnClosers, SessionId, SessionLogOffset, SessionPreparation, ToolCallRecovery, canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import {
  AssistantStreamAccumulator, CONTEXT_WINDOW_EXCEEDED_CODE, createAssistantMessage, createToolResultMessage,
  createUserMessage, LlmAttemptId, LlmError, ToolCallId, type LlmFailure, type LlmResolvedModelInfo,
  type StreamChunk, type ReasoningEffortId, type ToolCallBlock, type ToolSchema, type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-attachment'
import { RUN_CODE_NAME, type ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { joinContextSections, renderContextSections, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { runtimeContextMessage, recordSystemPrompt } from './prompt.ts'
import type {
  Session,
  SessionEvent,
  SessionSeq,
  TurnEndCancelCause,
  TurnEndReason,
  UserMessage,
} from '@deepseek-ai/dsh-session'
import { agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent'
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
  InboxState,
  InboxTarget,
  Model,
  ModelSelection,
  PreStepDecision,
  RequestErrorAction,
  ResumeAgentOptions,
} from '@deepseek-ai/dsh-agent'
import { CodexHarnessRuntime, CodexHarnessStartError, type HarnessToolSpec } from './harness.ts'
import { readCodexModels } from './catalog.ts'
import { CodexInbox, inboxProjectionDefinition } from './inbox.ts'

export { CodexInbox } from './inbox.ts'
import { approvalRequest, harnessToolRequest, tokenUsageNotification, toolNotification } from './items.ts'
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
  private inboxProjection: Promise<ProjectionHandle<InboxState>> | undefined

  constructor(
    private readonly config: CodexFactoryConfig,
    private readonly ctx: Context,
    private readonly routing?: CodexModelRouting,
  ) {}

  /**
   * Ensure the durable inbox reader is registered before publishing the factory.
   * @returns When the inbox projection is ready to prepare sessions.
   */
  async initializeInbox(): Promise<void> { await this.inboxReader() }

  private inboxReader(): Promise<ProjectionHandle<InboxState>> {
    return this.inboxProjection ??= this.ctx.sessionProjections.register(inboxProjectionDefinition)
  }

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
    const inbox = await this.inboxReader()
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
      return await this.openAgent(ownerCtx, id, preparation, cwd, options, 'startup', stored, inbox.readerFor(session))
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
    const inbox = await this.inboxReader()
    const id = options.resumeSessionId
    const io = options.signal === undefined ? undefined : { signal: options.signal }
    const stored = await this.ctx.get('sessionPersistence')?.open(id, 'write', io)
    if (stored === undefined) {
      using preparation = SessionPreparation.create(this.ctx.sessions.prepare(id, {
        ...(options.seed === undefined ? {} : { seed: options.seed }),
      }))
      return await this.openAgent(ownerCtx, id, preparation, this.config.cwd ?? process.cwd(), options, 'resume', undefined, inbox.readerFor(preparation.session))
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
      return await this.openAgent(ownerCtx, id, preparation, cwd, options, 'resume', stored, inbox.readerFor(session))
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
    readInbox: () => InboxState,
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
        loopCtx, id, options.agentOptions ?? {}, session, factoryConfig, cwd, readInbox, takeStandby(), modelRouting,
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
  | { kind: 'running'; abort: AbortController; wakeRequested: boolean }

type CodexTurnOutcome =
  | { kind: 'text'; text: string }
  | { kind: 'aborted'; reason: TurnEndCancelCause }
  | { kind: 'error'; error: unknown; failure?: LlmFailure }

interface CodexCompletion {
  turnId?: string
  early: Map<string, Turn>
  usage: Map<string, { total: number; samples: TokenUsage[] }>
  failure?: LlmFailure
  disconnected?: LlmFailure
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
  private activeStep = 0
  private streamRevision = 0
  private attemptNumber = 0
  private stream: { id: LlmAttemptId; index: number; accumulator: AssistantStreamAccumulator } | undefined
  private turnPending = false
  private completionWaiter: CodexCompletion | undefined
  private interruptedByUs = false
  private steerPending: Promise<void> | undefined
  private readonly harnessTools: ReadonlySet<string>
  private turnWork: {
    abort: AbortController
    pending: Set<Promise<unknown>>
    mayHaveEffects: boolean
    usedHarnessTools: boolean
    toolSet: ResolvedToolSet | undefined
    exposedTools: ReadonlySet<string>
    selection: Readonly<ModelSelection>
  } | undefined
  private readonly openToolItems = new Map<ToolCallId, SessionSeq>()
  private discoveredDefaultModel: string | undefined
  private readonly configuredModel: string | undefined

  constructor(
    private readonly loopCtx: Context,
    id: SessionId,
    options: AgentOptions,
    session: Session,
    config: CodexFactoryConfig,
    cwd: string,
    readInbox: () => InboxState,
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
      const model = this.thread?.model ?? this.configuredModel ?? this.discoveredDefaultModel ?? ''
      if (model === '') return undefined
      return {
        provider: 'codex', model,
        ...(options.provider === 'codex' && options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
      }
    }, (selection) => { session.append('model/selection', selection) })
    this.inbox = new CodexInbox(readInbox, session, this.dispatch)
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
    if (!options.keepInbox || cause.kind === 'disposed') phase.wakeRequested = false
    phase.abort.abort(cause)
    if (phase.kind === 'maintenance') return
    const turnId = this.activeTurnId
    if (turnId !== undefined) this.interruptActiveTurn(turnId)
  }

  private interruptActiveTurn(turnId: string): void {
    if (this.interruptedByUs) return
    this.interruptedByUs = true
    void this.harness.interrupt(turnId).catch(async (error: unknown) => {
      this.ctx.logger.warn(`Codex could not confirm interruption: ${failureMessage(error)}`)
      await this.harness.close()
      this.failActiveTurn({ message: 'Codex stopped after an unsuccessful interrupt. Reopen the session to continue.', code: 'UNKNOWN' })
    })
  }

  /**
   * Resolve once no turn activity is in flight.
   * @returns A promise that settles when the driver returns to idle.
   */
  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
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
    const phase = this.phase
    const wakingAfterAbort = wakeup && phase.kind !== 'idle' && phase.abort.signal.aborted
    this.inbox.splice(wakingAfterAbort ? 'next-turn' : target, Infinity, 0, [message])
    if (wakeup && !this.disposed) this.wakeDriver(wakingAfterAbort)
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

  private resolveToolSpecs(schemas: readonly ToolSchema[], admitted: ReadonlySet<string>): HarnessToolSpec[] {
    if (admitted.size === 0) return []
    return schemas.filter(tool => tool.name === RUN_CODE_NAME || admitted.has(tool.name)).map(tool => ({
      namespace: 'harness',
      name: tool.name,
      description: tool.name === RUN_CODE_NAME
        ? tool.description + ' Each program uses the current DSH step’s tool list. If a tool enables more DSH tools, finish the current response so DSH can refresh the list for the next step.'
        : tool.description,
      inputSchema: tool.parameters,
    }))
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

  private wakeDriver(wakingAfterAbort = false): void {
    const phase = this.phase
    if (phase.kind !== 'idle') {
      const disposing = phase.abort.signal.aborted && cancelCauseOf(phase.abort.signal).kind === 'disposed'
      if ((phase.kind === 'maintenance' || wakingAfterAbort) && !disposing) {
        phase.wakeRequested = true
      }
      return
    }
    const done = Promise.withResolvers<void>()
    this.activityDone = done.promise
    this.setPhase({ kind: 'running', abort: new AbortController(), wakeRequested: false })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(
      () => { done.resolve() },
      (error: unknown) => { done.reject(error) },
    )
  }

  private async kick(): Promise<void> {
    let first = true
    while (true) {
      const phase = this.phase
      if (phase.kind !== 'running' || this.disposed) return
      if (phase.abort.signal.aborted) {
        this.setPhase({ kind: 'idle' })
        if (phase.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        return
      }
      const turn = this.lastTurn + 1
      if (!(first ? this.inbox.hasPending : this.inbox.nextTurn.length > 0)) {
        this.setPhase({ kind: 'idle' })
        return
      }
      first = false
      this.lastTurn = turn
      await this.runTurn(turn)
    }
  }

  private async runTurn(turn: number): Promise<void> {
    this.activeStep = 0
    let reason: TurnEndReason = { kind: 'completed' }
    this.session.append('turn/start', { turn })
    const phase = this.phase
    try {
      if (phase.kind !== 'running') return
      const { signal } = phase.abort
      signal.throwIfAborted()
      const exposedTools = new Set<string>()
      let messages = this.inbox.claim('next-turn', turn)
      while (messages.length > 0) {
        signal.throwIfAborted()
        const stepReason = await this.runStep(turn, this.activeStep + 1, messages, signal, exposedTools)
        if (stepReason === undefined) break
        reason = stepReason
        if (reason.kind !== 'completed') break
        if (this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        messages = this.inbox.claim('next-step', turn)
      }
    } catch (error: unknown) {
      if (phase.kind === 'running' && phase.abort.signal.aborted) {
        reason = { kind: 'aborted', reason: cancelCauseOf(phase.abort.signal) }
      } else {
        const failure = error instanceof LlmError ? error.failure : { message: failureMessage(error), code: 'UNKNOWN' }
        reason = { kind: 'error', error: failure }
        this.dispatch.emit('agent/error', { turn, step: this.activeStep || 1, error: failure })
      }
    } finally {
      this.session.append('turn/end', { turn, reason })
    }
  }

  private async selectForStep(signal: AbortSignal): Promise<Readonly<ModelSelection>> {
    if (this.model.current() === undefined) {
      const thread = await this.harness.startThread({ ephemeral: true })
      try {
        signal.throwIfAborted()
        if (!thread.model) throw new CodexHarnessStartError('Select a Codex model before starting the turn.')
        this.discoveredDefaultModel = thread.model
      } finally {
        await this.harness.releaseThread()
      }
    }
    const selection = this.model.current()
    if (selection === undefined) throw new CodexHarnessStartError('Select a Codex model before starting the turn.')
    const reasoningEffort = selection.reasoningEffort ?? this.routing?.defaultEffort(selection.model)
    return Object.freeze({ ...selection, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
  }

  private async runStep(
    turn: number, step: number, messages: UserMessage[], signal: AbortSignal, exposedTools: Set<string>,
  ): Promise<TurnEndReason | undefined> {
    const selection = await this.selectForStep(signal)
    const toolRuntime = this.loopCtx.get('tools')
    const toolSet = await toolRuntime?.resolve({ agent: this, modelSelection: selection, signal })
    try {
      const systemPrompt = this.loopCtx.get('systemPrompt')
      const admittedTools = toolSet === undefined ? undefined : {
        dispose: () => {},
        view: (scope: Parameters<ResolvedToolSet['view']>[0]) => new Map(
          [...toolSet.view(scope)].filter(([name]) => this.harnessTools.has(name)),
        ),
      }
      const assemblyContext = {
        ...assembleContextFor(this, signal), modelSelection: selection,
        ...(admittedTools === undefined ? {} : { toolSet: admittedTools }),
      }
      const assembly = await systemPrompt?.assemble(assemblyContext)
      signal.throwIfAborted()
      const decision = await this.dispatch.waterfall(
        'agent/pre-step', { messages, turn, step, signal, modelSelection: selection },
        (): Promise<PreStepDecision> => {
          const sections = assembly === undefined ? [] : renderContextSections(assembly)
          const context = runtimeContextMessage(this.session, joinContextSections(sections), sections)
          return Promise.resolve({ kind: 'enter', messages: context === undefined ? messages : [...messages, context] })
        },
      )
      signal.throwIfAborted()
      if (decision.kind === 'reject') return { kind: 'blocked' }
      if (decision.messages.length === 0) return undefined
      this.activeStep = step
      this.session.append('step/start', { turn, step })
      try {
        const config = await this.prepareRequest(turn, step, selection, signal)
        const admittedNames = new Set(admittedTools?.view(this).keys())
        const dynamicTools = this.resolveToolSpecs(assembly?.tools ?? [], admittedNames)
        for (const name of admittedNames) exposedTools.add(name)
        const context = assembly === undefined || systemPrompt === undefined ? undefined
          : systemPrompt.refreshContext(assembly, assemblyContext)
        const admitted = [...decision.messages]
        if (context !== undefined) {
          recordSystemPrompt(this.session, turn, step, renderPrompt(context))
          const sections = renderContextSections(context)
          const current = runtimeContextMessage(this.session, joinContextSections(sections), sections)
          const contextIndex = admitted.findIndex(message => message.source.kind === 'runtime-context')
          if (contextIndex === -1) {
            if (current !== undefined) admitted.push(current)
          } else {
            admitted.splice(contextIndex, 1, ...(current === undefined ? [] : [current]))
          }
        }
        this.session.append('model/selection', selection)
        for (const message of admitted) {
          this.session.append('user/message', message, { surfaceOp: 'append' })
        }
        const admittedIds = new Set(admitted.map(message => message.id))
        const header = canonicalHeader({
          config,
          ...(dynamicTools.length === 0 ? {} : { tools: dynamicTools.map(({ name, description, inputSchema }) => ({
            name, description, parameters: inputSchema,
          })) }),
        })
        const previousHeader = this.session.requestHeader()
        const headerReason = previousHeader === undefined ? 'initial'
          : headerEquals(header, previousHeader) ? 'series' : 'change'
        this.session.append('request/header', {
          header, reason: headerReason,
          ...(headerReason !== 'series' || decision.startsRequestSeries === true ? { startsSeries: true } : {}),
        })
        const previousContext = this.session.requestContext()
        if (previousContext?.provider !== config.provider || previousContext.model !== config.model) {
          this.session.append('request/context', { provider: config.provider, model: config.model })
        }
        let retry = false
        while (true) {
          const surface = this.session.deriveMessages()
          const input = surface.filter((message): message is UserMessage => message.role === 'user' && admittedIds.has(message.id))
          if (input.length === 0) throw new CodexHarnessStartError('No admitted input remains on the session surface.')
          const history = surface.filter(message => !admittedIds.has(message.id))
          const { outcome, mayHaveEffects, usedHarnessTools } =
            await this.runAttempt(history, input, signal, selection, dynamicTools, admittedTools)
          if (outcome.kind === 'text') {
            if (usedHarnessTools && toolRuntime !== undefined) {
              await this.queueToolExpansion(toolRuntime, selection, signal, exposedTools)
            }
            return { kind: 'completed' }
          }
          if (outcome.kind === 'aborted') return { kind: 'aborted', reason: outcome.reason }
          if (outcome.failure === undefined) throw outcome.error
          const failure = outcome.failure
          const generation = this.session.surface.contentGeneration
          const action = await this.dispatch.waterfall(
            'agent/request-error', { turn, step, provider: config.provider, failure, retryPolicy: undefined, signal },
            (): Promise<RequestErrorAction> => Promise.resolve(undefined),
          )
          signal.throwIfAborted()
          // A fresh thread can retry a confirmed overflow only after a durable rewrite and before tool effects or live steering.
          if (action?.kind !== 'retry' || failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || retry
            || mayHaveEffects || this.session.surface.contentGeneration === generation) {
            throw new LlmError(failure.message, failure.code, failure)
          }
          retry = true
          await this.prepareRequest(turn, step, selection, signal)
          this.session.append('request/header', { header, reason: 'series' })
        }
      } finally {
        this.session.append('step/end', { turn, step })
      }
    } finally {
      toolSet?.dispose()
    }
  }

  private async queueToolExpansion(
    tools: Context['tools'], modelSelection: Readonly<ModelSelection>, signal: AbortSignal, exposedTools: Set<string>,
  ): Promise<void> {
    const current = await tools.resolve({ agent: this, modelSelection, signal })
    try {
      signal.throwIfAborted()
      const added = [...current.view(this).keys()].filter(name => this.harnessTools.has(name) && !exposedTools.has(name))
      if (added.length === 0) return
      for (const name of added) exposedTools.add(name)
      this.inject(createUserMessage({
        source: { kind: 'tool-registry' },
        content: [{ type: 'text', text: `Tools now available: ${added.join(', ')}. Continue the current task if needed.` }],
      }))
    } finally {
      current.dispose()
    }
  }

  private async prepareRequest(turn: number, step: number, selection: Readonly<ModelSelection>, signal: AbortSignal) {
    const proposal = await this.dispatch.waterfall('agent/request', { turn, step, signal }, () => Promise.resolve(Object.freeze({
      ...selection,
      ...(this.options.maxTokens === undefined ? {} : { maxTokens: this.options.maxTokens }),
    })))
    signal.throwIfAborted()
    if (proposal.provider !== selection.provider || proposal.model !== selection.model
      || proposal.reasoningEffort !== selection.reasoningEffort) {
      throw new CodexHarnessStartError('The request hook changed the captured Codex model or reasoning effort.')
    }
    if (proposal.maxTokens !== undefined || proposal.temperature !== undefined || proposal.stop !== undefined) {
      throw new CodexHarnessStartError('Codex App Server does not support per-request maxTokens, temperature, or stop controls.')
    }
    return proposal
  }

  private async runAttempt(
    history: ReturnType<Session['deriveMessages']>, messages: UserMessage[], signal: AbortSignal,
    selection: Readonly<ModelSelection>, dynamicTools: readonly HarnessToolSpec[], toolSet: ResolvedToolSet | undefined,
  ): Promise<{ outcome: CodexTurnOutcome; mayHaveEffects: boolean; usedHarnessTools: boolean }> {
    const work = {
      abort: new AbortController(),
      pending: new Set<Promise<unknown>>(),
      mayHaveEffects: false,
      usedHarnessTools: false,
      toolSet,
      exposedTools: new Set(dynamicTools.map(tool => tool.name)),
      selection,
    }
    this.turnWork = work
    const recovery = new ToolCallRecovery()
    const stopRecovery = this.ctx.on('session/event', (session, event) => {
      if (session === this.session) recovery.observe(event)
    })
    this.activeTurnText = ''
    this.interruptedByUs = false
    try {
      const outcome = await this.driveCodexTurn(history, messages, signal, selection, dynamicTools)
      this.settleStream(outcome, selection)
      return { outcome, mayHaveEffects: work.mayHaveEffects, usedHarnessTools: work.usedHarnessTools }
    } catch (error: unknown) {
      this.settleStream({ kind: 'error', error }, selection)
      throw error
    } finally {
      this.activeTurnId = undefined
      this.turnPending = false
      this.turnWork = undefined
      this.completionWaiter = undefined
      work.abort.abort()
      try {
        await Promise.allSettled([...work.pending, this.steerPending])
        for (const event of recovery.results()) {
          this.session.append('tool/result', event.data, {
            surfaceOp: 'append',
            ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs }),
          })
        }
      } finally {
        stopRecovery()
        this.openToolItems.clear()
        this.thread = undefined
        try {
          await this.harness.releaseThread()
        } catch (error: unknown) {
          this.ctx.logger.warn(`Codex could not release its temporary thread: ${failureMessage(error)}`)
          await this.harness.close()
        }
      }
    }
  }

  private async driveCodexTurn(
    history: ReturnType<Session['deriveMessages']>, messages: UserMessage[], signal: AbortSignal,
    selection: Readonly<ModelSelection>, dynamicTools: readonly HarnessToolSpec[],
  ): Promise<CodexTurnOutcome> {
    if (cancelled(signal)) return { kind: 'aborted', reason: cancelCauseOf(signal) }
    const model = selection.model
    const input = await this.encodeMessages(messages, signal, model)
    const context = await projectCodexContext(history, {
      fileText: ref => this.loopCtx.llm.fileRequestText(ref),
      imageUrl: async (ref) => {
        const attachments = this.loopCtx.get('attachments')
        if (attachments === undefined || !await this.routing?.supportsImages(model, signal)) return undefined
        const image = await attachments.readImage(ref, signal)
        return `data:${image.ref.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
      },
    })
    if (cancelled(signal)) return { kind: 'aborted', reason: cancelCauseOf(signal) }
    this.thread = await this.harness.startThread({ model, dynamicTools, ephemeral: true })
    if (context.length > 0 && !cancelled(signal)) await this.harness.importDialogue(context)
    if (cancelled(signal)) return { kind: 'aborted', reason: cancelCauseOf(signal) }
    const completion = Promise.withResolvers<Turn>()
    const waiter: CodexCompletion = { early: new Map(), usage: new Map(), resolve: completion.resolve }
    this.completionWaiter = waiter
    this.startStream()
    this.turnPending = true
    let started: Turn
    try {
      started = await this.harness.startTurn(input, {
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort }),
      })
    } catch (error: unknown) {
      if (cancelled(signal)) return { kind: 'aborted', reason: cancelCauseOf(signal) }
      return { kind: 'error', error, failure: { code: 'UNKNOWN', message: failureMessage(error) } }
    }
    this.activeTurnId = started.id
    appendPluginRecord(this.session, 'plugin:codex-harness/thread/observed', {
      sessionId: this.id, threadId: this.thread.id,
    })
    if (started.status !== 'inProgress') return this.outcomeOf(started, signal)
    const early = waiter.early.get(started.id)
    if (early !== undefined) return this.outcomeOf(early, signal)
    if (waiter.disconnected !== undefined) return { kind: 'error', error: new LlmError(waiter.disconnected.message, waiter.disconnected.code), failure: waiter.disconnected }
    waiter.turnId = started.id
    if (cancelled(signal)) this.interruptActiveTurn(started.id)
    else this.flushSteering()
    return this.outcomeOf(await completion.promise, signal)
  }

  private outcomeOf(turn: Turn, signal: AbortSignal): CodexTurnOutcome {
    if (signal.aborted) return { kind: 'aborted', reason: cancelCauseOf(signal) }
    if (this.turnWork !== undefined && turn.items.some(mayHaveEffects)) this.turnWork.mayHaveEffects = true
    const status: TurnStatus = turn.status
    if (status === 'completed') return { kind: 'text', text: this.activeTurnText }
    if (status === 'failed') {
      const failure = turn.error == null ? this.completionWaiter?.failure ?? codexFailure(undefined) : codexFailure(turn.error)
      return { kind: 'error', error: new LlmError(failure.message, failure.code, failure), failure }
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
    const phase = this.phase
    if (phase.kind !== 'running' || phase.abort.signal.aborted) return
    const turn = this.lastTurn
    const step = this.activeStep
    const signal = AbortSignal.any([work.abort.signal, phase.abort.signal])
    const messages = this.inbox.claim('next-step', turn)
    this.steerPending = Promise.resolve().then(async () => {
      let decision: PreStepDecision
      try {
        decision = await this.dispatch.waterfall(
          'agent/pre-step', { messages, turn, step, modelSelection: work.selection, signal },
          (): Promise<PreStepDecision> => Promise.resolve({ kind: 'enter', messages }),
        )
      } catch (cause: unknown) {
        if (!signal.aborted) this.dispatch.emit('agent/error', { turn, step, error: cause })
        return
      }
      if (decision.kind === 'reject' || decision.messages.length === 0 || phase.abort.signal.aborted) return

      try {
        signal.throwIfAborted()
        const input = await this.encodeMessages(decision.messages, signal, work.selection.model)
        signal.throwIfAborted()
        work.mayHaveEffects = true
        await this.harness.steerTurn(turnId, input)
        for (const message of decision.messages) this.session.append('user/message', message, { surfaceOp: 'append' })
      } catch (cause: unknown) {
        if (!this.disposed && !phase.abort.signal.aborted) {
          if (!signal.aborted) this.ctx.logger.warn(`Codex did not accept steering input: ${failureMessage(cause)}`)
          this.inbox.splice('next-turn', 0, 0, messages)
        }
      }
    }).finally(() => {
      this.steerPending = undefined
      this.flushSteering()
    })
  }

  private advertiseToolCall(call: ToolCallBlock): void {
    const message = createAssistantMessage({
      source: { provider: 'codex', model: this.model.current()?.model ?? this.configuredModel ?? '' },
      content: [call],
    })
    this.session.append('assistant/message', { turn: this.lastTurn, step: this.activeStep, message, stream: [] }, { surfaceOp: 'append' })
  }

  private recordToolResult(callId: ToolCallId, callSeq: SessionSeq, text: string, isError: boolean): void {
    const message = createToolResultMessage({ callId, content: [{ type: 'text', text }], isError })
    this.session.append('tool/result', { turn: this.lastTurn, step: this.activeStep, message }, {
      surfaceOp: 'append', sourceEventSeqs: [callSeq],
    })
  }

  private recordToolItem(params: unknown, completed: boolean): void {
    const work = this.turnWork
    if (work === undefined || !this.matchesAttempt(params)) return
    if (typeof params === 'object' && params !== null && 'item' in params && mayHaveEffects(params.item)) {
      work.mayHaveEffects = true
    }
    const parsed = toolNotification.safeParse(params)
    if (!parsed.success || parsed.data.threadId !== this.thread?.id) return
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
      callSeq = this.session.append('tool/call', { turn: this.lastTurn, step: this.activeStep, callId, name, arguments: raw }).seq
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
    const work = this.turnWork
    if (!request.success || tools === undefined || request.data.threadId !== this.thread?.id
      || (this.activeTurnId !== undefined && request.data.turnId !== this.activeTurnId)
      || !work?.exposedTools.has(request.data.tool)) {
      return { success: false, contentItems: [{ type: 'inputText', text: 'This Harness tool is unavailable in the current thread.' }] }
    }
    const { callId, tool, arguments: args } = request.data
    const toolSet = work.toolSet
    if (toolSet === undefined) throw new CodexHarnessStartError('The Codex step has no admitted Harness tools.')
    const call: ToolCallBlock = { type: 'tool-call', id: ToolCallId(callId), name: tool, arguments: JSON.stringify(args ?? {}) }
    this.advertiseToolCall(call)
    const batch = await tools.execute({
      agent: this,
      signal,
      toolSet,
      log: { turn: this.lastTurn, step: this.activeStep },
      calls: [call],
    })
    work.usedHarnessTools = true
    const result = batch.results[0]?.result
    if (result === undefined || !result.content.every(block => block.type === 'text')) {
      return { success: false, contentItems: [{ type: 'inputText', text: 'The Harness tool did not return a supported text result.' }] }
    }
    for (const context of batch.additionalContexts) this.inject(context)
    return { success: !result.isError, contentItems: result.content.map(block => ({ type: 'inputText', text: block.text })) }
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
    work.mayHaveEffects = true
    const pending = isApproval ? this.answerApproval(method, params, signal) : this.executeHarnessTool(params, signal)
    work.pending.add(pending)
    return pending.finally(() => { work.pending.delete(pending) })
  }

  private startStream(): void {
    const id = LlmAttemptId(`${this.id}:codex:${++this.attemptNumber}`)
    this.stream = { id, index: 0, accumulator: new AssistantStreamAccumulator() }
    this.dispatch.emit('agent/assistant-stream', {
      frame: { type: 'start', attemptId: id, revision: ++this.streamRevision, turn: this.lastTurn, step: this.activeStep },
    })
  }

  private pushStream(chunk: StreamChunk): void {
    const stream = this.stream
    if (stream === undefined) return
    const timed = stream.accumulator.push({ time: Date.now(), chunk })
    this.dispatch.emit('agent/assistant-stream', {
      frame: { type: 'chunk', attemptId: stream.id, revision: ++this.streamRevision, index: stream.index++, ...timed },
    })
  }

  private recordTokenUsage(params: unknown): void {
    const waiter = this.completionWaiter
    if (waiter === undefined || !this.turnPending || !this.matchesAttempt(params)) return
    const result = tokenUsageNotification.safeParse(params)
    if (!result.success) return
    const { threadId, turnId, tokenUsage } = result.data
    if (threadId !== this.thread?.id) return
    const previous = waiter.usage.get(turnId)
    const total = tokenUsage.total.totalTokens
    const { inputTokens, cachedInputTokens, cacheWriteInputTokens = 0, outputTokens, reasoningOutputTokens, totalTokens } = tokenUsage.last
    if (totalTokens === 0 || total <= (previous?.total ?? 0)
      || cachedInputTokens + cacheWriteInputTokens > inputTokens || reasoningOutputTokens > outputTokens) return
    const samples = previous?.samples ?? []
    samples.push({
      inputTokens: inputTokens - cachedInputTokens - cacheWriteInputTokens,
      outputTokens,
      cacheReadTokens: cachedInputTokens,
      ...(cacheWriteInputTokens === 0 ? {} : { cacheWriteTokens: cacheWriteInputTokens }),
      reasoningTokens: reasoningOutputTokens,
      ...(totalTokens === inputTokens + outputTokens ? { totalTokens } : {}),
    })
    waiter.usage.set(turnId, { total, samples })
  }

  private settleStream(outcome: CodexTurnOutcome, selection: Readonly<ModelSelection>): void {
    const stream = this.stream
    if (stream === undefined) return
    const { lastTurn: turn, activeStep: step } = this
    const block = { type: 'text' as const, text: this.activeTurnText }
    if (block.text !== '') this.pushStream({ type: 'block-end', index: 0, block })
    const reason = outcome.kind === 'text' ? { kind: 'stop' as const }
      : outcome.kind === 'aborted' ? { kind: 'aborted' as const, failure: { code: 'ABORTED', message: outcome.reason.kind } }
        : { kind: 'error' as const, failure: outcome.failure ?? { code: 'UNKNOWN', message: failureMessage(outcome.error) } }
    const samples = this.activeTurnId === undefined
      ? [] : this.completionWaiter?.usage.get(this.activeTurnId)?.samples ?? []
    const usage = samples.at(-1)
    if (usage !== undefined) this.pushStream({ type: 'usage', usage })
    this.pushStream({ type: 'finish', reason })
    this.stream = undefined
    try {
      for (const priorUsage of samples.slice(0, -1)) {
        const accumulator = new AssistantStreamAccumulator()
        accumulator.push({ time: Date.now(), chunk: { type: 'usage', usage: priorUsage } })
        this.session.append('assistant/attempt', { turn, step, stream: [...accumulator.snapshot()] })
      }
      const records = [...stream.accumulator.snapshot()]
      const event = outcome.kind !== 'error' && block.text !== ''
        ? this.session.append('assistant/message', {
          turn, step, stream: records, ...(usage === undefined ? {} : { usage }),
          message: createAssistantMessage({
            content: [block], source: { provider: selection.provider, model: selection.model },
          }),
        }, { surfaceOp: 'append' })
        : this.session.append('assistant/attempt', { turn, step, stream: records })
      this.dispatch.emit('agent/assistant-stream', {
        frame: { type: 'end', attemptId: stream.id, revision: ++this.streamRevision, index: stream.index,
          outcome: { kind: 'committed', eventType: event.type, seq: event.seq } },
      })
    } catch (error: unknown) {
      this.dispatch.emit('agent/assistant-stream', {
        frame: { type: 'end', attemptId: stream.id, revision: ++this.streamRevision, index: stream.index,
          outcome: { kind: 'abandoned' } },
      })
      throw error
    }
  }

  private registerNotifications(): void {
    this.harness.client.onServerRequest((method, params) => this.answerServerRequest(method, params))
    // Accumulate assistant text deltas while a turn is pending. Deltas can
    // arrive before the turn/start response sets the turn id.
    this.harness.client.onNotification('item/agentMessage/delta', (params: unknown) => {
      if (!this.turnPending || !this.matchesAttempt(params)) return
      const delta = readDelta(params)
      if (delta === undefined || delta === '' || this.stream === undefined) return
      if (this.activeTurnText === '') this.pushStream({ type: 'block-start', index: 0, blockType: 'text' })
      this.activeTurnText += delta
      this.pushStream({ type: 'text-delta', index: 0, text: delta })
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
    this.harness.client.onNotification('thread/tokenUsage/updated', params => { this.recordTokenUsage(params) })
    this.harness.client.onNotification('item/started', (params) => { this.recordToolItem(params, false) })
    this.harness.client.onNotification('item/completed', (params) => { this.recordToolItem(params, true) })
    // A server-reported error fails the active turn.
    this.harness.client.onNotification('error', (params: unknown) => {
      if (typeof params !== 'object' || params === null || ('willRetry' in params && params.willRetry === true)) return
      if ('threadId' in params && params.threadId !== this.thread?.id) return
      if ('turnId' in params && this.activeTurnId !== undefined && params.turnId !== this.activeTurnId) return
      const error = 'error' in params ? params.error : undefined
      if (this.completionWaiter !== undefined) this.completionWaiter.failure = codexFailure(error)
    })
    this.harness.client.on('disconnect', (error: Error) => {
      this.failActiveTurn({ message: error.message, code: 'UNKNOWN' })
    })
  }

  private matchesAttempt(params: unknown): boolean {
    if (typeof params !== 'object' || params === null) return false
    if ('threadId' in params && params.threadId !== this.thread?.id) return false
    return !('turnId' in params) || this.activeTurnId === undefined || params.turnId === this.activeTurnId
  }

  private failActiveTurn(failure: LlmFailure): void {
    const waiter = this.completionWaiter
    if (waiter === undefined) return
    if (waiter.turnId === undefined) waiter.disconnected = failure
    else waiter.resolve({ id: waiter.turnId, items: [], status: 'failed', error: { message: failure.message } })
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

/** Normalize structured App Server request failures for DSH recovery listeners. */
function codexFailure(value: unknown): LlmFailure {
  const message = typeof value === 'object' && value !== null && 'message' in value && typeof value.message === 'string'
    ? value.message : 'Codex App Server reported a turn error.'
  const code = typeof value === 'object' && value !== null && 'codexErrorInfo' in value
    && value.codexErrorInfo === 'contextWindowExceeded' ? CONTEXT_WINDOW_EXCEEDED_CODE : 'UNKNOWN'
  return { message, code }
}

/** Unknown Codex items may perform effects outside the hosted tool registry. */
function mayHaveEffects(item: unknown): boolean {
  if (typeof item !== 'object' || item === null || !('type' in item)) return true
  switch (item.type) {
    case 'agentMessage':
    case 'userMessage':
    case 'reasoning':
    case 'plan':
    case 'contextCompaction':
      return false
    default:
      return true
  }
}
