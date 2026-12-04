import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { CodexRpcClient } from './codec.ts'
import type { InitializeParams, ThreadInfo, ThreadStartResponse, Turn, TurnStartResponse } from './types.ts'

/** Fired when the codex app server cannot be spawned or initialized. */
export class CodexHarnessStartError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'CodexHarnessStartError'
  }
}

/** Fired when an operation is attempted on a harness that already closed. */
export class CodexHarnessClosedError extends Error {
  constructor(message = 'codex harness is closed') {
    super(message)
    this.name = 'CodexHarnessClosedError'
  }
}

/**
 * Resolve the codex app server executable to spawn.
 * An explicit override is used verbatim; otherwise the bundled binary is
 * preferred: the platform-qualified name inside `binDir`, then the inflated
 * copy inside `cacheDir`, then the plain name inside `binDir`, and the
 * `codex-app-server` command on PATH is the final fallback.
 * @param override - configured executable path or name, or undefined for auto-resolution.
 * @param binDir - directory holding the bundled app-server binaries.
 * @param cacheDir - directory holding inflated bundled binaries.
 * @returns The executable path or command name passed to spawn.
 */
export function resolveCodexAppServerPath(override: string | undefined, binDir: string, cacheDir: string): string {
  if (override !== undefined && override !== '') return override
  const platformName = 'codex-app-server-' + process.platform + '-' + process.arch
  const bundledName = join(binDir, platformName)
  if (existsSync(bundledName)) return bundledName
  const inflatedName = join(cacheDir, platformName)
  if (existsSync(inflatedName)) return inflatedName
  const plainName = join(binDir, 'codex-app-server')
  if (existsSync(plainName)) return plainName
  return 'codex-app-server'
}

/**
 * Inflate the gzip-compressed bundled app-server binary into `cacheDir`.
 * The inflation runs once: an existing destination is returned untouched.
 * @param binDir - directory holding the `.gz` packaged binary.
 * @param cacheDir - directory receiving the inflated executable.
 * @returns The inflated executable path, or undefined when no compressed
 * binary is packaged for this platform.
 * @throws CodexHarnessStartError when the archive is unreadable or the
 * destination cannot be written.
 */
export function inflateBundledBinary(binDir: string, cacheDir: string): string | undefined {
  const platformName = 'codex-app-server-' + process.platform + '-' + process.arch
  return inflateArchive(platformName + '.gz', platformName, binDir, cacheDir)
}

/**
 * Inflate the gzip-compressed bundled code-mode host into `cacheDir`.
 * The app server spawns this helper as a sibling of its own executable, so
 * the inflated copy keeps the fixed name `codex-code-mode-host`.
 * @param binDir - directory holding the `.gz` packaged binary.
 * @param cacheDir - directory receiving the inflated executable.
 * @returns The inflated executable path, or undefined when no compressed
 * binary is packaged for this platform.
 * @throws CodexHarnessStartError when the archive is unreadable or the
 * destination cannot be written.
 */
export function inflateBundledCodeModeHost(binDir: string, cacheDir: string): string | undefined {
  return inflateArchive(
    'codex-code-mode-host-' + process.platform + '-' + process.arch + '.gz',
    'codex-code-mode-host',
    binDir,
    cacheDir,
  )
}

function inflateArchive(archiveName: string, destinationName: string, binDir: string, cacheDir: string): string | undefined {
  const source = join(binDir, archiveName)
  if (!existsSync(source)) return undefined
  const destination = join(cacheDir, destinationName)
  if (existsSync(destination)) return destination
  const staging = `${destination}.tmp-${process.pid}`
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(staging, gunzipSync(readFileSync(source)), { mode: 0o755 })
    renameSync(staging, destination)
    return destination
  } catch (error: unknown) {
    try {
      rmSync(staging, { force: true })
    } catch (_cleanupError: unknown) {
      // keep the original failure; a leftover staging file is inert to resolution
    }
    throw new CodexHarnessStartError(
      `failed to inflate the bundled ${destinationName}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}
/** Child process shape for stdio ['pipe', 'pipe', 'inherit']: no stderr stream. */
type CodexChild = ChildProcessByStdio<Writable, Readable, null>

/** Runtime configuration for one codex app server child process. */
export interface CodexHarnessRuntimeConfig {
  /** Path or command name of the codex app server executable. */
  codexAppServer: string
  /** Optional CODEX_HOME value exported to the child environment. */
  codexHome?: string
  /** Working directory of the spawned process. */
  cwd: string
  /** Model to request for new threads. */
  model?: string
  /** Approval policy forwarded verbatim to thread/start; wire values follow the app-server enum. */
  approvalPolicy: 'never' | 'on-request' | 'untrusted'
  /** Extra argv entries passed after the executable path. */
  args?: string[]
}

/** Optional overrides for a new codex thread. */
export interface StartThreadOptions {
  /** Thread working directory; defaults to the spawn cwd. */
  cwd?: string
  /** Base instructions for the new thread. */
  baseInstructions?: string
}

/**
 * Owns one codex app server child process and its JSON-RPC line protocol.
 * @remarks The instance is single-threaded by design: start, thread, and turn
 * operations are ordered on the one stdio pair. `close()` is idempotent.
 */
export class CodexHarnessRuntime {
  private _client: CodexRpcClient | undefined
  private _child: CodexChild | undefined
  private _thread: ThreadInfo | undefined
  private started = false
  private closed = false

  constructor(private readonly config: CodexHarnessRuntimeConfig) {}

  /** The RPC client; available after `start()`. */
  get client(): CodexRpcClient {
    const client = this._client
    if (client === undefined) throw new CodexHarnessStartError('codex harness has not started; call start() first')
    return client
  }

  /** The spawned child; available after `start()`. */
  get child(): CodexChild {
    const child = this._child
    if (child === undefined) throw new CodexHarnessStartError('codex harness has not started; call start() first')
    return child
  }

  /** The active thread after startThread/resumeThread, if any. */
  get currentThread(): ThreadInfo | undefined {
    return this._thread
  }

  /**
   * Spawn the app server, run the initialize handshake, and install the
   * server-request fallback.
   * @returns A promise that resolves once the handshake completed.
   */
  async start(): Promise<void> {
    if (this.started) return
    if (this.closed) throw new CodexHarnessClosedError()
    this.started = true
    const child = spawn(this.config.codexAppServer, this.config.args ?? [], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, ...(this.config.codexHome ? { CODEX_HOME: this.config.codexHome } : {}) },
      cwd: this.config.cwd,
    })
    this._child = child
    const client = new CodexRpcClient({ stdin: child.stdin, stdout: child.stdout })
    this._client = client
    // A malformed line must not crash the host process.
    client.on('error', (error: Error) => {
      console.error(`codex app server protocol error: ${error.message}`)
    })
    const onSpawnError = (error: Error): void => {
      rejectStartup(new CodexHarnessStartError(`failed to spawn codex app server: ${error.message}`, { cause: error }))
    }
    const onSpawnExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      rejectStartup(new CodexHarnessStartError(`codex app server exited during startup (code ${String(code)}, signal ${String(signal)})`))
    }
    let rejectStartup: (error: CodexHarnessStartError) => void = () => {}
    const spawnFailure = new Promise<never>((_, reject) => {
      rejectStartup = reject
      child.once('error', onSpawnError)
      child.once('exit', onSpawnExit)
    })
    try {
      const initialize: InitializeParams = {
        clientInfo: { name: 'dsh-codex-harness', version: '0.2.2-rc.1' },
        capabilities: { experimentalApi: false },
      }
      await Promise.race([client.request('initialize', initialize), spawnFailure])
      client.notify('initialized')
      this.installServerRequestFallback(client)
    } catch (error: unknown) {
      this.closed = true
      await client.close().catch(() => {})
      if (error instanceof CodexHarnessStartError) throw error
      throw new CodexHarnessStartError(
        `codex app server initialize failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    } finally {
      child.off('error', onSpawnError)
      child.off('exit', onSpawnExit)
    }
  }

  /**
   * Start a new thread on the app server.
   * @param options Optional cwd and base instructions.
   * @returns The thread info reported by the server.
   */
  async startThread(options: StartThreadOptions = {}): Promise<ThreadInfo> {
    this.assertOpen()
    const params: Record<string, unknown> = {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : { cwd: this.config.cwd }),
      ...(this.config.model ? { model: this.config.model } : {}),
      ephemeral: false,
      approvalPolicy: this.config.approvalPolicy,
      ...(options.baseInstructions !== undefined ? { baseInstructions: options.baseInstructions } : {}),
    }
    const response = (await this.client.request('thread/start', params)) as ThreadStartResponse
    this._thread = response.thread
    return response.thread
  }

  /**
   * Reopen an existing thread.
   * @param threadId The server-side thread id to resume.
   * @returns The thread info reported by the server.
   */
  async resumeThread(threadId: string): Promise<ThreadInfo> {
    this.assertOpen()
    const response = (await this.client.request('thread/resume', { threadId })) as ThreadStartResponse
    this._thread = response.thread
    return response.thread
  }

  /**
   * Start a turn on the active thread.
   * @param input Plain text to send as one user input block.
   * @returns The turn record reported by the server.
   */
  async startTurn(input: string): Promise<Turn> {
    this.assertOpen()
    const thread = this.requireThread()
    const response = (await this.client.request('turn/start', {
      threadId: thread.id,
      input: [{ type: 'text', text: input }],
    })) as TurnStartResponse
    return response.turn
  }

  /**
   * Interrupt an active turn on the current thread.
   * @param turnId The server-side turn id to interrupt.
   * @returns A promise that resolves once the server acknowledged the request.
   */
  async interrupt(turnId: string): Promise<void> {
    this.assertOpen()
    const thread = this.requireThread()
    await this.client.request('turn/interrupt', { threadId: thread.id, turnId })
  }

  /**
   * Close the RPC channel and terminate the child: SIGTERM first, SIGKILL
   * after a 3 s grace period, then await the exit event.
   * @returns A promise that resolves once the child is reaped.
   */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this._client !== undefined) {
      await this._client.close().catch(() => {})
    }
    await this.terminateChild()
  }

  private assertOpen(): void {
    if (this.closed) throw new CodexHarnessClosedError()
    if (!this.started) throw new CodexHarnessStartError('codex harness has not started; call start() first')
  }

  private requireThread(): ThreadInfo {
    const thread = this._thread
    if (thread === undefined) {
      throw new CodexHarnessStartError('no active thread; call startThread() or resumeThread() first')
    }
    return thread
  }

  private installServerRequestFallback(client: CodexRpcClient): void {
    client.onServerRequest((method: string) => {
      // A 'never' policy means the human opted out of approvals; anything
      // that still arrives is approved. Approval-requesting policies fail
      // closed: v1 has no presentation wiring to ask the human.
      if (method.includes('approval')) {
        return { decision: this.config.approvalPolicy === 'never' ? 'approve' : 'deny' }
      }
      // No handler can produce a meaningful result for other server
      // requests; deny-shape is the safest honest fallback.
      return { decision: 'deny' }
    })
  }

  private terminateChild(): Promise<void> {
    const child = this._child
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
      }, 3000)
      timer.unref()
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      child.once('exit', done)
      child.once('error', done)
      try {
        child.kill('SIGTERM')
      } catch {
        // The child is already gone; exit/error resolves the wait.
      }
    })
  }
}
