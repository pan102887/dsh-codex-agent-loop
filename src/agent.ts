import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionPreparation } from '@deepseek-ai/dsh-session'
import type {
  AssistantMessage,
  Session,
  SessionEvent,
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
import { CodexHarnessRuntime } from './harness.ts'
import type { CodexThreadProjectionState, ThreadInfo, Turn, TurnStatus } from './types.ts'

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
}

/** Options accepted by {@link CodexFactory.resume} beyond the registry contract. */
export type CodexResumeAgentOptions = ResumeAgentOptions & { seed?: readonly SessionEvent[] }

/**
 * Factory that owns codex-backed agents. One app server child process is
 * spawned per agent; sessions recover their codex thread id from the durable
 * 'codex-harness/thread/started' event.
 */
/** Mutable lifecycle slots one open agent shares with its teardown closure. */
interface CodexLifecycleState {
  agent: CodexAgent | undefined
  detachAgent: (() => void) | undefined
  detachSession: (() => void) | undefined
  preparation: SessionPreparation
  ready: boolean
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
      state.detachAgent?.()
      state.detachSession?.()
      state.preparation[Symbol.dispose]()
    }
  })())
}

export class CodexFactory implements AgentFactory {
  constructor(
    private readonly config: CodexFactoryConfig,
    private readonly ctx: Context,
    private readonly readThreadState: (session: Session) => () => CodexThreadProjectionState,
  ) {}

  /**
   * Create a new agent with a fresh codex thread.
   * @param ownerCtx The caller-bound context; its lifetime bounds the agent.
   * @param options The registry create options.
   * @returns The published handle; dispose terminates the child.
   */
  async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const loopCtx = this.ctx
    const id = options.sessionId
    const preparation = SessionPreparation.create(loopCtx.sessions.prepare(id, {
      ...(options.meta === undefined ? {} : { meta: options.meta }),
      ...(options.seed === undefined ? {} : { seed: options.seed }),
      ...(options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount }),
    }))
    const session = preparation.session
    const cwd = this.config.cwd ?? options.meta?.cwd ?? process.cwd()
    const factoryConfig = this.config
    const readThreadState = this.readThreadState(session)
    const state: CodexLifecycleState = {
      agent: undefined,
      detachAgent: undefined,
      detachSession: undefined,
      preparation,
      ready: false,
    }
    const teardown = createCodexTeardown(state)
    const dispose = async (): Promise<void> => {
      await teardown()
      await Promise.resolve(unfollowOwner())
    }
    // The generator body runs synchronously up to the first yield, so the
    // agent exists before this effect returns.
    const unfollowOwner = ownerCtx.effect(function* () {
      state.agent = new CodexAgent(loopCtx, id, options.agentOptions ?? {}, session, factoryConfig, cwd, readThreadState)
      yield async () => {
        await teardown()
      }
    }, `codexHarness.lifecycle(${String(id)})`)
    try {
      /* v8 ignore next -- a synchronous effect exhausts the generator before returning */
      if (state.agent === undefined) throw new Error(`codex agent "${String(id)}" lifecycle did not construct its driver`)
      const agent = state.agent
      return await agent.runMaintenance(async () => {
        state.detachSession = agent.ctx.sessions.enter(session)
        agent.ctx.sessions.announce(session)
        await agent.start()
        const setupCommit = await options.setup?.(agent.ctx, agent)
        setupCommit?.commit()
        state.detachAgent = loopCtx.agents.enter(agent)
        await loopCtx.agents.announce(agent, 'startup', options.signal)
        state.ready = true
        return { agent, dispose }
      })
    } catch (error: unknown) {
      await dispose()
      throw error
    }
  }

  /**
   * Resume an agent from a seeded session; the codex thread id is recovered
   * from the last 'codex-harness/thread/started' event in the seed.
   * @param ownerCtx The caller-bound context; its lifetime bounds the agent.
   * @param options The registry resume options plus an optional event seed.
   * @returns The published handle; dispose terminates the child.
   */
  async resume(ownerCtx: Context, options: CodexResumeAgentOptions): Promise<AgentHandle> {
    const loopCtx = this.ctx
    const id = options.resumeSessionId
    const preparation = SessionPreparation.create(loopCtx.sessions.prepare(id, {
      ...(options.seed === undefined ? {} : { seed: options.seed }),
    }))
    const session = preparation.session
    const cwd = this.config.cwd ?? process.cwd()
    const factoryConfig = this.config
    const readThreadState = this.readThreadState(session)
    const state: CodexLifecycleState = {
      agent: undefined,
      detachAgent: undefined,
      detachSession: undefined,
      preparation,
      ready: false,
    }
    const teardown = createCodexTeardown(state)
    const dispose = async (): Promise<void> => {
      await teardown()
      await Promise.resolve(unfollowOwner())
    }
    const unfollowOwner = ownerCtx.effect(function* () {
      state.agent = new CodexAgent(loopCtx, id, options.agentOptions ?? {}, session, factoryConfig, cwd, readThreadState)
      yield async () => {
        await teardown()
      }
    }, `codexHarness.lifecycle(${String(id)})`)
    try {
      /* v8 ignore next -- a synchronous effect exhausts the generator before returning */
      if (state.agent === undefined) throw new Error(`codex agent "${String(id)}" lifecycle did not construct its driver`)
      const agent = state.agent
      return await agent.runMaintenance(async () => {
        state.detachSession = agent.ctx.sessions.enter(session)
        agent.ctx.sessions.announce(session)
        await agent.start()
        const setupCommit = await options.setup?.(agent.ctx, agent)
        setupCommit?.commit()
        state.detachAgent = loopCtx.agents.enter(agent)
        await loopCtx.agents.announce(agent, 'resume', options.signal)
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
  readonly harness: CodexHarnessRuntime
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
  private completionWaiter: { turn: Turn | undefined; resolve: (turn: Turn) => void } | undefined
  private activeCompletion: { turnId: string; resolve: (turn: Turn) => void } | undefined
  private interruptedByUs = false
  private readonly configuredModel: string | undefined
  private readonly readThreadState: () => CodexThreadProjectionState

  constructor(
    loopCtx: Context,
    id: SessionId,
    options: AgentOptions,
    session: Session,
    config: CodexFactoryConfig,
    cwd: string,
    readThreadState: () => CodexThreadProjectionState,
  ) {
    this.id = id
    this.options = options
    this.session = session
    this.ctx = loopCtx
    this.lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn
    this.dispatch = agentEvents(loopCtx, this)
    this.readThreadState = readThreadState
    this.configuredModel = options.model ?? config.model ?? undefined
    this.harness = new CodexHarnessRuntime({
      codexAppServer: config.codexAppServer,
      ...(config.codexHome ? { codexHome: config.codexHome } : {}),
      cwd,
      ...(this.configuredModel === undefined ? {} : { model: this.configuredModel }),
      approvalPolicy: config.approvalPolicy,
      ...(config.args === undefined ? {} : { args: config.args }),
    })
    this.model = new CodexModel(() => {
      const model = this.thread?.model ?? this.configuredModel ?? ''
      if (model === '') return undefined
      return { provider: 'codex', model }
    })
    this.inbox = new CodexInbox(session)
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
   * Steer the active turn. Steer input is delivered through the inbox as a
   * next-step message; if no turn is active the message starts one. The codex
   * turn/steer wire method is intentionally unused because the app server
   * consumes steer input through turn/start.
   * @param message The steer message to enqueue.
   */
  steer(message: UserMessage): void {
    this.send(message, 'next-step', true)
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
    if (turnId !== undefined) {
      this.interruptedByUs = true
      void this.harness.interrupt(turnId).catch((error: unknown) => {
        this.ctx.logger.warn(`codex interrupt for turn ${turnId} failed: ${String(error)}`)
      })
    }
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
   * Start the harness, recover or create the codex thread, and log the
   * 'codex-harness/thread/started' session event. Resuming a session that
   * logged a thread id reopens that thread on the server.
   * @returns A promise that resolves once the thread is active.
   */
  async start(): Promise<void> {
    await this.harness.start()
    this.registerNotifications()
    // The thread projection recovers the durable thread id: a resumed session
    // reopens its previous thread instead of starting a new one.
    const threadId = this.readThreadState().threadId ?? undefined
    const thread = threadId === undefined
      ? await this.harness.startThread()
      : await this.harness.resumeThread(threadId)
    this.thread = thread
    this.session.append('codex-harness/thread/started', { threadId: thread.id, thread })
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
    this.ctx.agents.withInitiator(this, () => this.kick()).then(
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
      await this.runTurn(turn, messages)
    }
  }

  private async runTurn(turn: number, messages: UserMessage[]): Promise<void> {
    const step = 1
    let reason: TurnEndReason = { kind: 'error', error: { message: 'codex turn failed', code: 'UNKNOWN' } }
    let assistantText = ''
    let stepStarted = false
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
      const selection = this.model.current()
      if (selection !== undefined) this.session.append('model/selection', selection)
      const phase = this.phase
      if (phase.kind === 'maintenance') {
        reason = { kind: 'aborted', reason: cancelCauseOf(phase.abort.signal) }
      } else if (phase.kind === 'idle') {
        reason = { kind: 'aborted', reason: { kind: 'disposed' } }
      } else {
        const outcome = await this.driveCodexTurn(messages, phase.abort.signal)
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
      this.activeTurnId = undefined
      this.turnPending = false
      this.completionWaiter = undefined
      this.activeCompletion = undefined
      if (stepStarted) this.session.append('step/end', { turn, step })
      this.session.append('turn/end', { turn, reason })
    }
  }

  private async driveCodexTurn(messages: UserMessage[], signal: AbortSignal): Promise<CodexTurnOutcome> {
    const text = messages.map(messageText).join('\n')
    // Register before the request: the server may answer the turn/start
    // response and the turn/completed notification in one stream chunk, and
    // the notification handler must not run before this waiter exists.
    const completionPromise = this.waitAnyCompletion()
    let started: Turn
    try {
      started = await Promise.race([this.harness.startTurn(text), abortable(signal)])
    } catch (error: unknown) {
      this.completionWaiter = undefined
      if (signal.aborted) return { kind: 'aborted', reason: cancelCauseOf(signal) }
      return { kind: 'error', error }
    }
    this.activeTurnId = started.id
    if (started.status !== 'inProgress') {
      this.completionWaiter = undefined
      return this.outcomeOf(started, signal)
    }
    let completed: Turn | undefined
    try {
      completed = await Promise.race([completionPromise, abortable(signal)])
    } catch (error: unknown) {
      this.completionWaiter = undefined
      if (signal.aborted) return { kind: 'aborted', reason: cancelCauseOf(signal) }
      return { kind: 'error', error }
    }
    this.completionWaiter = undefined
    if (completed.id !== started.id) {
      // A completion for a different turn arrived (defensive); keep waiting
      // for the turn we started.
      try {
        completed = await Promise.race([this.waitCompletion(started.id), abortable(signal)])
      } catch (error: unknown) {
        this.activeCompletion = undefined
        if (signal.aborted) return { kind: 'aborted', reason: cancelCauseOf(signal) }
        return { kind: 'error', error }
      }
      this.activeCompletion = undefined
    }
    return this.outcomeOf(completed, signal)
  }

  private outcomeOf(turn: Turn, signal: AbortSignal): CodexTurnOutcome {
    const status: TurnStatus = turn.status
    if (status === 'completed') return { kind: 'text', text: this.activeTurnText }
    if (status === 'failed') {
      return { kind: 'error', error: new Error(turn.error?.message ?? 'codex turn failed') }
    }
    if (status === 'interrupted') {
      // We interrupted: the caller asked for this stop. Otherwise the server
      // stopped the turn on its own; attribute it to the parent scope.
      const reason: TurnEndCancelCause = this.interruptedByUs || signal.aborted
        ? cancelCauseOf(signal)
        : { kind: 'parent' }
      return { kind: 'aborted', reason }
    }
    return { kind: 'error', error: new Error(`unexpected codex turn status: ${status}`) }
  }

  private waitAnyCompletion(): Promise<Turn> {
    return new Promise<Turn>((resolve) => {
      this.completionWaiter = { turn: undefined, resolve }
    })
  }

  private waitCompletion(turnId: string): Promise<Turn> {
    return new Promise<Turn>((resolve) => {
      this.activeCompletion = { turnId, resolve }
    })
  }

  private registerNotifications(): void {
    // Accumulate assistant text deltas while a turn is pending. Deltas can
    // arrive before the turn/start response sets the turn id.
    this.harness.client.onNotification('item/agentMessage/delta', (params: unknown) => {
      if (!this.turnPending) return
      const delta = readDelta(params)
      if (delta !== undefined) this.activeTurnText += delta
    })
    // Settle the active turn with the server-reported final status. The
    // params accept either { threadId, turn } or a bare Turn record.
    this.harness.client.onNotification('turn/completed', (params: unknown) => {
      const turn = readTurn(params)
      if (turn === undefined) return
      const waiter = this.completionWaiter
      if (waiter !== undefined && waiter.turn === undefined) {
        waiter.turn = turn
        waiter.resolve(turn)
        return
      }
      const completion = this.activeCompletion
      if (completion !== undefined && turn.id === completion.turnId) {
        this.activeCompletion = undefined
        completion.resolve(turn)
      }
    })
    // No-op hooks kept as extension points; payloads are surfaced through
    // the other notifications.
    this.harness.client.onNotification('turn/started', () => {})
    this.harness.client.onNotification('item/started', () => {})
    this.harness.client.onNotification('item/completed', () => {})
    // A server-reported error fails the active turn.
    this.harness.client.onNotification('error', (params: unknown) => {
      console.error(`codex app server error notification: ${JSON.stringify(params)}`)
      const message = `codex error notification: ${JSON.stringify(params)}`
      const waiter = this.completionWaiter
      if (waiter !== undefined && waiter.turn === undefined) {
        waiter.turn = { id: this.activeTurnId ?? '', items: [], status: 'failed', error: { message } }
        waiter.resolve(waiter.turn)
        return
      }
      const completion = this.activeCompletion
      if (completion === undefined) return
      this.activeCompletion = undefined
      const turn: Turn = {
        id: completion.turnId,
        items: [],
        status: 'failed',
        error: { message },
      }
      completion.resolve(turn)
    })
  }
}

/** One local model-selection override on top of a thread-derived selection. */
export class CodexModel implements Model {
  private override: Readonly<ModelSelection> | undefined

  constructor(private readonly resolve: () => Readonly<ModelSelection> | undefined) {}

  /**
   * The locally selected model, falling back to the thread model.
   * @returns The selection, or undefined when no model is known.
   */
  current(): Readonly<ModelSelection> | undefined {
    return this.override ?? this.resolve()
  }

  /**
   * Store a local model override for the rest of this agent's life.
   * @param selection The selection to prefer.
   */
  select(selection: Readonly<ModelSelection>): void {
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

/** Extract the visible text of one user message. */
function messageText(message: UserMessage): string {
  let text = ''
  for (const block of message.content) {
    if (block.type === 'text') text += block.text
  }
  return text
}

/** Reject when the signal aborts, carrying the abort reason. */
function abortable(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => {
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new Error('codex turn aborted', { cause: reason }))
    }, { once: true })
  })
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
