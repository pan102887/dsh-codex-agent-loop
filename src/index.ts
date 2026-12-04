/**
 * Function-plugin entry for hosting Agents driven by the Codex app-server
 * binary over its stdio JSON-RPC protocol. Exports the plugin slots and
 * configuration only.
 * @module @deepseek-ai/dsh-codex-harness
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodexFactory } from './agent.ts'
import { codexThreadProjectionDefinition } from './projection.ts'
import { inflateBundledBinary, resolveCodexAppServerPath } from './harness.ts'

export { CodexAgent, CodexFactory, CodexInbox, CodexModel } from './agent.ts'
export type { CodexFactoryConfig, CodexResumeAgentOptions } from './agent.ts'
export { CodexHarnessClosedError, CodexHarnessRuntime, CodexHarnessStartError } from './harness.ts'
export type { CodexHarnessRuntimeConfig, StartThreadOptions } from './harness.ts'

export const name = 'codex-harness'
export const inject = ['agents', 'sessionProjections', 'sessions']

/** Plugin configuration: the app-server binary to drive and its approval behavior. */
export interface Config {
  /** Executable path or command name; empty auto-resolves the bundled binary, then the PATH command. */
  codexAppServer?: string
  /** The codex home directory; empty defers to the app-server's own resolution. */
  codexHome?: string
  /** Working directory for spawned threads; empty means the harness process directory. */
  cwd?: string
  /** Model passed to each thread; empty defers to the app-server's configured model. */
  model?: string
  /** Approval policy applied to threads that do not set their own. */
  approvalPolicy?: 'askForApproval' | 'onFailure' | 'never'
  /** Extra argv entries appended to the spawn command. */
  args?: string[]
}

export const Config: z<Config> = z.object({
  codexAppServer: z.string().default(''),
  codexHome: z.string().default(''),
  cwd: z.string().default(''),
  model: z.string().default(''),
  approvalPolicy: z.union(['askForApproval', 'onFailure', 'never']).default('onFailure'),
  args: z.array(z.string()).default([]),
})

/**
 * Register the codex thread projection and the codex AgentFactory.
 * @param ctx - plugin context; its fiber owns both registrations.
 * @param config - validated plugin configuration.
 * @returns resolved once the projection is registered; the factory is registered as an effect.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const projectionHandle = await ctx.sessionProjections.register(codexThreadProjectionDefinition)
  const packageRoot = dirname(fileURLToPath(new URL('../', import.meta.url)))
  const binDir = join(packageRoot, 'bin')
  const cacheDir = join(homedir(), '.dsh', 'codex-harness', 'bin')
  if (!config.codexAppServer) inflateBundledBinary(binDir, cacheDir)
  const codexAppServer = resolveCodexAppServerPath(config.codexAppServer, binDir, cacheDir)
  const factory = new CodexFactory({
    codexAppServer,
    cwd: config.cwd || process.cwd(),
    approvalPolicy: config.approvalPolicy ?? 'onFailure',
    ...(config.codexHome ? { codexHome: config.codexHome } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(config.args === undefined ? {} : { args: config.args }),
  }, ctx, session => projectionHandle.readerFor(session))
  ctx.effect(() => ctx.agents.setFactory(factory), 'codexHarness.setFactory()')
}
