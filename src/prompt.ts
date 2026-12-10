/** Session admission for the DSH system prompt and changing runtime context. */
import { createDeveloperMessage, createSystemMessage, createUserMessage, type ContextFormed, type ContextSnapshotSection } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
  }
}

const CLEARED_CONTEXT = 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.'

/**
 * Produce the next runtime-context snapshot when its rendered text changes.
 * @param session - session supplying retained model context.
 * @param text - joined runtime context.
 * @param sections - contributions used to render the snapshot.
 * @returns a candidate message, or undefined when no update is necessary.
 */
export function runtimeContextMessage(
  session: Session, text: string, sections: readonly ContextSnapshotSection[],
): UserMessage | undefined {
  const retained = session.deriveMessages().findLast(message => message.source.kind === 'runtime-context')
  if (retained === undefined && text === '') return undefined
  const snapshot = text === '' ? CLEARED_CONTEXT : text
  if (retained?.content.length === 1 && retained.content[0]?.type === 'text'
    && retained.content[0].text === snapshot) return undefined
  return createUserMessage({
    content: [{ type: 'text', text: snapshot }],
    source: text === '' ? { kind: 'runtime-context' } : { kind: 'runtime-context', form: 'snapshot', sections },
  })
}

/**
 * Keep one effective system prompt on the Session surface for a fresh Codex thread.
 * @param session - session receiving durable prompt updates.
 * @param turn - current turn.
 * @param step - current step.
 * @param text - rendered prompt, or an empty string to clear it.
 */
export function recordSystemPrompt(session: Session, turn: number, step: number, text: string): void {
  const surface = session.surface.nodes
  const nodes = surface.flatMap((seq) => {
    // oxlint-disable-next-line typescript/no-deprecated -- Session surface addresses the active prompt nodes by sequence.
    const event = session.eventAt(seq)
    return event?.type === 'system/message'
      || (event?.type === 'developer/message' && event.data.message.source.kind === 'system-prompt') ? [event] : []
  })
  const developerPrompt = (value: string) => createDeveloperMessage({
    source: { kind: 'system-prompt' },
    content: value === '' ? [] : [{ type: 'text', text: value }],
  })
  if (surface.length === 0) {
    session.append('system/message', { turn, step, message: createSystemMessage(text) }, { surfaceOp: 'append' })
    return
  }
  if (nodes.length === 0) {
    // A legacy transcript can already have dialogue before any prompt was recorded.
    if (text !== '') session.append('developer/message', { turn, step, message: developerPrompt(text) }, { surfaceOp: 'append' })
    return
  }
  for (const [index, event] of nodes.entries()) {
    const replacement = index === 0 ? text : ''
    const [block] = event.data.message.content
    const current = event.data.message.content.length === 0 ? '' : block?.type === 'text' ? block.text : undefined
    if (current === replacement) continue
    const intent = {
      surfaceOp: { op: 'replace' as const, startSeq: event.seq, endSeq: event.seq },
      sourceEventSeqs: [event.seq],
    }
    if (event.type === 'system/message') {
      session.append('system/message', { turn, step, message: createSystemMessage(replacement) }, intent)
    } else {
      session.append('developer/message', { turn, step, message: developerPrompt(replacement) }, intent)
    }
  }
}
