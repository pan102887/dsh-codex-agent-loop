#!/usr/bin/env node
// Minimal codex app server mock: newline-delimited JSON over stdio.
// Honors MOCK_TURN_DELAY_MS (delay before the turn/start response) and
// appends a thread/resume trace to the file named by MOCK_LOG.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

// Swallow EPIPE: the harness destroys stdin/stdout on close.
process.stdout.on('error', () => {})
process.stdin.on('error', () => {})

const USER_AGENT = 'mock-codex-app-server/1.0'
const CODE_HOME = '/tmp/mock-codex-home'
const MODEL = 'gpt-test'
const PROVIDER = 'openai'

const log = (line) => {
  const path = process.env.MOCK_LOG
  if (path !== undefined) appendFileSync(path, line + '\n')
}

const thread = (id) => ({
  id,
  sessionId: 'test-session-1',
  preview: '',
  ephemeral: false,
  modelProvider: PROVIDER,
  model: MODEL,
  historyMode: 'default',
})

const send = (payload) => {
  process.stdout.write(JSON.stringify(payload) + '\n')
}

const reply = (id, result) => send({ id, result })

const replyError = (id) =>
  send({ id, error: { code: -32601, message: 'method not found' } })

const delay = () =>
  new Promise((resolve) => {
    const ms = Number(process.env.MOCK_TURN_DELAY_MS ?? '0')
    if (ms <= 0) {
      resolve()
      return
    }
    setTimeout(resolve, ms)
  })

let threadCwd = ''
let turnNumber = 0
let overflowed = false
let threadNumber = 0
let activeTurn
let completeTurn
let continueRequest

const handle = async (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.id === 'server-request') {
    log('server response ' + JSON.stringify(message.result ?? message.error))
    continueRequest?.()
    return
  }
  if (message.id === undefined) {
    // Notification. Track the initialized handshake.
    if (message.method === 'initialized') log('notification initialized')
    return
  }
  const { id, method, params } = message
  if (method === 'initialize') {
    log('request initialize')
    reply(id, {
      userAgent: USER_AGENT,
      codexHome: CODE_HOME,
      platformFamily: 'mock',
      platformOs: 'mock',
    })
    return
  }
  if (method === 'thread/start') {
    threadCwd = params?.cwd ?? ''
    const threadId = 'test-thread-' + ++threadNumber
    log('thread/start cwd=' + threadCwd + ' process.cwd=' + process.cwd() + ' id=' + threadId + ' ephemeral=' + params.ephemeral)
    if (params.dynamicTools) log('dynamicTools ' + JSON.stringify(params.dynamicTools))
    reply(id, {
      thread: thread(threadId),
      model: MODEL,
      modelProvider: PROVIDER,
      cwd: threadCwd,
      approvalPolicy: params?.approvalPolicy ?? 'never',
    })
    return
  }
  if (method === 'model/list') {
    const model = {
      model: MODEL, displayName: 'Test model', hidden: false, defaultReasoningEffort: 'low', inputModalities: ['text', 'image'],
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'high', description: 'Thorough' }],
    }
    reply(id, params?.cursor === 'second'
      ? { data: [{ ...model, model: 'gpt-other', displayName: 'Other model', inputModalities: ['text'] }], nextCursor: null }
      : { data: [model, { ...model, model: 'hidden-model', hidden: true }], nextCursor: 'second' })
    return
  }
  if (method === 'thread/resume') {
    const threadId = String(params?.threadId ?? 'test-thread-1')
    log('thread/resume threadId=' + threadId + ' cwd=' + params.cwd)
    reply(id, {
      thread: thread(threadId),
      model: MODEL,
      modelProvider: PROVIDER,
      cwd: threadCwd,
      approvalPolicy: 'never',
    })
    return
  }
  if (method === 'thread/fork') {
    log('thread/fork ' + params.threadId + ' through ' + params.lastTurnId)
    reply(id, { thread: thread(params.threadId + '-fork'), cwd: params.cwd, model: MODEL, modelProvider: PROVIDER })
    return
  }
  if (method === 'thread/inject_items') {
    log('import ' + JSON.stringify(params.items))
    log('injection threadId=' + params.threadId)
    reply(id, {})
    return
  }
  if (method === 'thread/unsubscribe') {
    log('release ' + params.threadId)
    reply(id, { status: 'unsubscribed' })
    return
  }
  if (method === 'turn/start') {
    log(`turn/start model=${params?.model} effort=${params?.effort}`)
    log('input ' + JSON.stringify(params.input))
    await delay()
    const threadId = params.threadId
    const turnId = activeTurn = 'turn-' + ++turnNumber
    const event = (method, more) => send({ method, params: { threadId, turnId, ...more } })
    completeTurn = () => {
      event('item/agentMessage/delta', { itemId: 'item-1', delta: 'hello ' })
      event('item/agentMessage/delta', { itemId: 'item-1', delta: 'from codex' })
      event('turn/completed', { turn: { id: turnId, status: 'completed', items: [] } })
    }
    reply(id, { turn: { id: turnId, status: 'inProgress', items: [], itemsView: 'notLoaded' } })
    const text = params.input[0]?.text
    if (text === 'fixture disconnect') {
      process.stdout.write('', () => process.exit(0))
      return
    }
    if (text === 'fixture token usage') {
      const first = { inputTokens: 80, cachedInputTokens: 8, outputTokens: 20, reasoningOutputTokens: 3, totalTokens: 100 }
      const second = { inputTokens: 120, cachedInputTokens: 100, cacheWriteInputTokens: 4, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 150 }
      event('thread/tokenUsage/updated', { tokenUsage: { total: first, last: first } })
      event('thread/tokenUsage/updated', { tokenUsage: { total: first, last: first } })
      event('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 250 }, last: second } })
      completeTurn()
      return
    }
    if (text === 'fixture partial then hold') {
      event('item/agentMessage/delta', { itemId: 'item-1', delta: 'partial response' })
      return
    }
    if (text === 'fixture hold') return
    if ((text === 'fixture overflow once' || text === 'fixture overflow after tool') && !overflowed) {
      overflowed = true
      if (text === 'fixture overflow after tool') {
        const item = { id: 'command-1', type: 'commandExecution', status: 'completed', command: 'pwd', exitCode: 0 }
        event('item/completed', { item })
      }
      const error = { message: 'Context window exceeded', codexErrorInfo: 'contextWindowExceeded' }
      event('turn/completed', { turn: { id: turnId, status: 'failed', items: [], error } })
      return
    }
    if (text === 'fixture approval') {
      const item = { id: 'command-1', type: 'commandExecution', status: 'inProgress', command: 'pwd', cwd: threadCwd }
      event('item/started', { item })
      send({ id: 'server-request', method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, itemId: item.id, command: item.command, cwd: threadCwd } })
      continueRequest = () => {
        event('item/completed', { item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: threadCwd } })
        completeTurn()
      }
      return
    }
    const tool = text === 'fixture ptc transport' ? 'run_code'
      : text === 'fixture dynamic tool' ? 'fixture_echo'
      : text === 'fixture expand tools' || text === 'Show that the Codex loop uses DSH workspace instructions.' ? 'fixture_expand'
        : text?.startsWith('Tools now available: fixture_expanded.') ? 'fixture_expanded' : undefined
    if (tool !== undefined) {
      send({ id: 'server-request', method: 'item/tool/call',
        params: { threadId, turnId, callId: 'harness-call-' + turnId, namespace: 'harness', tool, arguments: {} } })
      continueRequest = completeTurn
      return
    }
    event('error', { willRetry: true, error: { message: 'fixture retries' } })
    completeTurn()
    return
  }
  if (method === 'turn/steer') {
    log('steer ' + params.expectedTurnId + ' ' + JSON.stringify(params.input))
    reply(id, { turnId: activeTurn })
    completeTurn?.()
    return
  }
  if (method === 'turn/interrupt') {
    const threadId = String(params?.threadId ?? 'test-thread-1')
    reply(id, {})
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: activeTurn, status: 'interrupted', items: [] } },
    })
    return
  }
  replyError(id)
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  void handle(line)
})
process.stdin.on('end', () => {
  process.exit(0)
})
