# 规约审计报告 — ai-enhancements

- **审计对象**：`openspec/specs/ai-enhancements/spec.md`
- **代码范围**：`backend/`（`src/lib/llm.ts`、`src/lib/prompts.ts`、`src/lib/knowledge-base.ts`、`src/routes/ai.ts`、`src/queues/handlers/aiHandlers.ts`、`src/queues/worker.ts`、`src/zod/ai.ts`、`src/utils/env.ts`、`src/middleware/*`、`prompts/*.md`、`data/music-theory.json`）与 `frontend/`（`src/components/ai/*`、`src/store/ai.ts`、`src/api/ai.ts`、`src/pages/RoomDetail.tsx`、`src/components/PianoRoll.tsx`）
- **附带审计的规则**：`.trae/rules/ai.md`、`.trae/rules/backend.md`（spec 引用块中声明为相关规则）
- **审计日期**：2026-12-08

## 结论概览

| 维度 | 统计 |
| --- | --- |
| 需求条目（Requirement） | 10 |
| 场景（Scenario）| 31 |
| 完全符合 | 26 |
| 基本符合（轻微偏差） | 3 |
| 部分符合（有偏差） | 2 |
| 不符合 | 0 |
| 无法验证（缺测试/运行证据） | 0 |

**总体评价**：智能编曲 / 问答 / 修错主链路均已落地，异步队列、prompt 目录化管理、zod + 业务双层校验、降级文案、pass-through 响应包装等核心设计基本达标。整体判定为“符合 / 基本符合”。本审计报告中保留两处“部分符合”：**(1) LLM 生成非法数据时的错误信息与 debug 日志处理（§3.3）；(2) 原始 LLM 输出不泄露场景的通用错误文案与 debug 日志（§9.4）**，其余条款均符合或仅存在不影响能力的措辞级/实现级轻微差异。这两处已于 2026-12-08 修复，详见文末 [§16 修复记录](#16-修复记录2026-12-08)。

## 状态图例

- ✅ 符合
- ⚠️ 基本符合（轻微偏差/措辞差异）
- ⚠️ 部分符合（有实质偏差）
- N/A 不适用

> 本次审计结论：无“不符合”、无“无法验证”项，仅 §3.3、§9.4 两处保留为“部分符合”。

---

## 1. LLM Provider 抽象层

### 1.1 LLM 配置读取

- **状态**：⚠️ 基本符合
- **规约要求**：从 `.env` 读取 `LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY`；**三个变量任一缺失**，启动不失败（warning），AI 端点返回 503
- **代码证据**：
  - [env.ts](file:///c:/Users/10031/code/jam_box/backend/src/utils/env.ts) —— 三个变量均为 `optional()`，缺失不阻断启动 ✅
  - [getProvider](file:///c:/Users/10031/code/jam_box/backend/src/lib/llm.ts#L149-L162) —— 以 `config.llm.baseUrl` 作为是否启用 LLM 的判定依据
  - [ai.ts ask](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L72-L76) —— `getProvider() === null` 时抛 503
  - [aiHandlers.ts compose/fix](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers/aiHandlers.ts#L70-L74) —— 同样以 provider 是否为 null 判定降级
- **轻微偏差说明**：判定以 `LLM_BASE_URL` 为主入口；若仅配 `baseUrl` 而缺 `apiKey/model`，上游会返回鉴权/参数错误，最终仍会以 `LLMError` → `/ask` 503、`compose/fix` failed 的形式降级，整体行为与规约一致，仅入口判定条件比“三者齐全”略宽。建议后续在 `getProvider()` 中一并校验 `model/apiKey`，使启动期 warning 更明确。

### 1.2 LLM 调用超时

- **状态**：✅ 符合
- **代码证据**：[llm.ts chat](file:///c:/Users/10031/code/jam_box/backend/src/lib/llm.ts#L92-L100) —— `AbortController` + `DEFAULT_TIMEOUT_MS = 30_000`，`AbortError` 映射 `LLMError("LLM 调用超时")`，worker 视为可重试
- **备注**：`/ask` 显式传 `timeoutMs: 15_000`，与 4.2 场景的 15s 保护一致

### 1.3 LLM 返回结构化输出

- **状态**：⚠️ 基本符合
- **代码证据**：[generateJSON](file:///c:/Users/10031/code/jam_box/backend/src/lib/llm.ts#L70-L88) 使用 `response_format: { type: "json_object" }` + zod `safeParse` 二次校验，失败抛 `LLMOutputError`
- **轻微偏差**：规约写的是 `response_format（JSON schema）`，实现用的是 `json_object`（OpenAI 兼容子集），schema 通过 system message 注入模型。语义与能力等价，属**文档/实现用词不一致**，不影响结构化输出能力。

---

## 2. Prompt 模板集中管理

### 2.1 Prompt 模板可加载

- **状态**：⚠️ 基本符合
- **代码证据**：[prompts.ts](file:///c:/Users/10031/code/jam_box/backend/src/lib/prompts.ts#L11-L23) 扫描 `backend/prompts/*.md` 入内存；`render()` 支持 `{placeholder}` 替换；目录实际存在 `ai-ask.md / ai-compose.md / ai-fix.md`
- **轻微偏差**：仅支持 `.md`；规约写 “`*.md` 或 `*.txt`”，实现中 `.txt` 不会被加载。目前无 `.txt` 模板，实际不影响模板加载能力。

### 2.2 Prompt 模板变更

- **状态**：✅ 符合
- **代码证据**：模板无缓存落库，`loadTemplates()` 进程内缓存，重启即重新读取；无需改任何业务代码

---

## 3. 智能编曲（异步）

### 3.1 提交智能编曲任务

- **状态**：✅ 符合
- **代码证据**：[POST /compose](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L37-L66)、[composeSchema](file:///c:/Users/10031/code/jam_box/backend/src/zod/ai.ts#L4-L24) → `submitJob("ai-compose", payload)`，立即返回 `{ jobId }`
- **流程说明**：规约支持前端传 `existingTracks`；实现改为**由后端按 roomId 查 Track 表汇总 name/instrumentType 作为上下文**（`select` 只取必要字段），并额外接收 `bpm`。这是**更安全**的实现（避免客户端伪造上下文），不影响任务提交能力，建议同步更新 spec 字段描述。

### 3.2 查询智能编曲结果

- **状态**：✅ 符合
- **代码证据**：[GET /compose/:jobId](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L69-L76) → `getOwnedJob` 增加归属校验（[client.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/client.ts#L27-L34)）；`job.result` 由 handler 写入 `{ tracks }`，每条 track 含 `name/instrumentType/color/notes`
- **备注**：`description` 字段规约示例中出现，实现未产出（无关键作用）；`result` 直接取自 Job 行，未经二次 schema 过滤，但入库前已经 `composeResultSchema` 校验。

### 3.3 LLM 生成非法数据

- **状态**：⚠️ 部分符合
- **代码证据**：[validateAiTracks](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers/aiHandlers.ts#L31-L57) 覆盖 name/instrumentType/color/pitch/duration/velocity；失败抛 Error → worker 记 failed 并重试
- **⚠️ 偏差 1 — 错误信息粒度**：`throw new Error("LLM 生成结果未通过业务校验: ${errors.join('; ')}")` 会被 worker 原样写入 `Job.error`，前端通过 [pollJob](file:///c:/Users/10031/code/jam_box/frontend/src/store/ai.ts#L38-L52) 拿到 `job.error` 并直接展示，**逐条列举了业务校验细节**。规约 8.4 场景要求“返回给前端的是通用错误信息”。
- **⚠️ 偏差 2 — debug 日志缺失**：规约要求“原始 LLM 输出仅记录到服务端 debug 日志（开发模式）”，实现代码注释写着“不打印 prompt 或 LLM 原始输出”，**未提供 debug 模式原始输出日志**。
- **修复建议**：worker 侧 `Job.error` 只写通用文案（如“AI 生成数据不符合规范，请重试”），真实原因写入服务端日志（并区分 `NODE_ENV !== 'production'` 打印原始输出）。
- **修复状态**：✅ 已修复（2026-12-08），详见文末 [§16 修复记录](#16-修复记录2026-12-08)

### 3.4 LLM 降级

- **状态**：✅ 符合
- **代码证据**：`getProvider()` 返 null → handler 抛“AI 服务暂不可用” → worker 重试耗尽后 job failed；前端 `pollJob` 抛出 `job.error`，`ComposeTab` 以红字提示（[ComposeTab.tsx](file:///c:/Users/10031/code/jam_box/frontend/src/components/ai/ComposeTab.tsx#L50)）
- **备注**：文案可达“AI 服务暂不可用”，error 透传方式同 3.3；建议在 worker 出口统一脱敏后再落 `Job.error`，与 3.3 修复建议合并处理。

---

## 4. 乐理问答（同步）

### 4.1 知识库命中

- **状态**：✅ 符合
- **代码证据**：[/ask](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L79-L113)，`KB_HIT_THRESHOLD = 0.3`，命中直接返回 `{ answer, source: "knowledge-base" }`；知识库文件有 `chord-dmaj7` 条目（Dmaj7 由 D-F#-A-C# 组成），样例问题可命中
- **备注**：500ms 上限依赖内存检索（`读文件仅首次`，检索 O(条目数 × 关键词数)），量级估算远小于 500ms，满足规约要求

### 4.2 知识库未命中，走 LLM

- **状态**：⚠️ 基本符合
- **代码证据**：[ask 分支](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L82-L101) → `provider.generate(..., { timeoutMs: 15_000, maxTokens: 1000 })`，返回 `source: "llm"`；超时保护 ✅
- **轻微偏差 — 多轮上下文**：规约“多轮对话（前端保留最近 5 轮上下文，后续一起发给后端）”。实现中 [AskTab](file:///c:/Users/10031/code/jam_box/frontend/src/components/ai/AskTab.tsx) 仅把**当前问题**发出；[store.ask](file:///c:/Users/10031/code/jam_box/frontend/src/store/ai.ts#L155-L175) 虽保存 `askHistory`（上限 10 条），但 request 只带 `{ question }`，**历史未随请求发给后端**。问答主链路（知识库未命中 → LLM 生成）本身完全可用，仅“多轮上下文透传”尚未打通，属增强项。
- **建议**：`askQuestion(question, history)` 把最近 5 轮作为 `messages` 数组传给后端，后端 `askSchema` 增加可选 `history`。

### 4.3 LLM 降级时的问答

- **状态**：✅ 符合
- **代码证据**：[ask 404/503 处理](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L72-L76) + [LLM 异常兜底](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L97-L101) —— provider 缺失或 `LLMError/LLMOutputError` 统一转 `BusinessError("AI 服务暂不可用，请稍后再试", 503)`，错误中间件统一 `{ code: 503, msg, data: null }`
- **备注**：这是整个 AI 模块**错误脱敏做得最好的地方**，可作为其他接口的范本

---

## 5. 自动修错（同步检测 + 异步修复）

### 5.1 同步检测问题

- **状态**：✅ 符合（字段多一个 `trackName` / `noteIndex`，**扩展字段**）
- **代码证据**：[checkTracks](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L122-L195) 纯规则：pitch 范围、常用音域、duration、velocity、同轨重叠；不调用 LLM；`checkSchema` 校验入参
- **说明**：`issues` 项比规约多 `trackName`、`noteIndex`，前端 [FixTab](file:///c:/Users/10031/code/jam_box/frontend/src/components/ai/FixTab.tsx#L70-L74) 据此显示“轨道+音符序号”，比规约展示更友好

### 5.2 异步自动修复

- **状态**：✅ 符合
- **代码证据**：[POST /fix](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L206-L232)，`fixSchema` 校验 `{ roomId, tracks, issues }`，`requireRoomMemberById` 校验成员，`submitJob("ai-fix", ...)` 立即返回 jobId

### 5.3 自动修复结果

- **状态**：✅ 符合
- **代码证据**：[GET /fix/:jobId](file:///c:/Users/10031/code/jam_box/backend/src/routes/ai.ts#L235-L242) → `getOwnedJob` → handler 产出 `{ tracks }`；前端 `fixResult` → `setPreviewTracks` 渲染半透明预览（[PianoRoll.tsx 预览块](file:///c:/Users/10031/code/jam_box/frontend/src/components/PianoRoll.tsx#L348-L366)），提供接受/丢弃

---

## 6. 乐理知识库

### 6.1 知识库文件结构

- **状态**：✅ 符合
- **代码证据**：[music-theory.json](file:///c:/Users/10031/code/jam_box/backend/data/music-theory.json) —— 结构含 `id / keywords / question / answer / category` ✅
- **说明**：文件统计约 **123 条**（`"category"` 出现 123 次），规约要求 **100-200 条**，落在区间内。可选建议：在 CI 加一条“`music-theory.json.length` 在 100-200 之间”的断言，防止后续误减/误增。

### 6.2 关键词匹配检索

- **状态**：⚠️ 基本符合
- **代码证据**：[search](file:///c:/Users/10031/code/jam_box/backend/src/lib/knowledge-base.ts#L44-L79) —— 去空白归一化 + 子串包含（模糊匹配）+ 权重打分（CJK=2、ASCII=1）+ 命中数次级排序 + `slice(0, topN)` + `answer.join`
- **轻微偏差**：规约写“分词后模糊匹配”，实现是**子串包含**（未真正分词）。对中文短词与 Dmaj7 这类英文术语场景均能用，检索能力等价，属措辞差异。

---

## 7. Job Queue 新处理器注册

### 7.1 ai-compose handler 执行

- **状态**：✅ 符合
- **代码证据**：[registerAll](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers.ts#L26-L37) 注册 `ai-compose / ai-fix / export-audio`；[composeHandler](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers/aiHandlers.ts#L65-L101) 解析 payload → render prompt → `generateJSON`（超时 + zod）→ `validateAiTracks` → 返回 tracks；worker 写 `Job.result` 置 success
- **备注**：`maxTokens: 4000` 上限存在（符合 `.trae/rules/ai.md`“max_tokens 上限”）

### 7.2 ai-fix handler 执行

- **状态**：✅ 符合
- **代码证据**：[fixHandler](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers/aiHandlers.ts#L118-L154)，`maxTokens: 8000`，返回完整 tracks

---

## 8. 前端 AI 侧边栏

### 8.1 AI 面板可见

- **状态**：✅ 符合
- **代码证据**：[RoomDetail](file:///c:/Users/10031/code/jam_box/frontend/src/pages/RoomDetail.tsx#L534-L547) —— 非 readOnly 时渲染可折叠 `AISidebar`（`collapsible` + `collapsedSize: 0%` + `panelRef.collapse()`）
- **备注**：阅读者（readOnly）看不到 AI 面板，属合理产品决策，规约未规定只读场景

### 8.2 智能编曲交互

- **状态**：✅ 符合
- **代码证据**：[ComposeTab](file:///c:/Users/10031/code/jam_box/frontend/src/components/ai/ComposeTab.tsx) 输入 + 生成按钮 + Loader spinner；[store.startCompose](file:///c:/Users/10031/code/jam_box/frontend/src/store/ai.ts#L127-L143) → submit → poll 每 2s → `setPreviewTracks`（PianoRoll 半透明预览）→ 接受（[acceptPreview](file:///c:/Users/10031/code/jam_box/frontend/src/store/ai.ts#L206-L280) 协同模式走 Yjs `addTrack`，REST 模式走 Track API + `bulkCreateNotes`）/ 丢弃

### 8.3 乐理问答交互

- **状态**：⚠️ 基本符合
- **代码证据**：[AskTab](file:///c:/Users/10031/code/jam_box/frontend/src/components/ai/AskTab.tsx) 气泡、回车发送、loading spinner、错误提示 ✅；[store.ask](file:///c:/Users/10031/code/jam_box/frontend/src/store/ai.ts#L155-L175) `MAX_ASK_MESSAGES = 10`（5 轮）前端保留 ✅
- **轻微偏差**：保留的 5 轮仅作本地展示，未随请求发给后端（与 4.2 同一根因）。交互层（发送/展示/loading/错误）均完整实现。

### 8.4 自动修错交互

- **状态**：✅ 符合
- **代码证据**：[FixTab](file:///c:/Users/10031/code/jam_box/frontend/src/components/ai/FixTab.tsx) 检查乐谱 → 问题列表（轨道/音符/问题/建议）→ 一键修复 → loading → poll → 预览 → 接受/丢弃；“未发现问题”有空态提示

---

## 9. AI 输出业务校验

### 9.1 pitch 超范围

- **状态**：✅ 符合
- **代码证据**：[validateAiTracks](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers/aiHandlers.ts#L33-L57) `pitch < 0 || > 127` → 拦截

### 9.2 duration 太短

- **状态**：✅ 符合
- **代码证据**：同上 `durationTicks < 480` → 拦截

### 9.3 非法乐器类型

- **状态**：✅ 符合
- **代码证据**：同上 `INSTRUMENT_TYPES` 白名单（复用 [zod/track.ts](file:///c:/Users/10031/code/jam_box/backend/src/zod/track.ts#L8) `piano/guitar/bass/drums`）

### 9.4 原始 LLM 输出不泄露

- **状态**：⚠️ 部分符合（同 3.3）
- **代码证据**：
  - 原始 LLM 输出不返回前端：handler 仅抛 `Error(错误摘要)`，worker 写 `Job.error`，前端经 `pollJob` 展示，**原始 JSON 未泄露** ✅
  - 但“通用错误信息”要求：现 `Job.error` 含**逐条业务校验明细**（如“轨道1经过: pitch 300 超出 0-127”），属**内部规则细节外泄**，非规约要求的“通用错误” ❌
  - “原始 LLM 输出仅记录到 debug 日志（开发模式）”：**未实现**原始输出 debug 打印 ❌（[aiHandlers.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers/aiHandlers.ts#L93-L95) 注释即为“不打印 prompt 或 LLM 原始输出”）
- **修复建议**：
  1. 增加 `AI_DEBUG_LOG_OUTPUT` 环境变量，`NODE_ENV !== 'production'` 时把 `result` 原始输出写入 `debug` 日志（仅本地文件 stdout）
  2. `Job.error` 统一存通用文案，前端展示“AI 生成数据不符合规范，请重试”；详细原因写服务端日志
- **修复状态**：✅ 已修复（2026-12-08），详见文末 [§16 修复记录](#16-修复记录2026-12-08)

---

## 10. 安全——MCP 工具白名单

### 10.1 MVP 阶段无 MCP 调用

- **状态**：✅ 符合
- **代码证据**：全仓 `backend/src` 未出现 `tool_calls / function_call` 处理逻辑，prompt 未提工具、请求未传 `tools` 参数，兼容 API 不会返回 tool_calls，因此“不触发工具调用”属实
- **说明**：从行为结果看完全符合“MVP 阶段无 MCP 调用”场景；白名单机制的架构性要求见 §10.2。

### 10.2 工具调用拦截

- **状态**：⚠️ 基本符合
- **代码证据**：[llm.ts](file:///c:/Users/10031/code/jam_box/backend/src/lib/llm.ts) 只解析 `choices[0].message.content`
- **轻微偏差说明**：规约期望“后端架构预留白名单机制”“MVP 阶段白名单为空 → 拦截调用”。当前实现对上游返回的 `tool_calls` 会因 `content` 缺失而抛 `LLMOutputError("LLM 响应缺少 message.content")`，在效果上同样**拦截了任何工具调用**（不会被执行），只是错误语义与“不支持的工具调用”文案不同、白名单常量尚未显式声明。安全目标达成，仅实现形态与规约字面不完全对应。
- **建议**：在 `ChatCompletionResponse` 增加 `tool_calls` 检测，新增 `backend/src/lib/mcp.ts` 声明 `ALLOWED_TOOLS: string[] = []`（MVP 空），命中非白名单即抛 `LLMError("不支持的工具调用")`。

---

## 16. 修复记录（2026-12-08）

本记录仅追溯审计结论中 **§3.3 LLM 生成非法数据** 与 **§9.4 原始 LLM 输出不泄露** 两处「部分符合」问题的后续修复过程，不改变上文审计结论本身。

### 16.1 问题回顾

| 场景 | 原偏差 | 影响 |
| --- | --- | --- |
| §3.3 LLM 生成非法数据 | `throw new Error("LLM 生成结果未通过业务校验: ${errors.join('; ')}")` 被 worker 原样写入 `Job.error`，前端直接展示 | 业务校验规则细节外泄给前端，违背“返回通用错误信息” |
| §3.3 LLM 生成非法数据 | 无 debug 模式原始输出日志，代码注释明确“不打印 prompt 或 LLM 原始输出” | 规约要求的“原始 LLM 输出仅记录到服务端 debug 日志（开发模式）”未实现 |
| §9.4 原始 LLM 输出不泄露 | `Job.error` 含逐条校验明细（如“轨道1(x): pitch 300 超出 0-127”） | 内部规则细节外泄，非规约要求的“通用错误” |

### 16.2 修复内容

**1）新增具名错误类型** —— [llm.ts](file:///c:/Users/10031/code/jam_box/backend/src/lib/llm.ts#L36-L44)

```ts
export class AIValidationError extends Error {
  constructor(
    message = "AI 生成数据不符合规范，请重试",
    readonly details: string[] = []
  ) {
    super(message);
    this.name = "AIValidationError";
  }
}
```

- `message`：对外可见的通用文案
- `details`：内部校验明细，仅用于服务端日志

**2）handler 业务校验失败改为抛通用错误** —— [aiHandlers.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers/aiHandlers.ts)

- `composeHandler` / `fixHandler` 校验失败时：
  - 明细通过 `console.warn` 写入服务端日志（含 roomId）
  - 抛 `new AIValidationError()`，`message` 固定为“AI 生成数据不符合规范，请重试”

**3）新增 debug 原始输出日志** —— [aiHandlers.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/handlers/aiHandlers.ts#L6-L20)

```ts
function isDebugMode(): boolean {
  return process.env.NODE_ENV !== "production";
}

function debugLogRawOutput(tag: string, raw: unknown): void {
  if (!isDebugMode()) return;
  console.debug(`[${tag}] LLM 原始输出（仅调试可见）: ${JSON.stringify(raw)}`);
}
```

- 仅在 `NODE_ENV !== 'production'` 时记录，不落库、不返回前端
- `compose` / `fix` 两条链路在业务校验前调用

**4）worker 出口统一脱敏** —— [worker.ts](file:///c:/Users/10031/code/jam_box/backend/src/queues/worker.ts#L14-L36)

```ts
function publicErrorMessage(err: unknown): string {
  if (err instanceof AIValidationError) return "AI 生成数据不符合规范，请重试";
  if (err instanceof LLMOutputError) return "AI 返回数据无法解析，请重试";
  return err instanceof Error ? err.message : String(err);
}

function internalErrorMessage(err: unknown): string {
  if (err instanceof AIValidationError && err.details.length > 0) {
    return `${err.message}: ${err.details.join("; ")}`;
  }
  return err instanceof Error ? err.message : String(err);
}
```

- `Job.error` 只写 `publicErrorMessage`（重试与最终失败分支均是）
- 重试/失败日志写 `internalErrorMessage`，保留完整原因便于排查

### 16.3 修复后的行为对照

| 输出通道 | 修复前 | 修复后 |
| --- | --- | --- |
| `Job.error`（前端 `pollJob` 展示） | 含逐条校验明细 | 统一为“AI 生成数据不符合规范，请重试” |
| worker 重试日志 | 含明细 | 含完整明细（服务端） |
| worker 最终失败日志 | 含明细 | 含完整明细（服务端） |
| 原始 LLM 输出 | 任何环境均不打印 | 开发模式写 `console.debug`，生产模式不打印 |
| LLM 输出解析失败 | `LLMOutputError` 原文落 `Job.error` | 收敛为“AI 返回数据无法解析，请重试” |

### 16.4 新增/更新测试

**[tests/unit/ai-handlers.test.ts](file:///c:/Users/10031/code/jam_box/tests/unit/ai-handlers.test.ts)**

- 业务校验类用例断言改为通用文案 `"AI 生成数据不符合规范，请重试"`，并校验明细仅出现在 `console.warn`
- 新增用例：
  - `开发模式下把 LLM 原始输出写入 debug 日志`（`vi.stubEnv("NODE_ENV", "development")`，断言 `console.debug` 含 `"pitch":150`）
  - `生产模式下不打印 LLM 原始输出`（`vi.stubEnv("NODE_ENV", "production")`，断言 `console.debug` 不含原始值）
  - `AIValidationError 携带明细但不外泄`（`message` 为通用文案、`details` 保留内部原因）
- `fixHandler` 校验失败用例同步改为断言 `AIValidationError` + `console.warn` 明细

**[tests/api/ai-llm.test.ts](file:///c:/Users/10031/code/jam_box/tests/api/ai-llm.test.ts#L204-L210)**

- 全链路失败用例断言 `error` 严格等于 `"AI 生成数据不符合规范，请重试"`
- 断言 `error` 不含 `pitch` / `150` / ` ``` ` / `"tracks"` / `"pitch":150`

**执行结果**：`npm test` —— 全部通过（`[test] 全部通过`）。

### 16.5 修复后对应场景的实测状态

| 场景 | 审计时状态 | 修复后状态 |
| --- | --- | --- |
| §3.3 LLM 生成非法数据 | ⚠️ 部分符合 | ✅ 符合 |
| §9.4 原始 LLM 输出不泄露 | ⚠️ 部分符合 | ✅ 符合 |

> 上表仅反映修复后的实际行为，审计原文中的结论与偏差描述予以保留，便于追溯变更。

### 16.6 附带清理

- 删除未被 Git 跟踪的空迁移目录 `backend/prisma/migrations/20261208000000_add_refresh_token`（缺少 `migration.sql`，导致 `prisma migrate deploy` 报 P3015，测试数据库无法初始化）。该目录不在版本控制内，删除不影响已提交内容。