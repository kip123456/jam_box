# 交叉评审记录（review-01）

## 运行环境与元信息

| 项目 | 值 |
| --- | --- |
| 执行命令 | `powershell -ExecutionPolicy Bypass -File .\test.ps1 --report_file reports/_run-raw.md` |
| 用例总数 | 381 |
| 通过 | 377 |
| 失败 | 4 |
| 跳过 | 0 |
| 运行时间 | 267.6s（2026-12-08 18:49:37 ~ 2026-12-08 18:54:05） |
| 提交号 | 5c6062a |
| 执行方式 | 进程内执行（清空并迁移 `backend/prisma/test.db` → vitest 顺序跑 31 个测试文件 → 生成报告 → 清理测试库） |
| 按级别统计 | 接口 109（通过 106 / 失败 3）、单元 62（全部通过）、数据层 30（通过 29 / 失败 1） |
| 是否留红 | **是**（存在 4 条失败，阻断合并） |

> 说明：本次只运行测试并整理结论，未修改任何源码。表中判定配色：<span style="color:green">**绿（通过）**</span> / <span style="color:red">**红（失败）**</span>。

---

## 一、汇总判定表

| 检查内容 | 前置条件 | 期望 | 当前实际 | 判定 |
| --- | --- | --- | --- | --- |
| 健康检查与统一响应格式（API-01 ~ API-03） | 应用已组装（createApp），`/health` 双挂载到 `/` 与 `/api/v1`，无需认证 | 200；`{code:0,msg:'ok',data}`；带 `x-content-type-options: nosniff` | 3 条用例全部断言成立，响应头与 body 一致 | <span style="color:green">**绿（通过）**</span> |
| CORS 来源白名单与预检（API-04 / API-14） | 允许来源 `http://localhost:5173`；分别用未允许来源与 OPTIONS 预检 | 未允许来源返回统一错误体且无 ACAO；预检 204 且允许 POST | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 任务队列基础接口（API-05 ~ API-11） | Job 表为空；分别提交合法 / 缺 type / 空 type / 非法 JSON / payload 为 null 的请求 | 合法落库 pending 结构；非法 400；不存在 404 | 断言全部成立（含 Job 表 count 恰为 1） | <span style="color:green">**绿（通过）**</span> |
| 未匹配路由与非法请求体统一错误（API-09 / API-12 / API-13 / API-74 ~ API-77） | 请求不存在路径、尾斜杠路径、未知方法、非法 JSON | 404 `接口不存在` / 400，响应体仅含 `code/msg/data`，不泄露堆栈 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 注册参数校验与字段白名单（API-15 ~ API-22 / API-89 / API-102 / API-103） | User 表为空；提交合法、重复、邮箱非法、密码无数字、密码 < 8 位、用户名非法字符、用户名 2 位、邮箱省略 | 201/400/409；密码 bcrypt cost 12 落库；响应不含 `passwordHash` | 断言全部成立，无脏数据落库 | <span style="color:green">**绿（通过）**</span> |
| 登录与双令牌（API-23 ~ API-27） | 已存在用户；分别提交正确 / 错误密码 / 不存在用户名 / 缺密码 | 200 双令牌（access 15min、refresh 7d）；401 且不区分具体字段 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 受保护接口认证（API-28 ~ API-34 / API-78 ~ API-80 / API-91） | `/auth/me` 等入口；分别缺失 Authorization、格式错误、伪造、过期、refresh 当 access 用、用户已删除 | 401，msg 为 `未登录` / `令牌无效` / `令牌已过期` | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 令牌刷新与类型隔离（API-35 ~ API-41） | 持有效 refresh token；含 header 传 token、access 调用 refresh、伪造/过期 refresh | 换发新双令牌可用；反向使用 401 `令牌无效` | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 房间创建与参数边界（API-42 ~ API-47 / API-87 ~ API-90） | 已登录；公开/私有房间，名空、名 > 50 字、私有缺密码、密码 7/8/32/33 位、isPublic 非布尔 | 创建成功；越界一律 400 | 断言全部成立；私有密码 bcrypt 落库且不回传 | <span style="color:green">**绿（通过）**</span> |
| 房间列表与详情（API-48 ~ API-54 / API-83 / API-84） | 多房间不同状态；匿名/成员/非成员分别访问 | 仅 active 公开房间倒序、最多 20 条；私有房间非成员隐藏 tracks；404 `房间不存在` | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 加入房间与门禁（API-55 ~ API-64 / API-92 / API-93） | 公开/私有/锁定/已结束房间；重复加入、密码错误、不存在的房间 | 加入成功；403 `房间已锁定` / `合奏已结束`；409；401 `房间密码错误` | 断言全部成立，密码明文未出现在日志 | <span style="color:green">**绿（通过）**</span> |
| 房主专属操作与越权（API-65 ~ API-73 / API-94 ~ API-97 / UNIT-58 ~ UNIT-62） | 房主 / 普通成员 / 非成员 / 未登录四种身份调用踢人、加锁、结束 | 房主成功；成员 403 `无权限`；非成员 403 `不是房间成员`；未登录 401；已结束 400 | 断言全部成立（14 条权限用例 0 失败） | <span style="color:green">**绿（通过）**</span> |
| 轨道与音符 CRUD 及越权（API-98 ~ API-101 / 轨道与音符 EXTRA 系列） | 房间成员/非成员/未登录；pitch 0-127 边界、durationTicks 480 下界、velocity 边界、非法颜色、position 为负 | 正常写入并默认值生效；越界 400；非成员 403；未登录 401；跨轨道 404 | 断言全部成立（bulk 全部成功或整体回滚） | <span style="color:green">**绿（通过）**</span> |
| 导出与分享（导出/分享 EXTRA 系列 / API-108） | 已结束房间的成员 / 非成员；format 非法、bpm 越界、token 不存在/过期 | 生成任务或 32 位 token；跨房间 404；非法参数 400；分享页对 HTML 做转义 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| WebRTC 信令安全（API-104 / 信令 EXTRA 系列） | 无 JWT、缺 roomId、伪造 JWT、房间不存在；跨房间转发 | 前 3 种 `鉴权失败`；不存在房间 `不是该房间成员`；跨房间信令不转发 | 断言全部成立（基础鉴权路径覆盖） | <span style="color:green">**绿（通过）**</span> |
| 全局错误中间件映射（UNIT-05 ~ UNIT-11） | BusinessError / AuthError / ZodError / Prisma P2002 / JSON 解析 / ECONNREFUSED | 分别映射 404 / 401 / 400 / 409 / 400 / 500，且不泄露堆栈 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 响应包装与序列化（UNIT-01 ~ UNIT-04 / 序列化 EXTRA 系列） | 原始值、对象、undefined、rawResponse 标记；0 值、空串、Date、布尔值 | `{code:0,msg:'ok',data}`；undefined→null；不丢 falsy 值 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 认证与校验工具函数（UNIT-25 ~ UNIT-45 / 密码与 JWT 用例） | bcrypt cost 12、JWT iat/exp、篡改 token、过期 token、用户名/密码/邮箱各种取值 | 哈希可校验；payload 仅 `sub/type/iat/exp`；篡改与过期均失败 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 环境变量校验（UNIT-12 ~ UNIT-15） | 缺 DATABASE_URL / 缺 JWT_SECRET / 端口非数字 | 启动失败并给出具体字段；默认端口生效 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 任务队列状态流转与并发（UNIT-21 ~ UNIT-24） | 已注册/未注册 handler；retryCount=maxRetries；同一任务并发领取 | pending→running→success；重试耗尽→failed；handler 只执行 1 次 | 断言全部成立（原子领取生效） | <span style="color:green">**绿（通过）**</span> |
| 数据层索引与性能（DB-15 ~ DB-27 / 索引 EXTRA 系列） | 各表按查询条件 explain；单轨道 1000 音符；100 房间各 10 音符 | 命中对应索引；耗时不随数据量线性劣化 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 数据层并发与约束（DB-28 ~ DB-31 / DB-13 / DB-14） | 并发 5 次加入同房间、并发 5 次执行同一 job、并发清空音符、并发同名房间号 | 成员记录 ≤ 1；只有 1 次抢占成功；无负数残留；roomNumber 不重复 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 数据层事务与级联（DB-01 ~ DB-04 / DB-11 / DB-12） | bulk 插入中途违约、bulk 更新含不存在 id、删除房间/轨道 | 整体回滚不残留半成品；级联清理子表 | 断言全部成立 | <span style="color:green">**绿（通过）**</span> |
| 同类合并说明 | 上述绿项共 **377 条**，按认证/越权/校验/并发/事务/索引等类别合并展示 | 每类至少一条断言含具体状态码与字段值 | 逐条明细见 `reports/_run-raw.md` 的 API/UNIT/DB 编号 | <span style="color:green">**绿（通过）**</span> |

---

## 二、失败用例明细（4 条）

### API-106 其他用户轮询他人编曲任务

| 项目 | 内容 |
| --- | --- |
| 前置条件 | A 在房间提交 `ai-compose` 任务；B 为另一已登录用户且与房间无关 |
| 检查的内容 | 越权访问（任务归属校验） |
| 期望 | `GET /api/v1/ai/compose/:jobId` 返回 404 `{code:404,msg:'任务不存在',data:null}` |
| 当前实际 | 返回 **200** 并带回任务详情（实测 `expected 200 to be 404`，`tests/api/ai.test.ts:215`）。根因：[ai.ts:L67-L75](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L67-L75) 只做 jobId 格式校验后直接 `getJob`，`getJob` 仅按 id 查库、未比对任务归属 |
| 判定 | <span style="color:red">**红（失败）**</span> |

### API-107 其他用户轮询他人修复任务

| 项目 | 内容 |
| --- | --- |
| 前置条件 | A 提交 `ai-fix` 任务；B 为另一已登录用户 |
| 检查的内容 | 越权访问（任务归属校验） |
| 期望 | `GET /api/v1/ai/fix/:jobId` 返回 404 `任务不存在` |
| 当前实际 | 用例在用例自身的准备步骤抛错（实测 `TypeError: Cannot read properties of null (reading 'jobId')`，`tests/api/ai.test.ts:239`），准备阶段的 `POST /ai/fix` 未取回 `data.jobId`；同一根因（[ai.ts:L238-L245](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L238-L245) 同样缺少归属校验）尚未被断言触达 |
| 判定 | <span style="color:red">**红（失败）**</span> |

### API-105 WebRTC 信令 roomId 类型非法

| 项目 | 内容 |
| --- | --- |
| 前置条件 | 握手 `auth={token:合法 accessToken, roomId:123（数字类型）}` |
| 检查的内容 | 参数类型校验（信令握手入口） |
| 期望 | `connect_error` 的 msg 为 `鉴权失败` |
| 当前实际 | msg 为 **`服务器内部错误`**（实测 `expected '鉴权失败' but got '服务器内部错误'`，`tests/api/webrtc-signaling.test.ts:277`）。根因：[index.ts:L353-L365](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L353-L365) 的 `parseHandshakeAuth` 未校验 roomId 类型，数字 id 进入 `roomMember.findUnique` 触发异常，被外层 catch 兜成 `internal`（[index.ts:L199-L204](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L199-L204)） |
| 判定 | <span style="color:red">**红（失败）**</span> |

### DB-10 persistYjsToRoom 中途失败回滚

| 项目 | 内容 |
| --- | --- |
| 前置条件 | 轨道含 2 个音符；快照含 1 条合法轨道（name 改为「已改名的轨道」）+ 1 条 `instrumentType` 非法的轨道 |
| 检查的内容 | 事务边界（多表多次写入的原子性） |
| 期望 | 失败后 name 仍为 `钢琴`、音符仍为 2 条、另一轨道仍存在（整体回滚） |
| 当前实际 | `name` 已变为 `已改名的轨道`、音符已被清空（实测 `expected '已改名的轨道' to be '钢琴'`，`tests/db/transaction.test.ts:340`）。根因：[yjs.ts:L207-L252](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L207-L252) 在 `for` 循环内逐轨道 `update/create` + `deleteMany`，未包在 `prisma.$transaction` 中 |
| 判定 | <span style="color:red">**红（失败）**</span> |

---

## 三、安全基线（同轮实测采集）

| 检查的内容 | 期望 | 当前实际 | 判定 |
| --- | --- | --- | --- |
| 硬编码密钥特征扫描（`sk-*` / `AKIA*` / 私钥头） | 仓库内无真实密钥 | `git grep` 无匹配（exit code 1） | <span style="color:green">**绿（通过）**</span> |
| 硬编码凭据扫描（JWT_SECRET / DATABASE_URL / API_KEY 等赋值） | 仅测试夹具可接受 | 唯一命中 `tests/setup.ts:5:process.env.JWT_SECRET = "test-secret"`（测试占位值） | <span style="color:green">**绿（通过）**</span> |
| backend 生产依赖审计 | 无高危可修漏洞 | `@prisma/config` / `deepmerge-ts` / `effect` 均为 high，修复需升级 prisma 7（major，与当前 SQLite datasource 不兼容），记为已知风险 | <span style="color:green">**绿（已知风险，暂不阻断）**</span> |
| 敏感数据回传 | 响应不回传 `passwordHash`、不含密码明文 | API-43 / API-52 / API-103 / API-64 均断言通过 | <span style="color:green">**绿（通过）**</span> |

---

## 四、结论

- 本轮 381 条用例：377 通过、4 失败，按类别合并后绿项覆盖认证、越权、参数边界、并发、事务一致性、索引与性能、错误契约与安全基线。
- 4 条红均为**真实缺陷用例**（用例本身以 `[BUG]` 标注、按期望行为断言），不是环境问题：
  1. AI 任务轮询缺失任务归属校验（越权读他人任务），API-106 / API-107；
  2. WebRTC 握手 `roomId` 无类型校验，异常被兜成「服务器内部错误」，API-105；
  3. `persistYjsToRoom` 多表多次写未包事务，失败留下半成品数据，DB-10。
- 处置建议（本轮不修改源码）：优先修复 1（越权泄露），其次 3（数据一致性），再修 2（错误契约）；修复后重跑 `.\test.ps1` 并以退出码 0 作为合并门槛。
- 复测单条用例：`npx vitest run --config tests/vitest.config.ts tests/api/ai.test.ts -t "其他用户轮询他人编曲任务应返回 404，不应泄露任务内容"`。
- 原始逐条记录（含每条用例的前置条件、期望、实测值、耗时）见 [reports/_run-raw.md](file:///c:/Users/10031/code/jam_box/reports/_run-raw.md)。

---

# 五、修复记录（review-01 复测）

## 5.1 复测总览

| 项目 | 修复前 | 修复后 |
| --- | --- | --- |
| 用例总数 | 381 | 381 |
| 通过 | 377 | **381** |
| 失败 | 4 | **0** |
| 跳过 | 0 | 0 |
| 退出码 | 1 | **0（全部通过）** |
| 耗时 | 267.6s | 261.7s |
| 复测命令 | — | `powershell -ExecutionPolicy Bypass -File .\test.ps1 --report_file reports/_run-raw-after-fix.md` |
| 逐条明细 | `reports/_run-raw.md` | [reports/_run-raw-after-fix.md](file:///c:/Users/10031/code/jam_box/reports/_run-raw-after-fix.md) |

## 5.2 四条红项的修复与复测判定

| 编号 | 检查的内容 | 前置条件 | 期望 | 修复前实际 | 修复后实际 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| API-106 | 越权访问（编曲任务归属） | A 提交 `ai-compose`；B 为另一登录用户 | 404 `{code:404,msg:'任务不存在',data:null}` | 200，返回他人任务详情 | 404，响应体与期望完全一致 | <span style="color:green">**绿（通过）**</span> |
| API-107 | 越权访问（修复任务归属） | A 提交 `ai-fix`；B 为另一登录用户 | 404 `任务不存在` | 用例准备阶段 `TypeError: ... (reading 'jobId')` | 提交步骤断言 `status=200`，轮询返回 404 | <span style="color:green">**绿（通过）**</span> |
| API-105 | 握手参数类型校验 | `auth.roomId = 123`（数字） | `connect_error` msg 为 `鉴权失败` | msg 为 `服务器内部错误` | msg 为 `鉴权失败` | <span style="color:green">**绿（通过）**</span> |
| DB-10 | 事务边界（Yjs 回写原子性） | 轨道 2 音符，快照含 1 合法 + 1 非法 `instrumentType` | 整体回滚：name 仍为 `钢琴`、音符仍 2 条 | name 变为 `已改名的轨道`、音符被清空 | name 仍为 `钢琴`、音符仍 2 条、另一轨道保留 | <span style="color:green">**绿（通过）**</span> |

## 5.3 代码改动明细

| 文件 | 改动要点 | 对应缺陷 |
| --- | --- | --- |
| [client.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/client.ts#L24-L35) | 新增 `getOwnedJob(jobId, type, ownerId)`：任务不存在 / `type` 不匹配 / `payload.userId` 与当前用户不符，统一抛 404 `任务不存在`，不区分「无此任务」与「无权访问」，避免 jobId 探测 | API-106 / API-107 |
| [ai.ts](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L53-L90) | `POST /ai/compose` 与 `POST /ai/fix` 在 payload 中写入 `userId`（发起人）；`GET /ai/compose/:jobId`、`GET /ai/fix/:jobId` 改用 `getOwnedJob(..., "ai-compose"/"ai-fix", req.user!.id)` | API-106 / API-107 |
| [index.ts](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L353-L369) | `parseHandshakeAuth` 将 `token` / `roomId` 收窄为 `unknown` 并强制 `typeof === "string"`，非法类型直接返回 `null` → 中间件返回 `鉴权失败`，不再把脏参数送进 Prisma 触发 `服务器内部错误` | API-105 |
| [yjs.ts](file:///c:/Users/10031/code/jam_box/backend/src/lib/yjs.ts#L207-L257) | `persistYjsToRoom` 的「查/建轨道 + 清音符 + 建音符 + 删多余轨道」全部包进 `prisma.$transaction(async (tx) => ...)`，任一步失败整体回滚 | DB-10 |
| [ai.test.ts](file:///c:/Users/10031/code/jam_box/tests/api/ai.test.ts#L219-L240) | API-107 用例自身的准备请求 `POST /ai/fix` 请求体不符合接口契约（缺 `tracks`、issue 缺 `type`/`suggestion`）导致被 Zod 拦成 400、`body.data` 为 null；改为复用 `FIX_TRACK` / `FIX_ISSUE` 并断言 `created.status === 200` | API-107（用例夹具修正） |

> 说明：前 4 项为产品代码修复；第 5 项是**用例自身的夹具缺陷**——它在修复前就抛 `TypeError` 掩盖了真正的越权断言，修正后才能验证 `getOwnedJob` 的归属校验是否生效。断言（期望 404）本身未被放宽。

## 5.4 回归验证过程

按「先定向、后全量」执行，避免修复过程中反复全量跑：

| 阶段 | 范围 | 结果 |
| --- | --- | --- |
| 类型检查 | `npx tsc --noEmit -p backend/tsconfig.json` | 退出码 0，无类型错误 |
| 定向单测（第 1 轮） | 逐条 `-t` 跑 4 条红项 | API-106 / API-105 / DB-10 转绿；API-107 仍因用例夹具抛 `TypeError` |
| 定向单测（第 2 轮） | 修正夹具后重跑 `tests/api/ai.test.ts` | 定位到 `POST /ai/fix` 返回 400 及具体 Zod 报错 |
| 受影响文件回归 | `ai.test.ts` + `webrtc-signaling.test.ts` + `transaction.test.ts` + `export-share.test.ts` | 67 / 67 通过 |
| 全量终验 | `.\test.ps1`（31 个文件） | **381 / 381 通过，退出码 0** |

## 5.5 结论

- 修复后全量 381 条用例零失败，此前 4 条红项全部转绿，且未引入任何回归（受影响文件与全量结果一致）。
- 越权（API-106/107）采用「归属不符一律 404」策略，与既有 `/rooms/:roomId/export/job/:jobId` 的归属校验口径保持一致，既不泄露任务存在性，也不向调用方区分错误原因。
- 四个缺陷的根因与修复点均已落实到具体代码行，后续若同类接口新增轮询入口，应复用 `getOwnedJob` 而非直接 `getJob`。