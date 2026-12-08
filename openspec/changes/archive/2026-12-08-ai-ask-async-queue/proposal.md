## Why

`POST /api/v1/ai/ask` 目前是同步接口：知识库未命中时在请求链路里 `await` LLM（15s 超时），LLM 的耗时 1:1 传导为 HTTP 响应时间。压测证明（`reports/bench-01.md`：Mock LLM 13s 时 `/ai/ask` p95 = 13.02s），慢 LLM 会放大连接与 VU 占用，长尾逼近 15s 超时还会触发 503，拖累整体可用性。项目其余 LLM 调用（`ai-compose`、`ai-fix`）已走 job queue 异步化，`/ai/ask` 是唯一的同步长耗时例外，需要统一。

## What Changes

- **BREAKING**：`POST /api/v1/ai/ask` 从同步返回回答，改为提交异步任务、立即返回 `{ jobId }`。
- 新增 `GET /api/v1/ai/ask/:jobId` 轮询接口，返回任务状态与最终回答（与 `/ai/compose/:jobId`、`/ai/fix/:jobId` 形态一致）。
- 知识库命中不再在请求链路内同步返回，统一在队列 handler 中处理，前端统一走"提交 → 轮询"路径，响应契约一致。
- worker 注册新的 `ai-ask` 任务类型；handler 内先查知识库，命中直接产出 `{ answer, source: "knowledge-base" }`，未命中调用 LLM 产出 `{ answer, source: "llm" }`。
- LLM 未配置或调用失败时，任务标记 `failed`，前端轮询得到友好降级文案，不再通过 HTTP 503 表达。
- 更新前端 `askQuestion` 为异步两段式（`submitAsk` + `getAskJob`）。
- 更新现有测试（`ai.test.ts`、`ai-llm.test.ts`）以覆盖异步契约与 503 → failed 的语义迁移。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `ai-enhancements`: 「乐理问答」需求从同步改为异步任务队列 + 轮询，并调整知识库命中/LLM 兜底/降级的承载方式。

## Impact

- 后端：`backend/src/routes/ai.ts`（`/ask` 改造、新增 `/ask/:jobId`）、`backend/src/queues/handlers.ts`（注册 `ai-ask`）、`backend/src/queues/handlers/aiHandlers.ts`（新增 `askHandler`）、`backend/src/zod/ai.ts`（复用 `aiJobIdSchema`，新增 ask payload 校验）。
- 前端：`frontend/src/api/ai.ts`（`askQuestion` → `submitAsk`/`getAskJob`）。
- 测试：`tests/api/ai.test.ts`、`tests/api/ai-llm.test.ts`。
- 压测脚本：`benchs/lib/api.js` 的 `askAi` 需改为提交 + 轮询（回归验证用）。
- 依赖：复用现有 `job-queue` 基础设施（`submitJob`、`getOwnedJob`、worker、重试机制），无新增依赖。
- 兼容性：`/ai/ask` 为破坏性变更；前端当前无实际调用者，影响可控。