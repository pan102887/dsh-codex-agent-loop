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
  client_info: ClientInfo
  /** Optional capability flags negotiated during the handshake. */
  capabilities?: {
    /** Whether this client can provide human approval for server requests. */
    required_human_approval?: boolean
    /** Whether this client enables experimental API surfaces. */
    experimental_api?: boolean
  }
}

/** Response payload of \`initialize\`: server identity and environment facts. */
export interface InitializeResponse {
  /** The server's user-agent string. */
  user_agent: string
  /** The codex home directory the server resolved. */
  codex_home: string
  /** The server's platform family. */
  platform_family: string
  /** The server's platform operating system. */
  platform_os: string
}

/** Parameters of the \`thread/start\` request; every field is optional. */
export interface ThreadStartParams {
  /** Working directory for the new thread. */
  cwd?: string
  /** Model to bind to the thread. */
  model?: string
  /** Model provider to bind to the thread. */
  model_provider?: string
  /** Whether the thread is ephemeral rather than persisted. */
  ephemeral?: boolean
  /** Approval policy for the thread's tool calls. */
  approval_policy?: 'askForApproval' | 'onFailure' | 'never'
  /** Base instructions prepended to every turn in the thread. */
  base_instructions?: string
}

/** Response payload of \`thread/start\`. */
export interface ThreadStartResponse {
  /** The created thread's metadata. */
  thread: ThreadInfo
  /** The model resolved for the thread. */
  model: string
  /** The model provider resolved for the thread. */
  model_provider: string
  /** The working directory resolved for the thread. */
  cwd: string
  /** The approval policy resolved for the thread. */
  approval_policy: string
}

/** Metadata the server reports for one conversation thread. */
export interface ThreadInfo {
  /** Server-assigned thread id. */
  id: string
  /** Session id pairing this thread with its persistence record. */
  session_id: string
  /** Short human-readable preview of the thread's content. */
  preview: string
  /** Whether the thread is ephemeral. */
  ephemeral: boolean
  /** The thread's model provider. */
  model_provider: string
  /** The thread's model, or null when unset. */
  model: string | null
  /** The thread's working directory. */
  cwd: string
  /** Unix milliseconds at thread creation. */
  created_at: number
  /** Unix milliseconds at the thread's last update. */
  updated_at: number
  /** Server-reported thread status string. */
  status: string
}

/** Parameters of the \`turn/start\` request. */
export interface TurnStartParams {
  /** The thread this turn runs in. */
  thread_id: string
  /** The turn's user input; text blocks carry the prompt. */
  input: Array<{ type: 'text'; text: string; text_elements?: unknown[] }>
  /** Optional working-directory override for this turn. */
  cwd?: string
}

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
  root_turn_id?: string | null
  /** The turn's items; the wire representation follows \`items_view\`. */
  items: unknown[]
  /** How much of \`items\` this snapshot carries. */
  items_view?: 'notLoaded' | 'summary' | 'full'
  /** The turn's lifecycle status. */
  status: TurnStatus
  /** Turn failure detail when \`status\` is \`failed\`, null otherwise. */
  error?: { message: string } | null
  /** Unix milliseconds at turn start, or null when unknown. */
  started_at?: number | null
  /** Unix milliseconds at turn completion, or null when unfinished. */
  completed_at?: number | null
  /** Turn wall-clock duration in milliseconds, or null when unknown. */
  duration_ms?: number | null
}

/** Parameters of the \`turn/steer\` request. */
export interface TurnSteerParams {
  /** The thread whose running turn is steered. */
  thread_id: string
  /** Replacement user input for the steered turn. */
  input: Array<{ type: 'text'; text: string }>
  /** The turn id the server expected to be running; a mismatch rejects the steer. */
  expected_turn_id: string
}

/** Parameters of the \`turn/interrupt\` request. */
export interface TurnInterruptParams {
  /** The thread whose running turn is interrupted. */
  thread_id: string
  /** The turn to interrupt. */
  turn_id: string
}

/** Lifecycle status values the server reports for a turn. */
export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress'

/** Folded state of the codex thread projection: the durable thread id, if one was logged. */
export interface CodexThreadProjectionState {
  /** Id of the codex thread backing this session, or null before the first thread starts. */
  threadId: string | null
}

/** Session log event appended after a codex thread becomes active. */
declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap {
    'codex-harness/thread/started': { threadId: string; thread: ThreadInfo }
  }
}
