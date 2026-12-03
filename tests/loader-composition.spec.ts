/** Real Loader composition: the codex harness mounted from a cordis.yml row beside the shipped core plugins. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as CodexHarness from '../src/index.ts'

// The cordis.yml mounts packages by bare name; keep the workspace resolver in Vitest's source graph.
vi.mock('@deepseek-ai/cordis-plugin-loader/src/resolve.ts', () => ({ createResolve: () => undefined }))

const fixturePath = fileURLToPath(new URL('./fixtures/mock-codex-app-server.mjs', import.meta.url))

let ctx: Context | undefined
let root: string | undefined
let previousDelay: string | undefined
let previousLog: string | undefined
let envCaptured = false

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (root !== undefined) {
    await rm(root, { recursive: true, force: true })
    root = undefined
  }
  if (envCaptured) {
    if (previousDelay === undefined) delete process.env.MOCK_TURN_DELAY_MS
    else process.env.MOCK_TURN_DELAY_MS = previousDelay
    if (previousLog === undefined) delete process.env.MOCK_LOG
    else process.env.MOCK_LOG = previousLog
  }
  envCaptured = false
  previousDelay = undefined
  previousLog = undefined
})

/** One typed user message with a fresh id. */
function userMessage(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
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

it('boots from cordis.yml and completes one turn through the mock app server', { timeout: 20_000 }, async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-codex-harness-composition-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  const configPath = join(root, 'cordis.yml')
  previousDelay = process.env.MOCK_TURN_DELAY_MS
  previousLog = process.env.MOCK_LOG
  envCaptured = true
  delete process.env.MOCK_TURN_DELAY_MS
  process.env.MOCK_LOG = join(root, 'mock.log')

  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-fs-local', FsLocal],
    ['@deepseek-ai/dsh-working-directory', WorkingDirectory],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-executor-native', NativeToolExecutor],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-codex-harness', CodexHarness],
  ])
  await writeFile(configPath, [
    ...[...modules.keys()]
      .filter(name => name !== '@deepseek-ai/dsh-codex-harness')
      .map(name => `- name: '${name}'`),
    '- name: \'@deepseek-ai/dsh-codex-harness\'',
    '  config:',
    `    codexAppServer: '${process.execPath}'`,
    `    args: ['${fixturePath}']`,
    `    cwd: '${root}'`,
    "    approvalPolicy: 'never'",
  ].join('\n') + '\n')

  const context = ctx = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  context.loader.internal = undefined
  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  for (const entry of context.loader.entries()) await entry.fiber?.await()

  const handle = await context.agents.create({ sessionId: SessionId('booted'), agentOptions: {} })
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
