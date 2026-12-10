import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { describe, expect, it, onTestFinished } from 'vitest'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CodexAgent, CodexFactory } from '../src/agent.ts'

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
  const factory = new CodexFactory({
    codexAppServer: process.execPath,
    args: [fixturePath],
    cwd: process.cwd(),
    approvalPolicy: 'never',
    model: 'gpt-test',
  }, ctx)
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

    expect(lastData(events, 'plugin:codex-harness/thread/started')).toBeUndefined()
    expect(readFileSync(env.logPath, 'utf8')).toContain('id=test-thread-1 ephemeral=true')
    expect(readFileSync(env.logPath, 'utf8')).toContain('release test-thread-1')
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

  it('keeps already streamed text when the user stops the turn', { timeout: 10_000 }, async () => {
    const env = await setup()
    const handle = await env.factory.createAgent(env.ctx, { sessionId: SessionId('partial-cancel') })
    const { agent } = handle
    const seen = Promise.withResolvers<void>()
    env.ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject === agent && frame.type === 'chunk' && frame.chunk.type === 'text-delta') seen.resolve()
    })
    agent.followup(userMessage('fixture partial then hold'))
    await seen.promise
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    const events = eventsOf(agent)
    expect(lastData(events, 'turn/end')).toMatchObject({ reason: { kind: 'aborted', reason: { kind: 'user' } } })
    expect(textOf((lastData(events, 'assistant/message') as AssistantData).message)).toBe('partial response')
    await handle.dispose()
  })

  it('resumes the Session through history projection', { timeout: 10_000 }, async () => {
    const env = await setup()
    const first = await env.factory.createAgent(env.ctx, { sessionId: SessionId('agent-d'), agentOptions: {} })
    first.agent.followup(userMessage('first'))
    await first.agent.whenIdle()
    const seed = eventsOf(first.agent)
    await first.dispose()

    const second = await env.factory.resume(env.ctx, { resumeSessionId: SessionId('agent-d'), seed })
    second.agent.followup(userMessage('second'))
    await second.agent.whenIdle()
    const log = readFileSync(env.logPath, 'utf8')
    expect(log).not.toContain('thread/resume')
    expect(log).toContain('{"type":"message","role":"user","content":[{"type":"input_text","text":"first"}]}')
    await second.dispose()
  })

  it('opens a fresh thread when an older record only started an empty thread', async () => {
    const env = await setup()
    const sessionId = SessionId('empty-thread')
    const first = await env.factory.createAgent(env.ctx, { sessionId })
    appendPluginRecord(first.agent.session, 'plugin:codex-harness/thread/started', { threadId: 'unused-thread' })
    const seed = eventsOf(first.agent)
    await first.dispose()

    const reopened = await env.factory.resume(env.ctx, { resumeSessionId: sessionId, seed })
    try {
      reopened.agent.followup(userMessage('send without old rollout'))
      await reopened.agent.whenIdle()
      const log = readFileSync(env.logPath, 'utf8')
      expect(log).not.toContain('unused-thread')
      expect(log).toContain('ephemeral=true')
    } finally {
      await reopened.dispose()
    }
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
