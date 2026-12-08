# 项目报告 · 合奏盒子 · 第 1 组

- 项目：合奏盒子（jam_box）——实时在线合奏、协同编曲的 AI 增强平台
- 成员与分工：kip123456（规约与变更管理、初始化与合并——提交集中在 `openspec/changes/archive/` 与各特性分支的 merge commit，记录见 `openspec/specs/`）、haha（后端、AI、测试与审计——提交集中在 `backend/src/`、`tests/`、`reports/`、`benchs/`）
- 仓库地址：`https://github.com/kip123456/jam_box.git`
- 演示视频下载地址：`https://disk.pku.edu.cn/link/AABF9EC644257146DF91E9FF69B324CE66`
- 使用的 Harness：Trae IDE（模型 Kimi-K2.6，规则见 `.trae/rules/`）
- 支撑记录目录：`reports/`（测试评审、规约审计、风险三查、压测记录）
- 提交日期：2026-12-08

## 1. 一句话介绍

合奏盒子面向业余爱好者，解决异地合奏与编曲难的问题：多人进入同一房间，在同一份多轨乐谱上实时编辑，编辑中可随时调用 AI 生成轨道、答乐理问题、修谱面错误。

## 2. AI 写了什么

- AI 生成的产物：本组全部代码、规约与文档均由 AI 生成——这是本课程的默认做法，一句带过。代码与规约之外的 AI 产出，逐项列全：
- 规则文件：`.trae/rules/` 下规则——`security.md`（敏感配置、鉴权、日志脱敏、实时通信加密）、`backend.md`（路由分模块、`/api/v1` 版本化、统一响应格式、禁止 SQL 拼接、外部调用超时）、`ai.md`（LLM 超时与 max_tokens、长任务异步化）
- 接口与数据层用例：`tests/` 下 31 个测试文件——`tests/api/`（认证、房间、轨道、音符、导出分享、AI、WebRTC 信令、错误契约）、`tests/unit/`（中间件、校验器、worker、store）、`tests/db/`（并发、事务、索引计划）
- 评审记录：`reports/review-01.md`（全量测试含先红后绿与修复记录）、`reports/review-02.md`（`ai-enhancements` 规约审计）、`reports/review-03.md`（`user-auth` Token 专项审计）
- 高风险三查记录：`reports/risk-concurrency.md`、`reports/risk-transaction.md`、`reports/risk-auth.md`——内容：用例设计、判据、结果与残留风险
- 压测脚本与报告：`benchs/`（k6 场景 `login | reads | writes | ai | mixed`，`benchs/lib/` 公共库与 `benchs/mock-llm.mjs` 假 LLM，AI 场景不消耗真实 API Key）、`reports/bench-01.md`（改造前）、`reports/bench-02.md`（改造后）、`reports/bench.md`（对比汇总）
- 验证命令编排：`test.ps1` / `test.sh`、`bench.ps1` / `bench.sh`
- README：`README.md`——内容：两条启动方式、环境变量传递、测试与压测命令
- 使用的 Harness：Trae IDE（模型 Kimi-K2.6）
- 七类核查问题与检查手段如下：

| 类 | 核查问题 | 检查手段 |
| --- | --- | --- |
| 接口入口 | 参数校验、状态码、统一响应格式是否齐 | 脚本 `test.ps1` + `tests/api/` 断言 `{code,msg,data}` 与状态码，`tests/api/error-contract.test.ts` 覆盖 404/400/403/409 |
| 业务逻辑 | 状态流转与分支是否符合规约场景 | AI 自审 对照 `openspec/specs/*/spec.md` 场景 + 脚本 `tests/api/rooms.test.ts`、`tests/api/ai.test.ts` |
| 数据库 | 事务边界、索引、慢查询 | 脚本 `tests/db/transaction.test.ts` 回滚断言、`tests/db/index-plan.test.ts` 以 `EXPLAIN QUERY PLAN` 断言命中索引 |
| 公共函数 | 边界值与空值是否处理 | 脚本 `tests/unit/` 单元测试——`validators.test.ts`、`lib-serdes.test.ts`、`error-middleware.test.ts`、`env.test.ts` |
| 错误处理 | 错误码与降级路径是否完整 | 脚本 `tests/api/ai-llm.test.ts` 断言任务 `failed` + 友好文案；`tests/unit/worker.test.ts` 覆盖不重试与重试耗尽路径 |
| 安全 | 越权、注入、密钥与依赖 | 脚本 `tests/api/` 多身份反例（非成员 403、他人任务 404）、`review-01.md` 第三节密钥与依赖扫描；AI 自审 `.trae/rules/security.md` |
| 性能 | 慢查询、N+1、并发下的表现 | 脚本 k6 压测 `bench.ps1` + `reports/bench.md` 阈值门禁（`P95_MS`、`MAX_FAIL_RATE`） |

## 3. 审核记录

| # | 用什么手段查 | 查了什么 | 怎么判的 | 结果 |
| --- | --- | --- | --- | --- |
| 1 | 脚本 `test.ps1` 全量运行 31 个测试文件 | 381 条用例，提交号 5c6062a | 以退出码 0 与全绿为合并门槛；失败按期望行为断言，不归为环境问题 | 首轮 377 通过 / 4 失败（越权读他人任务、握手参数无类型校验、Yjs 回写未包事务）→ 修复后复测 381/381 全绿、退出码 0，用例常驻。记录：`reports/review-01.md` |
| 2 | AI 自审 `openspec/specs/ai-enhancements/spec.md`，交叉审 `.trae/rules/ai.md` 与 `backend.md` | LLM 生成非法数据时的错误文案与 debug 日志 | 逐条对照规约场景判定，证据落到具体代码行 | 自审报出「`Job.error` 把业务校验细节透给前端」→ worker 统一收敛文案、原始原因只进服务端日志，复测通过。记录：`reports/review-02.md` |
| 3 | AI 自审 `openspec/specs/user-auth/spec.md` 的 Token 保存与传输 | 令牌持久化位置、传输通道、refresh 轮换语义 | 对照 `.trae/rules/security.md`「敏感信息禁止明文存储」「实时通信必须走 WSS / TURNS」 | 自审报出「refresh 落 `localStorage` 且登出不吊销」「全链路 `http` / `ws` 无 TURN」两条 P0 → 修 `user-auth` 相关问题，其余按 P0/P1 排期。记录：`reports/review-03.md` |


## 4. 高风险三查

- 并发（脚本）：`tests/db/concurrency.test.ts` 用 `Promise.all` 并发扇出——同一房间并发加入 5 次、同一 job 并发领取 5 次、同一轨道并发清空 4 次、并发创建 8 个房间号；`tests/unit/worker.test.ts` 并发两次 `runJob`。断言成员记录 ≤ 1、handler 只执行 1 次、音符数收敛为 0、房间号无重复。结果：`updateMany({ where: { status: "pending" } })` 条件更新与唯一约束兜底生效，无阻塞性缺陷；残留两处读-改-写窗口（房间号先查后插、`Track.position` 读 max 再 +1）记为 P2/P3 排期。记录：`reports/risk-concurrency.md`
- 事务（脚本）：`tests/db/transaction.test.ts` 覆盖批量音符建/改/删的整体回滚（含中途插入非法 `pitch`、不存在 id）、Yjs 回写全流程原子性、`Room → Track → Note` 与 `Room → RoomMember` 级联删除、唯一约束拦截。结果：`transaction` 与数据库外键保证无半成品残留，DB-10 修复后回写中途失败整体回滚；残留 `end` 房间与回写不在同一事务（T-1）记为低~中风险。记录：`reports/risk-transaction.md`
- 权限（脚本）：`tests/api/auth.test.ts`、`rooms.test.ts`、`tracks.test.ts`、`notes.test.ts`、`export-share.test.ts`、`ai.test.ts`、`webrtc-signaling.test.ts` 用「未登录 / 非成员 / 成员 / 房主 / 他人」多身份对照——非成员 403、成员调房主操作 403、他人任务与跨房间任务 404、跨房间信令不转发、`alg=none` 与 `HS512` 令牌一律 401、分享页 HTML 转义。结果：认证中间件 → 角色中间件 → 资源归属校验三层递进全部成立；残留无状态令牌不可吊销（A-1）记为已知设计取舍。记录：`reports/risk-auth.md`


## 5. 门禁与演示

- 验证命令：`.\test.ps1`（Windows PowerShell，或 `./test.sh`）——进程内跑 31 个测试文件、381 条用例全绿、退出码 0；附加 `--report_file reports/latest.md` 可把报告写入单个文件。回归证据与先红后绿的全程在 `reports/review-01.md`。压测门禁：`.\bench.ps1 ai` 与 `.\bench.ps1 mixed`（`P95_MS=14000`、`MAX_FAIL_RATE=0.01`，AI 场景 Mock LLM 固定 13s，全程不消耗真实 API Key）
- 演示录屏先把 `.\test.sh` 跑一遍并展示 381/381 全绿与退出码 0，再按照README.md中的参数 `.\bench.ps1 mixed` 展示阈值通过；随后注册登录、创建房间、加入房间，用 AI 编曲生成一条轨道、向 AI 提问一次乐理问题

## 6. 复盘

- 代价最大的一次返工：`POST /ai/ask` 最初在请求链路内同步调用 LLM（15s 超时），Mock LLM 13s 时 `ai` 场景 p95 为 13.02s。返工为「提交任务 + worker 异步执行 + 前端轮询」两段式（`backend/src/routes/ai.ts` 改为返回 `jobId` 并新增 `GET /ai/ask/:jobId`，`aiHandlers.ts` 新增 `askHandler`，`errors.ts` 新增不可重试错误避免确定性失败被重试放大），同参数复测 p95 降到 21.96ms（RATE=3、RAMP=5s、稳态 10s、Mock LLM 13s），失败率维持 0%。前后数据与复现命令见 `reports/bench.md`、`reports/bench-01.md`、`reports/bench-02.md`