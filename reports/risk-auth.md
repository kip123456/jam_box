# 风险报告 — 认证与授权（Auth & AuthZ）

- **报告对象**：`tests/` 中与身份认证、令牌校验、角色权限、资源归属、跨房间越权相关的用例
- **代码范围**：`backend/src/lib/auth.ts`、`backend/src/middleware/auth.ts`、`backend/src/middleware/room.ts`、`backend/src/middleware/roomMember.ts`、`backend/src/routes/auth.ts`、`backend/src/routes/rooms.ts`、`backend/src/routes/tracks.ts`、`backend/src/routes/notes.ts`、`backend/src/routes/export.ts`、`backend/src/routes/share.ts`、`backend/src/routes/ai.ts`、`backend/src/queues/client.ts`、`backend/src/socket/index.ts`、`backend/src/index.ts`、`backend/prisma/schema.prisma`
- **测试基线**：全部用例**已跑通**（`tests/.tmp-run3.log` 记录 `Test Files 22 passed (22)` / `Tests 239 passed (239)`），本报告不再重复执行
- **报告日期**：2026-12-08

---

## 一、总体结论

| 维度 | 结论 |
| --- | --- |
| 身份认证（注册 / 登录） | **通过**。密码 bcrypt cost 12 哈希落库、响应字段白名单、登录失败不区分「用户名/密码」错误 |
| 令牌体系 | **通过**。access 15min / refresh 7d，payload 仅 `sub/type/iat/exp`，access 与 refresh 类型隔离，篡改/过期/错误算法一律 401 |
| 角色授权（房主 vs 成员） | **通过**。`requireRoomRole(owner)` 用于踢人/加锁/结束，非房主 403；`requireRoomMember` 用于编辑类操作 |
| 资源归属 / 跨房间越权 | **通过**。轨道按「所属房间成员」校验、音符按「所属轨道」校验、导出任务按「所属房间」校验、AI 任务按「发起用户」校验 |
| 实时通信授权（WebRTC 信令） | **通过**。握手强制 JWT + 成员校验，跨房间信令不转发，畸形信令不转发 |
| 敏感信息泄露防护 | **通过**。响应/日志/错误文案均不暴露 `passwordHash`、JWT 明文、LLM 原始输出与内部密钥 |

**一句话总结**：权限维度**当前无阻塞性缺陷**。授权采用「**认证中间件 → 角色中间件 → 资源归属校验**」三层递进结构，配合序列化层字段白名单与统一错误中间件，实现了纵深防御。剩余风险集中在**公开只读接口的可见性边界**与**无状态令牌不可吊销**（见第五节）。

---

## 二、测试手段（手段 / 内容）总览

| 手段 | 具体做法 | 覆盖用例 |
| --- | --- | --- |
| 多身份对照实验 | 同一次请求分别以「未登录 / 非成员 / 成员 / 房主 / 他人」五种身份发起，比对状态码 | 房间、轨道、音符、导出、分享、AI |
| 令牌构造（合法 / 伪造 / 过期 / 错类型） | `jwt.sign` 用错密钥、`expiresIn: -1`、refresh 冒充 access | `/auth/me`、`/auth/refresh` |
| 中间件单元直调 | 手工构造 `req/res/next` 调用 `requireRoomRole`，断言 `BusinessError.code` | `room-middleware.test.ts` |
| 构造非法握手 | `connectSocket` 传空 token / 错 token / 非成员 / 非字符串 roomId | `webrtc-signaling.test.ts` |
| 跨资源探测 | 用 A 房间的 `jobId` 去 B 房间查询、他人 `jobId` 轮询 | `export-share.test.ts`、`ai.test.ts` |
| 响应字段白名单断言 | `Object.keys(res.body.data).sort()` 精确比对；`JSON.stringify` 不含敏感词 | `auth.test.ts`、`rooms.test.ts` |
| 日志泄露检测 | 劫持 `console.error` 收集日志，断言不含明文密码 | `rooms.test.ts` |
| 算法混淆攻击 | 构造 `alg=none`、`HS512` 令牌 | `auth-lib.test.ts` |

---

## 三、逐用例：内容 / 判据 / 结果

### 3.1 注册：哈希存储与字段白名单（`tests/api/auth.test.ts`）

- **手段**：`POST /auth/register` 后读库比对 `passwordHash`，并检查响应 key 集合。
- **被测实现**：[auth.ts:L19-L50](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L19-L50) —— `hashPassword(password)`（cost 12，[auth.ts:L20-L23](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L20-L23)），响应显式列出 `id/username/email/createdAt`；重复用户名 `P2002` 映射 409。
- **判据**：
  1. `passwordHash !== 明文`、`startsWith("$2")`、cost 段 `=== "12"`；
  2. 响应 `data.passwordHash === undefined`，key 集合恰为 `[createdAt, email, id, username]`；
  3. 重复用户名 409 且 `msg === "用户名已被占用"`；
  4. 邮箱非法/密码过弱/用户名非法/类型错误 均 400 且**用户不落库**（`user.count() === 0`）。
- **结果**：**通过**。注册路径实现了「入口校验 → 哈希 → 白名单响应」全链路，没有任何明文或哈希外泄。

### 3.2 登录：双令牌签发与反枚举（`tests/api/auth.test.ts` + `tests/unit/auth-lib.test.ts`）

- **手段**：登录后 `jwt.decode` 检查 payload 与有效期；用不存在的用户名和错误密码分别登录比对错误文案。
- **被测实现**：[auth.ts:L53-L82](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L53-L82) —— 用户不存在与密码错误**均抛** `AuthError("用户名或密码错误")`。
- **判据**：
  1. `exp - iat === 900`（access）、`=== 604800`（refresh）；
  2. payload key 恰为 `[exp, iat, sub, type]`，不含 `username/email`；
  3. 两种失败路径响应体**完全相同**（`{ code: 401, msg: "用户名或密码错误", data: null }`）。
- **结果**：**通过**。登录接口不泄露「该用户名是否存在」，且令牌载荷最小化，避免把 PII 塞进可被 base64 解码的 JWT。

### 3.3 受保护接口 `/auth/me`：令牌校验矩阵（`tests/api/auth.test.ts`）

- **手段**：对 `/me` 分别发送「有效 access」「缺失 header」「`Token` 前缀错误」「错误密钥签名」「过期」「refresh 冒充 access」「合法签名但用户不存在」七种请求。
- **被测实现**：[middleware/auth.ts:L26-L63](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L26-L63)（Bearer 解析 + 类型校验）、[auth.ts#L64-L70](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L64-L70)（`verifyToken` 限定 HS256）、[auth.ts#L84-L108](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L84-L108)（查库兜底）。
- **判据**：有效 → 200 且不含 `passwordHash/password`；缺失/格式错/用户不存在 → 401「未登录」；签名错/错类型 → 401「令牌无效」；过期 → 401「令牌已过期」。
- **结果**：**通过**。令牌类型隔离由 `payload.type !== expectedType` 显式实现，refresh 无法访问 access 保护资源。

### 3.4 刷新令牌：仅接受 refresh 类型（`tests/api/auth.test.ts`）

- **手段**：`POST /auth/refresh` 分别用 refresh token（body / header 两种提交方式）、access token、伪造 refresh、过期 refresh。
- **被测实现**：[middleware/auth.ts:L66-L82](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L66-L82) —— 先读 Bearer，再退回 `refreshSchema` 解析 body。
- **判据**：refresh 成功换发**新**双令牌且新 access 可访问 `/me`；access 冒充 → 401「令牌无效」；伪造/过期 → 401。
- **结果**：**通过**。

### 3.5 房间角色授权（`tests/api/rooms.test.ts`）

- **手段**：对踢人、加锁、结束三类 owner-only 操作，分别用「房主 / 普通成员 / 非成员 / 未登录」发起。
- **被测实现**：[middleware/room.ts:L19-L49](file:///c:/Users/10031/code/jam_box/backend/src/middleware/room.ts#L19-L49) —— 查房间 → 查成员 → `member.role !== requiredRole && requiredRole !== member` → 403「无权限」。
- **判据**：
  1. 房主操作成功（`status === locked/ended`）；
  2. 普通成员 → 403「无权限」；
  3. 非成员 → 403「不是房间成员」；
  4. 未登录 → 401「未登录」；
  5. 房主踢自己 → 400「不能踢房主」。
- **结果**：**通过**。注意 `requireRoomRole` 的短路条件 `requiredRole !== MemberRole.member` 使「member 级操作」对房主同样放行（房主 ⊇ 成员权限），与 3.6 单元测试一致。

### 3.6 权限中间件单元验证（`tests/unit/room-middleware.test.ts`）

- **手段**：直接构造 `req.params.roomId`、`req.user.id` 调用 `requireRoomRole(MemberRole.owner)`，捕获 `next(err)`。
- **判据**：房间不存在 → `code 404`「房间不存在」；非成员 → `code 403`「不是房间成员」；成员调 owner 操作 → `code 403`「无权限」；房主通过且注入 `req.room` / `req.memberRole`。
- **结果**：**通过**。把中间件独立出来单测，避免了「只有集成测试覆盖、分支未被穷尽」的问题。

### 3.7 轨道访问的资源归属校验（`tests/api/tracks.test.ts`）

- **手段**：`POST /rooms/:roomId/tracks` 用非成员 token；`GET/PUT/DELETE /tracks/:trackId` 用非成员 token。
- **被测实现**：[middleware/roomMember.ts:L26-L60](file:///c:/Users/10031/code/jam_box/backend/src/middleware/roomMember.ts#L26-L60) —— `requireTrackAccess` 按 `trackId` 查轨道 → 再查轨道所属房间 → 再查成员。
- **判据**：
  1. 非成员创建/读取/更新/删除均 403「不是房间成员」；
  2. 未登录 401；轨道不存在 404「轨道不存在」；
  3. 更新时传入 `instrumentType` / `roomId` 被忽略（响应仍为原值）。
- **结果**：**通过**。`requireTrackAccess` 通过 `tracksRouter.use("/:trackId", ...)` 统一挂载，覆盖该前缀下所有方法，没有遗漏的「某一种 HTTP 动词未鉴权」。

### 3.8 音符接口的归属校验（`tests/api/notes.test.ts`）

- **手段**：非成员 POST 音符；对**别的轨道**的音符执行 PUT/DELETE。
- **被测实现**：[index.ts:L82-L86](file:///c:/Users/10031/code/jam_box/backend/src/index.ts#L82-L86)（`/tracks/:trackId/notes` 先 `authenticateAccessToken` 再 `requireTrackAccess`）+ [notes.ts#L35-L41](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L35-L41)（`assertNotesBelongToTrack`）。
- **判据**：
  1. 非成员 403、未登录 401、轨道不存在 404；
  2. 跨轨道音符操作返回 404「音符不存在」，且目标轨道数据未被改动（`count === 1`）。
- **结果**：**通过**。音符层采用「**路径资源归属**」校验，即音符 id 必须属于 URL 中的 trackId，杜绝「拿到他人 noteId 直接改」这类横向越权。

### 3.9 导出任务的房间级归属（`tests/api/export-share.test.ts`）

- **手段**：用 A 房间的 `jobId` 去 `GET /rooms/B/export/job/:jobId` 查询。
- **被测实现**：[export.ts:L48-L62](file:///c:/Users/10031/code/jam_box/backend/src/routes/export.ts#L48-L62) —— 查询后校验 `job.type === "export-audio" && payload.roomId === req.room.id`，不匹配抛 404。
- **判据**：跨房间查询 → 404「任务不存在」；本房间查询 → 200 且 `status === pending`；未登录 401；非成员 403。
- **结果**：**通过**。跨房间越权探测被统一映射为 404，避免通过状态码差异判断任务是否存在。

### 3.10 AI 任务的用户归属（`tests/api/ai.test.ts` + `tests/api/ai-llm.test.ts`）

- **手段**：用户 A 提交 `ai-compose` / `ai-fix` / `ai-ask` 任务后，用户 B 用其 jobId 轮询。
- **被测实现**：[queues/client.ts:L21-L32](file:///c:/Users/10031/code/jam_box/backend/src/queues/client.ts#L21-L32) —— `getOwnedJob` 校验 `job.type` 与 `payload.userId === ownerId`，任一不符抛 404。
- **判据**：
  1. 他人轮询 → 404「任务不存在」（`ai.test.ts` 中两条 `[BUG]` 用例、`ai-llm.test.ts` 一条用例）；
  2. 本人轮询 → 200 完整结构；
  3. AI 接口未登录 401，`compose/fix` 按 body `roomId` 校验成员（非成员 403）。
- **结果**：**通过**。测试文件中的 `[BUG]` 为历史标记，当前 `ai.ts` 轮询已全部接入 `getOwnedJob`，四条归属用例均成立；`requireRoomMemberById`（[ai.ts:L16-L28](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L16-L28)）补齐了「roomId 来自 body、无法复用路径中间件」的缺口。

### 3.11 分享链接：成员资格 + 转义（`tests/api/export-share.test.ts`）

- **手段**：`POST /rooms/:id/share` 用非成员、未完结合奏；`GET /shared/:token` 免登录并注入 HTML 特殊字符房间名。
- **被测实现**：[share.ts:L30-L48](file:///c:/Users/10031/code/jam_box/backend/src/routes/share.ts#L30-L48)（成员 + ended 校验）、[share.ts:L14-L21](file:///c:/Users/10031/code/jam_box/backend/src/routes/share.ts#L14-L21)（`escapeHtml`）。
- **判据**：
  1. active 房间 → 400「合奏尚未结束，无法分享」；非成员 → 403；
  2. 分享页 HTML 不含原始 `<img src=x onerror=...>`，含转义后的 `&lt;img`；
  3. token 不存在 / 过期 → 404。
- **结果**：**通过**。公开页免登录但做 HTML 转义，属于「**公开可访问 ≠ 可注入**」的正确实现。

### 3.12 WebRTC 信令：握手鉴权与房间隔离（`tests/api/webrtc-signaling.test.ts`）

- **手段**：用「无 token / 错 token / 非成员 / 非字符串 roomId」构造握手；用 A 房间 socket 向 B 房间 socket 发 offer；发送缺 `sdp` 的畸形信令。
- **被测实现**：[socket/index.ts:L155-L180](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L155-L180)（`/collab` middleware）、[socket/index.ts:L287-L296](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L287-L296)（`payload.to` 目标同房间校验）、[socket/index.ts:L314-L330](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L314-L330)（`parseHandshakeAuth`）、[socket/index.ts:L381-L399](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L381-L399)（`isValidWebrtcSignal`）。
- **判据**：
  1. 无 token / 缺 roomId / 伪造 JWT → `connect_error "鉴权失败"`；
  2. 非成员 → `connect_error "不是该房间成员"`；
  3. 跨房间信令 300ms 内**未**被对端收到；
  4. 畸形信令**未**被转发；
  5. 非字符串 roomId → 「鉴权失败」（文件内 `[BUG]` 用例，实现已在 `parseHandshakeAuth` 加 `typeof` 校验）。
- **结果**：**通过**。信令转发有「**三重过滤**」：结构合法 + 非自身 + 目标同房间；握手有「**类型校验 + JWT 校验 + 成员校验**」，测试文件中标注的 `[BUG]`（roomId 类型非法暴露 500）已被 `typeof` 校验修复。

### 3.13 算法混淆与令牌完整性（`tests/unit/auth-lib.test.ts`）

- **手段**：构造 `alg=none` 无签名令牌、`HS512` 令牌、篡改尾字节令牌、过期令牌。
- **被测实现**：[auth.ts:L63-L70](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L63-L70) —— `jwt.verify(token, secret, { algorithms: ["HS256"] })`。
- **判据**：以上四类均抛 `JsonWebTokenError` / `TokenExpiredError`。
- **结果**：**通过**。显式限定算法白名单，堵住经典的 `alg=none` 绕过与算法降级攻击。

### 3.14 敏感信息不外泄（`tests/api/rooms.test.ts` + `tests/api/ai-llm.test.ts`）

- **手段**：劫持 `console.error` 收集日志；对 LLM 失败路径检查 `job.error` 文案。
- **被测实现**：[middleware/error.ts:L16-L46](file:///c:/Users/10031/code/jam_box/backend/src/middleware/error.ts#L16-L46)（统一错误响应）、[worker.ts:L15-L31](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts#L15-L31)（`publicErrorMessage` 收敛）。
- **判据**：
  1. 加入私有房间的错误日志不含 `secret123` / `leak-check-pwd`；
  2. LLM 失败时 `job.error === "AI 服务暂不可用，请稍后再试"`，不含 `500` / `sk-live-key` / `pitch` / `150` / `"tracks"`；
  3. 私有房间详情对非成员不返回 `passwordHash`。
- **结果**：**通过**。实现了「**日志脱敏 + 错误文案收敛 + 响应字段白名单**」三重防护。

---

## 四、断言 vs 实现证据对照

| 断言意图 | 实现落点 | 验证方式 |
| --- | --- | --- |
| 密码不可逆 | [auth.ts:L20-L23](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L20-L23) | cost 12 + 白名单响应 |
| 登录不泄露用户存在性 | [routes/auth.ts:L65-L76](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L65-L76) | 两条失败路径同文案 |
| 令牌类型隔离 | [middleware/auth.ts:L44-L47](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L44-L47) | refresh 访问 `/me` → 401 |
| 算法白名单 | [auth.ts:L64-L66](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L64-L66) | alg=none / HS512 判无效 |
| 房主独享操作 | [middleware/room.ts:L36-L38](file:///c:/Users/10031/code/jam_box/backend/src/middleware/room.ts#L36-L38) | 成员调 owner 操作 403 |
| 轨道归属房间 | [middleware/roomMember.ts:L26-L60](file:///c:/Users/10031/code/jam_box/backend/src/middleware/roomMember.ts#L26-L60) | 非成员 403 |
| 音符归属轨道 | [notes.ts:L35-L41](file:///c:/Users/10031/code/jam_box/backend/src/routes/notes.ts#L35-L41) | 跨轨道 404 |
| 导出任务归属房间 | [export.ts:L52-L56](file:///c:/Users/10031/code/jam_box/backend/src/routes/export.ts#L52-L56) | 跨房间 404 |
| AI 任务归属用户 | [queues/client.ts:L21-L32](file:///c:/Users/10031/code/jam_box/backend/src/queues/client.ts#L21-L32) | 他人轮询 404 |
| 信令同房间转发 | [socket/index.ts:L287-L296](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L287-L296) | 跨房不转发 |
| 握手参数类型校验 | [socket/index.ts:L314-L330](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L314-L330) | 非字符串 roomId → 鉴权失败 |
| 分享页 HTML 转义 | [share.ts:L14-L21](file:///c:/Users/10031/code/jam_box/backend/src/routes/share.ts#L14-L21) | 不产生可执行标签 |
| 错误文案收敛 | [worker.ts:L15-L23](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts#L15-L23) | 不含上游细节 |

---

## 五、残留风险（结构性观察，非测试失败）

### A-1 无状态 JWT 不支持吊销（无黑名单）

- **位置**：[routes/auth.ts:L84-L88](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L84-L88)（refresh 直接重签，不失效旧令牌）。
- **现象**：`auth.test.ts` 明确断言「旧 access token 在有效期内仍可访问 `/me`（无状态 JWT，不做黑名单）」。这意味着用户「登出」或「刷新」后，旧 access token 仍可用最长 15 分钟、旧 refresh token 仍可用最长 7 天。
- **影响**：令牌一旦泄露（日志、中间人、共享设备），无法在服务端即时吊销；refresh 轮换也不具备 reuse detection，被盗 refresh 可无限续期。
- **测试为何通过**：这是**有意设计**（用例名即为「无状态 JWT，不做黑名单」），用例验证的是当前策略而非缺陷。
- **风险等级**：中（安全设计取舍，取决于部署场景）
- **收敛方向**：引入 refresh token 版本号 / 存储 `jti`，登出时写入黑名单（Redis / DB），refresh 轮换时作废旧 refresh；或缩短 access 有效期。

### A-2 公开只读接口的「可见性边界」依赖 `isPublic`

- **位置**：[rooms.ts:L148-L170](file:///c:/Users/10031/code/jam_box/backend/src/routes/rooms.ts#L148-L170) —— `canViewTracks = room.isPublic || Boolean(member)`。
- **现象**：公开房间的完整轨道/音符数据对**任何登录用户**（含非成员）可见；私有房间才隐藏 `tracks`。若业务预期「未加入的人只应看到房间元信息」，当前实现会暴露编曲内容。
- **影响**：属于**产品可见性策略**，非权限绕过；但公开房间的乐谱数据等同于「公开内容」。
- **测试为何通过**：`rooms.test.ts` / `tracks.test.ts` 明确断言「公开房间允许非成员只读轨道；私有房间非成员 tracks 为空」，与实现一致。
- **风险等级**：低（取决于产品定义）
- **收敛方向**：若需收紧，可在 `serializeRoom` 中对非成员返回 `tracks: []` 或仅返回轨道元信息（不含音符）。

### A-3 房间列表接口的匿名访问

- **位置**：[rooms.ts:L70-L76](file:///c:/Users/10031/code/jam_box/backend/src/routes/rooms.ts#L70-L76) —— `optionalAuthenticateAccessToken` 允许匿名获取 20 条公开房间。
- **现象**：`GET /rooms` 默认匿名可读（仅 active + public），`?status=ended` 则强制登录。
- **影响**：公开房间列表（名称、房主用户名、成员数）对匿名可见；属于「发现页」的常规设计。
- **风险等级**：低（设计如此）
- **收敛方向**：若要求匿名不可见房主用户名，可在列表序列化中对匿名请求隐去 `owner`。

### A-4 Socket.IO `/yjs|roomId` 动态 namespace 的鉴权一致性

- **位置**：[socket/index.ts:L130-L155](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L130-L155) —— y-socket.io 的 `authenticate` 复用 `parseHandshakeAuth` + 成员校验。
- **现象**：Yjs 协同 namespace 与 `/collab` namespace 分属两套鉴权回调，但复用同一 `parseHandshakeAuth`。当前逻辑一致，但属于**两处独立实现**，后续修改易产生漂移（只改一处导致绕过）。
- **风险等级**：低（当前一致，属维护性风险）
- **收敛方向**：把「JWT + 成员校验」抽成单一共用函数，两个 namespace 均调用。

### A-5 `requireRoomRole` 的 `member` 短路语义

- **位置**：[middleware/room.ts:L36-L38](file:///c:/Users/10031/code/jam_box/backend/src/middleware/room.ts#L36-L38) —— `if (member.role !== requiredRole && requiredRole !== MemberRole.member)`。
- **现象**：`requiredRole === member` 时**跳过所有角色判断**，任何成员（含 owner）均放行。这是「房主是成员超集」的正确实现，但语义依赖调用方记得「member = 任意成员」。
- **风险等级**：低（当前调用点均已明确）
- **收敛方向**：可改为显式角色权重（`roleRank`）比较，让权限层级更直观，避免未来新增角色时短路逻辑失效。

---

## 六、结论与建议优先级

| 优先级 | 项 | 理由 |
| --- | --- | --- |
| P1 | A-1 令牌吊销 / refresh 轮换 | 安全设计取舍，泄露后影响面最大（7 天 refresh 可用） |
| P2 | A-2 公开房间 tracks 可见性策略确认 | 需与产品确认「乐谱是否属于公开内容」 |
| P3 | A-4 两套 namespace 鉴权复用函数 | 维护性风险，当前行为正确 |
| P3 | A-5 角色权重显式化 | 可读性优化 |
| P3 | A-3 匿名房间列表字段裁剪 | 视产品要求 |

**结论**：权限维度**当前无阻塞性缺陷**。认证与授权链路完整覆盖「注册 → 登录 → 令牌校验 → 角色校验 → 资源归属 → 实时信令」全环节，`tests/` 中的历史 `[BUG]` 标注（AI 任务归属、Socket roomId 类型校验）对应当前实现均已修复，断言与代码行为一致。建议优先排期 A-1（令牌吊销），其余为可见性策略确认与维护性优化。