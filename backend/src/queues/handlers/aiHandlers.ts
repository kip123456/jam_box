import { z } from "zod";
import { AskUnavailableError } from "../../lib/errors";
import { search } from "../../lib/knowledge-base";
import { AIValidationError, getProvider, LLMError, LLMOutputError } from "../../lib/llm";
import { render } from "../../lib/prompts";
import { askPayloadSchema } from "../../zod/ai";
import { INSTRUMENT_TYPES } from "../../zod/track";
import type { JobPayload, JobResult } from "../handlers";

/** 知识库命中阈值：低于此分数说明匹配不可靠，转 LLM */
const KB_HIT_THRESHOLD = 0.3;

/** 是否处于开发/调试模式：仅此时允许把 LLM 原始输出写入 debug 日志 */
function isDebugMode(): boolean {
  return process.env.NODE_ENV !== "production";
}

/** 原始 LLM 输出仅记录到服务端 debug 日志（开发模式），不落库、不返回前端 */
function debugLogRawOutput(tag: string, raw: unknown): void {
  if (!isDebugMode()) return;
  console.debug(`[${tag}] LLM 原始输出（仅调试可见）: ${JSON.stringify(raw)}`);
}

/** ai-compose / ai-fix 的 LLM 输出 schema（zod 二次校验前的第一道结构约束） */
const aiNoteSchema = z.object({
  pitch: z.number().int(),
  startTimeTicks: z.number().int(),
  durationTicks: z.number().int(),
  velocity: z.number().int(),
});

const aiTrackSchema = z.object({
  name: z.string(),
  instrumentType: z.string(),
  color: z.string(),
  notes: z.array(aiNoteSchema),
});

const composeResultSchema = z.object({ tracks: z.array(aiTrackSchema).min(1) });

/** fix 输出保留原轨道/音符 id */
const fixedNoteSchema = aiNoteSchema.extend({ id: z.string().optional() });
const fixedTrackSchema = aiTrackSchema.extend({
  id: z.string().optional(),
  notes: z.array(fixedNoteSchema),
});
const fixResultSchema = z.object({ tracks: z.array(fixedTrackSchema).min(1) });

/** 业务校验规则（不依赖 LLM）：返回错误描述列表，空数组表示通过 */
function validateAiTracks(tracks: Array<z.infer<typeof aiTrackSchema>>): string[] {
  const errors: string[] = [];
  for (const [ti, track] of tracks.entries()) {
    const label = `轨道${ti + 1}(${track.name})`;
    if (!track.name || track.name.length > 50) {
      errors.push(`${label}: name 长度必须在 1-50 字符之间`);
    }
    if (!(INSTRUMENT_TYPES as readonly string[]).includes(track.instrumentType)) {
      errors.push(`${label}: instrumentType "${track.instrumentType}" 不在允许枚举内`);
    }
    if (!/^#[0-9a-fA-F]{6}$/.test(track.color)) {
      errors.push(`${label}: color "${track.color}" 不是合法的十六进制颜色`);
    }
    for (const [ni, note] of track.notes.entries()) {
      const noteLabel = `${label} 音符${ni + 1}`;
      if (note.pitch < 0 || note.pitch > 127) errors.push(`${noteLabel}: pitch ${note.pitch} 超出 0-127`);
      if (note.startTimeTicks < 0) errors.push(`${noteLabel}: startTimeTicks ${note.startTimeTicks} 不能为负数`);
      if (note.durationTicks < 480) errors.push(`${noteLabel}: durationTicks ${note.durationTicks} 小于最小值 480`);
      if (note.velocity < 0 || note.velocity > 127) errors.push(`${noteLabel}: velocity ${note.velocity} 超出 0-127`);
    }
  }
  return errors;
}

const composePayloadSchema = z.object({
  instruction: z.string().min(1).max(500),
  existingTracksContext: z.string(),
  bpm: z.number().positive(),
  roomId: z.string().min(1),
});

/** ai-compose：LLM 生成轨道 -> 业务校验 -> 返回 tracks 数组 */
export async function composeHandler(payload: JobPayload): Promise<JobResult> {
  const input = composePayloadSchema.parse(payload);

  const provider = getProvider();
  if (!provider) {
    throw new Error("AI 服务暂不可用：未配置 LLM");
  }

  const systemPrompt = render("ai-compose", {
    instruction: input.instruction,
    existingTracksContext: input.existingTracksContext || "（空）",
    bpm: input.bpm,
  });

  const result = await provider.generateJSON(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: input.instruction },
    ],
    composeResultSchema,
    { maxTokens: 4000 }
  );

  const errors = validateAiTracks(result.tracks);
  debugLogRawOutput("ai-compose", result);
  if (errors.length > 0) {
    // 明细只进服务端日志，前端仅能看到通用文案，避免泄露 LLM 原始输出与规则细节
    console.warn(`[ai-compose] 业务校验失败（room ${input.roomId}）: ${errors.join("; ")}`);
    throw new AIValidationError();
  }

  const noteCount = result.tracks.reduce((sum, t) => sum + t.notes.length, 0);
  console.log(`[ai-compose] 生成 ${result.tracks.length} 条轨道 / ${noteCount} 个音符（room ${input.roomId}）`);

  return { tracks: result.tracks };
}

const fixPayloadSchema = z.object({
  roomId: z.string().min(1),
  tracks: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      instrumentType: z.string(),
      color: z.string(),
      notes: z.array(
        z.object({
          id: z.string().optional(),
          pitch: z.number().int(),
          startTimeTicks: z.number().int(),
          durationTicks: z.number().int(),
          velocity: z.number().int(),
        })
      ),
    })
  ),
  issues: z.array(z.string()).min(1),
});

/** ai-fix：LLM 修复轨道 -> 业务校验 -> 返回修复后的完整 tracks */
export async function fixHandler(payload: JobPayload): Promise<JobResult> {
  const input = fixPayloadSchema.parse(payload);

  const provider = getProvider();
  if (!provider) {
    throw new Error("AI 服务暂不可用：未配置 LLM");
  }

  const systemPrompt = render("ai-fix", {
    tracks: JSON.stringify(input.tracks),
    issues: input.issues.map((issue, i) => `${i + 1}. ${issue}`).join("\n"),
  });

  const result = await provider.generateJSON(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: "请修复以上轨道并返回完整 JSON。" },
    ],
    fixResultSchema,
    { maxTokens: 8000 }
  );

  const errors = validateAiTracks(result.tracks);
  debugLogRawOutput("ai-fix", result);
  if (errors.length > 0) {
    console.warn(`[ai-fix] 业务校验失败（room ${input.roomId}）: ${errors.join("; ")}`);
    throw new AIValidationError();
  }

  const noteCount = result.tracks.reduce((sum, t) => sum + t.notes.length, 0);
  console.log(`[ai-fix] 修复 ${result.tracks.length} 条轨道 / ${noteCount} 个音符（room ${input.roomId}）`);

  return { tracks: result.tracks };
}

/**
 * ai-ask：乐理问答。
 * 知识库命中（score >= 阈值）直接返回；未命中走 LLM。
 * LLM 未配置或调用失败抛不可重试错误，任务直接 failed，不重试、不外泄上游细节。
 */
export async function askHandler(payload: JobPayload): Promise<JobResult> {
  const input = askPayloadSchema.parse(payload);

  const kb = search(input.question);
  if (kb.score >= KB_HIT_THRESHOLD) {
    return { answer: kb.answer, source: "knowledge-base" };
  }

  const provider = getProvider();
  if (!provider) {
    throw new AskUnavailableError();
  }

  let answer: string;
  try {
    answer = await provider.generate(
      [
        { role: "system", content: render("ai-ask", {}) },
        { role: "user", content: input.question },
      ],
      { timeoutMs: 15_000, maxTokens: 1000 }
    );
  } catch (err) {
    // LLM 超时/失败统一收敛为不可重试的友好文案，原始错误仅进服务端日志
    if (err instanceof LLMError || err instanceof LLMOutputError) {
      console.warn(`[ai-ask] LLM 调用失败: ${err.message}`);
      throw new AskUnavailableError();
    }
    throw err;
  }

  return { answer, source: "llm" };
}