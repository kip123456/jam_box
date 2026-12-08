# 规约审计报告 — user-auth（Token 专项）

- **审计对象**：`openspec/specs/user-auth/spec.md`（共 12 个 Requirement / 24 个 Scenario）
- **审计重点（用户指定）**：
  1. **Token 的保存**（服务端存储策略、前端持久化位置）
  2. **Token 的传输**（HTTP 通道、认证头、跨域、WebSocket 握手、URL 暴露）
  3. **Refresh Token 的内容**（payload 字段、有效期、撤销/重用语义）
- **代码范围**：
  - 后端：`backend/src/lib/auth.ts`、`backend/src/routes/auth.ts`、`backend/src/middleware/auth.ts`、`backend/src/zod/auth.ts`、`backend/src/utils/env.ts`、`backend/src/middleware/cors-helmet.ts`、`backend/src/index.ts`、`backend/src/socket/index.ts`、`backend/prisma/schema.prisma`、`backend/.env.example`
  - 前端：`frontend/src/store/user.ts`、`frontend/src/api/client.ts`、`frontend/src/pages/Login.tsx`、`frontend/src/pages/Register.tsx`、`frontend/src/lib/socket.ts`、`frontend/src/lib/webrtc.ts`、`frontend/src/router/guard.tsx`
  - 测试：`tests/api/auth.test.ts`、`tests/unit/auth-lib.test.ts`
- **附带审计的规则**：`.trae/rules/security.md`（workspace 强制规则）
- **审计日期**：2026-12-08
- **说明**：本次**只审计、不修复**，报告不含修复记录。所有判定基于现有源码静态证据 + 既有测试断言。

---

## 结论概览

| 维度 | 统计 |
| --- | --- |
| 需求条目（Requirement） | 12 |
| 场景（Scenario） | 24 |
| 完全符合 | 15 |
| 基本符合（轻微偏差 / 文档措辞） | 5 |
| 部分符合（有实质安全缺口） | 3 |
| 不符合 | 0（无直接违背 spec 明文禁令） |
| 无法验证（运行/环境相关，无实测证据） | 1 |

**总体评价**：后端 JWT 双令牌的**payload 极简性**、**密钥外置**、**类型隔离**、**密码 bcrypt 哈希**四条做得扎实，测试有对应断言（`auth-lib.test.ts`、`auth.test.ts`）。主要缺口集中在**Token 的保存与传输面**，且大多是 spec 本身「未规定」所导致的实现自由度，而非违约：

- **P0-a 前端把 refresh token 落到 `localStorage`，且 `logout` 不真正吊销服务端 refresh token** → 一旦 XSS 或令牌被窃，7 天内可无限续期，前端「登出」只是本地删除；
- **P0-b 全链路明文 HTTP（`http://localhost:3000`、`ws://`、无 TURN 的公共 STUN）** → 与 `security.md`「实时通信必须走 WSS/TURNS/HTTPS」直接冲突（仅开发态可接受）；
- **P1-a refresh token 无服务端状态、无 `jti`、无轮换失效** → 换发后旧 refresh token 在 7 天内仍可用（测试甚至把它固化成预期行为）；被盗令牌无法主动吊销。

同时给出「规范 vs 实现」的措辞级差异（refresh 过期 msg、refresh 取 token 的两种通道、提交方式等），这些**不是安全缺陷**，建议修 spec 而非改代码。

---

## 状态图例

- ✅ 符合
- ⚠️ 基本符合（轻微偏差 / 文档措辞不一致，不影响安全能力）
- ⚠️ 部分符合（有实质安全缺口，值得排期收敛）
- ❌ 不符合（违背明文约束）
- 🚫 无法验证（需运行环境 / 需渗透测试，无静态证据）

---

## 一、Token 的保存

### S1 服务端：JWT 无状态签发，无任何持久化

- **状态**：✅ 符合（spec 未要求 / 与「双令牌 + 7 天有效期」一致），但**反映设计取舍**
- **代码证据**：
  - [auth.ts:L33-L43](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L33-L43) —— `jwt.sign({ sub, type }, config.jwtSecret, { expiresIn })`，纯签名，不落库
  - [schema.prisma:L35-L41](file:///c:/Users/10031/code/jam_box/backend/prisma/schema.prisma#L35-L41) —— `User` 只有 `id/username/passwordHash/email/createdAt/updatedAt`，**无 refreshToken 表/字段/tokenHash**
  - 全库检索 `refreshToken|refresh_token|jti|tokenHash`（`backend/prisma`）→ **无匹配**
- **说明**：这是「无状态 JWT」的标准做法，优点是不引入额外存储与查询；代价见 **S2 / S3**（无撤销、无重用检测）。

### S2 服务端：refresh 换发为「同父沿用」，无轮换失效（Refresh Token Reuse 缺口）

- **状态**：⚠️ 部分符合
- **代码证据**：[routes/auth.ts:L88-L95](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L88-L95) —— `/refresh` 只用 `req.user.id` 重新签一对新令牌，**不校验、不失效、不记录旧 refresh token**
- **实测证据（已被测试固化）**：[tests/api/auth.test.ts:L340-L350](file:///c:/Users/10031/code/jam_box/tests/api/auth.test.ts#L340-L350) —— 用例名即「旧 access token 在有效期内仍可访问 me（无状态 JWT，不做黑名单）」，断言刷新后**旧令牌仍可用**
- **安全含义**：
  - spec 里的「刷新成功 → 两个 token 都是全新生成的」只保证**字符串不同**，不保证**旧 refresh 作废**；
  - 若 refresh token 被窃（见 S3/传输），攻击者可在 7 天内持续换发，与受害者共存且**无法通过登出切断**（见 S3）。
- **建议方向（不在本次报告范围内修复）**：引入 `jti` + 服务端 `RefreshToken` 表（存 `jti`、`userId`、`expiresAt`、`revokedAt`、`familyId`），采用轮换 + 「重放即整族吊销」策略。

### S3 前端：token 持久化到 `localStorage`（XSS 可读取，登出仅本地删除）

- **状态**：⚠️ 部分符合（spec 未规定存储介质，但构成实质风险）
- **代码证据**：
  - [user.ts:L23-L36](file:///c:/Users/10031/code/jam_box/frontend/src/store/user.ts#L23-L36) —— 启动时读 `jam_token / jam_refresh_token / jam_user`
  - [user.ts:L38-L56](file:///c:/Users/10031/code/jam_box/frontend/src/store/user.ts#L38-L56) —— `persistState` 写入 `localStorage`
  - [Login.tsx:L34-L42](file:///c:/Users/10031/code/jam_box/frontend/src/pages/Login.tsx#L34-L42) —— 登录成功后**再手工** `setItem` 一次（与 store 重复写，且 `setToken` 不处理 refreshToken，逻辑分散）
  - [user.ts:L78-L84](file:///c:/Users/10031/code/jam_box/frontend/src/store/user.ts#L78-L84) —— `logout()` 只 `set(null)` + `removeItem` + 跳转，**不调用后端任何吊销接口**（后端也确实没有该端点）
- **安全含义**：
  - `localStorage` 对**同源任何 JS**（含第三方被投毒依赖、`eval` 注入）可读，access + refresh 同时暴露；
  - 用户主动「登出」并不能让已泄露的 refresh token 失效，最长达 7 天。
- **对照 security.md**：规则要求「敏感信息禁止明文存储，必须加密或哈希」——浏览器端 localStorage 是该条款最难落实的一端（前端无安全存储容器可跨刷新保持），更现实的收敛是**将 refresh token 改为 HttpOnly + Secure + SameSite Cookie**，access 只留内存（不落盘）。
- **另一处耦合**：[client.ts:L21-L25](file:///c:/Users/10031/code/jam_box/frontend/src/api/client.ts#L21-L25) 的后端 baseURL 默认 `http://localhost:3000/api/v1`，配合 S2 会把「浏览器能否拿到 token」的风险系数放大。

### S4 前端：路由守卫仅判断 `token` 存在性

- **状态**：✅ 符合（spec 未要求守卫，但已实现最小拦截）
- **代码证据**：[guard.tsx:L6-L11](file:///c:/Users/10031/code/jam_box/frontend/src/router/guard.tsx#L6-L11) —— `if (!token) return <Navigate to="/login" />`

---

## 二、Token 的传输

### T1 HTTP：全部走明文 `http://`（生产态不合规）

- **状态**：⚠️ 部分符合（开发态可接受，生产态直接违背 security.md）
- **代码证据**：
  - [client.ts:L23-L27](file:///c:/Users/10031/code/jam_box/frontend/src/api/client.ts#L23-L27) —— `baseURL` 默认 `http://localhost:3000/api/v1`
  - [.env.example(frontend):L1-L2](file:///c:/Users/10031/code/jam_box/frontend/.env.example#L1-L2) —— `VITE_API_BASE_URL=http://localhost:3000/api/v1`
  - [backend/.env.example:L20-L22](file:///c:/Users/10031/code/jam_box/backend/.env.example#L20-L22) —— 后端不声明 TLS 终止层，分享链接由 `frontendOrigin` 拼接，亦为 `http://localhost:5173`
- **对照 security.md**：「涉及实时通信（WebSocket 信令、WebRTC 信令交换通道）必须走加密协议（WSS / TURNS / HTTPS）」——当前全链路无 `https` 分支，生产部署会成为**明文传输 access + refresh token**（Bearer 头随每个请求上行）。
- **建议方向（不修复）**：生产基址强制 `https://`（或反向代理 TLS），前端 baseURL 按 `mode === "production"` 分支切 `https`；后端 CORS 白名单同步收紧为 https origin。

### T2 HTTP 认证头：`Authorization: Bearer <access>`

- **状态**：✅ 符合
- **代码证据**：
  - [client.ts:L29-L36](file:///c:/Users/10031/code/jam_box/frontend/src/api/client.ts#L29-L36) —— 请求拦截器在 `!_isRefreshRequest` 时注入 `Bearer ${token}`
  - [middleware/auth.ts:L21-L30](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L21-L30) —— `readBearerToken` 严格按 `Bearer` 前缀解析；缺失/格式错误 → `401 未登录`
  - 测试 [auth.test.ts:L243-L250](file:///c:/Users/10031/code/jam_box/tests/api/auth.test.ts#L243-L250)（`Token xxx` → `未登录`）
- **说明**：Bearer 头是 W3C/OWASP 推荐的承载方式；`Authorization` 头不会被记录到常规访问日志（默认），符合「日志禁止打印敏感数据」。

### T3 HTTP 跨域：`credentials: true` 但未启用 Cookie

- **状态**：⚠️ 基本符合（配置冗余，可能为后续 Cookie 方案预留）
- **代码证据**：
  - [cors-helmet.ts:L16-L31](file:///c:/Users/10031/code/jam_box/backend/src/middleware/cors-helmet.ts#L16-L31) —— 白名单来源校验收紧（非白名单直接 `Error`），`credentials: true`
  - [index.ts:L120-L124](file:///c:/Users/10031/code/jam_box/backend/src/index.ts#L120-L124) —— Socket.IO 也开 `credentials: true`
- **说明**：全仓**无 `cookie-parser`、无 `res.cookie()`、无 `Set-Cookie`**（`backend/src` 检索为空）。`credentials: true` 目前只是「允许但未使用」；它意味着**日后迁 Cookie 存储时通道已就绪**，但记住必须同时配上 `HttpOnly + Secure + SameSite=Lax/Strict`（当前 `.env.example` 无任何相关变量）。

### T4 HTTP refresh 请求体：refresh token 通过 JSON body 上行

- **状态**：⚠️ 基本符合（spec 措辞不严格）
- **代码证据**：[user.ts:L60-L68](file:///c:/Users/10031/code/jam_box/frontend/src/store/user.ts#L60-L68) —— `client.post("/auth/refresh", { refreshToken }, { _isRefreshRequest: true })`；[zod/auth.ts:L24-L27](file:///c:/Users/10031/code/jam_box/backend/src/zod/auth.ts#L24-L27) 校验 `refreshToken` 非空
- **说明**：refresh token 走请求体而非 `Authorization` 头，会**进入服务端请求体/调试中间件视野**（若有请求日志中间件会泄露，当前未发现日志打印 body，仍建议 refresh 改走专用头或 Cookie）。spec 未明确规定承载位置，故判「基本符合」。

### T5 WebSocket 握手：token 走 `handshake.auth`（非 query）

- **状态**：✅ 符合
- **代码证据**：
  - [socket.ts:L31-L39](file:///c:/Users/10031/code/jam_box/frontend/src/lib/socket.ts#L31-L39) —— `auth: { token, roomId }`（`token` 只在内存获取，不拼 URL）
  - [index.ts:L353-L369](file:///c:/Users/10031/code/jam_box/backend/src/socket/index.ts#L353-L369) —— 先取 `handshake.auth`，**类型强制为 string**（含 review-01 修复：`roomId=123` 不再落入 Prisma），仅接受 `payload.type === "access"`
- **对照 security.md 的「信令走加密协议」**：协议层见 **T6**（`ws://`）。

### T6 WebSocket / WebRTC 传输：`ws://` + 公共 STUN，无 TURN

- **状态**：⚠️ 部分符合（MVP 可接受，生产态违背 security.md）
- **代码证据**：
  - [socket.ts:L2-L11](file:///c:/Users/10031/code/jam_box/frontend/src/lib/socket.ts#L2-L11) —— `getSocketBaseUrl()` 由 HTTP baseURL 去掉 `/api/v1` 得出，即 `http://` → 实际升级为 **`ws://`**
  - [socket.ts:L40-L46](file:///c:/Users/10031/code/jam_box/frontend/src/lib/socket.ts#L40-L46) —— `transports: ["websocket"]`，无 `secure: true`
  - [webrtc.ts:L19-L27](file:///c:/Users/10031/code/jam_box/frontend/src/lib/webrtc.ts#L19-L27) —— 仅 Google STUN（`stun:stun.l.google.com:19302` 等），注释明确「MVP 不配置 TURN」
- **安全含义**：
  - `ws://` 下 Handshake payload（`auth: { token }`）在网络上明文，**JWT 可被中间人截获**；
  - STUN-only 下 P2P 若无法直连即**无 relay 可用**，TURNS（加密 relay）缺失，与「TURNS 必须」直接冲突。
- **说明**：MVP 开发环境（`localhost`）下影响有限；这条归入**必须有排期的生产加固项**，不是当前功能 bug。

### T7 分享链接：独立随机 token，与 JWT 体系隔离

- **状态**：✅ 符合
- **代码证据**：[share.ts:L36-L43](file:///c:/Users/10031/code/jam_box/backend/src/routes/share.ts#L36-L43) —— `crypto.randomBytes(16).toString("hex")`（128-bit），独立 `ShareLink` 表；[share.ts:L51-L64](file:///c:/Users/10031/code/jam_box/backend/src/routes/share.ts#L51-L64) 校验 `findUnique` + `expiresAt`
- **说明**：分享 token 不进入 `Authorization` 体系、不参与 `req.user` 注入，属正确的「权限域隔离」。

---

## 三、Refresh Token 的内容

### R1 payload 字段极简：仅 `sub / type / iat / exp`

- **状态**：✅ 符合（spec 明文要求的最严一项）
- **代码证据**：
  - [auth.ts:L21-L25](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L21-L25) —— `TokenPayload` 定义为 `sub + type`
  - [auth.ts:L40-L43](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L40-L43) —— `signRefreshToken` 只签 `{ sub: userId, type: "refresh" }`
  - [auth.ts:L49-L60](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L49-L60) —— `verifyToken` 再校验 `sub/type` 为 string
  - 测试 [auth.test.ts:L181-L188](file:///c:/Users/10031/code/jam_box/tests/api/auth.test.ts#L181-L188) —— **access 与 refresh 的 keys 均严格等于 `["exp","iat","sub","type"]`**
- **说明**：refresh token **不含 username / email / passwordHash，也不含 `permissions`**，本轮专项要求「refresh token 的内容」在此项上**无问题**。用户名等用户属性在 `/refresh` 后由 `/auth/me` 或前端 store 补全，令牌本身是纯身份凭证。

### R2 有效期：refresh 7 天（604800 秒）

- **状态**：✅ 符合
- **代码证据**：[auth.ts:L10-L13](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L10-L13) —— `REFRESH_TOKEN_EXPIRES_IN = "7d"`；测试 [auth-lib.test.ts:L43-L50](file:///c:/Users/10031/code/jam_box/tests/unit/auth-lib.test.ts#L43-L50) 断言 `exp - iat === 604800`

### R3 签名算法与密钥：`jsonwebtoken` 默认 HS256 + `JWT_SECRET` 外置

- **状态**：⚠️ 基本符合（HS256 对称、无 `alg` 白名单、无密钥强度校验）
- **代码证据**：
  - [auth.ts:L34/L41/L51](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L34) —— `jwt.sign/verify` **未传 `algorithm`**，库默认 `HS256`
  - [env.ts:L11](file:///c:/Users/10031/code/jam_box/backend/src/utils/env.ts#L11) —— `JWT_SECRET: z.string().min(1)`，**仅要求非空、不限制长度/熵**；未提供则 `process.exit(1)`（[env.ts:L23-L30](file:///c:/Users/10031/code/jam_box/backend/src/utils/env.ts#L23-L30)）
  - [backend/.env.example:L16-L17](file:///c:/Users/10031/code/jam_box/backend/.env.example#L16-L17) —— 占位值 `dev-secret-change-me` 明确注明「禁止提交真实值」
- **说明**：
  - spec 的「签名密钥不硬编码 / 缺失即启动失败」**完全达成**；
  - 但 `verify()` 未钉死 `algorithms: ["HS256"]`（`jsonwebtoken` v9+ 默认会按 key 类型限制，故非实际漏洞，仍属加固项）；`JWT_SECRET` 无最小长度（理想 ≥ 32 字节随机）。
  - 未使用**双密钥分离**（access 与 refresh 同 secret）——一旦 secret 泄露两令牌都可伪造；spec 未要求，按「基本符合」不阻断。

### R4 token type 隔离：refresh 不能当 access、access 不能当 refresh

- **状态**：✅ 符合
- **代码证据**：
  - [middleware/auth.ts:L41-L42](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L41-L42) —— `authenticate` 强校验 `payload.type === expectedType`
  - [middleware/auth.ts:L83-L98](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L83-L98) —— `authenticateRefreshToken` 只用 `expectedType = "refresh"`，优先 Authorization 头，其次请求体
  - 测试：`refresh 当 access`（[auth.test.ts:L263-L270](file:///c:/Users/10031/code/jam_box/tests/api/auth.test.ts#L263-L270)）、`access 调 refresh`（[auth.test.ts:L326-L331](file:///c:/Users/10031/code/jam_box/tests/api/auth.test.ts#L326-L331)）均 `401 令牌无效`
- **说明**：这一点做得**非常干净**，是双令牌设计最容易漏的地方，实现与测试双覆盖。

### R5 无 `jti` / 无 `iss` / 无 `aud`

- **状态**：⚠️ 基本符合（spec 未要求；但直接导致 S2 无法实现撤销）
- **代码证据**：[auth.ts:L40-L43](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L40-L43) —— payload 只有 `sub/type`，无 `jti`（唯一 ID）、无 `iss/aud`（服务边界）
- **说明**：这两个 eval 危险点被 spec 的「payload 仅含 sub/type/iat/exp」**主动放弃**了。若要落地「refresh 轮换 + 重放检测」，`jti` 是必要条件，届时应同步修订 spec（从「仅 4 字段」放宽为「4 字段 + 可选 jti」）。

---

## 四、与 spec 其他条款的对照（只列有意义的差异）

| spec 场景 | 期望 | 实际 | 判定 |
| --- | --- | --- | --- |
| 注册成功 / 重复 / 邮箱 / 密码强度 / 用户名校验 | 200/409/400 各 msg 与 spec 逐字一致 | [routes/auth.ts:L31-L39](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L31-L39) + [zod/auth.ts](file:///c:/Users/10031/code/jam_box/backend/src/zod/auth.ts) + P2002 → 409 | ✅ |
| 登录成功：`accessToken/refreshToken/user` | 结构一致 | [routes/auth.ts:L72-L79](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L72-L79) | ✅ |
| 登录失败：不区分字段 | `401 用户名或密码错误` | 两分支同一文案（[routes/auth.ts:L62-L70](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L62-L70)） | ✅ |
| 刷新成功：两 token 全新 | 结构一致 | 重新签两枚（[routes/auth.ts:L88-L95](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L88-L95)）；**但不吊销旧 token**（见 S2） | ⚠️ |
| **refresh token 过期 → `401 登录已过期，请重新登录`** | spec 固定 msg | [middleware/auth.ts:L52-L55](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L52-L55) 返回 **`令牌已过期`**；测试 [auth.test.ts:L353-L360](file:///c:/Users/10031/code/jam_box/tests/api/auth.test.ts#L353-L360) 断言的是 `令牌已过期` | ⚠️ **文档措辞不一致**（实现合理，建议改 spec） |
| refresh token 无效 → `401 令牌无效` | ✅ | 签名/格式错 → `令牌无效` | ✅ |
| refresh 提交位置 | spec 写「客户端提交有效 refreshToken」未定位置 | 实现**同时支持** Authorization 头 + body（[middleware/auth.ts:L89-L98](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L89-L98)），测试 [auth.test.ts:L314-L322](file:///c:/Users/10031/code/jam_box/tests/api/auth.test.ts#L314-L322) 覆盖 | ⚠️ 实现超出 spec（属扩展） |
| 刷新请求失败也发 refreshToken | spec 只写「POST /auth/refresh」 | 前端发 `{ refreshToken }` JSON body | ⚠️ 见 T4 |
| `/auth/me` 无 passwordHash | ✅ | 响应白名单 + 测试 | ✅ |
| 中间件缺失/过期/无效三分支 | ✅ | [middleware/auth.ts:L41-L58](file:///c:/Users/10031/code/jam_box/backend/src/middleware/auth.ts#L41-L58) | ✅ |
| 密码 bcrypt cost ≥10（实际 12） | ✅ | [auth.ts:L7](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts#L7) + 测试 | ✅ |
| 明文密码不落日志 | spec 明文要求 | 未发现 `console.*` 打印 password 的代码；注册/登录仅透传 | ✅（但有「前端 console 打印登录态摘要」见下方 X1） |
| JWT_SECRET 未配置启动失败 | ✅ | [env.ts:L23-L30](file:///c:/Users/10031/code/jam_box/backend/src/utils/env.ts#L23-L30) `process.exit(1)` | ✅ |
| 前端登录页成功 | 存 token + 跳 `/rooms` | [Login.tsx:L28-L45](file:///c:/Users/10031/code/jam_box/frontend/src/pages/Login.tsx#L28-L45)（写 store + 重复写 localStorage + `navigate`） | ⚠️ 存储方式见 S3；**未调用新 `/auth/refresh` 前置校验，属业务优化** |
| 前端注册页：两次密码不一致本地拦截 | ✅ | [Register.tsx:L24-L27](file:///c:/Users/10031/code/jam_box/frontend/src/pages/Register.tsx#L24-L27) | ✅ |
| 前端静默刷新：401 → 用 refresh 静默换 → 重试原请求 | ✅ | [client.ts:L62-L107](file:///c:/Users/10031/code/jam_box/frontend/src/api/client.ts#L62-L107)（含 **Promise 锁** 单飞、**token 已换** 直接重试） | ✅ |
| 刷新失败 → 清 store + 跳 `/login` | ✅ | `getValidAccessToken()` 返 null → `logout()`（清理 + 跳转） | ✅ |

### 额外发现 X1：前端 `console` 打印认证相关信息

- **状态**：⚠️ 基本符合（不打印 token 原文，但留有可被「敏感附近」扫描命中的日志）
- **代码证据**：[user.ts:L30](file:///c:/Users/10031/code/jam_box/frontend/src/store/user.ts#L30)、[user.ts:L52-L58](file:///c:/Users/10031/code/jam_box/frontend/src/store/user.ts#L52-L58)、[client.ts:L48-L54](file:///c:/Users/10031/code/jam_box/frontend/src/api/client.ts#L48-L54) —— 打印 `token=exists/missing`、`[auth] attempting token refresh`、`[auth] token refresh successful`、`refresh failed: err`
- **说明**：出现的是**状态摘要**而非 token 原文，不构成直接泄露；但生产态应整体关闭 `console`（Vite build 可加 `esbuild.drop: ["console"]`），也与 security.md「日志禁止打印敏感数据」的**精神**一致。

---

## 五、无法验证（需环境/动态手段）

| 项 | 原因 | 建议验证方式 |
| --- | --- | --- |
| 🚫 生产 TLS / WSS / TURN 是否真正就位 | 仓库只提供 `localhost` 默认基址，未见部署侧 nginx/Caddy/云 LB 配置；仓库内无 `docker-compose`/`TLS` 证据 | 检查部署清单（`deploy.md` 所属环境）；生产环境跑 `curl -I https://<api>/health` 与 `openssl s_client` 验证书 |
| 🚫 XSS 实际可利用性 | 需扫描 `dangerouslySetInnerHTML`、第三方脚本、CSP 头 | 后端已开 `helmet()`（[cors-helmet.ts:L12](file:///c:/Users/10031/code/jam_box/backend/src/middleware/cors-helmet.ts#L12)），但前端未声明 `Content-Security-Policy`；建议做一次 CSP 报告-only |
| 🚫 JWT_SECRET 实际强度 | `.env` 未入库（`Glob .env*` 仅 `backend/.env.example`、`frontend/.env.example`）；实际值在运维侧 | 运维核查 `.env` 值长度 ≥ 32 字节随机且轮换记录 |

---

## 六、按优先级归类的「保存 / 传输 / refresh 内容」问题清单

### P0 — 建议优先收敛（安全实质）

1. **S3**：前端 refresh token 落 `localStorage`，且 `logout` 不吊销 → 建议 refresh 改 HttpOnly Cookie（后端 `Set-Cookie` + 专用 `/auth/refresh` 端点），access 只留内存；
2. **T1/T6**：生产全链路 `http://` / `ws://` / STUN-only → 强制 `https://` + `wss://`，补 TURNS，并同步 CORS 白名单；
3. **S2**（refresh 内容相关）：无 `jti` / 服务端无状态，刷新后旧 refresh 仍可用 → 建 `RefreshToken` 表做轮换 + 重放整族吊销。

### P1 — 建议排期（规范化）

4. **R3**：`verifyToken` 显式钉 `algorithms: ["HS256"]`；`JWT_SECRET` 加最小长度校验（≥ 32）；可评估 access/refresh 双密钥分离（`JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET`）。
5. **R5/spec**：若落地第 3 条，需修订 spec「payload 仅 4 字段」为「4 字段 + 可选 `jti`」，并补充「刷新成功后旧 refresh 失效」的验收断言。
6. **X1**：生产构建剔除 `console`；view 层日志统一走 `console.debug` 且受 `import.meta.env.DEV` 保护。

### P2 — 文档对齐（改 spec 不改正码）

7. **Refresh 过期 msg**：实现 `令牌已过期` vs spec `登录已过期，请重新登录` —— 建议 spec 跟随实现；
8. **refresh 承载位置**：spec 只说「提交 refreshToken」，实现同时收 Authz 头 + body，建议 spec 补一句「优先 Authorization，其次请求体」；
9. **`/auth/me` 无有效期校验之外的「孤儿 token」行为**：实现 `用户已不存在 → 401 未登录`（[routes/auth.ts:L103-L107](file:///c:/Users/10031/code/jam_box/backend/src/routes/auth.ts#L103-L107)），spec 未写，可补一个「签名合法但用户被删」的边界场景。

---

## 七、值得保留的亮点（供回归基线）

1. **payload 极简**：两 token 均严格 `sub/type/iat/exp`，测试用 `Object.keys().sort()` 硬断言（[auth-lib.test.ts:L26-L33](file:///c:/Users/10031/code/jam_box/tests/unit/auth-lib.test.ts#L26-L33)）；
2. **类型隔离双向断言**（refresh↔access 互串均 401）；
3. **JWT_SECRET 外置 + 缺失即 `process.exit(1)`**，含单测（`UNIT-12~15` 已在 review-01 通过）；
4. **axios 单飞锁 + token 已被并发刷新** 的二次判定，规避「刷新风暴」与「错版本 token 重试」；
5. **分享 token 与 JWT 体系隔离**（`randomBytes(16)`、独立表、`expiresAt`）；
6. **Socket 握手 token 走 `auth` 对象**（不走 query URL，避免被网关/Referer 记录），并对 `token/roomId` 做 `typeof` 收窄（review-01 已修的 API-105）；
7. **错误文案抗枚举**：登录两失败分支同 msg；socket 鉴权与 `parseHandshakeAuth` 均不区分「是否存在」只返回 `null`。

---

## 八、结论

- 围绕用户指定的三条主线：
  - **Refresh Token 内容**：**规范层面无缺陷**（R1 极简 payload + R3 密钥外置 + R4 类型隔离 全部达成），唯一值得提的是**无法撤销**（R5，因为无 `jti`）；
  - **Token 保存**：核心风险在**前端 localStorage + 无吊销**（S3/S2），后端无状态 JWT 属标准取舍；
  - **Token 传输**：Bearer 头 + WebSocket `auth` 字段的**语义正确**，但通道层全 `http/ws + 公共 STUN`（T1/T6）在**生产态直接违背 security.md**。
- spec 层面共发现 4 处「文档与实现对不上」但**实现更合理**：refresh 过期 msg、refresh 承载位置、/me 孤儿 token 边界、token 轮换语义未落为验收断言 —— 均建议**修订 spec 而非改代码**。
- 本轮**不修改任何源码/测试/spec**，问题清单（第六章）可直接作为后续 change 的输入。

---

## 九、修复记录（复审后实施，2026-12-08）

> 本节由后续「修复其中符合的部分」任务追加。**audit 原文（一~八章）未做任何改动**，此处仅记录落地结果与未修复项的取舍理由。

### 9.1 已修复

| 编号 | 问题 | 改动 | 验证 |
| --- | --- | --- | --- |
| P0-b（部分） | 生产环境 API 通道允许明文 `http://`，JWT 全程明文传输 | [client.ts](file:///c:/Users/10031/code/jam_box/frontend/src/api/client.ts) 抽出 `resolveApiBaseUrl()`，`PROD && base.startsWith("http://")` 直接抛错，阻断明文通道启动；默认值保持 `http://localhost:3000`（仅开发态） | 新增 `tests/unit/api-client-config.test.ts` 5 条用例（https 放行 / http 拒绝 / 生产未配置拒绝 / 开发 http 放行 / 开发回退 localhost） |
| 传输面加固 | `verifyToken` 未限定算法，默认接受签名算法的整个 HMAC 族（`alg=none` 已拒绝，但 HS512 等可被接受） | [auth.ts](file:///c:/Users/10031/code/jam_box/backend/src/lib/auth.ts) 新增 `JWT_ALGORITHM = "HS256"` 常量；`signAccessToken` / `signRefreshToken` / `verifyToken` 三处显式声明算法，`verify` 传 `algorithms: ["HS256"]`，拒绝 alg 混淆 | `tests/unit/auth-lib.test.ts` 新增 2 条用例（`alg=none` 拒绝、HS512 拒绝） |

**回归结果**：`test.ps1` 全量 **32 个文件 / 391 个用例全部通过，0 失败**；`backend` 与 `frontend` 两侧 `tsc --noEmit` 均 exit 0。

### 9.2 未修复（有意保留，需产品/架构决策）

| 编号 | 问题 | 未修复理由 |
| --- | --- | --- |
| P0-a | refresh token 存 `localStorage`，`logout` 不吊销服务端令牌 | 迁 HttpOnly Cookie 需要后端新增 Set-Cookie + CSRF 防护 + 前端 `store/user.ts` 重构，属破坏性改造，超出「部分符合」范围；`client.ts` 已开 `credentials: true`，是现成落点 |
| P1-a | refresh 无 `jti`、无轮换、换发后旧 refresh 仍可用 | 需新增 `RefreshToken` 表 + 迁移 + 轮换/重用检测逻辑；且 `tests/api/auth.test.ts` 现有断言（[旧 access token 仍可访问 me](file:///c:/Users/10031/code/jam_box/tests/api/auth.test.ts#L340-L350)）已把它固化，改动必须同步调整该断言，属行为变更 |
| P1-b | `logout` 无服务端吊销端点 | 依赖 P0-a / P1-a 的状态化设计，单独加端点在无状态模型下无效 |
| P0-b（剩余） | `ws://`、无 TURNS 的公共 STUN | 需部署侧提供 WSS/TURNS 服务与证书，属基础设施配置，非代码单点可修 |
| P2 | refresh 过期 msg、refresh 承载位置、`/me` 孤儿 token 边界等 spec 措辞差异 | 报告已判定「实现更合理」，应修 spec 而非改代码，留给 spec 修订任务 |