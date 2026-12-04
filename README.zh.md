---
description: "通过 OpenAI codex-app-server 二进制驱动 harness Agent——模型上下文、工具与审批均由 app server 负责——供本桥接的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-codex-harness

[English](README.md) | 中文

## 概述

`codex-harness` 用 OpenAI codex-app-server 二进制替换默认 agent 循环：每个 harness Agent 都通过一个派生的 `codex-app-server` 子进程运行，由后者负责模型上下文、工具与审批，而 harness 把双方的交互流式写入持久化的 Session 事件。当你需要端到端的 Codex 语义（包括 Codex 侧的工具执行与审批策略）时选择本包；需要 harness 工具路由、harness 审批呈现或 harness 上下文压缩时不要使用——这些能力本桥接均不提供。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

### 前置条件

无需安装：本包内置了受支持平台的 gzip 压缩 `codex-app-server` 与 `codex-code-mode-host` 二进制（目前为 `darwin-arm64`），首次加载时自动解压到 `~/.dsh/codex-harness/bin` 并解析。其他平台请从 OpenAI [codex-rs](https://github.com/openai/codex-rs) 发行版构建 `codex-app-server` 并放入 `PATH`，或通过 `codexAppServer` 指向它。

### 安装

```sh
pnpm add @deepseek-ai/dsh-codex-harness
```

### 内置二进制

本包随附 `bin/codex-app-server-<platform>-<arch>.gz` 与 `bin/codex-code-mode-host-<platform>-<arch>.gz`，首次加载时一并解压到 `~/.dsh/codex-harness/bin`；在不支持的平台上，解析器回退到 `PATH` 上的 `codex-app-server` 命令。app server 会在自身可执行文件旁以固定名称拉起 `codex-code-mode-host` 来执行 shell 工具，因此该二进制按该名称解压。内置二进制由 [codex-rs](https://github.com/openai/codex-rs) 构建，按 Apache-2.0 许可分发；详见 [NOTICE](NOTICE) 与 [LICENSE-codex](LICENSE-codex)。

### 在 cordis.yml 中挂载

一个停用 `dsh-agent-loop` 并挂载本桥接的 profile：

```yaml
- id: agent-loop
  disabled: true

- name: '@deepseek-ai/dsh-codex-harness'
  config:
    approvalPolicy: never
```

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `codexAppServer` | `''` | 要派生的可执行文件路径或命令名；为空时优先使用内置二进制，其次使用 `PATH` 上的 `codex-app-server` 命令。 |
| `codexHome` | `''` | 子进程使用的 codex home 目录；为空则交给 app server 自行解析。 |
| `cwd` | `''` | 派生线程的工作目录；为空表示 harness 进程目录。 |
| `model` | `''` | 传给每个线程的模型；为空则采用 app server 配置的模型。 |
| `approvalPolicy` | `'never'` | 应用于线程的审批策略：`never`、`on-request` 或 `untrusted`（app-server 枚举的线上取值）。 |
| `args` | `[]` | 追加到 spawn 命令的额外 argv 项。 |

生成式[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-codex-harness)是每个可接受字段的权威来源。

-----

<a id="understand-the-implementation"></a>
## 理解实现

本插件替换 agent 循环：`apply` 向 `ctx.agents` 注册一个 `CodexFactory`，它为每个 Agent 派生一个 `codex-app-server` 子进程，并通过 stdio 使用换行分隔的 JSON-RPC 通信。app server 拥有模型上下文、工具与审批；harness 把每次 followup 转发给子进程，并把 app server 的通知投影为持久化的 Session 事件，线程标识由 `codexThread` 投影折叠保存，使 Session 在重启后能恢复对应的 Codex 线程。

<details>
<summary>实现细节——点击展开</summary>

### 源码结构

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：配置校验、投影与工厂注册。 |
| [`src/agent.ts`](src/agent.ts) | `CodexFactory` 与 `CodexAgent`：按 Agent 派生子进程、followup 与清理。 |
| [`src/harness.ts`](src/harness.ts) | `CodexHarnessRuntime`：JSON-RPC 线程启动/恢复、轮次、增量流与内置二进制解析。 |
| [`src/codec.ts`](src/codec.ts) | stdio 链路的换行分隔 JSON-RPC 帧处理。 |
| [`src/projection.ts`](src/projection.ts) | 基于 `codex-harness/thread/started` 的 `codexThread` Session 投影。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [核心子系统](../../../docs/subsystems/core.zh.md) — packages/core 如何控制 agent 循环：AgentRegistry 服务、agent 创建与所有权（AgentHandle），以及本桥接所替换的投递/取消/拦截契约。
- [Session 投影子系统](../../../docs/subsystems/session-projection.zh.md) — `codexThread` 定义所接入的投影缝隙。
- [实验包分组地图](../README.zh.md) — 同组实验包及其晋升规则。
- [生成式配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-codex-harness) — 每个可接受配置字段及其源码声明。

-----

<a id="model-experience"></a>
## 模型体验

### app-server 交互的 Session 事件

#### 模型可见内容

harness 不编写任何自有提示词：每次 followup 都原样转发给 app server，并作为 `user/message` Session 事件记录；app server 的 assistant 增量流回写为 `assistant/message` 事件。app server 的模型选择盖章在 `model/selection`，其线程标识记录在 `codex-harness/thread/started`。

#### Token 影响

零直接影响。harness 不组装请求、不计费 token；提示词组装与 token 计量均由 app server 负责，harness 既不计量也不记录。

#### KV Cache 影响

独立。harness 不发出 dsh-llm 请求，因此不创建也不失效任何 KV-cache 条目；app server 自身的上下文缓存位于 harness 之外。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **不提供 harness 工具路由** — 工具由 app server 自行运行；与本桥接并排挂载的 harness 工具插件不会执行，其工具 schema 也不会送达 app server。
- **审批委托给 app server** — `approvalPolicy` 被转发到 `thread/start`，harness 侧的审批呈现与权限预设不会被查询；默认的 `never` 会自动批准服务端发来的审批请求。
- **内置二进制仅覆盖一个平台** — 只有 `darwin-arm64` 随附内置二进制；其他平台需从 codex-rs 构建或安装 `codex-app-server` 与 `codex-code-mode-host`，并通过 `codexAppServer` 指向服务端。
- **实验状态** — 本包是评估中的能力，没有产品支持承诺；其协议与事件可能变更。
- **不集成压缩或上下文服务** — harness 压缩与请求上下文插件不运行；上下文窗口与压缩由 app server 自行管理。

### 开发备注

<details>
<summary>维护者细节——点击展开</summary>

JSON-RPC 消息集合由 `src/codec.ts` 固定，并由 `tests/fixtures/mock-codex-app-server.mjs` 镜像；当 app-server 协议变化时请保持二者同步。

</details>
