import { PassThrough } from 'node:stream'
import { describe, expect, it, onTestFinished } from 'vitest'
import { CodexRpcClient, CodexRpcClosedError } from '../src/codec.ts'

/** One event-loop turn: lets synchronously emitted stream events settle before asserting. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function makeClient(timeoutMs = 200): { client: CodexRpcClient; stdin: PassThrough; stdout: PassThrough } {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const client = new CodexRpcClient({ stdin, stdout, timeoutMs })
  onTestFinished(() => {
    void client.close()
  })
  return { client, stdin, stdout }
}

/** Collect every complete line the client writes to the child's stdin. */
function readWrittenLines(stdin: PassThrough): string[] {
  const lines: string[] = []
  stdin.on('data', (chunk: Buffer) => {
    lines.push(...chunk.toString().split('\n').filter((line) => line.length > 0))
  })
  return lines
}

describe('CodexRpcClient', () => {
  it("correlates concurrent responses in the server's answer order", async () => {
    const { client, stdout } = makeClient()
    const first = client.request('turn/start', { thread_id: 'thread-1' })
    const second = client.request('turn/start', { thread_id: 'thread-2' })
    stdout.write(JSON.stringify({ id: 2, result: { turn: 'turn-2' } }) + '\n')
    await expect(second).resolves.toEqual({ turn: 'turn-2' })
    stdout.write(JSON.stringify({ id: 1, result: 'turn-1' }) + '\n')
    await expect(first).resolves.toBe('turn-1')
  })

  it('dispatches notifications to handlers until their disposers run', async () => {
    const { client, stdout } = makeClient()
    const seen: unknown[] = []
    const dispose = client.onNotification('turn/completed', (params) => {
      seen.push(params)
    })
    stdout.write(JSON.stringify({ method: 'turn/completed', params: { thread_id: 't1' } }) + '\n')
    await settle()
    expect(seen).toEqual([{ thread_id: 't1' }])
    dispose()
    stdout.write(JSON.stringify({ method: 'turn/completed', params: { thread_id: 't2' } }) + '\n')
    await settle()
    expect(seen).toHaveLength(1)
  })

  it('auto-answers server requests with the handler result', async () => {
    const { client, stdin, stdout } = makeClient()
    const lines = readWrittenLines(stdin)
    const dispose = client.onServerRequest(async () => ({ decision: 'approve' }))
    stdout.write(JSON.stringify({ id: 7, method: 'item/commandExecution/requestApproval', params: { call_id: 'c1' } }) + '\n')
    await settle()
    expect(JSON.parse(lines[0] ?? 'null')).toEqual({ id: 7, result: { decision: 'approve' } })
    dispose()
  })

  it('answers server requests with an error when the handler throws', async () => {
    const { client, stdin, stdout } = makeClient()
    const lines = readWrittenLines(stdin)
    const dispose = client.onServerRequest(() => {
      throw new Error('denied by policy')
    })
    stdout.write(JSON.stringify({ id: 3, method: 'item/fileChange/requestApproval', params: {} }) + '\n')
    await settle()
    expect(JSON.parse(lines[0] ?? 'null')).toEqual({ id: 3, error: { code: -32000, message: 'denied by policy' } })
    dispose()
  })

  it('rejects the request when the server returns an error', async () => {
    const { client, stdout } = makeClient()
    const pending = client.request('turn/interrupt', {})
    stdout.write(JSON.stringify({ id: 1, error: { code: 42, message: 'turn not running' } }) + '\n')
    await expect(pending).rejects.toThrow('turn not running')
  })

  it('rejects a request the server never answers', async () => {
    const { client } = makeClient(30)
    await expect(client.request('turn/start', {})).rejects.toThrow(/timed out/)
  })

  it('rejects pending requests when the client closes', async () => {
    const { client } = makeClient(60_000)
    const pending = client.request('turn/start', {})
    await client.close()
    await expect(pending).rejects.toBeInstanceOf(CodexRpcClosedError)
  })

  it('skips malformed JSON lines and keeps serving', async () => {
    const { client, stdout } = makeClient()
    const errors: Error[] = []
    client.on('error', (error: Error) => {
      errors.push(error)
    })
    stdout.write('this is not json\n')
    stdout.write('\n')
    await settle()
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('malformed JSON line')
    const pending = client.request('thread/start', {})
    stdout.write(JSON.stringify({ id: 1, result: { thread: 't' } }) + '\n')
    await expect(pending).resolves.toEqual({ thread: 't' })
  })

  it('reports responses for unknown request ids on the error channel', async () => {
    const { client, stdout } = makeClient()
    const errors: Error[] = []
    client.on('error', (error: Error) => {
      errors.push(error)
    })
    stdout.write(JSON.stringify({ id: 999, result: 'stale' }) + '\n')
    await settle()
    expect(errors[0]?.message).toContain('unknown request id 999')
  })
})
