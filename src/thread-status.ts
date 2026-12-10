/** Read-only association between a DSH session and the latest Codex thread it started. */
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

const bindingSchema = z.object({ sessionId: z.string(), threadId: z.string() }).nullable()
type ThreadBinding = z.infer<typeof bindingSchema>

/** Persisted association for clients that need to locate the upstream context. */
export const codexThreadProjection = {
  key: 'codexHarnessThread',
  stateSchema: bindingSchema,
  init: (): ThreadBinding => null,
  apply(state, event) {
    const record = pluginRecordOf(event)
    if (record?.type !== 'plugin:codex-harness/thread/observed') return state
    const binding = bindingSchema.safeParse(record.data)
    return binding.success && binding.data !== null ? binding.data : state
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'codexHarnessThread', ThreadBinding>
