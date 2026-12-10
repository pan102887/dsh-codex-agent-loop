/**
 * Wire types for the Codex app-server JSON-RPC protocol. The transport is
 * newline-delimited JSON over the child's stdio: one JSON value per line,
 * camelCase field names, and string-or-number request ids that both sides
 * echo back verbatim. Envelope types here carry no runtime code; the codec
 * validates framing, and consumers validate payloads.
 * @module @deepseek-ai/dsh-codex-harness
 */

/** A client-to-server request envelope. */
export interface CodexRpcRequest {
  /** Correlation id echoed by the matching response. */
  id: string | number
  /** The wire method name, e.g. \`initialize\` or \`turn/start\`. */
  method: string
  /** Method parameters; omitted on the wire when undefined. */
  params?: object
  /** Optional tracing context from an OpenTelemetry-compatible distributor. */
  trace?: { traceparent?: string }
}

/** A client-to-server notification: no id, and the server sends no response. */
export interface CodexRpcNotification {
  /** The wire method name, e.g. \`initialized\`. */
  method: string
  /** Method parameters; omitted on the wire when undefined. */
  params?: object
}

/** A successful response to one client request. */
export interface CodexRpcResponse {
  /** Correlation id from the request this answers. */
  id: string | number
  /** The request result; any JSON value. */
  result: unknown
}

/** A failed response: the client rejects the request with \`error.message\`. */
export interface CodexRpcError {
  /** Correlation id from the request this answers. */
  id: string | number
  /** The structured failure payload. */
  error: {
    /** Numeric error code from the server. */
    code: number
    /** Human-readable failure message. */
    message: string
    /** Optional server-defined failure detail. */
    data?: unknown
  }
}

/** Client identity and capability declarations sent with \`initialize\`. */
export interface ClientInfo {
  /** Client implementation name. */
  name: string
  /** Optional human-readable client title. */
  title?: string
  /** Client implementation version. */
  version: string
}

/** Parameters of the \`initialize\` request. */
export interface InitializeParams {
  /** Client identity, required by the server handshake. */
  clientInfo: ClientInfo
  /** Optional capability flags negotiated during the handshake. */
  capabilities?: {
    /** Whether this client can provide human approval for server requests. */
    requiredHumanApproval?: boolean
    /** Whether this client enables experimental API surfaces. */
    experimentalApi?: boolean
  }
}

/** Response payload of \`initialize\`: server identity and environment facts. */
export interface InitializeResponse {
  /** The server's user-agent string. */
  userAgent: string
  /** The codex home directory the server resolved. */
  codexHome: string
  /** The server's platform family. */
  platformFamily: string
  /** The server's platform operating system. */
  platformOs: string
}

/** Parameters of the \`thread/start\` request; every field is optional. */
export interface ThreadStartParams {
  /** Working directory for the new thread. */
  cwd?: string
  /** Model to bind to the thread. */
  model?: string
  /** Model provider to bind to the thread. */
  modelProvider?: string
  /** Whether the thread is ephemeral rather than persisted. */
  ephemeral?: boolean
  /** Approval policy for the thread's tool calls; wire values follow the app-server enum. */
  approvalPolicy?: 'never' | 'on-request' | 'untrusted'
  /** Base instructions prepended to every turn in the thread. */
  baseInstructions?: string
}

/** Response payload of \`thread/start\`. */
export interface ThreadStartResponse {
  /** The created thread's metadata. */
  thread: ThreadInfo
  /** The model resolved for the thread. */
  model: string
  /** The model provider resolved for the thread. */
  modelProvider: string
  /** The working directory resolved for the thread. */
  cwd: string
  /** The approval policy resolved for the thread. */
  approvalPolicy: string
}

/** Metadata the server reports for one conversation thread. */
export interface ThreadInfo {
  /** Server-assigned thread id. */
  id: string
  /** Session id pairing this thread with its persistence record. */
  sessionId?: string
  /** Short human-readable preview of the thread's content. */
  preview?: string
  /** Whether the thread is ephemeral. */
  ephemeral?: boolean
  /** The thread's model provider. */
  modelProvider?: string
  /** The thread's model, or null when unset. */
  model: string | null
  /** How the server stores the thread's history. */
  historyMode?: string
}

/** Parameters of the \`turn/start\` request. */
export interface TurnStartParams {
  /** The thread this turn runs in. */
  threadId: string
  /** The turn's user input; text blocks carry the prompt. */
  input: readonly CodexInput[]
  /** Optional working-directory override for this turn. */
  cwd?: string
}

/** User content supported by the bridge. Images carry verified inline bytes. */
export type CodexInput =
  | { type: 'text'; text: string; text_elements: [] }
  | { type: 'image'; url: string }

/** Response payload of \`turn/start\`. */
export interface TurnStartResponse {
  /** The started turn's state snapshot. */
  turn: Turn
}

/** One turn's lifecycle state as reported by the server. */
export interface Turn {
  /** Server-assigned turn id. */
  id: string
  /** The root turn this turn continues, or null for a root turn. */
  rootTurnId?: string | null
  /** The turn's items; the wire representation follows \`itemsView\`. */
  items: unknown[]
  /** How much of \`items\` this snapshot carries. */
  itemsView?: 'notLoaded' | 'summary' | 'full'
  /** The turn's lifecycle status. */
  status: TurnStatus
  /** Turn failure detail when \`status\` is \`failed\`, null otherwise. */
  error?: { message: string; codexErrorInfo?: unknown } | null
  /** Unix seconds at turn start, or null when unknown. */
  startedAt?: number | null
  /** Unix seconds at turn completion, or null when unfinished. */
  completedAt?: number | null
  /** Turn wall-clock duration in milliseconds, or null when unknown. */
  durationMs?: number | null
}

/** Parameters of the \`turn/steer\` request. */
export interface TurnSteerParams {
  /** The thread whose running turn is steered. */
  threadId: string
  /** Replacement user input for the steered turn. */
  input: readonly CodexInput[]
  /** The turn id the server expected to be running; a mismatch rejects the steer. */
  expectedTurnId: string
}

/** Parameters of the \`turn/interrupt\` request. */
export interface TurnInterruptParams {
  /** The thread whose running turn is interrupted. */
  threadId: string
  /** The turn to interrupt. */
  turnId: string
}

/** Lifecycle status values the server reports for a turn. */
export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** The Codex thread this session reopens on resume. */
    'plugin:codex-harness/thread/started': { threadId: string; resumable?: true; turnId?: string }
    /** Temporary Codex thread that most recently served this DSH session. */
    'plugin:codex-harness/thread/observed': { sessionId: string; threadId: string }
  }
}
