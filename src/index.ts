/**
 * Function-plugin entry for hosting Agents driven by the Codex app-server
 * binary over its stdio JSON-RPC protocol. Exports the plugin slots and
 * configuration only.
 * @module @deepseek-ai/dsh-codex-harness
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export { CodexAgent, CodexFactory, CodexInbox, CodexModel } from './agent.ts'
export type { CodexFactoryConfig, CodexResumeAgentOptions } from './agent.ts'
export { CodexHarnessClosedError, CodexHarnessRuntime, CodexHarnessStartError } from './harness.ts'
export type { CodexHarnessRuntimeConfig, StartThreadOptions } from './harness.ts'

export const name = 'codex-harness'
export const inject = ['agents'] as const

/** Plugin configuration: the app-server binary to drive and its approval behavior. */
export interface Config {
  /** The \`codex-app-server\` executable name or path to spawn. */
  codexAppServer?: string
  /** The codex home directory; empty defers to the app-server's own resolution. */
  codexHome?: string
  /** Model passed to each thread; empty defers to the app-server's configured model. */
  model?: string
  /** Approval policy applied to threads that do not set their own. */
  approvalPolicy?: 'askForApproval' | 'onFailure' | 'never'
}

export const Config: z<Config> = z.object({
  codexAppServer: z.string().default('codex-app-server'),
  codexHome: z.string().default(''),
  model: z.string().default(''),
  approvalPolicy: z.union(['askForApproval', 'onFailure', 'never']).default('onFailure'),
})

export function apply(_ctx: Context): void {
  // TODO(step 3): register the codex AgentFactory via ctx.agents.setFactory.
}
