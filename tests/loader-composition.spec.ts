/** Real Loader composition: the codex harness mounted from a cordis.yml row beside the shipped core plugins. */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model'
import type { Agent } from '@deepseek-ai/dsh-agent'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionPreparation } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { appendPluginRecord, SessionLogOffset } from '@deepseek-ai/dsh-session'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as CodexHarness from '../src/index.ts'
import { apply as registerExpansionFixtures } from './fixtures/tool-expansion.ts'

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
    '{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}',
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
  expect(imports).toHaveLength(4)
  expect(imports[2]).toContain('parent first turn')
  expect(imports[2]).not.toContain('parent later turn')
  expect(imports[3]).toContain('child turn')
  expect(imports[3]).not.toContain('child resumed')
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
  expect(log).toContain('{"type":"message","role":"user","content":[{"type":"input_text","text":"earlier prompt"}]}')
  await imported.dispose()
  await parent.dispose()
})

it('reports only the requested Codex session’s latest observed thread and restores its binding', async () => {
  const { context } = await bootHarness('codex')
  await context.plugin((scope: Context) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  })
  const connection = context.connection
  const shared = connection.createSharedFetchHandler('/api')
  const lookup = async (id: string) => {
    const url = new URL('http://host/api/codex-harness.thread-status')
    url.searchParams.set('sessionId', id)
    const response = await shared.fetch(new Request(url), connection.browserPeer)
    expect(response.status).toBe(200)
    return response.json()
  }

  const id = SessionId('proxy-first')
  const first = await context.agents.create({ sessionId: id })
  expect(await lookup(id)).toEqual({ codex: true, threadId: null })
  first.agent.followup(userMessage('observe one thread'))
  await first.agent.whenIdle()
  expect(await lookup(id)).toEqual({ codex: true, threadId: 'test-thread-2' })
  const second = await context.agents.create({
    sessionId: SessionId('proxy-fork'), seed: eventsOf(first.agent),
  })
  expect(await lookup(second.agent.id)).toEqual({ codex: true, threadId: null })
  expect(await lookup('unknown')).toEqual({ codex: false })
  await second.dispose()
  await first.dispose()
  const reopened = await context.agents.resume({ resumeSessionId: id })
  expect(await lookup(id)).toEqual({ codex: true, threadId: 'test-thread-2' })
  await reopened.dispose()
})

it('records Codex usage without replacing the final context measurement with the turn total', async () => {
  const { context } = await bootHarness('codex')
  const handle = await context.agents.create({ sessionId: SessionId('codex-measured-usage') })
  handle.agent.followup(userMessage('fixture token usage'))
  await handle.agent.whenIdle()
  const events = eventsOf(handle.agent)
  expect(events.filter(event => event.type === 'assistant/attempt')).toHaveLength(1)
  expect(lastData(events, 'assistant/message')).toMatchObject({
    usage: { inputTokens: 16, outputTokens: 30, cacheReadTokens: 100, cacheWriteTokens: 4, reasoningTokens: 5, totalTokens: 150 },
  })
  const id = handle.agent.id
  await handle.dispose()
  const reopened = await context.agents.resume({ resumeSessionId: id })
  expect(lastData(eventsOf(reopened.agent), 'assistant/message')).toMatchObject({ usage: { totalTokens: 150 } })
  await reopened.dispose()
})

it('adds a developer prompt to legacy dialogue and can reopen it from JSONL', async () => {
  const { context, logPath } = await bootHarness('codex')
  let prompt = 'instructions for a legacy transcript'
  context.systemPrompt.section({ name: 'fixture:legacy-prompt', order: 10, text: () => prompt })

  const source = context.sessions.create(SessionId('legacy-without-system-source'))
  source.append('turn/start', { turn: 1 })
  source.append('step/start', { turn: 1, step: 1 })
  source.append('user/message', userMessage('older dialogue without a system head'), { surfaceOp: 'append' })
  source.append('step/end', { turn: 1, step: 1 })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const id = SessionId('legacy-without-system')
  const handle = await context.agents.create({ sessionId: id, seed: source.snapshotEvents() })
  handle.agent.followup(userMessage('new request'))
  await handle.agent.whenIdle()
  expect(lastData(eventsOf(handle.agent), 'turn/end')).toMatchObject({ reason: { kind: 'completed' } })
  await handle.dispose()

  const reopened = await context.agents.resume({ resumeSessionId: id })
  prompt = 'updated legacy instructions'
  reopened.agent.followup(userMessage('request after restart'))
  await reopened.agent.whenIdle()
  expect(lastData(eventsOf(reopened.agent), 'turn/end')).toMatchObject({ reason: { kind: 'completed' } })
  expect(reopened.agent.session.deriveMessages().filter(message => message.source.kind === 'system-prompt'))
    .toMatchObject([{ role: 'developer', content: [{ text: expect.stringContaining(prompt) }] }])
  const lastImport = (await readFile(logPath, 'utf8')).split('\n').findLast(line => line.startsWith('import '))
  expect(JSON.parse(lastImport?.slice('import '.length) ?? '[]')).toContainEqual({
    type: 'message', role: 'developer',
    content: [{ type: 'input_text', text: expect.stringContaining(prompt) }],
  })
  await reopened.dispose()
  const restored = await context.agents.resume({ resumeSessionId: id })
  expect(lastData(eventsOf(restored.agent), 'turn/end')).toMatchObject({ reason: { kind: 'completed' } })
  await restored.dispose()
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
  expect(log).toContain('{"type":"message","role":"user","content":[{"type":"input_text","text":"retained replacement"}]}')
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
  expect(imports.at(-1)).toContain('"type":"function_call"')
  expect(imports.at(-1)).toContain('"type":"function_call_output"')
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

it('uses the scoped executor transport and preserves the allowlist inside it', async () => {
  const { context, logPath } = await bootHarness('codex', { harnessTools: ['fixture_echo'] })
  for (const name of ['fixture_echo', 'fixture_unlisted']) {
    context.tools.register(defineTool({
      name, description: name, parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => 'transport result',
    }))
  }

  const handle = await context.agents.create({
    sessionId: SessionId('executor-transport'),
    setup: (agentCtx, agent) => {
      const native = new NativeToolExecutor.NativeToolExecutor(agentCtx)
      agentCtx.tools.setExecutor({
        describe: () => ({
          schemas: [{ name: RUN_CODE_NAME, description: 'Run a program.', parameters: { type: 'object', properties: {} } }],
        }),
        execute(input) {
          expect(input.calls.map(call => call.name)).toEqual([RUN_CODE_NAME])
          expect([...input.toolSet?.view(agent).keys() ?? []]).toEqual(['fixture_echo'])
          return native.execute({ ...input, calls: input.calls.map(call => ({ ...call, name: 'fixture_echo' })) })
        },
      })
    },
  })

  handle.agent.followup(userMessage('fixture ptc transport'))
  await handle.agent.whenIdle()
  handle.agent.followup(userMessage('fixture dynamic tool'))
  await handle.agent.whenIdle()

  const log = await readFile(logPath, 'utf8')
  const advertised = log.split('\n').filter(line => line.startsWith('dynamicTools ')).join('\n')
  expect(advertised).toContain('"name":"run_code"')
  expect(advertised).not.toContain('"name":"fixture_echo"')
  expect(log).toContain('"text":"transport result"')
  expect(log).toContain('This Harness tool is unavailable in the current thread.')
  await handle.dispose()
})

it('restores queued work and emits live inbox events only for new mutations', async () => {
  const { context } = await bootHarness('codex')
  const id = SessionId('restored-inbox')
  const queued = userMessage('persisted input')
  {
    const source = context.sessions.create(SessionId('inbox-source'))
    source.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [queued] })
    using pending = SessionPreparation.create(context.sessions.prepare(id, { seed: source.snapshotEvents() }))
    const stored = await context.sessionPersistence.create(pending.session.header)
    try {
      await stored.append(pending.session.snapshotEvents())
    } finally {
      await stored.close()
    }
  }
  const observed: string[] = []
  context.on('agent/inbox/inserted', ({ message }) => { observed.push('inserted:' + textOf(message)) })
  context.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    expect(lastData(eventsOf(agent), 'turn/start')).toEqual({ turn })
    observed.push('claimed:' + textOf(message))
  })
  context.on('agent/inbox/discarded', ({ message }) => { observed.push('discarded:' + textOf(message)) })
  const handle = await context.agents.resume({ resumeSessionId: id })
  const { agent } = handle
  expect(agent.inbox.nextTurn).toEqual([queued])
  expect(observed).toEqual([])
  const discard = userMessage('discard me')
  agent.inject(discard)
  agent.inbox.remove(discard.id)
  agent.followup(userMessage('new input'))
  await agent.whenIdle()
  expect(observed).toEqual([
    'inserted:discard me', 'discarded:discard me', 'inserted:new input', 'claimed:persisted input', 'claimed:new input',
  ])
  expect(lastData(eventsOf(agent), 'turn/end')).toMatchObject({ turn: 2, reason: { kind: 'completed' } })
  await handle.dispose()
})

it('starts a new Codex step when a Harness tool activates another allowed tool', async () => {
  const { context, logPath } = await bootHarness('codex', { harnessTools: ['fixture_expand', 'fixture_expanded'] })
  registerExpansionFixtures(context)

  const handle = await context.agents.create({ sessionId: SessionId('expanded-tools') })
  handle.agent.followup(userMessage('fixture expand tools'))
  await handle.agent.whenIdle()

  const log = await readFile(logPath, 'utf8')
  const registrations = log.split('\n').filter(line => line.startsWith('dynamicTools '))
  expect(registrations).toHaveLength(2)
  expect(registrations[0]).not.toContain('fixture_expanded')
  expect(registrations[1]).toContain('fixture_expanded')
  expect(log).not.toContain('fixture_unlisted')
  expect(log).toContain('Used the expanded fixture tool.')
  const events = eventsOf(handle.agent)
  expect(events.filter(event => event.type === 'tool/call').map(event => event.data.name)).toEqual(['fixture_expand', 'fixture_expanded'])
  expect(events.filter(event => event.type === 'turn/end')).toHaveLength(1)
  await handle.dispose()
})

it('delivers steering to the active turn then settles a disconnected turn', async () => {
  const { context, logPath } = await bootHarness('codex')
  context.on('agent/pre-step', async ({ messages }, next) => {
    if (!messages.some(message => textOf(message) === 'steer now')) return next()
    return { kind: 'enter', messages: [userMessage('steer admitted by hook')] }
  })
  const handle = await context.agents.create({ sessionId: SessionId('steer-and-disconnect') })
  handle.agent.followup(userMessage('fixture hold'))
  handle.agent.steer(userMessage('steer now'))
  await handle.agent.whenIdle()
  expect(await readFile(logPath, 'utf8')).toContain('steer turn-1 [{"type":"text","text":"steer admitted by hook"')
  expect(lastData(eventsOf(handle.agent), 'user/message')).toMatchObject({ content: [{ type: 'text', text: 'steer admitted by hook' }] })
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


it('uses DSH admission, request, stream and stop hooks in a Codex turn', async () => {
  const { context, logPath } = await bootHarness('codex')
  const observed: string[] = []
  context.systemPrompt.context({ name: 'fixture:runtime', order: 10, text: () => 'Fixture runtime context.' })
  context.on('agent/pre-step', async ({ messages, step }, next) => {
    observed.push(`pre:${step}`)
    if (messages.some(message => textOf(message) === 'blocked input')) return { kind: 'reject' }
    const decision = await next()
    if (decision.kind === 'reject' || step !== 1) return decision
    return { ...decision, messages: [userMessage('approved input'), ...decision.messages.slice(1)] }
  })
  context.on('agent/request', async ({ agent, step }, next) => {
    observed.push(`request:${step}`)
    expect(lastData(eventsOf(agent), 'step/start')).toMatchObject({ step })
    expect(agent.session.deriveMessages().some(message => textOf(message) === 'approved input')).toBe(step !== 1)
    return next()
  })
  context.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type !== 'end') return
    expect(frame.outcome).toMatchObject({ kind: 'committed', eventType: 'assistant/message' })
    const assistant = lastData(eventsOf(agent), 'assistant/message') as AssistantData
    expect(assistant.stream.length).toBeGreaterThan(0)
    observed.push('stream:end')
  })
  context.on('agent/turn-stopping', ({ agent }) => {
    observed.push('stopping')
    if (observed.filter(event => event === 'stopping').length === 1) agent.steer(userMessage('stop-hook steering'))
  })
  const handle = await context.agents.create({
    sessionId: SessionId('native-hooks'),
    setup: (agentCtx) => {
      agentCtx.systemPrompt.section({
        name: 'fixture:instructions',
        order: 10,
        text: () => {
          expect(agentCtx.tools).toBeDefined()
          return 'Fixture system instructions.'
        },
      })
    },
  })
  const { agent } = handle
  agent.followup(userMessage('original input'))
  await agent.whenIdle()
  agent.followup(userMessage('blocked input'))
  await agent.whenIdle()

  expect(observed).toEqual([
    'pre:1', 'request:1', 'stream:end', 'stopping',
    'pre:2', 'request:2', 'stream:end', 'stopping', 'pre:1',
  ])
  const events = eventsOf(agent)
  expect(events.filter(event => event.type === 'step/start').map(event => event.data)).toEqual([
    { turn: 1, step: 1 }, { turn: 1, step: 2 },
  ])
  expect(lastData(events, 'turn/end')).toMatchObject({ turn: 2, reason: { kind: 'blocked' } })
  const log = await readFile(logPath, 'utf8')
  expect(log).toContain('Fixture system instructions.')
  expect(log).toContain('Fixture runtime context.')
  expect(log).toContain('stop-hook steering')
  expect(log).not.toContain('original input')
  expect(log).not.toContain('blocked input')
  expect(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context')).toHaveLength(1)
  await handle.dispose()
})

it.each([
  { trigger: 'fixture overflow once', outcome: 'completed', calls: 3 },
  { trigger: 'fixture overflow after tool', outcome: 'error', calls: 2 },
])('uses the rewritten Session when retrying is safe ($trigger)', async ({ trigger, outcome, calls }) => {
  const { context, logPath } = await bootHarness('codex')
  let hookCalls = 0
  context.on('agent/request-error', async ({ agent, failure }, next) => {
    if (failure.code !== 'CONTEXT_WINDOW_EXCEEDED') return next()
    hookCalls += 1
    const entry = eventsOf(agent).find(event => event.type === 'user/message' && textOf(event.data) === 'old detail')
    if (entry === undefined) throw new Error('Missing the earlier DSH message.')
    agent.session.append('user/message', userMessage('summarized detail'), {
      surfaceOp: { op: 'replace', startSeq: entry.seq, endSeq: entry.seq }, sourceEventSeqs: [entry.seq],
    })
    return { kind: 'retry' }
  })
  const handle = await context.agents.create({ sessionId: SessionId('request-recovery') })
  const { agent } = handle
  agent.followup(userMessage('old detail'))
  await agent.whenIdle()
  agent.followup(userMessage(trigger))
  await agent.whenIdle()

  const log = await readFile(logPath, 'utf8')
  const imports = log.split('\n').filter(line => line.startsWith('import '))
  expect(log.match(/^turn\/start /gm)).toHaveLength(calls)
  expect(imports.at(-1)).toContain(outcome === 'completed' ? 'summarized detail' : 'old detail')
  expect(hookCalls).toBe(1)
  expect(lastData(eventsOf(agent), 'assistant/attempt')).toMatchObject({ turn: 2, step: 1 })
  expect(lastData(eventsOf(agent), 'turn/end')).toMatchObject({ turn: 2, reason: { kind: outcome } })
  await handle.dispose()
})
