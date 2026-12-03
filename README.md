---
description: "Drive harness Agents through the OpenAI codex-app-server binary — the app server owns model context, tools, and approvals — for users and maintainers of the bridge."
kind: "package-reference"
---

# @deepseek-ai/dsh-codex-harness

English | [中文](README.zh.md)

## Summary

`codex-harness` replaces the default agent loop with the OpenAI codex-app-server binary: every harness Agent runs through a spawned `codex-app-server` child that owns the model context, tools, and approvals, while the harness streams the exchange into durable Session events. Choose it when you want Codex semantics end to end, including Codex-side tool execution and approval policy; skip it when you need harness tool routing, harness approval presentation, or harness context compaction, which this bridge does not provide.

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

The `codex-app-server` binary from the OpenAI [codex-rs](https://github.com/openai/codex-rs) release must be reachable, either on `PATH` under the default name or at the configured `codexAppServer` path.

### Installation

```sh
pnpm add @deepseek-ai/dsh-codex-harness
```

### Mounting in cordis.yml

A profile that drops `dsh-agent-loop` and mounts the bridge:

```yaml
- id: agent-loop
  disabled: true

- name: '@deepseek-ai/dsh-codex-harness'
  config:
    codexAppServer: codex-app-server
    approvalPolicy: never
```

### Config

| Field | Default | Meaning |
|---|---|---|
| `codexAppServer` | `'codex-app-server'` | The `codex-app-server` executable name or path to spawn. |
| `codexHome` | `''` | The codex home directory for the child; empty defers to the app server's own resolution. |
| `cwd` | `''` | Working directory for spawned threads; empty means the harness process directory. |
| `model` | `''` | Model passed to each thread; empty defers to the app server's configured model. |
| `approvalPolicy` | `'onFailure'` | Approval policy applied to threads: `askForApproval`, `onFailure`, or `never`. |
| `args` | `[]` | Extra argv entries appended to the spawn command. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-codex-harness) is the exhaustive source for every accepted field.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The plugin replaces the agent loop: `apply` registers a `CodexFactory` with `ctx.agents` that spawns one `codex-app-server` child per Agent and speaks newline-delimited JSON-RPC over stdio. The app server owns the model context, tools, and approvals; the harness forwards each followup to the child and projects the app server's notifications into durable Session events, with the thread identity folded by the `codexThread` projection so sessions recover their Codex thread across restarts.

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: config validation, projection and factory registration. |
| [`src/agent.ts`](src/agent.ts) | `CodexFactory` and `CodexAgent`: per-agent child spawn, followups, and teardown. |
| [`src/harness.ts`](src/harness.ts) | `CodexHarnessRuntime`: JSON-RPC thread start/resume, turns, and delta streaming. |
| [`src/codec.ts`](src/codec.ts) | Newline-delimited JSON-RPC framing for the stdio link. |
| [`src/projection.ts`](src/projection.ts) | The `codexThread` session projection over `codex-harness/thread/started`. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Core subsystem](../../../docs/subsystems/core.md) — how packages/core controls the agent loop: the AgentRegistry service, agent creation and ownership (AgentHandle), and the delivery/cancellation/interception contracts this bridge replaces.
- [Session projection subsystem](../../../docs/subsystems/session-projection.md) — the projection seam the `codexThread` definition plugs into.
- [Experimental group map](../README.md) — the sibling experimental packages and their promotion rules.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-codex-harness) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Session events for the app-server exchange

#### What the model sees

The harness writes no prompt text of its own: each followup is forwarded to the app server verbatim and logged as a `user/message` Session event, and the app server's assistant deltas stream back as an `assistant/message` event. The app server's model choice is stamped in `model/selection` and its thread identity in `codex-harness/thread/started`.

#### Token effect

Zero-direct. The harness assembles no request and charges no tokens; the app server owns prompt assembly and its own token accounting, which the harness neither meters nor logs.

#### KV Cache effect

Independent. The harness makes no dsh-llm request, so it creates no KV-cache entries and invalidates none; the app server's own context caching is outside the harness.

-----

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **No harness tool routing** — the app server runs its own tools; harness tool plugins mounted beside this bridge do not execute and their tool schemas never reach the app server.
- **Approvals delegated to the app server** — `approvalPolicy` is forwarded to `thread/start`, and harness-side approval presentation and permission presets are not consulted.
- **Requires the `codex-app-server` binary** — the bridge is unusable without an OpenAI codex-rs `codex-app-server` executable; there is no built-in fallback or harness-side substitute.
- **Experimental status** — the package is an evaluated capability without a product-support commitment; its protocol and events may change.
- **No compaction or context-service integration** — harness compaction and request-context plugins do not run; the app server owns its own context window and compaction.

### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

The JSON-RPC message set is pinned by `src/codec.ts` and mirrored by `tests/fixtures/mock-codex-app-server.mjs`; keep both in sync when the app-server protocol changes.

</details>
