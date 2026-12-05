/** Agent loop choice on the Plugins page. */
import { useId } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { SettingsForm } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SettingsFieldState, SettingsFormActions, SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './BackendPanel.module.css'

type PanelState = SettingsFormShell & { backend: SettingsFieldState }

type Props = PropsRuntime<'plugins.item'>
  & PropsLocale<'codexHarness.backend'>
  & InjectFace<SettingsFormActions & { hooks: { backendPanel: SnapshotStore<PanelState> } }>

/** Render the card summary or next-launch selection form.
 * @param props - plugin slot, labels, and staged form state.
 * @returns the summary or the control panel.
 */
export function BackendPanel(props: Props) {
  const { t } = props
  const id = useId()
  const state = props.useBackendPanel(snapshot => snapshot)
  if (props.view === 'summary') return t('description')
  const labels = {
    unavailable: t('unavailable'), readOnly: t('readOnly'), saveFailed: t('saveFailed'), save: t('save'), saving: t('saving'),
  }
  return (
    <SettingsForm state={state} labels={labels} onSave={props.save} onDiscard={props.discard}>
      <div className={css.field}>
        <label htmlFor={id}>{t('backend')}</label>
        <select
          id={id}
          value={state.backend.text}
          disabled={!state.writable || state.saving}
          aria-describedby={id + '-restart'}
          onChange={(event) => { props.edit('backend', event.target.value) }}
        >
          <option value="official">{t('official')}</option>
          <option value="codex">{t('codex')}</option>
        </select>
        <p id={id + '-restart'} className={css.hint}>{t('restart')}</p>
      </div>
    </SettingsForm>
  )
}
