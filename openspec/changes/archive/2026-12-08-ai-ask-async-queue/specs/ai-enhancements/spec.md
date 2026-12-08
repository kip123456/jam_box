## MODIFIED Requirements

### Requirement: 乐理问答（同步）
后端 MUST 提供乐理问答 API，支持对话式多轮问答，优先从乐理知识库检索回答，知识库无匹配时走 LLM。问答请求 MUST 提交到 job queue 异步执行，接口立即返回任务标识，客户端通过轮询获取最终回答，不在 HTTP 请求链路内同步等待 LLM。

#### Scenario: 提交问答任务
- **WHEN** 前端提交 POST `/api/v1/ai/ask`，body 含 `{ question: string }`
- **THEN** 后端将任务提交到 job queue（type: "ai-ask"），payload 含 `question` 与 `userId`
- **AND** 立即返回 `{ code: 0, msg: "ok", data: { jobId } }`（不等待知识库检索或 LLM 调用）
- **AND** `question` 为空或超过 500 字符时返回 400 参数校验错误

#### Scenario: 知识库命中
- **WHEN** worker 取出 type: "ai-ask" 的任务，用户提问 "Dmaj7 和弦的组成音是什么？"
- **THEN** handler 在乐理知识库中匹配相关条目（关键词 "Dmaj7"、"和弦"），匹配度达到阈值时直接使用
- **AND** 任务结果写入 `{ answer: "Dmaj7 由 D-F#-A-C# 四个音组成...", source: "knowledge-base" }`，任务标记 success，不调用 LLM

#### Scenario: 知识库未命中，走 LLM
- **WHEN** worker 取出 type: "ai-ask" 的任务，且知识库无可靠匹配
- **THEN** handler 调用 LLM 生成回答（带 15s 超时保护）
- **AND** 成功后将结果写入 `{ answer: "...", source: "llm" }`，任务标记 success
- **AND** 原始 LLM 输出不返回给前端

#### Scenario: LLM 降级时的问答
- **WHEN** 知识库未命中且 LLM 不可用（未配置或调用失败）
- **THEN** handler 标记任务为 failed，`error` 为友好降级文案「AI 服务暂不可用，请稍后再试」
- **AND** 上游错误细节（状态码、密钥片段、LLM 原始输出）不写入对前端可见的错误信息，仅记录服务端日志
- **AND** 前端轮询到 failed 状态时展示该降级提示，提交接口不返回 HTTP 503

#### Scenario: 查询问答任务结果
- **WHEN** 前端 GET `/api/v1/ai/ask/:jobId`
- **AND** 任务属于当前用户且类型为 "ai-ask"
- **THEN** 返回任务状态，success 时 `result` 为 `{ answer, source }`
- **AND** pending/running 时 `result` 为 null
- **AND** 任务不存在、类型不匹配或不属于当前用户时统一返回 404「任务不存在」

#### Scenario: 异步接口不再同步暴露 LLM 延迟
- **WHEN** LLM 响应很慢（例如 13s）
- **THEN** POST `/api/v1/ai/ask` 仍在毫秒级返回 jobId
- **AND** 慢耗时只体现在任务从 pending → success 的完成时间上，不占用提交请求的连接