/** Project the Harness Session conversation into App-Server history items. */
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { offloadedImageText, textOnlyImageText, ToolCallId, type ContentBlock, type Message } from '@deepseek-ai/dsh-llm'

type HistoryContent =
  | { type: 'input_text' | 'output_text'; text: string }
  | { type: 'input_image'; image_url: string }

type HistoryRole = 'developer' | 'user' | 'assistant'

/** The Responses items the bridge sends through thread/inject_items. */
export type CodexHistoryItem =
  | { type: 'message'; role: HistoryRole; content: HistoryContent[] }
  | { type: 'function_call'; call_id: ToolCallId; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: ToolCallId; output: HistoryContent[] }

interface AttachmentProjection {
  fileText(ref: FileAttachmentRef): string
  imageUrl(ref: ImageAttachmentRef): Promise<string | undefined>
}

async function projectBlock(
  block: ContentBlock, textType: 'input_text' | 'output_text', attachments: AttachmentProjection,
): Promise<HistoryContent | undefined> {
  if (block.type === 'text') return { type: textType, text: block.text }
  if (block.type === 'file') return { type: textType, text: attachments.fileText(block.attachment) }
  if (block.type !== 'image') return undefined
  if (block.offloaded) return { type: textType, text: offloadedImageText(block.attachment) }
  const url = textType === 'input_text' ? await attachments.imageUrl(block.attachment) : undefined
  return url === undefined
    ? { type: textType, text: textOnlyImageText(block.attachment) }
    : { type: 'input_image', image_url: url }
}

/**
 * Project the current Session surface. Only pairs still present on that
 * surface become protocol tool calls. Tool outputs never become instructions.
 * @param messages - history derived from the Session before logging new turn input.
 * @param attachments - resolves durable references for this model route.
 * @returns ordered items to inject into a fresh thread.
 */
export async function projectCodexContext(
  messages: readonly Message[], attachments: AttachmentProjection,
): Promise<CodexHistoryItem[]> {
  const results = new Set(messages.flatMap(message => message.role === 'tool' ? [message.toolCallId] : []))
  const calls = new Map<ToolCallId, ToolCallId>()
  const items: CodexHistoryItem[] = []
  for (const message of messages) {
    const role = message.role
    const textType = role === 'assistant' ? 'output_text' : 'input_text'
    let content: HistoryContent[] = []
    for (const block of message.content) {
      if (role === 'assistant' && block.type === 'tool-call' && results.has(block.id)) {
        if (content.length > 0) items.push({ type: 'message', role, content })
        content = []
        const callId = ToolCallId(`dsh_call_${items.length}`)
        calls.set(block.id, callId)
        items.push({
          type: 'function_call', call_id: callId,
          name: block.name.replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 64), arguments: block.arguments,
        })
      } else {
        const part = await projectBlock(block, textType, attachments)
        if (part !== undefined) content.push(part)
      }
    }
    if (role === 'tool') {
      const callId = calls.get(message.toolCallId)
      if (callId === undefined) continue
      calls.delete(message.toolCallId)
      items.push({ type: 'function_call_output', call_id: callId, output: content })
    } else if (content.length > 0) {
      items.push({ type: 'message', role: role === 'system' ? 'developer' : role, content })
    }
  }
  return items
}
