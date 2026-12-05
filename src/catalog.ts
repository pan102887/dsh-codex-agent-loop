/** Model discovery for the Harness picker through the active Codex account. */
import { addAbortListener } from 'node:events'
import {
  LlmAdapter, LlmError, ReasoningEffortId, type LlmResolvedModelInfo, type LlmProviderInfo, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { CodexRpcClient } from './codec.ts'

const modelPage = z.object({
  nextCursor: z.string().nullish(),
  data: z.array(z.object({
    model: z.string().min(1),
    displayName: z.string().min(1),
    description: z.string().optional(),
    inputModalities: z.array(z.string()).optional(),
    hidden: z.boolean(),
    defaultReasoningEffort: z.string().optional(),
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string().min(1), description: z.string() })),
  })),
})

/** Fetch all public model pages and normalize the names and reasoning efforts for the Harness picker.
 * @param client - initialized app-server JSON-RPC connection.
 * @returns models in the server's catalog order, keyed by the slug accepted by turn/start.
 */
export async function readCodexModels(client: CodexRpcClient): Promise<readonly LlmResolvedModelInfo[]> {
  const models = new Map<string, LlmResolvedModelInfo>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = modelPage.parse(await client.request('model/list', {
      includeHidden: false,
      ...(cursor === undefined ? {} : { cursor }),
    }))
    for (const model of page.data) {
      if (model.hidden || models.has(model.model)) continue
      const efforts = model.supportedReasoningEfforts.map(({ reasoningEffort, description }) => ({
        id: ReasoningEffortId(reasoningEffort),
        name: reasoningEffort,
        description,
      }))
      const defaultEffort = efforts.find(effort => effort.id === model.defaultReasoningEffort)?.id
      models.set(model.model, {
        provider: 'codex',
        id: model.model,
        name: model.displayName,
        ...(model.description === undefined ? {} : { description: model.description }),
        inputModalities: model.inputModalities?.includes('image') ? ['text', 'image'] : ['text'],
        ...(efforts.length === 0 ? {} : { reasoning: { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) } }),
      })
    }
    cursor = page.nextCursor ?? undefined
    if (cursor !== undefined) {
      if (cursors.has(cursor)) throw new LlmError('Codex returned a repeated model page cursor', 'INVALID_CATALOG')
      cursors.add(cursor)
    }
  } while (cursor !== undefined)
  return [...models.values()]
}

/** Publishes Codex capabilities and validates picker selections. Codex agents own turn execution. */
export class CodexCatalogAdapter extends LlmAdapter {
  private models: readonly LlmResolvedModelInfo[] | undefined
  private loading: Promise<readonly LlmResolvedModelInfo[]> | undefined

  constructor(private readonly read: () => Promise<readonly LlmResolvedModelInfo[]>) { super() }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Codex app-server' }
  }

  override listModels(): Promise<readonly LlmResolvedModelInfo[]> {
    return this.loading ??= this.read().then((models) => {
      this.models = models
      return models
    }).finally(() => { this.loading = undefined })
  }

  /** The server default from the last successful catalog, if it advertised one.
   * @param model - the slug sent in the Codex turn.
   * @returns the known default effort without starting a discovery request.
   */
  defaultEffort(model: string): ReasoningEffortId | undefined {
    return this.models?.find(entry => entry.id === model)?.reasoning?.defaultEffort
  }

  override async resolveModel(_provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    signal?.throwIfAborted()
    const models = this.models ?? await this.awaitCatalog(signal)
    signal?.throwIfAborted()
    const entry = models.find(candidate => candidate.id === model)
    if (entry === undefined) throw new LlmError(`Codex app-server does not list model "${model}"`, 'MODEL_UNAVAILABLE')
    return entry
  }

  private async awaitCatalog(signal: AbortSignal | undefined): Promise<readonly LlmResolvedModelInfo[]> {
    const loading = this.listModels()
    if (signal === undefined) return loading
    const aborted = Promise.withResolvers<never>()
    const cancellation = addAbortListener(signal, () => { aborted.reject(signal.reason) })
    try {
      return await Promise.race([loading, aborted.promise])
    } finally {
      cancellation[Symbol.dispose]()
    }
  }

  override stream(): AsyncIterable<StreamChunk> {
    throw new LlmError('Codex app-server models require a Codex Agent turn', 'UNSUPPORTED_OPERATION')
  }
}
