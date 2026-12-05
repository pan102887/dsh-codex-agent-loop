/** Labels for choosing the Agent loop used at the next launch. */
export const en = {
  title: 'Agent loop',
  description: 'Choose which Agent loop runs your conversations.',
  backend: 'Agent loop at next launch',
  official: 'Official DSH agent loop',
  codex: 'Codex app-server',
  restart: 'Save, then quit and reopen Desktop to apply the change.',
  unavailable: 'Agent loop settings are unavailable.',
  readOnly: 'Agent loop settings are read-only.',
  saveFailed: 'The choice could not be saved. Try again.',
  save: 'Save',
  saving: 'Saving…',
}

/** Chinese labels for the Agent loop control panel. */
export const zh: Record<keyof typeof en, string> = {
  title: 'Agent 循环',
  description: '选择负责运行会话的 Agent 循环。',
  backend: '下次启动使用的 Agent 循环',
  official: '官方 DSH Agent 循环',
  codex: 'Codex app-server',
  restart: '保存后，退出并重新打开 Desktop 即可切换。',
  unavailable: 'Agent 循环设置当前不可用。',
  readOnly: 'Agent 循环设置为只读。',
  saveFailed: '保存失败，请重试。',
  save: '保存',
  saving: '保存中…',
}
