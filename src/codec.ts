/**
 * Stdio JSON-RPC client for the Codex app-server protocol: one newline-
 * delimited JSON value per line in each direction. The client owns the wire
 * conversation — framing, request correlation, and server-request answering —
 * while the Agent driver (not this class) spawns and supervises the
 * app-server child process.
 *
 * Payload contents follow the camelCase wire types in \`types.ts\`; this
 * layer validates only the envelope (JSON syntax plus the id/method/result/
 * error discriminator fields). Deeper payload validation belongs to the
 * request and response consumers.
 *
 * Malformed lines, responses for unknown request ids, and handler rejections
 * are reported through the 'error' event. Attach an 'error' listener; with
 * none attached, Node's default EventEmitter behavior throws, failing the
 * client loudly instead of hiding a protocol violation.
 * @module @deepseek-ai/dsh-codex-harness
 */

import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import type { Readable, Writable } from 'node:stream'
import type { CodexRpcError, CodexRpcNotification, CodexRpcRequest, CodexRpcResponse } from './types.ts'

/** Per-request rejection deadline when the constructor sets none. */
const DEFAULT_TIMEOUT_MS = 30_000
/** Error code echoed when a server-request handler throws. */
const HANDLER_ERROR_CODE = -32000
/** Error code echoed when no server-request handler is registered. */
const METHOD_NOT_FOUND_CODE = -32601

/** Raised for requests that are pending when the client closes, or sent after. */
export class CodexRpcClosedError extends Error {
  constructor(message = 'codex rpc client is closed') {
    super(message)
    this.name = 'CodexRpcClosedError'
  }
}

/** Promise settlement bookkeeping for one outstanding request. */
interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

/** Correlates JSON-RPC requests and dispatches notifications over the child process pipes. */
export class CodexRpcClient extends EventEmitter {
  private nextId = 0
  private closed = false
  private disconnected = false
  private buffer = ''
  private writeQueue: Promise<void> = Promise.resolve()
  private readonly decoder = new StringDecoder('utf8')
  private readonly stdin: Writable
  private readonly stdout: Readable
  private readonly timeoutMs: number
  private readonly pending = new Map<number, PendingRequest>()
  private readonly notificationHandlers = new Map<string, Set<(params: unknown) => void | Promise<void>>>()
  private readonly serverRequestHandlers = new Set<(method: string, params: unknown) => unknown>()

  /**
   * Bind the client to the app-server child's stdio pipes. The caller (the
   * spawning driver) owns the streams until \`close()\` destroys them.
   * @param options - transport and timeout configuration.
   */
  constructor(options: {
    /** Pipe into the child process: requests and notifications are written here. */
    stdin: Writable
    /** Pipe out of the child process: responses, notifications, and requests arrive here. */
    stdout: Readable
    /** Per-request rejection deadline in milliseconds. */
    timeoutMs?: number
  }) {
    super()
    this.stdin = options.stdin
    this.stdout = options.stdout
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.stdout.on('data', this.onData)
    this.stdout.on('end', this.onEnd)
    this.stdout.on('close', this.onEnd)
  }

  /**
   * Send a request and resolve with the server's \`result\`. Rejects with
   * an \`Error\` carrying the server's \`error.message\`, with
   * \`CodexRpcClosedError\` when the client closed before an answer
   * arrived, or with a timeout error when the server stays silent past
   * \`timeoutMs\`. Concurrent requests are correlated by a monotonically
   * increasing numeric id.
   * @param method - the wire method name.
   * @param params - method parameters; omitted from the wire line when undefined.
   * @returns the server's result for this request.
   */
  request(method: string, params?: object): Promise<unknown> {
    if (this.closed || this.disconnected) return Promise.reject(new CodexRpcClosedError())
    const id = ++this.nextId
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`request '${method}' (id ${id}) timed out after ${this.timeoutMs} ms`))
        }, this.timeoutMs),
      })
      const line: CodexRpcRequest = { id, method, ...(params === undefined ? {} : { params }) }
      this.enqueue(JSON.stringify(line))
    })
  }

  /**
   * Send a one-way notification; the server sends no response. Writes queue
   * behind earlier writes and pause at the pipe's high-water mark until
   * \`drain\`, so bursty callers cannot outrun the child's read capacity.
   * @param method - the wire method name.
   * @param params - method parameters; omitted from the wire line when undefined.
   */
  notify(method: string, params?: object): void {
    const line: CodexRpcNotification = { method, ...(params === undefined ? {} : { params }) }
    this.enqueue(JSON.stringify(line))
  }

  /**
   * Register a handler for server notifications sent with \`method\`.
   * Every handler registered for a method runs on each matching
   * notification; async handlers that reject are reported on 'error'.
   * @param method - the notification method to listen for.
   * @param handler - receives the notification's \`params\`.
   * @returns a disposer that unregisters the handler.
   */
  onNotification(method: string, handler: (params: unknown) => void | Promise<void>): () => void {
    let handlers = this.notificationHandlers.get(method)
    if (handlers === undefined) this.notificationHandlers.set(method, handlers = new Set())
    handlers.add(handler)
    return () => {
      handlers.delete(handler)
      if (handlers.size === 0) this.notificationHandlers.delete(method)
    }
  }

  /**
   * Register the handler that answers server requests. The most recently
   * registered handler runs first, and the first handler that returns or
   * throws settles the answer, written back as \`{id, result}\` or
   * \`{id, error}\`.
   * @param handler - receives the request's \`method\` and \`params\`, returns the result.
   * @returns a disposer that unregisters the handler.
   */
  onServerRequest(handler: (method: string, params: unknown) => unknown): () => void {
    this.serverRequestHandlers.add(handler)
    return () => {
      this.serverRequestHandlers.delete(handler)
    }
  }

  /**
   * Close the client: reject every pending request with
   * \`CodexRpcClosedError\`, stop reading, destroy both streams, and let
   * queued writes settle against the streams' close events.
   * @returns a promise settled once the write queue has drained or been abandoned.
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const error = new CodexRpcClosedError()
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.notificationHandlers.clear()
    this.serverRequestHandlers.clear()
    this.stdout.off('data', this.onData)
    this.stdout.off('end', this.onEnd)
    this.stdout.off('close', this.onEnd)
    this.stdin.destroy()
    this.stdout.destroy()
    await this.writeQueue
  }

  /** Serialize writes through the queue: lines keep submission order and share backpressure waits. */
  private enqueue(line: string): void {
    this.writeQueue = this.writeQueue.then(() => this.writeLine(line))
  }

  /** Write one line, waiting for \`drain\` when the pipe reports backpressure. */
  private writeLine(line: string): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.closed || this.stdin.destroyed) {
        resolve()
        return
      }
      const settled = (): void => {
        this.stdin.off('drain', settled)
        this.stdin.off('error', settled)
        this.stdin.off('close', settled)
        resolve()
      }
      this.stdin.once('drain', settled)
      this.stdin.once('error', settled)
      this.stdin.once('close', settled)
      if (this.stdin.write(line + '\n')) settled()
    })
  }

  private readonly onData = (chunk: Buffer | string): void => {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      if (line.length > 0) this.handleLine(line)
    }
  }

  private readonly onEnd = (): void => {
    if (this.disconnected) return
    this.disconnected = true
    this.buffer += this.decoder.end()
    if (this.buffer.length > 0) {
      const trailing = this.buffer
      this.buffer = ''
      this.handleLine(trailing)
    }
    const error = new CodexRpcClosedError('Codex App-Server connection closed. Reopen the session to continue.')
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.emit('disconnect', error)
  }

  /** Parse one complete line and route it by envelope discriminator; bad lines report on 'error' and are skipped. */
  private handleLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      this.reportError(`malformed JSON line: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (typeof parsed !== 'object' || parsed === null) {
      this.reportError(`expected a JSON object, got ${JSON.stringify(parsed)}`)
      return
    }
    const message = parsed as CodexRpcRequest | CodexRpcNotification | CodexRpcResponse | CodexRpcError
    if ('method' in message) {
      if ('id' in message) void this.handleServerRequest(message)
      else this.handleNotification(message)
    } else if ('result' in message) {
      this.handleResponse(message)
    } else if ('error' in message) {
      this.handleError(message)
    } else {
      this.reportError(`unrecognized envelope: ${line}`)
    }
  }

  /** Settle the pending request a response answers, or report an unknown id. */
  private handleResponse(response: CodexRpcResponse): void {
    const { id, result } = response
    if (typeof id !== 'number') {
      this.reportError(`response id must be numeric, got ${JSON.stringify(id)}`)
      return
    }
    const pending = this.pending.get(id)
    if (pending === undefined) {
      this.reportError(`response for unknown request id ${id}`)
      return
    }
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.resolve(result)
  }

  /** Reject the pending request an error response answers. */
  private handleError(response: CodexRpcError): void {
    const { id, error } = response
    if (typeof id !== 'number') {
      this.reportError(`error response id must be numeric, got ${JSON.stringify(id)}`)
      return
    }
    const pending = this.pending.get(id)
    if (pending === undefined) {
      this.reportError(`error response for unknown request id ${id}`)
      return
    }
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.reject(new Error(error.message))
  }

  /** Run the server-request handlers (newest first) and answer the server. */
  private async handleServerRequest(request: CodexRpcRequest): Promise<void> {
    const { id, method, params } = request
    let outcome: { result: unknown } | { error: { code: number; message: string } }
    if (this.serverRequestHandlers.size === 0) {
      outcome = { error: { code: METHOD_NOT_FOUND_CODE, message: `no handler registered for server request '${method}'` } }
    } else {
      outcome = { error: { code: HANDLER_ERROR_CODE, message: 'no server-request handler answered' } }
      for (const handler of [...this.serverRequestHandlers].reverse()) {
        try {
          outcome = { result: (await handler(method, params)) ?? null }
          break
        } catch (error) {
          outcome = { error: { code: HANDLER_ERROR_CODE, message: error instanceof Error ? error.message : String(error) } }
          break
        }
      }
    }
    this.enqueue(JSON.stringify({ id, ...outcome }))
  }

  /** Fan a notification out to every handler registered for its method. */
  private handleNotification(notification: CodexRpcNotification): void {
    const handlers = this.notificationHandlers.get(notification.method)
    if (handlers === undefined) return
    const report = (error: unknown) => {
      this.reportError(`notification handler for '${notification.method}' failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const handler of handlers) {
      try {
        void Promise.resolve(handler(notification.params)).catch(report)
      } catch (error: unknown) {
        report(error)
      }
    }
  }

  /** Emit a protocol problem on 'error'; with no listener attached Node's default throw applies. */
  private reportError(message: string): void {
    this.emit('error', new Error(`codex rpc: ${message}`))
  }
}
