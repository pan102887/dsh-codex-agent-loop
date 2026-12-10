/** A test tool that makes a second tool available to the same agent. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const inject = ['tools']

/**
 * Register test tools with a shared activation condition.
 * @param ctx - fixture context that owns the registrations.
 */
export function apply(ctx: Context): void {
  let expanded = false
  ctx.tools.register(defineTool({
    name: 'fixture_expand', description: 'Enable the expanded fixture tool.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => {
      expanded = true
      return 'Enabled the expanded fixture tool.'
    },
  }))
  for (const name of ['fixture_expanded', 'fixture_unlisted']) {
    ctx.tools.register(defineTool({
      name, description: 'An activated fixture tool.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => 'Used the expanded fixture tool.',
    }), { when: () => expanded })
  }
}
