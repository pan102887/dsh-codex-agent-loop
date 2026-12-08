/** Agent loop panel and its sidebar launcher glyph. */
import { useId } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconSlidersTwoOutlineRegular, SettingsForm } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SettingsFieldState, SettingsFormActions, SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './BackendPanel.module.css'

type PanelState = SettingsFormShell & { backend: SettingsFieldState }

type Props = PropsRuntime<'main'>
  & PropsLocale<'codexHarness.backend'>
  & InjectFace<SettingsFormActions & { hooks: { backendPanel: SnapshotStore<PanelState> } }>

/** Render the next-launch choice with a staged save.
 * @param props - localized labels and form state and actions.
 * @returns the Agent loop panel.
 */
export function BackendPanel(props: Props) {
  const { t } = props
  const id = useId()
  const state = props.useBackendPanel(snapshot => snapshot)
  const labels = {
    unavailable: t('unavailable'), readOnly: t('readOnly'), saveFailed: t('saveFailed'), save: t('save'), saving: t('saving'),
  }
  return (
    <section className={css.page} aria-labelledby={id + '-title'}>
      <div className={css.content}>
        <header className={css.header} data-window-drag>
          <h1 id={id + '-title'} className={css.title}>{t('title')}</h1>
        </header>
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
      </div>
    </section>
  )
}

/** Render the control panel glyph at the sidebar's requested size.
 * @param props - icon size and selected state supplied by the sidebar.
 * @returns the decorative icon for the Agent loop entry.
 */
export function BackendPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconSlidersTwoOutlineRegular size={size} />
}
