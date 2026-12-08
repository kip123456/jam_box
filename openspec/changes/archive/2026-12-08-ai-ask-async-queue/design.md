## Context

- 当前 `POST /ai/ask` 在路由层同步执行：先 `search(question)` 查知识库，未命中再 `provider.generate(...)`（`timeoutMs: 15_000`），失败映射为 HTTP 503。见 [ai.ts](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L78-L110)。
- 已有 job queue 基础设施：[client.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/client.ts) 的 `submitJob` / `getOwnedJob`，worker 见 [worker.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts)，handler 注册表见 [handlers.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers.ts)。
- worker 约束：`TASK_TIMEOUT_MS=120s`、最多重试 `maxRetries`（1s/2s/4s 递增）、`publicErrorMessage` 已把 `AIValidationError`/`LLMOutputError` 收敛为通用文案。
- `ai-compose`/`ai-fix` 已是「路由 submitJob → `GET /:jobId` 轮询」形态，`ai-ask` 与之对齐。
- 前端 [ai.ts](file:///c:/Users/10031/code/jam_box/frontend/src/api/ai.ts#L78-L81) 的 `askQuestion` 同步消费，当前无调用者。

## Goals / Non-Goals

**Goals:**
- `/ai/ask` 提交在毫秒级返回 `{ jobId }`，LLM/知识库检索耗时全部移出 HTTP 请求链路。
- 复用现有 job queue，任务形态、轮询接口、错误语义与 compose/fix 一致。
- 知识库命中与 LLM 兜底都在 handler 内完成，前端统一「提交 → 轮询」。
- 降级从 HTTP 503 迁移为任务 `failed` + 友好文案。

**Non-Goals:**
- 不引入流式返回（SSE/WebSocket）；本次只做轮询拿最终结果。
- 不改动 compose/fix 的实现。
- 不新增数据库表或迁移；`Job` 表已能存 `payload`/`result`。
- 不做多轮会话历史持久化（现有前端保留最近 N 轮的策略不变，仍由客户端拼装）。

## Decisions

### D1：任务 payload 与结果结构
- 提交 payload：`{ question: string, userId: string }`。`userId` 用于 `getOwnedJob` 归属校验（与 compose/fix 一致，避免越权轮询他人任务）。
- 结果 `result`：`{ answer: string, source: "knowledge-base" | "llm" }`，与现有 `AskResult` 结构一致，前端复用。
- 理由：最小侵入，前端结果类型无需改动；归属校验阻止 jobId 探测。

### D2：知识库检索位置——移入 handler
- 路由只做 `askSchema.parse` + 生成 `userId` + `submitJob("ai-ask", payload)`，不查知识库。
- handler 内先 `search(question)`，`score >= KB_HIT_THRESHOLD`（0.3）直接产出 `source: "knowledge-base"` 并返回；否则调用 LLM。
- 理由：满足「全部走队列」的统一契约；KB 命中虽变慢（多一次 worker 轮询周期，约 ≤2s），但契约一致、实现简单。若后续对 KB 延迟敏感，可再引入同步快路径（本次非目标）。

### D3：降级与超时的表达
- handler 中 `provider` 为 null（未配置）或 `LLMError`/`LLMOutputError` 时抛出**专用不可重试错误**（如新增 `AskUnavailableError`），`publicErrorMessage` 对其输出「AI 服务暂不可用，请稍后再试」。
- 关键：worker 对普通 `Error` 会重试 3 次，但对「LLM 未配置」这类确定性失败重试无意义且放大延迟。方案是让 handler 在不可用时抛出一个 worker 能识别为「不重试」的错误，或在 handler 内直接返回一个标记 failed 的分支。
  - 备选 A：新增不可重试错误类型，在 `runJob` catch 中对其实例跳过重试直接 failed。
  - 备选 B：不改 worker，接受 3 次无意义重试（最坏 ~7s 额外 + 3×15s LLM 超时）。不可接受。
  - 采用 A：在 `worker.ts` 增加对 `AskUnavailableError`/通用 `NonRetryableError` 的识别，跳过重试逻辑，直接置 failed。
- LLM 15s 超时属于 `LLMError`，也归入不可重试（避免对持续超时的上游反复打 3 次），降级为 failed + 友好文案。
- 理由：语义正确、避免放大延迟与负载；改动集中在 worker catch 分支，影响面小。

### D4：轮询接口
- `GET /api/v1/ai/ask/:jobId`：`aiJobIdSchema.parse(params)` → `getOwnedJob(jobId, "ai-ask", req.user!.id)` → `res.json(job)`。
- 与 compose/fix 完全同构，直接复用 `getOwnedJob`（已含类型与归属校验，不存在时 404）。
- 理由：一致性与复用。

### D5：前端 API 形态
- 将 `askQuestion` 替换为 `submitAsk(question): Promise<{ jobId }>` 与 `getAskJob(jobId): Promise<AiJob<AskResult>>`，复用 `AiJob`/`AskResult` 类型。
- 理由：与 compose/fix 的 `submitCompose`/`getComposeJob` 命名风格一致。

### D6：测试调整
- `ai.test.ts` 的知识库命中用例：改为「提交 → 手动 `runJob` 或轮询 worker → 结果 source=knowledge-base」。
- `ai-llm.test.ts` 的 LLM 兜底用例：改为提交任务后 `mocks.generate` 被调用，任务最终 success 且 `source=llm`；失败用例改为任务最终 failed 且 `error` 为友好文案、不含上游细节。
- 新增：任务归属校验（他人 jobId → 404）、未配置 LLM → failed 不重试。
- 理由：契约变更需同步测试，保持行为可验证。

## Risks / Trade-offs

- [知识库命中从 <500ms 变慢到一次 worker 轮询周期] → 接受：契约统一优先；worker `POLL_INTERVAL_MS=2000`，最坏约 2s。若产品强要求即时 KB 回答，可后续加同步快路径（会破坏"统一队列"一致性，留待评估）。
- [前端若已有隐藏的同步调用假设] → 已确认 `askQuestion` 无调用者；本轮同时改 API 层，未来接入方按新两段式使用。
- [worker 重试语义改动可能影响 compose/fix] → 新增的不可重试错误类型仅对 ai-ask 抛出；compose/fix 仍走原有重试，保持默认行为不变。
- [120s 任务超时与 15s LLM 超时并存] → LLM 15s 超时先触发并归入不可重试，不会撞到 120s 任务超时。
- [破坏性变更外部调用方] → 项目内无其他调用者；文档/测试同步更新。属 BREAKING，记录在 proposal。

## Migration Plan

1. 后端先行：新增 `askHandler`、注册 `ai-ask`、改造 `/ask` 与新增 `/ask/:jobId`、引入不可重试错误处理。
2. 同步更新前端 API 与测试，保证同一提交内一致。
3. 压测脚本 `benchs/lib/api.js` 的 `askAi` 改为提交 + 轮询，用 Mock LLM 回归验证 p95 从 13s 降至毫秒级提交延迟。
4. 回滚：还原 `/ask` 路由、移除 `ai-ask` 注册与 handler 即可；Job 表中遗留的 `ai-ask` 历史任务不影响其他类型。