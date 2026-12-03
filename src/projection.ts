/** Durable fold of the codex thread id: resumes reopen the same app-server thread. */
import type { CodexThreadProjectionState } from './types.ts'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z as zod } from 'zod'

const codexThreadProjectionSchema: zod.ZodType<CodexThreadProjectionState> = zod.object({
  threadId: zod.string().nullable(),
})

/**
 * Projection of the codex thread backing a session. The agent appends a
 * 'codex-harness/thread/started' event once a thread is active; a resume
 * folds that event and reopens the same thread instead of starting a new one.
 */
export const codexThreadProjectionDefinition = {
  key: 'codexThread',
  stateVersion: 1,
  stateSchema: codexThreadProjectionSchema,
  init: () => ({ threadId: null }),
  apply: (state, event) => {
    if (event.type !== 'codex-harness/thread/started') return state
    return { threadId: event.data.threadId }
  },
} satisfies ProjectionDefinition<'codexThread', CodexThreadProjectionState>
