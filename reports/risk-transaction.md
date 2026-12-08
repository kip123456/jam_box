# 风险报告 — 事务边界与原子性（Transaction）

- **报告对象**：`tests/` 中与事务边界、批量写入原子性、Yjs 回写、约束与级联删除相关的用例
- **代码范围**：`backend/src/routes/notes.ts`、`backend/src/lib/yjs.ts`、`backend/src/routes/rooms.ts`、`backend/src/routes/tracks.ts`、`backend/src/queues/worker.ts`、`backend/prisma/schema.prisma`
- **测试基线**：全部用例**已跑通**（`tests/.tmp-run3.log` 记录 `Test Files 22 passed (22)` / `Tests 239 passed (239)`），本报告不再重复执行
- **报告日期**：2026-12-08

---

## 一、总体结论

| 维度 | 结论 |
| --- | --- |
| 批量写入的原子性 | **通过**。`POST/PUT /notes/bulk` 由 `prisma.$transaction([...])` 包裹，部分失败时整体回滚，库中不残留半成品 |
| Yjs 回写的原子性 | **通过**。`persistYjsToRoom` 把「更新轨道 → 清空旧音符 → 写快照音符 → 删除多余轨道」全流程放进同一个 `$transaction` 交互式事务，中途抛错整体回滚 |
| 级联删除 | **通过**。`Room → Track → Note`、`Room → RoomMember` 三级 `onDelete: Cascade` 均有独立用例验证，且不误伤同级其它轨道 |
| 约束拦截 | **通过**。`RoomMember @@unique([roomId,userId])` 由数据库拦截重复插入，应用层 `P2002` 映射为 409 |
| 状态机与重试的持久化一致性 | **通过**。`runJob` 的每次状态迁移都是独立写库语句，失败路径不会留下「回写半状态」 |

**一句话总结**：事务维度**当前无阻塞性缺陷**。所有多步写操作（批量音符、Yjs 回写删除）都显式包在 `$transaction` 中，单语句写（`deleteMany`、`updateMany`、`createMany`）本身原子；级联删除由数据库外键保证。剩余风险集中在**业务规则层面的边界**（见第五节），不是事务机制本身的缺陷。

---

## 二、测试手段（手段 / 内容）总览

| 手段 | 具体做法 | 覆盖用例 |
| --- | --- | --- |
| 批量接口事务包裹 | `prisma.$transaction(ops[])` 一次性提交多条 create/update | `POST /notes/bulk`、`PUT /notes/bulk` |
| 交互式事务 | `prisma.$transaction(async (tx) => {...})` 在事务内循环读改写 | `persistYjsToRoom` |
| 单语句集合操作 | `deleteMany` / `createMany` / `updateMany` 天生原子、幂等 | `DELETE /notes/bulk`、抢占、回写音符 |
| 「前值与后值」守恒断言 | 先记录 `before = count()`，失败后断言 `after === before` | 批量创建回滚 |
| 「原值不变」断言 | 失败后逐字段比对 `pitch` 仍为旧值 | 批量更新回滚 |
| 数据库外键级联断言 | 删除父行后断言子行 `findUnique === null` / `count === 0` | 房间删除、轨道删除 |
| 唯一约束冲突断言 | 直接 `prisma.xxx.create` 重复数据，断言 `rejects.toThrow` | `RoomMember` 唯一约束 |
| 无副作用路径断言 | 无文档 / 空快照时返回 0 且既有数据保留 | `persistYjsToRoom` 空路径 |

---

## 三、逐用例：内容 / 判据 / 结果

### 3.1 批量创建音符：部分非法则整体回滚（`tests/db/transaction.test.ts`）

- **手段**：记录 `before = prisma.note.count()`，向 `POST /notes/bulk` 提交 3 条数据，其中第 3 条 `pitch: "abc"` 非法（类型错误 / 超出约束），断言返回 400 且 `after === before`。
- **被测实现**：[notes.ts:L57-L76](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L57-L76) —— 先用 `bulkCreateNotesSchema.safeParse` 整体校验，校验通过后 `prisma.$transaction(parsed.data.map(note => prisma.note.create(...)))` 一次性提交。
- **判据**：
  1. HTTP 状态为 400；
  2. 失败前后 `note.count()` 完全相等（无任何一条「半成功」落库）。
- **结果**：**通过**。`$transaction([...])` 是批处理风格事务，任一 `create` 抛错则整批不提交；同时 zod 在进入事务前就已拦截非法项，形成「入口校验 + 事务兜底」双层保证。

### 3.2 批量创建音符：成功时全部落库且数量精确

- **手段**：提交 3 条合法音符，断言 `res.body.data` 长度 3 且 `note.count() === 3`。
- **判据**：响应数组长度 = 数据库实际行数 = 提交条数（不允许少写或多写）。
- **结果**：**通过**。说明事务成功路径没有「部分提交」导致的丢数据。

### 3.3 批量更新音符：中间一条 id 不存在时整批回滚（`tests/db/transaction.test.ts`）

- **手段**：先播种 2 条音符（`pitch 60 / 62`），再提交 3 条更新，中间插入 `id: "not-exists-note"`，断言失败后原两条的 `pitch` 仍是 `60 / 62`。
- **被测实现**：[notes.ts:L80-L103](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L80-L103) —— 先 `assertNotesBelongToTrack()` 校验 id 归属与存在性（用 `count({ id: { in } , trackId })` 比对数量），再 `$transaction(update[])`。
- **判据**：
  1. 状态码 ≥ 400；
  2. 失败后仍只有 2 行；
  3. 逐行 `pitch` 与播种值一致（`rows[0].pitch === 60`、`rows[1].pitch === 62`）。
- **结果**：**通过**。这是「**先校验后写**」模式：`assertNotesBelongToTrack` 在事务外完成存在性校验，因此非法 id 在进入事务前就被拦截，事务甚至不会启动；即便取消前置校验，`$transaction` 的 `update` 抛错也会使整批回滚。

### 3.4 批量删除音符：只删本轨道、跨轨道 id 被忽略（`tests/db/transaction.test.ts`）

- **手段**：本轨道与另一轨道各播种 1 条音符，`DELETE /notes/bulk` 同时提交两个 id，断言 `deleted === 1`，且另一轨道音符数仍为 1。
- **被测实现**：[notes.ts:L105-L118](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L105-L118) —— 一条 `deleteMany({ where: { trackId, id: { in: noteIds } } })`。
- **判据**：
  1. 返回 `deleted` 恰为 1；
  2. 跨轨道音符数保持 1；
  3. 本轨道音符数归 0。
- **结果**：**通过**。`deleteMany` 的条件 `where` 同时约束 `trackId` 和 `id`，跨轨道的 id 天然不匹配，因此不会被误删；单语句删除避免循环删除的中间态。

### 3.5 Yjs 回写：已存在轨道只更新白名单字段（`tests/db/transaction.test.ts`）

- **手段**：在内存注册一个 Yjs 文档，`trackMap` 中写入 `instrumentType=drums`、`position=9`，调用 `persistYjsToRoom(roomId)` 后断言 DB 中 `instrumentType` 仍为 `piano`、`name/solo/mute` 已更新。
- **被测实现**：[yjs.ts:L224-L259](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L224-L259) —— 事务内对已存在轨道 `tx.track.update({ data: { name, solo, mute } })`，**不写 `instrumentType` 与 `position`**。
- **判据**：
  1. `written === 1`；
  2. `name === "改名为电钢"`、`solo === true`、`mute === true`；
  3. `instrumentType === "piano"`（未被 Yjs 覆盖）。
- **结果**：**通过**。回写采用**字段白名单**，避免协同端伪造 `instrumentType` 等结构字段污染持久层。

### 3.6 Yjs 回写：先清空旧音符再写快照，不残留重复音符

- **手段**：先通过 REST `bulk` 写入 2 条音符，Yjs 快照中只保留 1 条 `pitch=72`，回写后断言 `note.count({ trackId }) === 1` 且 `pitch === 72`。
- **被测实现**：[yjs.ts:L240-L253](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L240-L253) —— 事务内先 `tx.note.deleteMany({ trackId })`，再 `tx.note.createMany(snapshot.notes)`。
- **判据**：
  1. 回写后音符数 = 快照音符数（1）；
  2. 内容一致（`pitch === 72`）；
  3. 无旧数据残留（不会出现 2 + 1 = 3 条）。
- **结果**：**通过**。「清空 + 重写」在同一事务内执行，中间态不会暴露给并发读；这是典型的**全量快照覆盖**语义（以 Yjs 为唯一事实来源）。

### 3.7 Yjs 回写：快照缺失的轨道被删除且音符级联清理（`tests/db/transaction.test.ts`）

- **手段**：房间内有 2 个轨道，Yjs 快照只保留第一个，回写后断言第二个轨道 `findUnique === null`，第一个仍在。
- **被测实现**：[yjs.ts:L255-L257](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L255-L257) —— `tx.track.deleteMany({ where: { roomId, id: { notIn: keepIds } } })`，配合 `Note → Track` 的 `onDelete: Cascade`。
- **判据**：
  1. 快照外轨道被删除；
  2. 快照内轨道保留；
  3. 被删轨道的音符因外键级联消失（由 schema 保证，见 3.10 用例单独验证级联）。
- **结果**：**通过**。删除多余轨道同样在事务内，与「更新 + 清空 + 重写」一起要么全部生效，要么全部回滚。

### 3.8 Yjs 回写：无文档 / 空快照时的空路径（`tests/db/transaction.test.ts`）

- **手段**：不注册 Yjs 文档直接调用 `persistYjsToRoom`；再注册一个空 `Y.Doc` 调用一次。
- **判据**：
  1. 两次调用 `written === 0`；
  2. 预先创建的轨道在两次调用后都仍存在（`findUnique !== null`）。
- **结果**：**通过**。空路径在进入事务前 `return 0`（[yjs.ts:L219-L222](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L219-L222)），不会触发「清空建物」这类破坏性写；即「没有协同数据 ≠ 清空数据库」。

### 3.9 Yjs 回写：中途失败应整体回滚（测试内标注 `[BUG]`，当前实现已修复）

- **手段**：构造快照：第一个轨道合法但改名，第二个轨道 `instrumentType: "not-an-instrument"`，`expect(persistYjsToRoom).rejects.toThrow()`，随后断言第一个轨道 `name` 仍为「钢琴」、音符数仍为 2、第二轨道仍存在。
- **被测实现**：[yjs.ts:L218-L259](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L218-L259) —— 全流程位于 `prisma.$transaction(async (tx) => {...})` 内。
- **判据**：
  1. 调用抛出异常；
  2. `track.name === "钢琴"`（第一个轨道的改名**未**被持久化）；
  3. `note.count({ trackId }) === 2`（旧音符**未**被清空）；
  4. 第二轨道仍为非空。
- **结果**：**通过**（测试文件中的 `[BUG]` 是历史标记，对应实现已加事务）。这条用例是事务报告里**最有价值**的一条：它直接验证了「循环内多次写必须被事务包住」这一结论——若去掉事务，第一个轨道的改名和音符清空会先行提交，形成「半成品」。当前实现通过 `$transaction` 交互式事务把四次写收敛为一个原子单元，断言全部成立。

### 3.10 约束与级联删除（`tests/db/transaction.test.ts` → `describe("约束与级联删除")`）

| 用例 | 手段 | 判据 | 结果 |
| --- | --- | --- | --- |
| 删除房间级联清理成员/轨道/音符 | `prisma.room.delete` 后查三张子表 | `track === null`、`note.count === 0`、`roomMember.count === 0` | **通过** |
| 删除轨道级联清理音符，不影响同级轨道 | 房间内两轨道各 1 音符，删其中一个 | 被删轨道音符 0，另一轨道音符仍 1 | **通过** |
| `RoomMember` 重复插入被唯一约束拦截 | 直接 `prisma.roomMember.create` 重复 `(roomId,userId)` | `rejects.toThrow()` | **通过** |
| `Track.position` 允许重复 | 把第二轨道 `position` 改成与第一条相同 | 同 `position` 计数 ≥ 2 | **通过** |

- **被测实现**：[schema.prisma:L38-L57](file:///c:/Users/10031/code/jam_box/backend/prisma/schema.prisma#L38-L57)（`RoomMember @@unique` + `onDelete: Cascade`）、[schema.prisma:L85-L100](file:///c:/Users/10031/code/jam_box/backend/prisma/schema.prisma#L85-L100)（`Note.track onDelete: Cascade`）、[schema.prisma:L70-L83](file:///c:/Users/10031/code/jam_box/backend/prisma/schema.prisma#L70-L83)（`Track.room onDelete: Cascade`，`position` 无唯一约束）。
- **判据说明**：级联删除靠数据库外键而非应用层循环删除，删父行即原子完成；`position` 无唯一约束是有意设计（见并发的 R-2），避免调序时相互阻塞。
- **结果**：**通过**。级联与外键属于数据库层面的原子操作，不会出现「删了父行、留了子行」的悬挂引用。

### 3.11 任务状态机与重试持久化一致性（`tests/unit/worker.test.ts`）

- **手段**：注册 handler，覆盖 `pending → running → success`、未注册类型、重试耗尽三条路径。
- **被测实现**：[worker.ts:L56-L140](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts#L56-L140)。
- **判据**：
  1. 成功：`status=success`、`result` 正确、`retryCount` 保持 0、`error=null`、`startedAt/completedAt` 非空；
  2. 未注册：`status=failed`、`retryCount` 保持 0、`error` 为「未注册的任务类型」；
  3. 耗尽：`status=failed`、`retryCount` 保持 3、`error="boom"`、`completedAt` 非空。
- **结果**：**通过**。每条状态迁移都是单条 `update` 语句（原子），失败分支不会出现「状态写到一半」。

---

## 四、断言 vs 实现证据对照

| 断言意图 | 实现落点 | 验证方式 |
| --- | --- | --- |
| 批量创建失败不留残余 | [notes.ts:L68-L75](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L68-L75) | `$transaction(create[])` + 前后 count 守恒 |
| 批量更新失败保持原值 | [notes.ts:L80-L103](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L80-L103) | 前置归属校验 + `$transaction(update[])` |
| 跨轨道删除被隔离 | [notes.ts:L110-L113](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L110-L113) | `deleteMany` 的 `where` 含 `trackId` |
| Yjs 回写全流程原子 | [yjs.ts:L218-L259](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L218-L259) | 交互式 `$transaction(async tx)` |
| 失败中途整体回滚 | 同上 | `[BUG]` 用例断言 name/notes 两个前值均不变 |
| 回写白名单字段 | [yjs.ts:L225-L230](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L225-L230) | `update` 仅含 `name/solo/mute` |
| 级联删除原子 | [schema.prisma:L53](file:///c:/Users/10031/code/jam_box/backend/prisma/schema.prisma#L53) 等 | 删父行后子行归零 |
| 重复插入由 DB 拦截 | [schema.prisma:L57](file:///c:/Users/10031/code/jam_box/backend/prisma/schema.prisma#L57) + [rooms.ts:L209-L218](file:///c:/Users/10031/code/jam_box/backend/src/routes/rooms.ts#L209-L218) | `P2002` 映射 409 |

---

## 五、残留风险（结构性观察，非测试失败）

### T-1 `end` 房间时「状态更新」与「Yjs 回写」不在同一事务

- **位置**：[rooms.ts:L283-L300](file:///c:/Users/10031/code/jam_box/backend/src/routes/rooms.ts#L283-L300) —— 先 `prisma.room.update({ status: ended })`，再 `await persistYjsToRoom(id)`。
- **现象**：若 `persistYjsToRoom` 抛错（如回写中途约束失败），房间状态**已经是 ended**，但 Track/Note 表尚未同步，形成「房间已结束但数据未回写」的不一致窗口。
- **影响**：分享页 / 导出 / 只读回放读的是 Track/Note 表，可能读到旧数据；但不会写入错误数据（只是「没更新到位」）。
- **测试为何通过**：`transaction.test.ts` 单独测 `persistYjsToRoom`，`rooms.test.ts` 单独测 `end`，两条路径没有交叉验证「end 途中回写失败」。
- **风险等级**：低 ~ 中（取决于回写失败概率，正常情况极少触发）
- **收敛方向**：把 `room.update` 与回写合并到同一个 `$transaction`，或将房间状态改为「先回写、成功后再置 ended」。

### T-2 Yjs 内存文档与 SQLite 之间无两阶段提交

- **位置**：[yjs.ts:L44-L70](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L44-L70)（`scheduleSave` 的 `setTimeout(0)` 异步 upsert）与 [yjs.ts:L218-L259](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L218-L259)（回写读内存文档）。
- **现象**：Yjs 主数据在内存 Map 中，`yjsDoc` 表只是异步快照；`persistYjsToRoom` 优先读内存文档。进程崩溃时内存改动可能丢失，而 SQLite 的 Track/Note 表可能仍是更早的数据。
- **影响**：极端情况下「进程崩溃 → 重启」后，Track/Note 与最终 Yjs 状态存在偏差；不过 `flushAllPendingSaves`（SIGTERM）有兜底。
- **风险等级**：低（Yjs CRDT 本身可在客户端重放，且健康退出有 flush）
- **收敛方向**：文档化「Yjs 为唯一事实来源，Track/Note 是派生投影」，或在启动时以 `yjsDoc` 为准重建派生表。

### T-3 批量操作的规模上限未显式限制

- **位置**：[notes.ts:L68-L75](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L68-L75)。
- **现象**：`bulkCreateNotesSchema` 未对数组元素上限做硬性约束，`$transaction` 内 `create` 条数随请求体线性增长。`index-plan.test.ts` 用 100 一批（共 1000）验证了性能，但更大批量在 SQLite 事务下有超时/占用写锁风险。
- **影响**：恶意或误用的超大批量可能拖长事务、阻塞其它写者。
- **风险等级**：低（有 zod 校验挡住非法项，正常前端分批）
- **收敛方向**：在 zod 中加 `max(1000)` 之类的硬上限。

### T-4 SQLite 事务隔离级别与多实例

- **现象**：全部事务验证在 SQLite（单写者串行）上完成，`BEGIN ... COMMIT` 语义与 Postgres 的 MVCC 不同。迁移到 Postgres 后，`$transaction([...])` 仍是原子，但「先校验后写」（3.3）在 READ COMMITTED 隔离级别下需要在事务内重查归属。
- **风险等级**：低（迁移期验证项，与并发报告 R-5 关联）
- **收敛方向**：迁移后复跑 `transaction.test.ts`，并把 `assertNotesBelongToTrack` 移到事务内。

---

## 六、结论与建议优先级

| 优先级 | 项 | 理由 |
| --- | --- | --- |
| P2 | T-1 `end` 房间与回写合并事务 | 影响「结束房间后数据是否立即可用」，用户可感知 |
| P3 | T-2 Yjs/派生表一致性 | 有 flush 兜底，崩溃窗口极窄 |
| P3 | T-3 批量规模硬上限 | 属于防滥用加固 |
| P3 | T-4 迁移后隔离级别复验 | 部署阶段验证项 |

**结论**：事务维度**当前无阻塞性缺陷**。核心原子性由「`$transaction` 包裹多步写 + 单语句集合操作 + 数据库外键级联」三层共同保证；`transaction.test.ts` 中标注的历史 `[BUG]` 用例已被事务化实现修复，断言与实现行为一致。建议优先处理 T-1，其余为部署与加固项。