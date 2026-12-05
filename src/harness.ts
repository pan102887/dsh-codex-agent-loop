import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { CodexRpcClient } from './codec.ts'
import type { CodexHistoryItem } from './projection.ts'
import type { CodexInput, InitializeParams, ThreadInfo, ThreadStartResponse, Turn, TurnStartResponse } from './types.ts'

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
  /** Whether this connection uses the dynamic-tools protocol. */
  dynamicTools?: boolean
}

/** A Harness tool definition sent using the Codex dynamic-tools protocol. */
export interface HarnessToolSpec {
  namespace: 'harness'
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Optional overrides for a new codex thread. */
export interface StartThreadOptions {
  /** Thread working directory; defaults to the spawn cwd. */
  cwd?: string
  /** Base instructions for the new thread. */
  baseInstructions?: string
  /** Model for this thread. Defaults to the runtime model, then the server default. */
  model?: string
  /** Explicit Harness tools exposed to the model for this thread. */
  dynamicTools?: readonly HarnessToolSpec[]
  /** Keep this thread in memory for one turn. Defaults to a persisted thread. */
  ephemeral?: boolean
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
  private closing: Promise<void> | undefined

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

  /** Whether the child is available for a new session. */
  get running(): boolean {
    const child = this._child
    return !this.closed && child?.pid !== undefined && child.exitCode === null && child.signalCode === null && !child.stdout.readableEnded
  }

  /** Approval policy applied to this runtime's threads. */
  get approvalPolicy(): CodexHarnessRuntimeConfig['approvalPolicy'] {
    return this.config.approvalPolicy
  }

  /**
   * Spawn the app server, run the initialize handshake, and install the
   * server-request fallback.
   * @returns A promise that resolves once the handshake completed.
   */
  async start(): Promise<void> {
    if (this.closed) throw new CodexHarnessClosedError()
    if (this.started) {
      if (!this.running) throw new CodexHarnessStartError('codex app server has exited')
      return
    }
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
        capabilities: { experimentalApi: this.config.dynamicTools ?? false },
      }
      await Promise.race([client.request('initialize', initialize), spawnFailure])
      client.notify('initialized')
    } catch (error: unknown) {
      await this.close()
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
    const model = options.model ?? this.config.model
    const params: Record<string, unknown> = {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : { cwd: this.config.cwd }),
      ...(model ? { model } : {}),
      ephemeral: options.ephemeral ?? false,
      approvalPolicy: this.config.approvalPolicy,
      ...(options.baseInstructions !== undefined ? { baseInstructions: options.baseInstructions } : {}),
      ...(options.dynamicTools?.length ? { dynamicTools: options.dynamicTools } : {}),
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
    const response = (await this.client.request('thread/resume', {
      threadId, cwd: this.config.cwd, approvalPolicy: this.config.approvalPolicy, excludeTurns: true,
    })) as ThreadStartResponse
    this._thread = response.thread
    return response.thread
  }

  /** Create an independent thread at an exact completed turn.
   * @param threadId - the parent Codex thread.
   * @param lastTurnId - the inclusive boundary in the parent.
   * @returns the persisted child thread.
   */
  async forkThread(threadId: string, lastTurnId: string): Promise<ThreadInfo> {
    this.assertOpen()
    const response = (await this.client.request('thread/fork', {
      threadId, lastTurnId, cwd: this.config.cwd, approvalPolicy: this.config.approvalPolicy, excludeTurns: true,
    })) as ThreadStartResponse
    if (response.thread.id === threadId) throw new CodexHarnessStartError('Codex did not return an independent fork')
    this._thread = response.thread
    return response.thread
  }

  /** Append projected Session history before starting the turn.
   * @param items - Responses API items derived from the Harness Session.
   */
  async importDialogue(items: readonly CodexHistoryItem[]): Promise<void> {
    await this.client.request('thread/inject_items', { threadId: this.requireThread().id, items })
  }

  /** Unsubscribe from the temporary thread. App-Server unloads it after its grace period. */
  async releaseThread(): Promise<void> {
    const thread = this._thread
    this._thread = undefined
    if (thread !== undefined && this.running) await this.client.request('thread/unsubscribe', { threadId: thread.id })
  }

  /**
   * Start a turn on the active thread.
   * @param input Plain text to send as one user input block.
   * @param selection Optional model and effort overrides for this and subsequent turns.
   * @returns The turn record reported by the server.
   */
  async startTurn(input: readonly CodexInput[], selection?: { readonly model: string; readonly effort?: string }): Promise<Turn> {
    this.assertOpen()
    const thread = this.requireThread()
    const response = (await this.client.request('turn/start', {
      threadId: thread.id,
      input,
      ...selection,
    })) as TurnStartResponse
    return response.turn
  }

  /** Append input to the given running turn. The server rejects a stale turn ID.
   * @param expectedTurnId - the turn that should receive the input.
   * @param input - additional user content in order.
   */
  async steerTurn(expectedTurnId: string, input: readonly CodexInput[]): Promise<void> {
    await this.client.request('turn/steer', { threadId: this.requireThread().id, expectedTurnId, input })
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
  close(): Promise<void> {
    this.closed = true
    return this.closing ??= (async () => {
      try {
        await this._client?.close()
      } finally {
        await this.terminateChild()
      }
    })()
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

  private terminateChild(): Promise<void> {
    const child = this._child
    if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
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
