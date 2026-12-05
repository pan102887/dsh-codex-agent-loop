---
description: "通过 OpenAI codex-app-server 二进制驱动 harness Agent——模型上下文、工具与审批均由 app server 负责——供本桥接的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-codex-harness

[English](README.md) | 中文

## 概述

在 Harness Desktop 中使用 Codex 循环，支持会话恢复、工具结果和受支持的附件。Codex 组装提示词并管理上下文。Harness 展示工具活动、处理受支持的审批，并负责执行显式暴露的 Harness 工具。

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

在 profile 的 `cordis.patch.yml` 中加入以下配置，由本插件选择 Agent 循环：

```yaml
- id: agent-loop
  disabled: true

- insert:
    - id: codex-harness
      name: '@deepseek-ai/dsh-codex-harness'
      config:
        approvalPolicy: never
```

在 Desktop 打开 **插件 → Agent 循环**，选择 **官方 DSH Agent 循环**或 **Codex app-server**并保存。退出并重新打开 Desktop 即可切换。在 `agent-default-model` 中保留官方循环使用的模型，通过本插件的 `model` 字段配置 Codex 首选模型。官方循环打开旧会话时，如果原 Codex 模型的提供方未注册，就会选择官方循环的默认模型。

在 Codex 模式下，模型选择器的 **Codex app-server** 分组会列出已登录账号可用的公开模型和推理等级。所选模型与推理等级会用于下一轮，并在恢复会话时保留。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `backend` | `codex` | 下次启动使用的 Agent 循环。使用 `official` 选择 DSH 内置循环。 |
| `codexAppServer` | `''` | 要派生的可执行文件路径或命令名；为空时优先使用内置二进制，其次使用 `PATH` 上的 `codex-app-server` 命令。 |
| `codexHome` | `''` | 子进程使用的 codex home 目录；为空则交给 app server 自行解析。 |
| `cwd` | `''` | 工作目录覆盖值。为空时使用会话工作区，其次使用 Host 进程目录。 |
| `model` | `''` | 默认 Codex 模型。会话明确选择的 Codex 模型优先。 |
| `officialDefaultModel` | — | Codex 模型被保存为 profile 默认项后，切回官方循环时使用的原生提供方、模型和可选推理等级。 |
| `approvalPolicy` | `'never'` | 应用于线程的审批策略：`never`、`on-request` 或 `untrusted`（app-server 枚举的线上取值）。 |
| `harnessTools` | `[]` | 向新 Codex 线程暴露的 Harness 工具名。 |
| `args` | `[]` | 追加到 spawn 命令的额外 argv 项。 |
| `startOnBoot` | `false` | 加载插件时启动首个 app-server 并等待握手。首个工作目录相同的会话复用该进程。卸载插件时关闭尚未分配的进程。 |

生成式[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-codex-harness)是每个可接受字段的权威来源。

-----

<a id="understand-the-implementation"></a>
## 理解实现

插件为每个 Agent 启动一个 App-Server，通过 stdio 收发 JSON-RPC。每轮从当前 Harness Session 推导历史并注入临时 Codex 线程。续聊和分叉分别使用恢复后的 Session 和选定的事件前缀。

<details>
<summary>实现细节——点击展开</summary>

### 源码结构

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：配置校验、投影与工厂注册。 |
| [`src/agent.ts`](src/agent.ts) | `CodexFactory` 与 `CodexAgent`：按 Agent 派生子进程、followup 与清理。 |
| [`src/harness.ts`](src/harness.ts) | `CodexHarnessRuntime`：JSON-RPC 线程启动/恢复、轮次、增量流与内置二进制解析。 |
| [`src/codec.ts`](src/codec.ts) | stdio 链路的换行分隔 JSON-RPC 帧处理。 |
| [`src/projection.ts`](src/projection.ts) | 将当前 Session 会话投影为 Responses 历史项。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [核心子系统](../../../docs/subsystems/core.zh.md) — packages/core 如何控制 agent 循环：AgentRegistry 服务、agent 创建与所有权（AgentHandle），以及本桥接所替换的投递/取消/拦截契约。
- [Session 投影子系统](../../../docs/subsystems/session-projection.zh.md) — Session 投影与恢复接口。
- [实验包分组地图](../README.zh.md) — 同组实验包及其晋升规则。
- [生成式配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-codex-harness) — 每个可接受配置字段及其源码声明。

-----

<a id="model-experience"></a>
## 模型体验

### app-server 交互的 Session 事件

#### 模型可见内容

每次请求前，桥接用 `session.deriveMessages()` 投影 Codex 历史，包括日志中的指令、对话、支持的附件和配对的工具调用与结果。本轮的新输入只发送一次，执行结果写回同一份 Session 日志。

#### Token 影响

App-Server 为投影后的历史和新回合计量。每轮重新发送当前历史。

#### KV Cache 影响

独立。Codex 的线程状态按回合释放，上游提示词缓存取决于提供方和投影后输入。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **工具路由** — 使用 `harnessTools` 指定可暴露的 Harness 工具。新 Codex 线程收到这些工具的 schema，调用沿用 Harness 执行器及其校验。桥接回传文本结果，并记录 Codex 命令、文件修改及 MCP 事件。
- **审批范围** — `on-request` 和 `untrusted` 将命令与文件修改请求交给 Harness 审批。`never` 拒绝收到的请求。沙箱权限扩展和网络审批请求会被拒绝。
- **内置二进制仅覆盖一个平台** — 只有 `darwin-arm64` 随附内置二进制；其他平台需从 codex-rs 构建或安装 `codex-app-server` 与 `codex-code-mode-host`，并通过 `codexAppServer` 指向服务端。
- **实验状态** — 本包是评估中的能力，没有产品支持承诺；其协议与事件可能变更。
- **上下文归属** — Codex 组装执行提示词，并可在回合内压缩。下一轮仍从 Harness 日志读取历史。服务端内部推理状态和后台线程活动限于临时回合。

### 开发备注

<details>
<summary>维护者细节——点击展开</summary>

JSON-RPC 消息集合由 `src/codec.ts` 固定，并由 `tests/fixtures/mock-codex-app-server.mjs` 镜像；当 app-server 协议变化时请保持二者同步。

</details>
