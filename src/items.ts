/** Decode Codex tool notifications for the Harness transcript and approval UI. */
import { z } from 'zod'

const toolItem = z.object({
  id: z.string(),
  type: z.enum(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall']),
  status: z.string(),
  command: z.string().nullish(),
  cwd: z.string().nullish(),
  aggregatedOutput: z.string().nullish(),
  exitCode: z.number().nullish(),
  server: z.string().nullish(),
  tool: z.string().nullish(),
  namespace: z.string().nullish(),
  arguments: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  changes: z.unknown().optional(),
})

/** A notification identifying one external tool invocation. */
export const toolNotification = z.object({ threadId: z.string(), turnId: z.string(), item: toolItem })

/** A command or file operation requiring a one-shot user decision. */
export const approvalRequest = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string(),
  command: z.string().nullish(),
  cwd: z.string().nullish(),
  reason: z.string().nullish(),
  networkApprovalContext: z.object({ host: z.string(), protocol: z.string() }).nullish(),
  availableDecisions: z.array(z.unknown()).nullish(),
  additionalPermissions: z.unknown().optional(),
})

/** A call to a Harness tool advertised in the thread's tool namespace. */
export const harnessToolRequest = z.object({
  threadId: z.string(), turnId: z.string(), callId: z.string(), namespace: z.literal('harness'),
  tool: z.string(), arguments: z.unknown().optional(),
})

const tokenCount = z.number().int().nonnegative()

/** Per-response and cumulative counters emitted by the App Server. */
export const tokenUsageNotification = z.object({
  threadId: z.string(),
  turnId: z.string(),
  tokenUsage: z.object({
    total: z.object({ totalTokens: tokenCount }),
    last: z.object({
      inputTokens: tokenCount,
      cachedInputTokens: tokenCount,
      cacheWriteInputTokens: tokenCount.optional(),
      outputTokens: tokenCount,
      reasoningOutputTokens: tokenCount,
      totalTokens: tokenCount,
    }),
  }),
})
