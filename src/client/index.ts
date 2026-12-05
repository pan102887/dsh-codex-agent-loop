/** Browser contribution for choosing and saving the next Agent loop. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { SettingsFormModel, settingsTextField } from '@deepseek-ai/dsh-client-ui-primitives'
import { BackendPanel } from './BackendPanel.tsx'
import { en, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Agent loop control panel labels. */
    'codexHarness.backend': keyof typeof en
  }
}

/** Client services used by the plugin settings panel. */
export const inject = ['slots', 'locale', 'configForms']

/** Register the panel against the profile's Codex harness entry.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: Context): void {
  const namespace = 'codexHarness.backend'
  const entryId = 'codex-harness'
  ctx.effect(() => ctx.locale.register(namespace, { en, zh }))
  const t = ctx.locale.bind(namespace)
  const form = new SettingsFormModel(ctx.configForms.get<{ backend: string }>(entryId), [settingsTextField('backend')])
  const backendPanel = form.bind(() => ({ ...form.shell(), backend: form.field('backend') }))
  ctx.effect(() => () => { form.dispose() })
  ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item',
    id: entryId,
    order: 29,
    label: () => t('title'),
    locale: namespace,
    inject: () => ({ hooks: { backendPanel }, ...form.actions() }),
  }, BackendPanel))
}
