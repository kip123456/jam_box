## 1. 后端：不可重试错误与 worker 支持

- [x] 1.1 在 `backend/src/lib/llm.ts`（或新建 `backend/src/lib/errors.ts`）新增 `NonRetryableError` / `AskUnavailableError`，提供友好的 `publicMessage`，验证：`tsc --noEmit` 通过
- [x] 1.2 在 `backend/src/queues/worker.ts` 的 catch 分支识别不可重试错误，跳过重试直接置 failed，验证：新增单测模拟不可重试错误时 `job.status` 直接为 failed、`retryCount` 不递增

## 2. 后端：ai-ask handler

- [x] 2.1 在 `backend/src/zod/ai.ts` 新增 ask payload 校验 `askPayloadSchema`（`question` + `userId`），复用 `askSchema.question` 规则
- [x] 2.2 在 `backend/src/queues/handlers/aiHandlers.ts` 新增 `askHandler`：先 `search(question)`，`score >= KB_HIT_THRESHOLD` 返回 `{ answer, source: "knowledge-base" }`，否则调 LLM 返回 `{ answer, source: "llm" }`；provider 为 null 或 LLM 失败抛 `AskUnavailableError`，验证：单测覆盖 KB 命中、LLM 命中、未配置 LLM 三路径
- [x] 2.3 确认 handler 不把 LLM 原始输出写入 result，失败仅透出友好文案，验证：单测断言 `job.error` 不含上游细节

## 3. 后端：路由改造

- [x] 3.1 改造 `POST /api/v1/ai/ask`：`askSchema.parse` → `submitJob("ai-ask", { question, userId })` → 立即返回 `{ jobId }`，验证：接口测试断言响应含 `jobId` 且未调用 `mocks.generate`
- [x] 3.2 新增 `GET /api/v1/ai/ask/:jobId`：`aiJobIdSchema` + `getOwnedJob(jobId, "ai-ask", userId)`，验证：接口测试断言 owner 可查、他人查询返回 404
- [x] 3.3 在 `backend/src/queues/handlers.ts` 的 `registerAll` 注册 `ai-ask` → `askHandler`，验证：worker 启动日志 `registered handlers` 含 `ai-ask`

## 4. 前端 API

- [x] 4.1 将 `frontend/src/api/ai.ts` 的 `askQuestion` 替换为 `submitAsk(question): Promise<{ jobId }>` 与 `getAskJob(jobId): Promise<AiJob<AskResult>>`，验证：`frontend` 构建/类型检查通过，无残留 `askQuestion` 引用

## 5. 测试更新

- [x] 5.1 更新 `tests/api/ai.test.ts` 知识库命中用例为异步：提交 → 执行 → 断言 `source=knowledge-base`，验证：`npm test -- ai.test` 通过
- [x] 5.2 更新 `tests/api/ai-llm.test.ts` LLM 兜底用例为异步，并将 503 断言迁移为「任务 failed + 友好文案 + 不含上游细节」，验证：`npm test -- ai-llm.test` 通过
- [x] 5.3 补充归属校验与不可重试用例，验证：新增用例通过

## 6. 压测脚本与回归

- [x] 6.1 将 `benchs/lib/api.js` 的 `askAi` 改为「提交 + 轮询直到 success/failed」，验证：`node --check benchs/lib/api.js` 通过
- [x] 6.2 用 Mock LLM 13s 跑 `bench.ps1 ai`，验证：`POST /ai/ask` 提交 p95 降至毫秒级、检查通过率 100%、报告更新
- [x] 6.3 运行全量后端测试，验证：`npm test` 全绿
  - 实际：396 例中 395 通过，唯一失败为 `tests/unit/room-lib.test.ts` 的「100 次房间号不重复」随机碰撞断言（`Math.random()` 取 90 万号段，100 次取样碰撞概率约 0.55%），与本次改动无关；单独重跑该文件 3/3 通过，确认为既有 flaky 用例。