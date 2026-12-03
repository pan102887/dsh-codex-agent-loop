#!/usr/bin/env node
// Minimal codex app server mock: newline-delimited JSON-RPC over stdio.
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

const now = () => Math.floor(Date.now() / 1000)

const thread = (id, cwd) => ({
  id,
  session_id: 'test-session-1',
  preview: '',
  ephemeral: false,
  model_provider: PROVIDER,
  model: MODEL,
  cwd,
  created_at: now(),
  updated_at: now(),
  status: 'ready',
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
      user_agent: USER_AGENT,
      codex_home: CODE_HOME,
      platform_family: 'mock',
      platform_os: 'mock',
    })
    return
  }
  if (method === 'thread/start') {
    threadCwd = params?.cwd ?? ''
    reply(id, {
      thread: thread('test-thread-1', threadCwd),
      model: MODEL,
      model_provider: PROVIDER,
      cwd: threadCwd,
      approval_policy: params?.approval_policy ?? 'onFailure',
    })
    return
  }
  if (method === 'thread/resume') {
    const threadId = String(params?.thread_id ?? 'test-thread-1')
    log(`thread/resume thread_id=${threadId}`)
    reply(id, {
      thread: thread(threadId, threadCwd),
      model: MODEL,
      model_provider: PROVIDER,
      cwd: threadCwd,
      approval_policy: 'onFailure',
    })
    return
  }
  if (method === 'turn/start') {
    await delay()
    reply(id, { turn: { id: 'turn-1', status: 'inProgress', items: [] } })
    const threadId = String(params?.thread_id ?? 'test-thread-1')
    send({ method: 'item/agentMessage/delta', params: { thread_id: threadId, turn_id: 'turn-1', delta: 'hello ' } })
    send({ method: 'item/agentMessage/delta', params: { thread_id: threadId, turn_id: 'turn-1', delta: 'from codex' } })
    send({
      method: 'turn/completed',
      params: { thread_id: threadId, turn: { id: 'turn-1', status: 'completed', items: [] } },
    })
    return
  }
  if (method === 'turn/interrupt') {
    const threadId = String(params?.thread_id ?? 'test-thread-1')
    reply(id, {})
    send({
      method: 'turn/completed',
      params: { thread_id: threadId, turn: { id: 'turn-1', status: 'interrupted', items: [] } },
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
