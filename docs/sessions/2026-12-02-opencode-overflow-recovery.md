# 会话记录 — 2026-12-02 OpenCode 溢出恢复

本篇只记事实，不做结论性宣称。

## 背景与出处

- 原始开发会话：`ses_166d0e7b9ffeBpCjAtqVkPPkP4`，标题「本地可成长完全智能体AIAgentLocalMemory」。原文保存在 OpenCode 数据库，以及 `~/.local/share/ai-agent-local-memory/transcripts/ses_166d0e7b9ffeBpCjAtqVkPPkP4.md`。
- 2026-10-14 阶段的 proxy-SSE 帧边界问题属于**未经证实**的推测：当时观察到 transform 有输出且保留用户消息，但没有证明代理吞掉了输出，也没有排除压缩后的请求仍然超限。

## 本次改动（已证实的修复）

新增 `packages/adapter-opencode/src/overflow-classifier.ts`，为 core 的宿主无关 `getPreviousOverflow` 契约提供分类实现。修的是 adapter 侧两类真实 bug，**不动 core**：

1. **错误分类 bug。** 实测溢出大多落成 `error.name === "APIError"`（文本如 "Input is too long." / "prompt is too long: N tokens > M"），而非更罕见的 `ContextOverflowError`。早期只匹配 `ContextOverflowError`，把这些真实溢出误报成成功、假复位了 413 断路器。现在匹配 `ContextOverflowError` 或任意 provider/proxy 溢出签名，并从成对 `N tokens > M` 解析 `tokensUsed`/`tokensLimit`。

2. **消息选取 bug。** 之前取"上一条 assistant 消息"会受 in-flight 占位行干扰。现在取"最新一条可观测的 assistant 行"——即最新一条带了 `error` 或记录了 `time.completed` 的行，跳过正在运行回合的占位（既无 error 也无 completion），且不越过真实的在先 error 去回溯。非溢出 error 与 in-flight 都返回 `undefined`，只有干净完成才返回 `false`。

实现是有界的：SQL 对每个 error 字段截断到 16384 字符，token 解析用有界成对正则，避免畸形上游响应体触发二次回溯。该 SQL 与内存回归测试逐字共享。

此外，溢出既然已被持久化就是事实，分类因此**不再以 `compaction.auto: false` 为前提**——这改掉了旧文档里"仅 `ContextOverflowError`"和"`auto !== false` 就返回 undefined"的两处过时说法。

## 验证结果与边界

- 34 项测试通过，含原压缩器的 8 项快照、代理错误分类、真实查询跳过占位记录、上下文收缩和超长异常体压力测试。
- Build #312 已部署到本机插件缓存；核心压缩函数未修改。
- 在临时 HOME/XDG 环境运行实际 OpenCode 1.18.21，仅加载本插件：新会话通过本机代理返回 `MEMORY_PROBE_OK`。
- 将原大会话的消息、内容片段、181 个 compartments 及相关记忆复制到临时数据库后，通过同一本机代理运行 Claude，返回 `MEMORY_BOUNDARY_OK`，正常 `stop`，实际输入加缓存写入计数为 107147 tokens。原数据库未写入测试消息。
- 测试最初的 `steps: 1` 触发 OpenCode 在请求末尾追加助手侧 "MAXIMUM STEPS REACHED" 提示，Claude 因不支持 assistant prefill 拒绝；截获请求确认后移除测试限制即正常。此为测试配置问题，没有据此修改插件或声称原故障由该机制导致。
- 隔离实测禁用了工具、未加载其他插件，因此证明本插件在原大会话副本上能回复，但不代表所有生产配置和所有 provider 已覆盖。GPT 加密 reasoning 验证失败是另一种错误，本次不会将它误判为上下文超限，也没有声称修复该错误。
