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

Nothing to install: the package bundles gzip-compressed `codex-app-server` and `codex-code-mode-host` binaries for supported platforms (currently `darwin-arm64`), inflates them into `~/.dsh/codex-harness/bin` on first load, and resolves them automatically. On other platforms, build `codex-app-server` from the OpenAI [codex-rs](https://github.com/openai/codex-rs) release and put it on `PATH`, or point `codexAppServer` at it.

### Installation

```sh
pnpm add @deepseek-ai/dsh-codex-harness
```

### Bundled binaries

The package ships `bin/codex-app-server-<platform>-<arch>.gz` and `bin/codex-code-mode-host-<platform>-<arch>.gz` and inflates both into `~/.dsh/codex-harness/bin` on first load; on an unsupported platform the resolver falls back to the `codex-app-server` command on `PATH`. The app server spawns `codex-code-mode-host` as a sibling of its own executable for shell tools, so the host is inflated under that fixed name. The bundled binaries are built from [codex-rs](https://github.com/openai/codex-rs) and are Apache-2.0 licensed; see [NOTICE](NOTICE) and [LICENSE-codex](LICENSE-codex).

### Mounting in cordis.yml

A profile that drops `dsh-agent-loop` and mounts the bridge:

```yaml
- id: agent-loop
  disabled: true

- name: '@deepseek-ai/dsh-codex-harness'
  config:
    approvalPolicy: never
```

### Config

| Field | Default | Meaning |
|---|---|---|
| `codexAppServer` | `''` | Executable path or command name to spawn; empty prefers the bundled binary, then the `codex-app-server` command on `PATH`. |
| `codexHome` | `''` | The codex home directory for the child; empty defers to the app server's own resolution. |
| `cwd` | `''` | Working directory for spawned threads; empty means the harness process directory. |
| `model` | `''` | Model passed to each thread; empty defers to the app server's configured model. |
| `approvalPolicy` | `'never'` | Approval policy applied to threads: `never`, `on-request`, or `untrusted` (wire values of the app-server enum). |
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
| [`src/harness.ts`](src/harness.ts) | `CodexHarnessRuntime`: JSON-RPC thread start/resume, turns, delta streaming, and bundled-binary resolution. |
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

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No harness tool routing** — the app server runs its own tools; harness tool plugins mounted beside this bridge do not execute and their tool schemas never reach the app server.
- **Approvals delegated to the app server** — `approvalPolicy` is forwarded to `thread/start`, and harness-side approval presentation and permission presets are not consulted; the default `never` auto-approves server-side approval requests.
- **Bundled binaries cover one platform** — only `darwin-arm64` ships bundled; other platforms must build or install `codex-app-server` and `codex-code-mode-host` from codex-rs and point `codexAppServer` at the server.
- **Experimental status** — the package is an evaluated capability without a product-support commitment; its protocol and events may change.
- **No compaction or context-service integration** — harness compaction and request-context plugins do not run; the app server owns its own context window and compaction.

### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

The JSON-RPC message set is pinned by `src/codec.ts` and mirrored by `tests/fixtures/mock-codex-app-server.mjs`; keep both in sync when the app-server protocol changes.

</details>
