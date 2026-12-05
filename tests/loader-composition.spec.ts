/** Real Loader composition: the codex harness mounted from a cordis.yml row beside the shipped core plugins. */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import type { Agent } from '@deepseek-ai/dsh-agent'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { appendPluginRecord, SessionLogOffset } from '@deepseek-ai/dsh-session'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as CodexHarness from '../src/index.ts'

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

async function bootHarness(backend: 'official' | 'codex', options: { workspaceCwd?: true; interactive?: true; harnessTools?: string[] } = {}) {
  root = await mkdtemp(join(tmpdir(), 'dsh-codex-harness-composition-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  const configPath = join(root, 'cordis.yml')
  previousDelay = process.env.MOCK_TURN_DELAY_MS
  previousLog = process.env.MOCK_LOG
  envCaptured = true
  delete process.env.MOCK_TURN_DELAY_MS
  const logPath = join(root, 'mock.log')
  process.env.MOCK_LOG = logPath
  const config = {
    backend, codexAppServer: process.execPath, args: [fixturePath], cwd: options.workspaceCwd ? '' : root,
    approvalPolicy: options.interactive ? 'on-request' : 'never', startOnBoot: true,
    ...(options.harnessTools === undefined ? {} : { harnessTools: options.harnessTools }),
    ...(backend === 'official' ? { officialDefaultModel: { provider: 'deepseek-account', model: 'deepseek-v4-pro' } } : {}),
  }

  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-fs-local', FsLocal],
    ['@deepseek-ai/dsh-working-directory', WorkingDirectory],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-user-approval', ApprovalService],
    ['@deepseek-ai/dsh-tool-executor-native', NativeToolExecutor],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-codex-harness', CodexHarness],
  ])
  await writeFile(configPath, [
    ...[...modules.keys()]
      .filter(name => name !== '@deepseek-ai/dsh-codex-harness')
      .map(name => `- name: 'cordis:${name}'`),
    "- name: 'cordis:session-persistence-jsonl'",
    `  config: { root: '${join(root, 'sessions')}', compression: none }`,
    "- name: 'cordis:agent-default-model'",
    '  config: { provider: codex, model: gpt-test }',
    "- name: 'cordis:attachments'",
    `  config: { dshHome: '${root}' }`,
    '- name: \'cordis:@deepseek-ai/dsh-codex-harness\'',
    '  id: codex-harness',
    `  config: ${JSON.stringify(config)}`,
  ].join('\n') + '\n')

  const context = ctx = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  context.loader.builtins['session-persistence-jsonl'] = JsonlPersistence
  context.loader.builtins['agent-default-model'] = AgentDefaultModel
  context.loader.builtins.attachments = LocalAttachments
  Object.assign(context.loader.builtins, Object.fromEntries(modules))
  context.loader.internal = undefined
  await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await context.loader.await()
  for (const entry of context.loader.entries()) await entry.fiber?.await()
  return { context, logPath, config, root }
}

it('keeps the booted Codex loop after saving a different loop for next launch', { timeout: 20_000 }, async () => {
  const { context, logPath, config } = await bootHarness('codex')
  expect(await readFile(logPath, 'utf8')).toContain('request initialize\n')
  const entry = [...context.loader.entries()].find(row => row.options.id === 'codex-harness')
  if (entry === undefined) throw new Error('Codex harness row is missing')
  const fiber = entry.fiber
  await entry.update({ config: { ...config, backend: 'official' } })
  expect(entry.fiber).toBe(fiber)
  expect(context.get('agentLoop')).toBeUndefined()
  expect(context.llm.listProviders()).toContainEqual({ id: 'codex', name: 'Codex app-server' })
  expect((await context.llm.listModels('codex')).map(model => model.id)).toEqual(['gpt-test', 'gpt-other'])
  const next = { provider: 'codex', model: 'gpt-other', reasoningEffort: ReasoningEffortId('high') }
  await expect(context.llm.resolveCallConfig(next)).resolves.toEqual(next)
  const handle = await context.agents.create({
    sessionId: SessionId('booted'),
    meta: { cwd: config.cwd, delegationDepth: 0 },
    agentOptions: {},
    setup: (agentCtx, agent) => {
      expect(scopeOf(agentCtx)).toBe(agent)
    },
  })
  const agent = handle.agent
  agent.model.select(next)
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
  expect((await readFile(logPath, 'utf8')).match(/^request initialize$/gm)).toHaveLength(1)
  expect(await readFile(logPath, 'utf8')).toContain('turn/start model=gpt-other effort=high')

  const header = agent.session.header
  await handle.dispose()
  const resumed = await context.agents.resume({
    resumeSessionId: agent.id,
    setup: (agentCtx, restoredAgent) => {
      expect(scopeOf(agentCtx)).toBe(restoredAgent)
    },
  })
  expect(resumed.agent.session.header).toEqual(header)
  expect(lastData(eventsOf(resumed.agent), 'turn/end')).toEqual(turnEnd)
  expect(resumed.agent.model.current()).toEqual(next)
  resumed.agent.followup(userMessage('continue after reopening'))
  await resumed.agent.whenIdle()
  expect(await readFile(logPath, 'utf8')).toContain(
    'import [{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}',
  )
  await resumed.dispose()
})

it('starts the official loop without launching Codex when the saved choice is official', async () => {
  const { context, logPath } = await bootHarness('official')
  expect(context.get('agentLoop')).toBeDefined()
  expect(context.llm.listProviders()).not.toContainEqual({ id: 'codex', name: 'Codex app-server' })
  const sessionId = SessionId('official')
  const handle = await context.agents.create({ sessionId })
  handle.agent.model.select({ provider: 'codex', model: 'gpt-test' })
  await handle.dispose()
  const reopened = await context.agents.resume({ resumeSessionId: sessionId })
  expect(reopened.agent.model.current()).toMatchObject({ provider: 'deepseek-account', model: 'deepseek-v4-pro' })
  await reopened.dispose()
  await expect(readFile(logPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('projects only the selected fork prefix in the child workspace', async () => {
  const { context, logPath, root } = await bootHarness('codex', { workspaceCwd: true })
  const workspace = join(root, 'workspace')
  const otherWorkspace = join(root, 'other-workspace')
  await Promise.all([mkdir(workspace), mkdir(otherWorkspace)])
  const parent = await context.agents.create({ sessionId: SessionId('parent'), meta: { cwd: workspace } })
  parent.agent.followup(userMessage('parent first turn'))
  await parent.agent.whenIdle()
  const events = eventsOf(parent.agent)
  const boundary = events.findLast(event => event.type === 'turn/end')
  if (boundary === undefined) throw new Error('Parent turn did not settle')
  parent.agent.followup(userMessage('parent later turn'))
  await parent.agent.whenIdle()
  const childId = SessionId('child')
  const child = await context.agents.create({
    sessionId: childId,
    seed: buildForkSeed(events, boundary.seq),
    inheritedEventCount: SessionLogOffset(boundary.seq + 1),
    meta: { cwd: otherWorkspace, isSeeded: true },
  })
  child.agent.followup(userMessage('child turn'))
  await child.agent.whenIdle()
  await child.dispose()
  const reopened = await context.agents.resume({ resumeSessionId: childId })
  reopened.agent.followup(userMessage('child resumed'))
  await reopened.agent.whenIdle()
  const log = await readFile(logPath, 'utf8')
  expect(log).toContain('thread/start cwd=' + workspace)
  expect(log).toContain('thread/start cwd=' + otherWorkspace)
  expect(log).not.toMatch(/thread\/(?:fork|resume)/u)
  const imports = log.split('\n').filter(line => line.startsWith('import '))
  expect(imports).toHaveLength(3)
  expect(imports[1]).toContain('parent first turn')
  expect(imports[1]).not.toContain('parent later turn')
  expect(imports[2]).toContain('child turn')
  expect(imports[2]).not.toContain('child resumed')
  await reopened.dispose()
  await parent.dispose()
})

it('uses newly logged dialogue even when a legacy Codex thread exists', async () => {
  const { context, logPath } = await bootHarness('codex')
  const parent = await context.agents.create({ sessionId: SessionId('native-history') })
  appendPluginRecord(parent.agent.session, 'plugin:codex-harness/thread/started', {
    threadId: 'legacy-codex-thread', resumable: true, turnId: 'old-turn',
  })
  parent.agent.followup(userMessage('earlier prompt'))
  await parent.agent.whenIdle()
  const seed = eventsOf(parent.agent)
  const imported = await context.agents.create({ sessionId: SessionId('imported'), seed })
  imported.agent.followup(userMessage('new prompt'))
  await imported.agent.whenIdle()
  const log = await readFile(logPath, 'utf8')
  expect(log).not.toContain('legacy-codex-thread')
  expect(log).toContain('import [{"type":"message","role":"user","content":[{"type":"input_text","text":"earlier prompt"}]}')
  await imported.dispose()
  await parent.dispose()
})

it('injects the replaced Session surface and sends the new input once', async () => {
  const { context, logPath } = await bootHarness('codex')
  const source = context.sessions.create(SessionId('source-surface'))
  source.append('turn/start', { turn: 1 })
  source.append('step/start', { turn: 1, step: 1 })
  const original = source.append('user/message', userMessage('obsolete context'), { surfaceOp: 'append' })
  source.append('user/message', userMessage('retained replacement'), {
    surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
    sourceEventSeqs: [original.seq],
  })
  source.append('step/end', { turn: 1, step: 1 })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const handle = await context.agents.create({
    sessionId: SessionId('projected-surface'),
    seed: source.snapshotEvents(),
  })
  handle.agent.followup(userMessage('current request'))
  await handle.agent.whenIdle()
  const log = await readFile(logPath, 'utf8')
  expect(log).toContain('import [{"type":"message","role":"user","content":[{"type":"input_text","text":"retained replacement"}]}')
  expect(log).toContain('input [{"type":"text","text":"current request"')
  expect(log).not.toContain('obsolete context')
  expect(log.match(/current request/gu)).toHaveLength(1)
  await handle.dispose()
})

it('answers a Codex approval via the Harness approval service and records the tool output', async () => {
  const { context, logPath } = await bootHarness('codex', { interactive: true })
  context.on('approval/request', (req) => {
    expect(req.toolName).toBe('codex_command')
    return Promise.resolve('allowed-once' as const)
  })
  const handle = await context.agents.create({ sessionId: SessionId('approval') })
  handle.agent.followup(userMessage('fixture approval'))
  await handle.agent.whenIdle()
  const events = eventsOf(handle.agent)
  expect(context.get('approval')).toBeDefined()
  expect(await readFile(logPath, 'utf8')).toContain('server response {"decision":"accept"}')
  expect(lastData(events, 'approval/decided')).toMatchObject({ outcome: 'allowed-once' })
  expect(lastData(events, 'tool/call')).toMatchObject({ name: 'codex_command' })
  expect(lastData(events, 'tool/result')).toMatchObject({ message: { isError: false } })
  const id = handle.agent.id
  await handle.dispose()
  const reopened = await context.agents.resume({ resumeSessionId: id })
  expect(lastData(eventsOf(reopened.agent), 'tool/result')).toMatchObject({ message: { isError: false } })
  reopened.agent.followup(userMessage('reuse the tool result'))
  await reopened.agent.whenIdle()
  const imports = (await readFile(logPath, 'utf8')).split('\n').filter(line => line.startsWith('import '))
  expect(imports[0]).toContain('"type":"function_call"')
  expect(imports[0]).toContain('"type":"function_call_output"')
  await reopened.dispose()
})

it('dispatches allowlisted Harness tools and returns results through the Codex protocol', async () => {
  const { context, logPath } = await bootHarness('codex', { harnessTools: ['fixture_echo'] })
  context.tools.register(defineTool({
    name: 'fixture_echo', description: 'A test tool.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'from the Harness executor',
  }))
  const handle = await context.agents.create({ sessionId: SessionId('dynamic-tool'), agentOptions: { provider: 'codex', model: 'gpt-test' } })
  handle.agent.followup(userMessage('fixture dynamic tool'))
  await handle.agent.whenIdle()
  const log = await readFile(logPath, 'utf8')
  expect(log).toContain('"namespace":"harness","name":"fixture_echo"')
  expect(log).toContain('server response {"success":true,"contentItems":[{"type":"inputText","text":"from the Harness executor"}]}')
  expect(lastData(eventsOf(handle.agent), 'tool/call')).toMatchObject({ name: 'fixture_echo' })
  const id = handle.agent.id
  await handle.dispose()
  const reopened = await context.agents.resume({ resumeSessionId: id })
  expect(lastData(eventsOf(reopened.agent), 'tool/call')).toMatchObject({ name: 'fixture_echo' })
  await reopened.dispose()
})

it('delivers steering to the active turn then settles a disconnected turn', async () => {
  const { context, logPath } = await bootHarness('codex')
  const handle = await context.agents.create({ sessionId: SessionId('steer-and-disconnect') })
  handle.agent.followup(userMessage('fixture hold'))
  handle.agent.steer(userMessage('steer now'))
  await handle.agent.whenIdle()
  expect(await readFile(logPath, 'utf8')).toContain('steer turn-1 [{"type":"text","text":"steer now"')
  expect(lastData(eventsOf(handle.agent), 'user/message')).toMatchObject({ content: [{ type: 'text', text: 'steer now' }] })
  handle.agent.followup(userMessage('fixture disconnect'))
  await handle.agent.whenIdle()
  const lastTurn = eventsOf(handle.agent).findLast(event => event.type === 'turn/end')
  expect(lastTurn?.data.reason.kind).toBe('error')
  if (lastTurn?.data.reason.kind !== 'error') throw new Error('Expected a disconnected turn error')
  expect(lastTurn.data.reason.error.message).toContain('connection closed')
  await handle.dispose()
})

it('preserves admitted image bytes and rejects images on a text-only model', async () => {
  const { context, logPath } = await bootHarness('codex')
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64',
  )
  const attachment = await context.attachments.saveImage({ data: png, mediaType: 'image/png' })
  const makeInput = () => createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Inspect the image.' }, { type: 'image', attachment }],
  })
  const handle = await context.agents.create({
    sessionId: SessionId('image'), agentOptions: { provider: 'codex', model: 'gpt-test' },
  })
  handle.agent.followup(makeInput())
  await handle.agent.whenIdle()
  const log = await readFile(logPath, 'utf8')
  expect(log).toMatch(/"type":"image","url":"data:image\/[^;]+;base64,[^"]+"/u)
  expect(lastData(eventsOf(handle.agent), 'turn/end')).toMatchObject({ reason: { kind: 'completed' } })
  handle.agent.model.select({ provider: 'codex', model: 'gpt-other' })
  handle.agent.followup(makeInput())
  await handle.agent.whenIdle()
  expect(await readFile(logPath, 'utf8')).toBe(log)
  expect(lastData(eventsOf(handle.agent), 'turn/end')).toMatchObject({ reason: { kind: 'error' } })
  await handle.dispose()
})
