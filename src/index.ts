/**
 * Function-plugin entry for hosting Agents driven by the Codex app-server
 * binary over its stdio JSON-RPC protocol. Exports the plugin slots and
 * configuration only.
 * @module @deepseek-ai/dsh-codex-harness
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-client-connection'
import { SessionId } from '@deepseek-ai/dsh-session'
import { modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodexAgent, CodexFactory } from './agent.ts'
import { codexThreadProjection } from './thread-status.ts'
import { CodexCatalogAdapter } from './catalog.ts'
import { inflateBundledBinary, inflateBundledCodeModeHost, resolveCodexAppServerPath } from './harness.ts'

export { CodexAgent, CodexFactory, CodexInbox, CodexModel } from './agent.ts'
export type { CodexFactoryConfig, CodexResumeAgentOptions } from './agent.ts'
export { CodexHarnessClosedError, CodexHarnessRuntime, CodexHarnessStartError } from './harness.ts'
export type { CodexHarnessRuntimeConfig, StartThreadOptions } from './harness.ts'

export const name = 'codex-harness'
// Agent-scoped prompt contributions also access the tools service through agent.ctx.
export const inject = ['agents', 'sessionProjections', 'sessions', 'llm', 'systemPrompt', 'tools']

/** Plugin configuration: the app-server binary to drive and its approval behavior. */
export interface Config {
  /** Agent loop selected at Host startup. Changes apply after a restart. Defaults to Codex. */
  backend?: Volatile<'official' | 'codex'>
  /** Executable path or command name; empty auto-resolves the bundled binary, then the PATH command. */
  codexAppServer?: string
  /** The codex home directory; empty defers to the app-server's own resolution. */
  codexHome?: string
  /** Working directory override. Empty uses the session workspace, then the Host directory. */
  cwd?: string
  /** Model passed to each thread; empty defers to the app-server's configured model. */
  model?: string
  /** Native fallback after the model picker saves a Codex model as the profile default. */
  officialDefaultModel?: {
    /** Registered native provider route. */
    provider: string
    /** Model offered by that provider. */
    model: string
    /** Explicit reasoning effort, or omit for the provider default. */
    reasoningEffort?: string
  }
  /** Approval policy applied to threads that do not set their own; wire values follow the app-server enum. */
  approvalPolicy?: 'never' | 'on-request' | 'untrusted'
  /** Harness tools exposed in new Codex threads. Empty exposes only Codex tools. */
  harnessTools?: string[]
  /** Extra argv entries appended to the spawn command. */
  args?: string[]
  /** Start and initialize the first app-server during plugin activation. Defaults to false. */
  startOnBoot?: boolean
}

export const Config = z.object({
  backend: z.union(['official', 'codex'] as const).default('codex').volatile(),
  codexAppServer: z.string().default(''),
  codexHome: z.string().default(''),
  cwd: z.string().default(''),
  model: z.string().default(''),
  officialDefaultModel: z.union([
    z.object({ provider: z.string().required(), model: z.string().required(), reasoningEffort: z.string() }),
  ]),
  approvalPolicy: z.union(['never', 'on-request', 'untrusted']).default('never'),
  args: z.array(z.string()).default([]),
  harnessTools: z.array(z.string()).default([]),
  startOnBoot: z.boolean().default(false),
})

/**
 * Register the Codex Agent factory and model catalog.
 * @param ctx - plugin context; its fiber owns both registrations.
 * @param config - validated plugin configuration.
 * @returns resolved once the factory is registered and any requested startup handshake has succeeded.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (config.backend?.get() === 'official') {
    const { default: AgentLoop } = await import('@deepseek-ai/dsh-agent-loop')
    ctx.on('agent/created', ({ agent }) => {
      if (agent.model.current()?.provider !== 'codex') return
      if (ctx.llm.listProviders().some(provider => provider.id === 'codex')) return
      const saved = ctx.get('agentDefaultModel')?.currentSelection()
      const native = config.officialDefaultModel
      const fallback = saved?.provider !== 'codex' ? saved : native === undefined ? undefined : {
        provider: native.provider,
        model: native.model,
        ...(native.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(native.reasoningEffort) }),
      }
      if (fallback !== undefined && fallback.provider !== 'codex') agent.model.select(fallback)
    })
    await ctx.plugin(AgentLoop, {})
    return
  }
  const selections = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const threads = await ctx.sessionProjections.register(codexThreadProjection)
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => scope.connection.fetch.register({
      path: '/api/codex-harness.thread-status',
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        const id = new URL(request.url).searchParams.get('sessionId')
        const agent = id === null ? undefined : ctx.agents.get(SessionId(id))
        if (!(agent instanceof CodexAgent)) return Response.json({ codex: false })
        const binding = threads.stateOf(agent.session)
        const threadId = binding?.sessionId === id ? binding.threadId : null
        return Response.json({ codex: true, threadId }, { headers: { 'cache-control': 'no-store' } })
      },
    }), 'codexHarness.threadStatus()')
  })

  // new URL('../') keeps the trailing slash, so join() lands at <package>/bin;
  // wrapping in dirname() would strip it and climb one directory too far.
  const packageRoot = fileURLToPath(new URL('../', import.meta.url))
  const binDir = join(packageRoot, 'bin')
  const cacheDir = join(homedir(), '.dsh', 'codex-harness', 'bin')
  if (!config.codexAppServer) {
    inflateBundledBinary(binDir, cacheDir)
    // the app server spawns the code-mode host as a sibling of its own
    // executable; absence is tolerated because shell tools degrade to the
    // server's own error until a host is installed.
    inflateBundledCodeModeHost(binDir, cacheDir)
  }
  const codexAppServer = resolveCodexAppServerPath(config.codexAppServer, binDir, cacheDir)
  const catalog: CodexCatalogAdapter = new CodexCatalogAdapter(() => factory.discoverModels())
  const factory = new CodexFactory({
    codexAppServer,
    ...(config.cwd ? { cwd: config.cwd } : {}),
    approvalPolicy: config.approvalPolicy ?? 'never',
    ...(config.codexHome ? { codexHome: config.codexHome } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(config.args === undefined ? {} : { args: config.args }),
    ...(config.harnessTools === undefined ? {} : { harnessTools: config.harnessTools }),
  }, ctx, {
    readSelection(session) {
      const read = selections.readerFor(session)
      return () => {
        const state = read()
        return state.pending ?? state.lastUsed ?? undefined
      }
    },
    defaultEffort: model => catalog.defaultEffort(model),
    async supportsImages(model, signal) {
      const info = await catalog.resolveModel('codex', model, signal)
      return info.inputModalities?.includes('image') === true
    },
  })
  await factory.initializeInbox()
  ctx.effect(() => () => factory.closeCatalogProbe(), 'codexHarness.closeCatalogProbe()')
  if (config.startOnBoot) {
    ctx.effect(() => () => factory.closeStandby(), 'codexHarness.closeStandby()')
    await factory.startStandby()
  }
  ctx.systemPrompt.variable('provider', context => context.modelSelection?.provider ?? context.agent?.options.provider)
  ctx.systemPrompt.variable('model', context => context.modelSelection?.model ?? context.agent?.options.model)
  ctx.effect(() => ctx.agents.setFactory(factory), 'codexHarness.setFactory()')
  ctx.effect(() => ctx.llm.registerAdapter(['codex'], catalog), 'codexHarness.registerCatalog()')
}
