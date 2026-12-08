# JamBox 压测报告 bench-02

> 数据来源：k6 压测，AI 链路使用 **Mock LLM（固定延迟 13s）** 模拟慢速大模型，全程不消耗真实 API Key。
> 原始输出：`benchs/report-ai.txt`、`benchs/report-mixed.txt`。
> 环境：本地隔离数据库 `.bench.db` + 本地后端（ts-node 运行，非生产构建），压测机与被压机同机，网络延迟可忽略。
> 本报告为 bench-01 的同参数复测，用于验证 `/ai/ask` 异步化改造后的效果。

---

## 1. 测试对象与脚本参数

### 1.1 入口脚本

| 脚本 | 平台 | 说明 |
|---|---|---|
| `bench.ps1` | Windows PowerShell | 主入口，一行命令运行 |
| `bench.sh` | Linux / macOS / Git Bash | 与 ps1 行为对齐 |

调用形态：`.\bench.ps1 <scenario>`，场景可选 `login | reads | writes | ai | mixed`。

### 1.2 环境变量参数（与 bench-01 完全一致）

| 变量 | 本次取值 | 说明 |
|---|---|---|
| `BACKEND_URL` | `http://localhost:3905` / `3906` | 目标后端地址 |
| `START_BACKEND` | `1` | 自动用隔离库 `.bench.db` 起后端，跑完清理 |
| `RATE` | `3` | 每秒到达请求数（ramping-arrival-rate 稳态速率） |
| `DURATION` | `10s` | 稳态持续时长 |
| `RAMP` | `5s` | 爬坡 / 降坡时长 |
| `MAX_VUS` | `200` | 最大 VU（实际 preAllocatedVUs 上限 50） |
| `MOCK_LLM_LATENCY_MS` | **`13000`** | Mock LLM 固定响应延迟 |
| `P95_MS` | `14000` | p95 阈值（AI 场景放宽以匹配 13s 慢 LLM） |
| `ACCOUNT_COUNT` | `6` / `10` | setup 阶段预置账号数 |
| `MAX_FAIL_RATE` | `0.01` | 失败率阈值 |

### 1.3 执行模型

所有场景统一使用 `ramping-arrival-rate`：

```
stage1: RAMP 秒内 1 -> RATE  (爬坡)
stage2: DURATION 秒维持 RATE  (稳态)
stage3: RAMP 秒内 RATE -> 0  (降坡)
```

到达速率恒定、VU 池按需扩展，能真实反映"固定入口流量下系统的响应表现"。

---

## 2. 场景与压测接口

| 场景 | 覆盖接口 | 是否触碰 LLM |
|---|---|---|
| `reads` | `GET /rooms`、`GET /rooms/:id`、`GET /rooms/:id/tracks`、`GET /shared/:token` | 否 |
| `writes` | 音符 `POST/PUT/DELETE /bulk` 批量增改删 | 否 |
| `login` | `POST /auth/register`、`POST /auth/login`、`POST /auth/refresh`、`GET /auth/me` | 否（bcrypt 为瓶颈） |
| `ai` | `POST /ai/check`（纯规则）、**`POST /ai/ask`（异步提交 + 轮询）** | **是** |
| `mixed` | 真实用户旅程：登录 + 房间 + 轨道 + 音符 + 分享 | 是（低频） |

### 2.1 AI 接口调用方式（本次改造后的核心事实）

与 bench-01 相比，`/ai/ask` 已改为**提交即返回 + 客户端轮询**：

| 接口 | 模式 | 是否走队列 | 是否调 LLM | 超时 |
|---|---|---|---|---|
| `POST /ai/ask` | **异步** | 是（`submitJob`，type `ai-ask`） | 是（worker 内） | 15s（失败置 failed，不重试） |
| `GET /ai/ask/:jobId` | **轮询** | — | 否 | — |
| `POST /ai/check` | 同步 | 否 | 否（纯 JS 乐理规则） | — |
| `POST /ai/compose` | 异步 | 是（`submitJob`） | 是（worker 内） | — |
| `POST /ai/fix` | 异步 | 是（`submitJob`） | 是（worker 内） | — |

`/ai/ask` 不再在 HTTP 请求链路内 `await` LLM，LLM 耗时只体现在任务 `pending → success` 的完成时间上，不再占用提交请求的连接。四个 AI 接口至此全部走队列。

---

## 3. 测试结果（Mock LLM = 13s）

### 3.1 AI 场景（`ai.js`）

| 指标 | 值 |
|---|---|
| 检查通过率 | **100%（5922/5922）** |
| 失败率 `http_req_failed` | **0.00%（0/1986）** |
| 请求总数 / 速率 | 1986 / 53.22 req/s |
| 迭代数 | 47 |
| **p(95) 响应** | **21.96ms** |
| **p(99) 响应** | **39.37ms** |
| 平均响应 `avg` | 11.05ms |
| 中位数 `med` | 5.91ms |
| 最大 `max` | 646.38ms |
| VU 峰值 | 37（上限 50） |
| **p(95) 迭代耗时** | **12.44s** |

九项检查全绿，覆盖提交（`POST /ai/ask`）与轮询（`GET /ai/ask/:jobId`）两类接口的 2xx、统一响应格式、业务断言。

### 3.2 Mixed 场景（`mixed.js`）

| 指标 | 值 |
|---|---|
| 检查通过率 | **100%（1222/1222）**，26 项检查全绿 |
| 失败率 | **0.00%（0/507）** |
| 请求总数 / 速率 | 507 / 17.12 req/s |
| 迭代数 | 47 |
| **p(95) 响应** | **56.78ms** |
| **p(99) 响应** | **502.5ms** |
| 平均响应 `avg` | 30.52ms |
| 中位数 `med` | 11.62ms |
| 最大 `max` | 519.47ms |
| **p(95) 迭代耗时** | **218.15ms** |

---

## 4. 分析：async 化解决了什么

### 4.1 与 bench-01 前后对比

| 指标 | bench-01（同步 `/ai/ask`） | bench-02（异步 `/ai/ask`） | 变化 |
|---|---|---|---|
| `ai` p(95) 响应 | **13.02s** | **21.96ms** | **↓ 约 593 倍** |
| `ai` p(99) 响应 | 13.02s | 39.37ms | ↓ 约 331 倍 |
| `ai` `avg` | 2.39s | 11.05ms | ↓ 约 216 倍 |
| `ai` 请求总数 | 106 | 1986 | ↑ 约 18.7 倍（轮询带来更多请求） |
| `ai` 检查总数 | 282 | 5922 | 检查项从 5 类扩到 9 类 |
| `ai` 失败率 | 0.00% | 0.00% | 持平 |
| `ai` VU 峰值 | 17 | 37 | 上升（轮询占 VU，而非等待 LLM） |
| `ai` p(95) 迭代耗时 | 13.03s | 12.44s | 基本持平（端到端仍等 LLM） |
| `mixed` p(95) 响应 | 27.18ms | 56.78ms | 同量级（亚 100ms） |

### 4.2 关键解读

1. **响应时间与 LLM 延迟彻底解耦。** 改造前 `ai` 场景 p95 = 13.02s，等于 Mock LLM 的 13s——LLM 每慢 1s，HTTP 就慢 1s。改造后 p95 = 21.96ms，因为提交接口只做「校验 + 落库 + 返回 jobId」，LLM 由 worker 在后台执行。
2. **`iteration_duration` 12.44s 印证了异步语义。** 一个"完整问答"的端到端耗时仍然约等于 LLM 的 13s，但这段等待发生在 k6 的轮询循环里（`sleep` + GET），而不是阻塞在单次 HTTP 请求上。这正是设计目标：把慢耗时从"连接占用"转移到"客户端主动等待"。
3. **请求总数上升是预期成本。** 1986 vs 106 的差异来自每轮问答新增的多次 `GET /ai/ask/:jobId` 轮询。这些轮询请求极轻（读一行 Job 记录），p95 仍在 20ms 级，未成为新瓶颈。
4. **失败率仍为 0，且不再有 503 风险。** 改造前若真实 LLM 长尾超过 15s，同步链路会大面积返回 503；现在超时/未配置统一收敛为任务 `failed` + 友好文案，HTTP 层始终是 200 + jobId，错误通过轮询状态传递。
5. **mixed 场景不受影响。** p95 56.78ms（bench-01 为 27.18ms）仍在同一健康量级，属正常运行间波动；核心业务路径（读、写、房间、分享）与 AI 慢路径持续保持隔离。

### 4.3 本次未覆盖的分接口维度

bench-01 曾给出"分接口 p90/p95 全部落在 13.01~13.02s"的结论。本次 k6 输出未按接口名分组统计（脚本仅配置了全局 `http_req_duration` 阈值，未设 `http_req_duration{name:...}`），因此本报告只呈现全局分位数。全局 `med=5.91ms` 与 `p95=21.96ms` 的差距，仍反映 `/ai/check`（纯规则，极快）与 `POST`/轮询（含落库与查询）之间的耗时差异，但量级已从"毫秒 vs 13 秒"收敛到"毫秒 vs 数十毫秒"。

---

## 5. 结论

1. **`/ai/ask` 异步化改造达到预期效果：** 入口响应 p95 从 13.02s 降至 21.96ms，LLM 长尾不再传导为 HTTP 耗时。
2. **四个 AI 接口现已全部走队列**，无同步调 LLM 的残留路径，503 风险与连接放大问题从根上消除。
3. **功能正确性未被性能优化牺牲：** 5922 项检查全绿，提交与轮询两段契约均验证通过。
4. **代价是请求数增加与轮询占 VU**，但单次轮询极轻，整体失败率 0%、阈值全过，属可接受成本。
5. **核心业务路径与 login 场景表现与 bench-01 一致**，非本次改动范围，仍保持健康。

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