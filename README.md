# Magpie Live Compact

为 [Magpie](https://github.com/yetone/magpie) 网关提供的 Codex 上下文压缩插件（Layer 2 投影压缩）。基于 [codex-live-compact](https://github.com/MerkyorLynn/codex-live-compact) v0.2.2 核心算法实现，以原生异步请求钩子（Request Hook）运行，无需额外启动本地代理端口或修改 `base_url`。

English summary: Layer 2 context compaction for Codex sessions routed through Magpie. Large tool outputs are replaced with recallable Shadow previews, and completed work is folded into concise summaries via `live_compact_context` — working alongside Codex's official Layer 1 hooks and MCP.

## 功能

- **大工具输出自动归档**：超过阈值且投影后收益足够大的工具输出会自动存入本地 Shadow 库，在发往上游的请求中替换为带行号预览和 `[shadow:ingress:...]` 回读地址的紧凑文本。
- **历史原位摘要折叠（Penro 策略）**：内置 Penro 经济策略评估当前已完成工作、旧摘要的折叠收益，在合适时机通过 `<live_compact_notice>` 引导模型调用 `live_compact_context` 的 `map` / `replace` / `fold` 将早期历史原位替换为摘要。摘要支持通过 `action: "read"` 精确回读原文。
- **Layer 1 + Layer 2 协同**：可与官方 `live-compact` Codex 插件同时启用：
  - 本插件接管会话投影期间，官方 Layer 1 的 `PostToolUse` 自动让位，避免同一内容被重复处理。
  - 官方 Layer 1 的 `PreToolUse` shell 预览、`SessionStart` / `PreCompact` / `PostCompact` 会话恢复桥接继续正常工作。
  - 模型直接调用官方已注册的 `live_compact` MCP 工具即可对本插件的投影做 `map` / `replace` / `fold` / `read`，两者共享同一个 `live-compact` 状态目录，无需重复配置 MCP。
- **安全保护**：默认 `guard: "off"`，始终保护 `system`/`developer` 指令组与当前进行中的用户轮；投影失败或校验异常时自动放行原始请求、不阻断对话，被折叠原文仍存于 Shadow 可用 `read` 回读。关于为何默认 `off` 见下文「为什么默认 guard = off」。

## 安装

在 Magpie 的「插件」→「发现」中搜索 **Magpie Live Compact** 直接安装，或运行命令：

```sh
magpie plugin add github:w1207433681/magpie-live-compact
```

安装后请确保请求经过 Magpie 的自定义模型提供商（API Key / 自定义 `base_url`）：
- ChatGPT OAuth 官方订阅路由不会走本插件投影，官方订阅会话请仅使用原版 Layer 1。
- 会话请求需为无状态全量历史（Responses `input[]` 或 Chat `messages[]`，不包含 `previous_response_id` / `conversation`），这也是原版 Layer 2 的要求。

## 配置项

默认配置开箱即用，**一般不需要手动设置任何选项**：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `agents` | `["codex"]` | 仅对 Codex 会话生效；设为空数组 `[]` 则对所有客户端生效 |
| `guard` | `"off"` | 保护策略：`off`（默认，适配 Magpie 接非 OpenAI 模型，自动折叠更积极）/ `auto` / `on`（更强保护，接 ChatGPT / GPT-6 官方带签名推理时用） |
| `codexHome` | `""`（自动识别） | Codex 主目录。留空时依次使用 `CODEX_HOME` 环境变量、`~/.codex` |

如需修改选项：

```sh
magpie plugin options magpie-live-compact '{"agents":["codex"],"guard":"off"}'
```

## 为什么默认 `guard = "off"`

上游 `codex-live-compact` 从 v0.2.1 起，为保护 **GPT-6.x+ 的链式 / 签名推理**（`encrypted_content`、`reasoning_signature`、`redacted_thinking` 等 OpenAI Responses 的加密推理块），把"最后一条签名推理之前的整段历史"全部锁定为不可折叠。该逻辑只在 `project()`（Layer 2 投影）中生效。

问题在于：**通过 Magpie 网关接入非 OpenAI 模型时，请求里通常根本不存在这些签名 / 加密推理项**（本插件会话状态里 `proxy.protectedPrefix` 为 `false`）。此时 `guard="auto"` 的"签名前缀锁"既没有保护对象，又因锁定范围更宽，导致自动折叠（`replace` / `fold`）频繁撞上 `Protected range` 而失败——表现为"会话跑很久也不自动压缩"。

因此本插件默认 `guard="off"`：

- 只保留**真正必要**的保护——`system` / `developer` 指令组与**当前进行中的用户轮**永远不可折叠；被折叠的原文仍存 Shadow，可 `read` 回读。
- 让历史工具输出 / 已完成组能被正常自动折叠，恢复预期的压缩效果。

**什么时候改回 `auto` / `on`**：如果你让 Codex 走 **ChatGPT / GPT-6 官方订阅路由**（会携带签名 / 加密推理链），请把 `guard` 改回 `"auto"`（或更保守的 `"on"`），以保护跨轮推理链不被折叠破坏。

## 运行日志与诊断

插件会把投影决策写入 `<codexHome>/live-compact/magpie-live-compact.log`（单文件超过 2MB 自动重置），每行一条 JSON：

- `outcome: "projected"`：本次请求已压缩，`bytesBefore` → `bytesAfter` 为实际字节变化。
- `outcome: "unchanged"`：本次请求投影后无变化（例如尚无大工具输出），原样放行。
- `outcome: "skipped"`：本次请求未投影（如缺少会话标识的后台标题生成请求，或包含服务端会话引用 `stateful-request`），均安全放行原请求。

## 停用与卸载

- **重启或退出 Magpie**：插件会自动解除对会话的投影绑定，Layer 1 原生钩子恢复正常接管。
- **在 Magpie 界面临时关闭插件（不重启 Magpie）**：由于插件宿主进程仍在运行，可执行一次解绑脚本立即交还给 Layer 1：
  ```sh
  node /path/to/magpie-live-compact/src/unbind.mjs
  ```
- **完全卸载**：在 Magpie 插件页卸载，或执行 `magpie plugin remove magpie-live-compact`。本地已生成的 Shadow 归档和会话状态保留在 `<codexHome>/live-compact/` 下，不影响 Codex 正常使用。

## 许可与致谢

- 核心压缩算法、Penro 策略与 Shadow 归档源自 [MerkyorLynn/codex-live-compact](https://github.com/MerkyorLynn/codex-live-compact)，遵循其原始许可证（`LICENSE` 与 `LICENSE-PENRO`），详见 `NOTICE`。
- 网关钩子适配代码采用 MIT 许可证。
