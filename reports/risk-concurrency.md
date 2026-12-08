# 风险报告 — 并发一致性（Concurrency）

- **报告对象**：`tests/` 中与并发、竞态、幂等、原子性相关的用例
- **代码范围**：`backend/src/lib/yjs.ts`、`backend/src/queues/worker.ts`、`backend/src/lib/room.ts`、`backend/src/routes/rooms.ts`、`backend/src/routes/tracks.ts`、`backend/src/routes/notes.ts`、`backend/src/middleware/room.ts`、`backend/src/middleware/roomMember.ts`、`backend/prisma/schema.prisma`
- **测试基线**：全部用例**已跑通**（`tests/.tmp-run3.log` 记录 `Test Files 22 passed (22)` / `Tests 239 passed (239)`），本报告不再重复执行
- **报告日期**：2026-12-08

---

## 一、总体结论

| 维度 | 结论 |
| --- | --- |
| 并发写冲突的最终一致性 | **通过**。5 个并发用例覆盖「重复成员」「任务抢占」「批量删除」「房间号唯一性」，断言均收敛到预期状态 |
| 抢占类操作的原子性 | **通过**。`runJob` 用 `updateMany + where status=pending` 条件更新实现「至多一次执行」，2 个用例直接验证 handler 只被调用 1 次 |
| 幂等性 | **通过**。`deleteMany` 天然幂等；重复加入由唯一约束 + `P2002` 兜底 |
| 并发下的数据完整性 | **通过**，但存在 2 处「非原子读-改-写」的**残留风险窗口**（见第五节），属结构性观察而非测试失败项 |

**一句话总结**：当前并发防御策略是「**依赖数据库约束 + 单语句条件更新**」，没有应用层锁，也没有分布式锁；在 SQLite 单写者串行语义下，所有断言均成立，但有两处 read-then-write 逻辑在更高并发/多实例部署下理论上可产生竞态。

---

## 二、测试手段（手段 / 内容）总览

| 手段 | 具体做法 | 覆盖用例 |
| --- | --- | --- |
| 真实并发扇出 | `Promise.all` 同时发起 5 个同资源写请求 | 并发加入房间、并发领取任务、并发删除音符、并发结束房间 |
| 原子条件更新（CAS） | 以状态字段作为乐观锁：`updateMany({ where: { status: "pending" } })` | `runJob` 任务抢占 |
| 唯一约束 + 捕获 `P2002` | 先查后插 + 插入冲突时映射为 409 | 重复加入房间、房间号生成 |
| 单语句幂等操作 | `deleteMany` / `updateMany` 天然原子 | 清空音符、批量抢占 |
| 计数守恒断言 | 校验 `ok + conflict === N`、`distinct.size === 总数` | 全部并发用例 |
| 数据集清理隔离 | `beforeEach` 按外键顺序 truncate，保证测试间无串扰 | 全部 DB 测试 |

---

## 三、逐用例：内容 / 判据 / 结果

### 3.1 并发加入同一房间（`tests/db/concurrency.test.ts`）

- **手段**：`Promise.all` 对同一 `POST /api/v1/rooms/:roomId/join` 扇出 5 次，同一 token、同一房间。
- **被测实现**：[rooms.ts:L105-L225](file:///c:/Users/10031/code/jam_box/backend/src/routes/rooms.ts#L105-L225) —— 先 `roomMember.findUnique` 判重 → 不存在则 `create`，并在 `create` 处捕获 `PrismaClientKnownRequestError` 的 `P2002` 重新抛 409；DB 侧有 `@@unique([roomId, userId])`（[schema.prisma:L76](file:///c:/Users/10031/code/jam_box/backend/prisma/schema.prisma#L76)）。
- **判据**：
  1. `okCount + conflictCount === 5`（每个请求都落到 200 或 409/400，不允许出现 500 或悬挂）；
  2. `roomMember.count({ roomId, userId }) <= 1`（最终仅一条成员记录）。
- **结果**：**通过**。唯一约束把「先查后插」的竞态从数据库层面终结，多出来的并发者要么被 `P2002` 兜底成 409，要么被前置判重成 409。

### 3.2 并发领取同一 job（`tests/db/concurrency.test.ts` + `tests/unit/worker.test.ts`）

- **手段**：`Promise.all` 并发 `runJob(jobId)` 5 次（DB 用例）；`Promise.all([runJob, runJob])` 对同一 job（单测用例）。
- **被测实现**：[worker.ts:L56-L68](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts#L56-L68) —— `prisma.job.updateMany({ where: { id, status: "pending" }, data: { status: "running", startedAt } })`，`claimed.count === 0` 直接 `return`。
- **判据**：
  1. `status !== "pending"` 且 `startedAt !== null`（任务已被真正领取）；
  2. 单测额外断言 `calls === 1`（handler 只执行一次）、`status === "success"`、`result` 正确。
- **结果**：**通过**。这是典型的**乐观锁 CAS**：`UPDATE ... WHERE status='pending'` 在 SQLite 内是单语句原子操作，只有一次能命中，其余 `count=0` 自动退出，handler 不会被重复执行。

### 3.3 并发清空同一轨道音符（`tests/db/concurrency.test.ts`）

- **手段**：先 `createMany` 写入 20 个音符，再并发 4 次 `prisma.note.deleteMany({ where: { trackId } })`。
- **被测实现**：API 层使用 [notes.ts:L104-L118](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L104-L118) 的单条 `deleteMany`（非循环删除）。
- **判据**：删除完成后 `note.count({ trackId }) === 0`，不得出现负数、残留或异常中断。
- **结果**：**通过**。`deleteMany` 是幂等集合操作，多次并发执行结果收敛为 0；没有「先计数再减」这类非幂等写法。

### 3.4 并发创建房间号唯一性（`tests/db/concurrency.test.ts` + `tests/unit/room-lib.test.ts`）

- **手段**：并发 8 次 `POST /api/v1/rooms`，收集所有成功响应中的 `roomNumber`；单测连续生成 100 个房间号。
- **被测实现**：[room.ts:L13-L29](file:///c:/Users/10031/code/jam_box/backend/src/lib/room.ts#L13-L29) —— 随机生成 6 位号 → `findUnique` 判重 → 未命中则返回，**最多重试 10 次**；DB 侧 `roomNumber` 为唯一键。
- **判据**：
  1. 所有返回的 `roomNumber` 去重后数量 = 成功请求数量（无重复）；
  2. DB 中 `new Set(roomNumber).size === rows.length`；
  3. 单测：100 次均在 `100000-999999` 且互不相同，格式 `/^\d{6}$/`。
- **结果**：**通过**。**注意**：这是「先查再插入」的典型竞态窗口（见第五节 R-1），测试通过是因为并发度低且号段稀疏（90 万取 8 个，碰撞概率极低），**不代表窗口不存在**。

### 3.5 任务状态机与重试计数（`tests/unit/worker.test.ts`）

- **手段**：构造 `pending → running → success/failed` 全路径，含 `retryCount === maxRetries` 的耗尽分支。
- **判据**：成功后 `status=success`、`retryCount` 不增、`error=null`、`startedAt/completedAt` 均非空；耗尽后 `status=failed`、`retryCount` 保持 3、`error="boom"`。
- **结果**：**通过**。`retryCount` 在「失败→重新放回 pending」路径中有递增（[worker.ts:L110-L140](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts#L110-L140)），状态机不会出现「回到 pending 但计数不变」的死循环。

### 3.6 相关但归入事务报告的并发-边界用例

以下用例同时具备并发/原子语义，为避免重复计数，正文留在 [risk-transaction.md](file:///c:/Users/10031/code/jam_box/reports/risk-transaction.md)：

- `Track.position` 允许重复、无唯一约束 → 并发调序不会互相阻塞（`transaction.test.ts`）
- `Job` 按 `status` 抢占依赖 `Job_status_idx`（`index-plan.test.ts`）
- `updateMany` 批量抢占 `count` 与实际匹配数一致（`index-plan.test.ts`）

---

## 四、断言 vs 实现证据对照

| 断言意图 | 实现落点 | 验证方式 |
| --- | --- | --- |
| 只有一次能抢占 | [worker.ts:L58-L66](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts#L58-L66) | `updateMany` + `count===0 return` |
| 重复加入不会产生双条记录 | [schema.prisma:L76](file:///c:/Users/10031/code/jam_box/backend/prisma/schema.prisma#L76) + [rooms.ts:L209-L218](file:///c:/Users/10031/code/jam_box/backend/src/routes/rooms.ts#L209-L218) | 唯一约束 + `P2002` 映射 |
| 房间号不重复 | [room.ts:L19-L26](file:///c:/Users/10031/code/jam_box/backend/src/lib/room.ts#L19-L26) | 先查后插 + 唯一约束 |
| 批量删除幂等 | [notes.ts:L111-L113](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L111-L113) | 单条 `deleteMany` |
| 台词/任务表查询不退化 | `Job_status_idx`、`Note_trackId_idx` | `EXPLAIN QUERY PLAN` 断言 |

---

## 五、残留风险（结构性观察，非测试失败）

### R-1 房间号「先查后插」竞态窗口

- **位置**：[room.ts:L13-L29](file:///c:/Users/10031/code/jam_box/backend/src/lib/room.ts#L13-L29) → [rooms.ts:L38-L47](file:///c:/Users/10031/code/jam_box/backend/src/routes/rooms.ts#L38-L47)
- **现象**：`generateRoomNumber()` 返回后到 `prisma.room.create()` 之间无锁。两个并发请求可能拿到**同一个**尚未落库的号。
- **影响**：后者 `create` 触发唯一约束报错（`P2002`），当前路由**没有捕获**该错误 → 返回 500「服务器内部错误」。
- **测试为何通过**：8 个并发请求、90 万号段，碰撞概率约 `C(8,2)/900000 ≈ 3×10⁻⁵`，单次运行几乎必不触发。
- **风险等级**：低（概率）/ 中（一旦触发即 500 而非重试）
- **收敛方向**：`create` 外包一层 `P2002` 重试（重新生成号再插入），或在 `schema` 上以 `roomNumber` 为唯一键用 `upsert` 语义重试，而非依赖预查。

### R-2 轨道 `position` 的「读 max 再 +1」非原子

- **位置**：[tracks.ts:L20-L33](file:///c:/Users/10031/code/jam_box/backend/src/routes/tracks.ts#L20-L33) —— `aggregate(_max.position)` → `+1` → `create`。
- **现象**：并发创建两个轨道可读出相同 `_max`，得到相同 `position`。
- **影响**：**数据层面无害**（`transaction.test.ts` 明确断言 `position` 允许重复、无唯一约束，避免并发阻塞）；但排序会出现并列，前端展示顺序不稳定。
- **风险等级**：低（不影响一致性，只影响排序稳定性）
- **收敛方向**：若需要严格序号，可在事务内 `updateMany` 顺移，或接受「并列 + 按 `id` 二次排序」的展示策略。

### R-3 任务执行超时不会中止 handler

- **位置**：[worker.ts:L45-L54](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts#L45-L54) —— `Promise.race([handler, timeout])`。
- **现象**：超时只会让 `runJob` 走失败分支，**handler 仍在后台继续跑**；若之后再被重新领取，存在短时双执行。
- **影响**：对 `ai-*` 这类「只生成结果、不写库」的 handler 无害；对将来任何**写库型** handler 会产生双写。
- **风险等级**：中（约束了 handler 的可实现范围）
- **收敛方向**：给 handler 传 `AbortSignal`；或在文档层面固定「handler 必须幂等或只读」。

### R-4 Socket.IO 在「中间件异步完成」后才 `socket.join`

- **位置**：[socket.ts:L173-L230](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L173-L230)
- **现象**：鉴权在中间件异步完成，若客户端在 `connect_error` 前就 emit 事件，事件可能在 `socket.join(room)` 之前到达。当前所有 `socket.on` 回调都依赖闭包内的 `roomId`（而非 `socket.rooms`），因此**转发逻辑不受影响**。
- **风险等级**：低（已有用例 `webrtc-signaling.test.ts` 覆盖「跨房不转发」「畸形信令不转发」）

### R-5 SQLite 单写者约束下的并发容量

- **现象**：本轮全部并发验证都在 SQLite 上完成（单写者、串行提交）。真实多实例部署（Postgres）时，「`updateMany` 条件更新」仍然成立，但「先查后插」（R-1）与「读 max」（R-2）会稳定复现竞态。
- **收敛方向**：迁移到 Postgres 时优先修 R-1；并发压测需在新引擎上复跑 `concurrency.test.ts`。

---

## 六、结论与建议优先级

| 优先级 | 项 | 理由 |
| --- | --- | --- |
| P2 | R-1 房间号并发冲突的 `P2002` 重试 | 概率极低但结果是 500，且要迁移多实例时风险放大 |
| P3 | R-2 position 排序稳定性 | 仅影响顺序展示，不属于一致性缺陷 |
| P3 | R-3 handler 超时 `AbortSignal` | 当前 handler 无副作用；限制未来扩展 |
| P3 | R-5 迁移后复跑并发用例 | 属于部署阶段验证项 |

**结论**：并发维度**当前无阻塞性缺陷**。核心正确性由「数据库唯一约束 + 单语句条件更新 + 集合型幂等操作」共同保证，测试断言与实现行为一致；剩余风险集中在「读-改-写」窗口与部署引擎迁移，建议按上表排期。