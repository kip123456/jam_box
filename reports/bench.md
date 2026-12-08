# JamBox 压测总结：`/ai/ask` 同步 → 异步改造

> 汇总来源：[bench-01.md](./bench-01.md)（改造前）、[bench-02.md](./bench-02.md)（改造后）。
> 两次压测使用**完全相同**的参数与 Mock LLM，唯一变量是 `/ai/ask` 的实现方式，因此对比可直接归因于本次改动。
> 原始输出：`benchs/report-ai.txt`、`benchs/report-mixed.txt`。

---

## 1. 一句话结论

`/ai/ask` 从**请求内同步调用 LLM** 改为**提交任务 + worker 异步执行 + 前端轮询**，同一压测脚本下入口响应 p95 从 **13.02s 降到 21.96ms**（约 593 倍），LLM 长尾不再传导为 HTTP 耗时，失败率维持 0%。

---

## 2. 改造前的问题（bench-01）

改造前的 AI 接口并非全部走队列，而是按耗时特性分流：

| 接口 | 模式 | 是否走队列 | 是否调 LLM |
|---|---|---|---|
| `POST /ai/ask` | **同步** | 否 | 是（15s 超时 → 503） |
| `POST /ai/check` | 同步 | 否 | 否（纯规则） |
| `POST /ai/compose` | 异步 | 是 | 是 |
| `POST /ai/fix` | 异步 | 是 | 是 |

`/ai/ask` 在请求链路内直接 `await provider.generate(...)`，导致：

1. **LLM 延迟 1:1 变成 HTTP 响应时间**——Mock LLM 设 13s 时，`ai` 场景 p95 就是 13.02s；
2. **慢请求长期占用连接/VU**——为维持到达速率必须扩 VU（bench-01 峰值 17）；
3. **503 风险**——真实 LLM 长尾若超 15s 会大面积超时；
4. **耗时两极分化**——`med=6.44ms`（`/ai/check` 极快）vs `p90=13.01s`（`/ai/ask` 极慢）。

---

## 3. 本次改动（代码层面）

### 3.1 后端

| 文件 | 改动 |
|---|---|
| `backend/src/lib/errors.ts` | 新增 `NonRetryableError` 基类与 `AskUnavailableError`，后者默认文案「AI 服务暂不可用，请稍后再试」 |
| `backend/src/queues/worker.ts` | catch 分支优先识别 `NonRetryableError`，跳过重试直接置 `failed`，避免对确定性失败做无意义重试 |
| `backend/src/zod/ai.ts` | 新增 `askPayloadSchema = askSchema.extend({ userId })`，复用既有 `question` 校验规则 |
| `backend/src/queues/handlers/aiHandlers.ts` | 新增 `askHandler(payload)`：先 `search(question)`，`score >= 0.3`（`KB_HIT_THRESHOLD`）直接返回 `source: "knowledge-base"`；否则调 LLM 返回 `source: "llm"`；未配置或失败均抛 `AskUnavailableError` |
| `backend/src/queues/handlers.ts` | 注册 `ai-ask` → `askHandler` |
| `backend/src/routes/ai.ts` | `POST /ask` 改为 `askSchema.parse` → `submitJob("ai-ask", { question, userId })` → 立即返回 `{ jobId }`；新增 `GET /ask/:jobId` → `getOwnedJob(jobId, "ai-ask", userId)` 做归属与类型校验 |

**设计要点：**
- **全部走队列**，知识库命中也不做同步快路径，契约统一；
- **不可重试错误**专门解决「LLM 未配置/超时」这类确定性失败被重试 3 次放大延迟与负载的问题；
- **错误收敛**：上游细节（状态码、密钥片段、原始输出）只进服务端日志，前端只看到友好文案；
- **无需数据库迁移**：`Job` 表是通用结构（`type: String`、`payload/result: Json`），`Job.retryCount` 已可支撑。

### 3.2 前端

| 文件 | 改动 |
|---|---|
| `frontend/src/api/ai.ts` | 删除同步 `askQuestion`，新增 `submitAsk(question): Promise<{ jobId }>` 与 `getAskJob(jobId): Promise<AiJob<AskResult>>` |
| `frontend/src/store/ai.ts` | `ask` 改为 `submitAsk` → 复用既有 `pollJob(aiApi.getAskJob, jobId)` 两段式流程，与 compose/fix 保持一致 |

> 注：规划阶段曾判断 `askQuestion` 无调用者，实际 `store/ai.ts` 有调用，已一并改造；前端 `tsc --noEmit` 通过。

### 3.3 测试与压测脚本

| 文件 | 改动 |
|---|---|
| `tests/api/ai.test.ts` | 知识库命中改为「提交 → `runJob` → 轮询断言 `source=knowledge-base`」；新增提交不触发 LLM、payload 落库、500 字符边界、404 等用例 |
| `tests/api/ai-llm.test.ts` | LLM 兜底改为异步；原「503 断言」迁移为「任务 `failed` + 友好文案 + 不含上游细节」；新增不可重试（`retryCount=0`）、未配置 LLM、他人查询 404 用例 |
| `benchs/lib/api.js` | `askAi` 改为「POST 提交拿 jobId → 循环 GET 轮询直到 success/failed」，新增 `GET /ai/ask/:jobId` 标签与业务断言 |

**覆盖率**：两个 AI 测试文件合计 **41 例全部通过**；全量 `npm test` 396 例中 395 通过，唯一失败为与本改动无关的既有 flaky 用例（`tests/unit/room-lib.test.ts` 要求 100 次随机房间号零碰撞，碰撞概率约 0.55%，单独重跑 3/3 通过）。

---

## 4. 改造后效果（bench-02）

### 4.1 前后对比（同参数：RATE=3、RAMP=5s、稳态 10s、maxVUs=200、Mock LLM 13s）

| 指标 | bench-01（同步） | bench-02（异步） | 变化 |
|---|---|---|---|
| `ai` p(95) 响应 | **13.02s** | **21.96ms** | **↓ 约 593 倍** |
| `ai` p(99) 响应 | 13.02s | 39.37ms | ↓ 约 331 倍 |
| `ai` avg 响应 | 2.39s | 11.05ms | ↓ 约 216 倍 |
| `ai` med 响应 | 6.44ms | 5.91ms | 持平（快路径本来就快） |
| `ai` 请求总数 | 106 | 1986 | ↑ 约 18.7 倍（轮询新增请求） |
| `ai` 检查总数 | 282（5 类） | 5922（9 类） | 提交+轮询两类契约纳入断言 |
| `ai` 失败率 | 0.00% | 0.00% | 持平 |
| `ai` VU 峰值 | 17 | 37 | ↑（轮询占 VU，而非等待 LLM） |
| `ai` p(95) 迭代耗时 | 13.03s | 12.44s | 基本持平（端到端仍等 LLM） |
| `mixed` p(95) 响应 | 27.18ms | 56.78ms | 同量级（亚 100ms） |

### 4.2 结果解读

1. **响应时间与 LLM 延迟彻底解耦**：提交接口只做「校验 + 落库 + 返回 jobId」，p95 从 13.02s 降到 21.96ms。LLM 再慢也不再拉长 HTTP 响应。
2. **`iteration_duration` 12.44s 印证语义正确**：一次完整问答端到端仍约 13s，但等待发生在客户端轮询循环里，而不是阻塞单次请求连接——这正是设计目标。
3. **请求数上升是预期成本**：1986 vs 106 来自每轮问答新增的多次 `GET /ai/ask/:jobId`；这类轮询极轻（读一行 Job 记录），全局 p95 仍 20ms 级，未成为新瓶颈。
4. **503 风险消除**：超时/未配置统一收敛为任务 `failed` + 友好文案，HTTP 层始终 200 + jobId，错误通过轮询状态传递。
5. **核心业务不受影响**：`mixed` p95 56.78ms 仍属健康量级，读/写/房间/分享与 AI 慢路径持续隔离。

### 4.3 本次压测的局限

- k6 输出**未按接口名分组**（脚本只配全局 `http_req_duration` 阈值，未设 `http_req_duration{name:...}`），故 bench-02 只有全局分位数，没有 bench-01 那种"分接口 p90/p95"粒度。若要该维度，需给 `benchs/lib/k6lib.js` 增加分接口子指标阈值后重跑。
- Mock LLM 为固定 13s、无抖动，真实 LLM 的长尾分布与 15s 超时边界仍需用真实网络再压一轮。

---

## 5. 遗留与后续建议

1. **修复既有 flaky 用例**：`tests/unit/room-lib.test.ts` 的「100 次随机房间号不重复」断言会随机让 `npm test` 变红，建议改为「格式合法 + 落库唯一」。
2. **补分接口压测维度**：为 AI 场景增加按接口 name 的分位数阈值，便于后续回归时精确定位新瓶颈。
3. **真实 LLM 压测**：用真实 endpoint + 抖动延迟验证超时/降级路径在真实长尾下的表现。

---

## 附：复现命令

```powershell
# AI 场景（13s 慢 LLM）
$env:START_BACKEND="1"; $env:BACKEND_URL="http://localhost:3905"; `
$env:MOCK_LLM_LATENCY_MS="13000"; $env:RATE="3"; $env:DURATION="10s"; `
$env:RAMP="5s"; $env:ACCOUNT_COUNT="6"; $env:P95_MS="14000"; `
.\bench.ps1 ai

# mixed 场景（同样 13s 慢 LLM）
$env:START_BACKEND="1"; $env:BACKEND_URL="http://localhost:3906"; `
$env:MOCK_LLM_LATENCY_MS="13000"; $env:RATE="3"; $env:DURATION="10s"; `
$env:RAMP="5s"; $env:P95_MS="14000"; `
.\bench.ps1 mixed
```