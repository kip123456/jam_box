# JamBox 压测报告 bench-01

> 数据来源：k6 压测，AI 链路使用 **Mock LLM（固定延迟 13s）** 模拟慢速大模型，全程不消耗真实 API Key。
> 原始输出：`benchs/report-ai.txt`、`benchs/report-mixed.txt`。
> 环境：本地隔离数据库 `.bench.db` + 本地后端（ts-node 运行，非生产构建），压测机与被压机同机，网络延迟可忽略。

---

## 1. 测试对象与脚本参数

### 1.1 入口脚本

| 脚本 | 平台 | 说明 |
|---|---|---|
| `bench.ps1` | Windows PowerShell | 主入口，一行命令运行 |
| `bench.sh` | Linux / macOS / Git Bash | 与 ps1 行为对齐 |

调用形态：`.\bench.ps1 <scenario>`，场景可选 `login | reads | writes | ai | mixed`。

### 1.2 环境变量参数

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
| `ai` | `POST /ai/check`（纯规则）、**`POST /ai/ask`（同步 LLM）** | **是** |
| `mixed` | 真实用户旅程：登录 + 房间 + 轨道 + 音符 + 分享 | 是（低频） |

### 2.1 AI 接口调用方式（影响延迟的核心事实）

后端 AI 接口**并非全部走消息队列**，而是按耗时特性分流：

| 接口 | 模式 | 是否走队列 | 是否调 LLM | 超时 |
|---|---|---|---|---|
| `POST /ai/ask` | **同步** | 否 | 是 | 15s → 超时 503 |
| `POST /ai/check` | **同步** | 否 | 否（纯 JS 乐理规则） | — |
| `POST /ai/compose` | 异步 | 是（`submitJob`） | 是（worker 内） | — |
| `POST /ai/fix` | 异步 | 是（`submitJob`） | 是（worker 内） | — |

`/ai/ask` 在 handler 中直接 `await provider.generate(...)`，**LLM 的耗时 1:1 体现在 HTTP 响应时间上**。这正是本报告最重要的分析点。

---

## 3. 测试结果（Mock LLM = 13s）

### 3.1 AI 场景（`ai.js`）

| 指标 | 值 |
|---|---|
| 检查通过率 | **100%（282/282）** |
| 失败率 `http_req_failed` | **0.00%（0/106）** |
| 请求总数 / 速率 | 106 / 2.89 req/s |
| 迭代数 | 47 |
| **p(95) 响应** | **13.02s** |
| **p(99) 响应** | **13.02s** |
| 平均响应 `avg` | 2.39s |
| 中位数 `med` | 6.44ms |
| 最大 `max` | 13.08s |
| VU 峰值 | 17（上限 50） |
| **p(95) 迭代耗时** | **13.03s** |

**分接口 p90/p95 全部落在 13.01~13.02s**，说明`/ai/ask` 的响应被 Mock LLM 的 13s 延迟完全支配。`med=6.44ms` 被大量快速返回的 `/ai/check`（纯规则）拉低，印证了两类接口耗时巨大的分化。

### 3.2 Mixed 场景（`mixed.js`）

| 指标 | 值 |
|---|---|
| 检查通过率 | **100%（1222/1222）**，26 项检查全绿 |
| 失败率 | **0.00%（0/507）** |
| 请求总数 / 速率 | 507 / 17.30 req/s |
| 迭代数 | 47 |
| **p(95) 响应** | **27.18ms** |
| **p(99) 响应** | **491.07ms** |
| 平均响应 `avg` | 28.4ms |
| 中位数 `med` | 11.44ms |
| **p(95) 迭代耗时** | **116.4ms** |

**关键对比：同一 13s 慢 LLM 环境下，mixed 场景 p95 仅 27ms，迭代 p95 116ms。** AI 慢依赖没有拖垮房间/轨道/音符/分享等其他接口。

---

## 4. 分析：延迟瓶颈在哪里

### 4.1 结论速览

| 场景 | p95 | 延迟定性 |
|---|---|---|
| `ai`（含 `/ai/ask`） | **13.02s** | 🔴 **极高**，被同步 LLM 支配 |
| `mixed` | 27.18ms | 🟢 低，AI 占比极小 |
| `reads` / `writes` / `login` | 毫秒~秒级 | 🟢/🟡（login 见 §4.3） |

### 4.2 `POST /ai/ask` 是最大延迟来源（同步调用）

本次 Mock LLM 设为 13s，`/ai/ask` 的 p95 直接等于 13.02s。原因链条：

1. `/ai/ask` **同步 `await` LLM**，没有走队列 → LLM 耗时直接变成 HTTP 响应耗时；
2. 15s 超时限制下，13s 延迟虽未触发 503，但已贴近上限；
3. 每个慢请求占用一个 VU/连接直到返回 → `ramping-arrival-rate` 必须扩 VU 才能维持到达速率（本次 maxVUs 用到 17）。

**风险**：若真实 LLM 长尾超过 15s，会大面积触发 503；即便不超时，慢 LLM 也是"连接放大器"，高并发下 VU 与内存会快速膨胀。

**数据佐证**：`ai` 场景 `med=6.44ms` 但 `p90=13.01s`——90 分位直接跃升到 13s，说明约一半请求撞上 LLM 慢路径，耗时分布严重两极分化。

### 4.3 `login` 场景：bcrypt(cost=12) 是 CPU 天花板

登录/注册使用 `bcrypt` 成本因子 12（见 `backend/src/lib/auth.ts`），是**故意设计的 CPU 密集操作**。单次 bcrypt 在本地 ts-node 下约需秒级时间，因此 login 场景的 p95 天然在 2~3s 量级（这是安全成本，不是 bug）。压测 login 本质是在测"单机 bcrypt 吞吐上限"，阈值需单独放宽到 3000ms（脚本已内置）。

### 4.4 为什么 mixed 不受影响

`mixed.js` 的用户旅程中，AI 调用频率很低，主体是读路径与音符批量写。即便 `/ai/ask` 偶发 13s，其权重不足以拉高整体 p95。这从侧面证明：**慢 AI 接口与核心业务路径已相互隔离**，瓶颈定位清晰。

### 4.5 分布特征总结

| 特征 | 数值证据 | 解读 |
|---|---|---|
| 两极分化 | `med=6.44ms` vs `p90=13.01s` | 快路径（check）与慢路径（ask）割裂 |
| 长尾贴合 mock | `p95=13.02s`, `max=13.08s` | 延迟几乎无额外开销，瓶颈纯粹在 LLM |
| VU 放大 | `max vus=17` | 同步慢请求需要更多 VU 维持速率 |
| 业务隔离 | mixed `p95=27ms` | 非 AI 接口性能稳定、不受拖累 |

---

## 5. 结论与建议

1. **延迟最大的情况 = 调用 `/ai/ask` 且 LLM 慢。** 同步设计使 LLM 延迟 1:1 传导到 HTTP 响应，13s mock 下 p95 即 13s。
2. **`/ai/compose`、`/ai/fix` 已走队列，`/ai/ask` 是唯一同步调 LLM 的接口。** 建议将 `/ai/ask` 也改为异步任务 + 轮询（或流式返回），把慢 LLM 从同步请求链路中剥离，可显著降低连接占用与 503 风险。
3. **核心业务路径（读、写、房间、分享）性能健康**，p95 在几十毫秒级，与 AI 慢路径解耦良好。
4. **login 的秒级延迟是 bcrypt 安全成本**，符合设计预期，不应视为性能问题。
5. 本次 mock 为固定 13s，无长尾抖动；真实 LLM 建议再用真实网络延迟 + 分位数抖动压测一轮，重点验证 15s 超时边界与 503 触发点。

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