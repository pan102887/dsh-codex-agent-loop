---
description: "Drive harness Agents through the OpenAI codex-app-server binary — the app server owns model context, tools, and approvals — for users and maintainers of the bridge."
kind: "package-reference"
---

# @deepseek-ai/dsh-codex-harness

English | [中文](README.zh.md)

## Summary

Use the Codex agent loop in Harness Desktop with session resume, tool results and supported attachments. Harness assembles its instructions and runtime context from active plugins. Codex runs the model and its internal tool loop. Harness displays tool activity, handles supported approvals and executes explicitly exposed Harness tools.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

### Prerequisites

Nothing to install: the package bundles gzip-compressed `codex-app-server` and `codex-code-mode-host` binaries for supported platforms (currently `darwin-arm64`), inflates them into `~/.dsh/codex-harness/bin` on first load, and resolves them automatically. On other platforms, build `codex-app-server` from the OpenAI [codex-rs](https://github.com/openai/codex-rs) release and put it on `PATH`, or point `codexAppServer` at it.

### Installation

```sh
pnpm add @deepseek-ai/dsh-codex-harness
```

### Bundled binaries

The package ships `bin/codex-app-server-<platform>-<arch>.gz` and `bin/codex-code-mode-host-<platform>-<arch>.gz` and inflates both into `~/.dsh/codex-harness/bin` on first load; on an unsupported platform the resolver falls back to the `codex-app-server` command on `PATH`. The app server spawns `codex-code-mode-host` as a sibling of its own executable for shell tools, so the host is inflated under that fixed name. The bundled binaries are built from [codex-rs](https://github.com/openai/codex-rs) and are Apache-2.0 licensed; see [NOTICE](NOTICE) and [LICENSE-codex](LICENSE-codex).

### Mounting in cordis.yml

Mount the DSH system prompt and tools services in the profile. Then add these entries to the profile's `cordis.patch.yml` to give this plugin ownership of the Agent loop:

```yaml
- id: agent-loop
  disabled: true

- insert:
    - id: codex-harness
      name: '@deepseek-ai/dsh-codex-harness'
      config:
        approvalPolicy: never
```

In Desktop, open **Agent loop** in the left sidebar, choose **Official DSH agent loop** or **Codex app-server**, and save. Quit and reopen Desktop to apply the choice. Keep a native model in `agent-default-model` and set the preferred Codex model under this plugin's `model` field. When the official loop opens a session whose previous Codex model has no registered provider, it selects the native default.

In Codex mode, the model picker lists the signed-in app-server's public models and supported reasoning efforts under **Codex app-server**. The selected model and effort apply to the next turn and survive session recovery.

Billion Context can route the App Server through its own Codex launcher. Set `codexAppServer` to the installed `bili` executable and add `[codex, app-server, --listen, "stdio://"]` to `args`. The DSH-native Billion Context hook applies to model requests made by DSH Host. Each fresh Codex thread has its own proxy identity, so DSH still restores context from its Session log.

The Billion Context 0.1.219 conversation tab can use this plugin’s session-to-thread lookup. Apply the [client patch](patches/billion-context@0.1.219.patch) to that version’s installed package root with `patch -p1`, then restart Desktop. The Codex tab resolves the exact thread and waits for its first proxied request. Reapply a compatible patch after replacing the Billion Context installation.

### Config

| Field | Default | Meaning |
|---|---|---|
| `backend` | `codex` | Agent loop used at the next launch. Use `official` for DSH's built-in loop. |
| `codexAppServer` | `''` | Executable path or command name to spawn; empty prefers the bundled binary, then the `codex-app-server` command on `PATH`. |
| `codexHome` | `''` | The codex home directory for the child; empty defers to the app server's own resolution. |
| `cwd` | `''` | Working directory override. Empty uses the session workspace, then the Host directory. |
| `model` | `''` | Default Codex model. An explicit session model for the Codex provider takes priority. |
| `officialDefaultModel` | — | Native provider, model, and optional reasoning effort to use when switching back after a Codex selection became the profile default. |
| `approvalPolicy` | `'never'` | Approval policy applied to threads: `never`, `on-request`, or `untrusted` (wire values of the app-server enum). |
| `harnessTools` | `[]` | Harness tool names exposed in new Codex threads. |
| `args` | `[]` | Extra argv entries appended to the spawn command. |
| `startOnBoot` | `false` | Start the first app-server and await its handshake when the plugin loads. The first session with the same working directory claims it. An unclaimed process closes when the plugin unloads. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-codex-harness) is the exhaustive source for every accepted field.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The plugin starts one App-Server per Agent and exchanges JSON-RPC over stdio. Each turn derives its history from the current Harness Session and injects it into a temporary Codex thread. Resume and fork use the restored Session or its selected event prefix.

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: config validation, projection and factory registration. |
| [`src/agent.ts`](src/agent.ts) | `CodexFactory` and `CodexAgent`: per-agent child spawn, followups, and teardown. |
| [`src/harness.ts`](src/harness.ts) | `CodexHarnessRuntime`: JSON-RPC thread start/resume, turns, delta streaming, and bundled-binary resolution. |
| [`src/codec.ts`](src/codec.ts) | Newline-delimited JSON-RPC framing for the stdio link. |
| [`src/inbox.ts`](src/inbox.ts) | DSH inbox projection and queue lifecycle events. |
| [`src/projection.ts`](src/projection.ts) | Projection from the current Session conversation to Responses history items. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Core subsystem](../../../docs/subsystems/core.md) — how packages/core controls the agent loop: the AgentRegistry service, agent creation and ownership (AgentHandle), and the delivery/cancellation/interception contracts this bridge replaces.
- [Session projection subsystem](../../../docs/subsystems/session-projection.md) — the Session projection and recovery APIs.
- [Experimental group map](../README.md) — the sibling experimental packages and their promotion rules.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-codex-harness) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Session events for the app-server exchange

#### What the model sees

The DSH prompt assembly and `agent/pre-step` hooks run before each DSH step. Live steering also passes through `agent/pre-step` before reaching Codex. The bridge records the admitted instructions, runtime context and input in the Session and projects them into a fresh Codex thread with retained dialogue, supported attachments and paired tool calls. When resuming a legacy transcript with dialogue and no system head, the bridge records the prompt as a developer message. A stop-hook steer starts another DSH step in the same turn.

#### Token effect

Every turn sends the current history again. The bridge records reported App Server usage per response and uses the final response to anchor DSH’s context estimate.

#### KV Cache effect

Independent. Cross-turn Codex thread state is discarded. Upstream prompt caching depends on the provider and the projected input.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Tool routing** — use `harnessTools` to allow DSH capabilities. In Standard mode Codex can call those tools directly. In PTC mode Codex calls DSH’s `run_code`, whose SDK and dispatch use the same allowlist. Tools activated during execution enter the next DSH step in the same turn. DSH tool hooks run for bridged calls. Codex command, file-change and MCP items are recorded in the Session.
- **Approval scope** — `on-request` and `untrusted` route command and file-change requests through Harness approval. `never` declines received requests. Sandbox permission increases and network approval requests are declined.
- **Bundled binaries cover one platform** — only `darwin-arm64` ships bundled; other platforms must build or install `codex-app-server` and `codex-code-mode-host` from codex-rs and point `codexAppServer` at the server.
- **Experimental status** — the package is an evaluated capability without a product-support commitment; its protocol and events may change.
- **Request hooks** — DSH request and request-error listeners run at the App Server boundary. A confirmed context overflow can retry once after a listener rewrites the Session history, provided the attempt has not made a tool call or accepted steering. App Server owns its internal model requests and does not expose the DSH sampling controls or `llm/stream` middleware.
- **Context ownership** — Codex assembles its execution prompt and may compact within a turn. Subsequent turns use the logged Harness history. Server-private reasoning state and background thread activity are scoped to the temporary turn.

### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

The JSON-RPC message set is pinned by `src/codec.ts` and mirrored by `tests/fixtures/mock-codex-app-server.mjs`; keep both in sync when the app-server protocol changes.

</details>
