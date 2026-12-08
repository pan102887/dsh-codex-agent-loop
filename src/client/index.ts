/** Browser contribution for choosing and saving the next Agent loop. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { SettingsFormModel, settingsTextField } from '@deepseek-ai/dsh-client-ui-primitives'
import { BackendPanel, BackendPanelIcon } from './BackendPanel.tsx'
import { en, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Agent loop control panel labels. */
    'codexHarness.backend': keyof typeof en
  }
}

/** Client services used by the Agent loop panel. */
export const inject = ['slots', 'locale', 'configForms']

/** Register the sidebar launcher and its panel for the profile's next-start Agent loop choice.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: Context): void {
  const namespace = 'codexHarness.backend'
  const entryId = 'codex-harness'
  const panelId = entryId as MainPanelId
  ctx.effect(() => ctx.locale.register(namespace, { en, zh }))
  const t = ctx.locale.bind(namespace)
  const form = new SettingsFormModel(ctx.configForms.get<{ backend: string }>(entryId), [settingsTextField('backend')])
  const backendPanel = form.bind(() => ({ ...form.shell(), backend: form.field('backend') }))
  ctx.effect(() => () => { form.dispose() })
  ctx.slots.inject('main', function* () {
    yield ctx.slots.register({
      name: 'main',
      key: panelId,
      locale: namespace,
      inject: () => ({ hooks: { backendPanel }, ...form.actions() }),
    }, BackendPanel)
    yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: panelId,
      order: 20,
      label: () => t('title'),
    }, BackendPanelIcon))
  })
}
