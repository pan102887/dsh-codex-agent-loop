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

const handle = async (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.id === undefined) {
    // Notification. Track the initialized handshake.
    if (message.method === 'initialized') log('notification initialized')
    return
  }
  const { id, method, params } = message
  if (method === 'initialize') {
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
    reply(id, {
      thread: thread('test-thread-1'),
      model: MODEL,
      modelProvider: PROVIDER,
      cwd: threadCwd,
      approvalPolicy: params?.approvalPolicy ?? 'never',
    })
    return
  }
  if (method === 'thread/resume') {
    const threadId = String(params?.threadId ?? 'test-thread-1')
    log('thread/resume threadId=' + threadId)
    reply(id, {
      thread: thread(threadId),
      model: MODEL,
      modelProvider: PROVIDER,
      cwd: threadCwd,
      approvalPolicy: 'never',
    })
    return
  }
  if (method === 'turn/start') {
    await delay()
    reply(id, { turn: { id: 'turn-1', status: 'inProgress', items: [], itemsView: 'notLoaded' } })
    const threadId = String(params?.threadId ?? 'test-thread-1')
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn-1', itemId: 'item-1', delta: 'hello ' } })
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn-1', itemId: 'item-1', delta: 'from codex' } })
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-1', status: 'completed', items: [] } },
    })
    return
  }
  if (method === 'turn/interrupt') {
    const threadId = String(params?.threadId ?? 'test-thread-1')
    reply(id, {})
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: 'turn-1', status: 'interrupted', items: [] } },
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
