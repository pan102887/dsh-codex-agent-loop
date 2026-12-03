import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { describe, expect, it, onTestFinished } from 'vitest'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CodexAgent, CodexFactory } from '../src/agent.ts'
import { codexThreadProjectionDefinition } from '../src/projection.ts'

const fixturePath = fileURLToPath(new URL('./fixtures/mock-codex-app-server.mjs', import.meta.url))

let unique = 0

interface Env {
  ctx: Context
  factory: CodexFactory
  logPath: string
}

/** Boot the service context and one factory whose children run the mock. */
async function setup(options: { delayMs?: number } = {}): Promise<Env> {
  unique += 1
  const logPath = join(tmpdir(), `codex-mock-${process.pid}-${unique}.log`)
  const previousDelay = process.env.MOCK_TURN_DELAY_MS
  const previousLog = process.env.MOCK_LOG
  if (options.delayMs !== undefined) process.env.MOCK_TURN_DELAY_MS = String(options.delayMs)
  else delete process.env.MOCK_TURN_DELAY_MS
  process.env.MOCK_LOG = logPath
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const projectionHandle = await ctx.sessionProjections.register(codexThreadProjectionDefinition)
  const factory = new CodexFactory({
    codexAppServer: process.execPath,
    args: [fixturePath],
    cwd: process.cwd(),
    approvalPolicy: 'onFailure',
  }, ctx, session => projectionHandle.readerFor(session))
  ctx.agents.setFactory(factory)
  onTestFinished(() => {
    if (previousDelay === undefined) delete process.env.MOCK_TURN_DELAY_MS
    else process.env.MOCK_TURN_DELAY_MS = previousDelay
    if (previousLog === undefined) delete process.env.MOCK_LOG
    else process.env.MOCK_LOG = previousLog
    void ctx.fiber.dispose()
  })
  return { ctx, factory, logPath }
}

let userCounter = 0

/** One typed user message with a unique id. */
function userMessage(text: string): UserMessage {
  userCounter += 1
  return {
    id: `test-user-${userCounter}` as UserMessage['id'],
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** Read the durable log; test files may use the deprecated snapshot API. */
function eventsOf(agent: Agent): readonly SessionEvent[] {
  return agent.session.snapshotEvents()
}

/** The data of the last event of the given type, if any. */
function lastData(events: readonly SessionEvent[], type: string): unknown {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event !== undefined && event.type === type) return event.data
  }
  return undefined
}

interface TurnEndData {
  turn: number
  reason: { kind: string; reason?: { kind: string } }
}

interface AssistantData {
  turn: number
  step: number
  message: { content: readonly { type: string; text?: string }[] }
  stream: unknown[]
}

/** Visible text of a message-shaped value. */
function textOf(message: { content: readonly { type: string; text?: string }[] }): string {
  let text = ''
  for (const block of message.content) {
    if (block.type === 'text' && block.text !== undefined) text += block.text
  }
  return text
}

describe('CodexAgent', () => {
  it('runs a followup turn end to end', { timeout: 10_000 }, async () => {
    const env = await setup()
    const handle = await env.factory.createAgent(env.ctx, { sessionId: SessionId('agent-a'), agentOptions: {} })
    const agent = handle.agent
    agent.followup(userMessage('hi'))
    expect(agent.status).toBe('running')
    await agent.whenIdle()
    expect(agent.status).toBe('idle')

    const events = eventsOf(agent)
    const types = events.map(event => event.type)
    expect(types).toContain('turn/start')
    expect(types).toContain('step/start')
    expect(types).toContain('user/message')
    expect(types).toContain('model/selection')

    const assistant = lastData(events, 'assistant/message') as AssistantData
    expect(textOf(assistant.message)).toBe('hello from codex')

    const turnEnd = lastData(events, 'turn/end') as TurnEndData
    expect(turnEnd.turn).toBe(1)
    expect(turnEnd.reason.kind).toBe('completed')

    const threadStarted = lastData(events, 'codex-harness/thread/started') as { threadId: string }
    expect(threadStarted.threadId).toBe('test-thread-1')
    await handle.dispose()
  })

  it('cancels an in-flight turn as aborted', { timeout: 10_000 }, async () => {
    const env = await setup({ delayMs: 250 })
    const handle = await env.factory.createAgent(env.ctx, { sessionId: SessionId('agent-b'), agentOptions: {} })
    const agent = handle.agent
    agent.followup(userMessage('slow'))
    expect(agent.status).toBe('running')
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    expect(agent.status).toBe('idle')

    const events = eventsOf(agent)
    const turnEnd = lastData(events, 'turn/end') as TurnEndData
    expect(turnEnd.reason.kind).toBe('aborted')
    expect(turnEnd.reason.reason?.kind).toBe('user')
    expect(lastData(events, 'assistant/message')).toBeUndefined()
    await handle.dispose()
  })

  it('resumes a session through thread/resume', { timeout: 10_000 }, async () => {
    const env = await setup()
    const first = await env.factory.createAgent(env.ctx, { sessionId: SessionId('agent-d'), agentOptions: {} })
    first.agent.followup(userMessage('first'))
    await first.agent.whenIdle()
    const seed = eventsOf(first.agent)
    await first.dispose()

    const second = await env.factory.resume(env.ctx, { resumeSessionId: SessionId('agent-d'), seed })
    expect(readFileSync(env.logPath, 'utf8')).toContain('thread/resume thread_id=test-thread-1')
    const events = eventsOf(second.agent)
    expect(events.filter(event => event.type === 'codex-harness/thread/started').length).toBe(2)
    const started = lastData(events, 'codex-harness/thread/started') as { threadId: string }
    expect(started.threadId).toBe('test-thread-1')
    await second.dispose()
  })

  it('dispose terminates the child process', { timeout: 10_000 }, async () => {
    const env = await setup()
    const handle = await env.factory.createAgent(env.ctx, { sessionId: SessionId('agent-e'), agentOptions: {} })
    const agent = handle.agent as CodexAgent
    const child = agent.harness.child
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => { resolve() })
    })
    await handle.dispose()
    await exited
    // The mock exits 0 on stdin EOF; a lost race to the SIGTERM kill is also
    // an observed child exit, so both terminations satisfy the contract.
    expect(child.exitCode === 0 || child.signalCode === 'SIGTERM').toBe(true)
  })
})
