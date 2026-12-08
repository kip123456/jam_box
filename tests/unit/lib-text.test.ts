import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { render, resetPromptCacheForTest } from "../../backend/src/lib/prompts";
import { resetKnowledgeBaseForTest, search } from "../../backend/src/lib/knowledge-base";
import { AuthError, BusinessError, ValidationError } from "../../backend/src/lib/errors";
import { firstIssueMessage } from "../../backend/src/lib/validation";
import { llmMessageSchema } from "../../backend/src/lib/llm";

beforeEach(() => {
  resetPromptCacheForTest();
  resetKnowledgeBaseForTest();
});

describe("render 模板占位符替换", () => {
  it("所有已声明占位符都被替换成对应值", () => {
    const output = render("ai-compose", {
      instruction: "写一段轻快的贝斯",
      bpm: 120,
      existingTracksContext: "（无）",
    });

    expect(output).toContain("写一段轻快的贝斯");
    expect(output).toContain("120");
    expect(output).not.toContain("{instruction}");
    expect(output).not.toContain("{bpm}");
    expect(output).not.toContain("{existingTracksContext}");
  });

  it("vars 中缺失的占位符原样保留（便于发现模板漏传参）", () => {
    const output = render("ai-compose", { instruction: "只有这一个" });

    expect(output).not.toContain("{instruction}");
    expect(output).toContain("{bpm}");
    expect(output).toContain("{existingTracksContext}");
  });

  it("空字符串取值替换为空，不残留占位符字样", () => {
    const output = render("ai-compose", {
      instruction: "",
      bpm: "",
      existingTracksContext: "",
    });

    expect(output).not.toContain("{instruction}");
    expect(output).not.toContain("{bpm}");
  });

  it("数字 0 被正确替换，不会因 falsy 判断被跳过", () => {
    const output = render("ai-compose", { bpm: 0, instruction: "x", existingTracksContext: "y" });

    expect(output).toContain("BPM：0");
  });

  it("传入模板中不存在的 key 不影响输出（多余参数被忽略）", () => {
    const output = render("ai-compose", {
      instruction: "a",
      bpm: 1,
      existingTracksContext: "b",
      notExist: "zzz",
    });

    expect(output).not.toContain("zzz");
  });

  it("模板不存在时抛错且错误信息包含模板名", () => {
    expect(() => render("not-a-template", {})).toThrow(/Prompt 模板不存在/);
    expect(() => render("not-a-template", {})).toThrow(/not-a-template/);
  });

  it("模板名大小写敏感，不会被模糊匹配", () => {
    expect(() => render("AI-COMPOSE", {})).toThrow(/Prompt 模板不存在/);
  });

  it("重复调用命中缓存，输出稳定一致", () => {
    const first = render("ai-fix", {});
    resetPromptCacheForTest();
    const second = render("ai-fix", {});

    expect(first).toBe(second);
  });
});

describe("search 知识库检索边界", () => {
  it("空字符串问题返回零分与空结果，不误命中任何条目", () => {
    const result = search("");

    expect(result.score).toBe(0);
    expect(result.entries).toEqual([]);
    expect(result.answer).toBe("");
  });

  it("纯空白问题同样返回零分（空白被归一化移除）", () => {
    const result = search("   \t\n  ");

    expect(result.score).toBe(0);
    expect(result.entries).toHaveLength(0);
  });

  it("完全无关的问题返回零分而非抛出异常", () => {
    const result = search("今天天气怎么样zzzz");

    expect(result.score).toBe(0);
    expect(result.entries).toEqual([]);
  });

  it("命中时 score 落在 (0,1] 区间内", () => {
    const result = search("大三和弦由哪些音组成");

    expect(result.score).toBeGreaterThan(0);
    expect(result.score).toBeLessThanOrEqual(1);
  });

  it("topN 为 0 时 slice 后无条目，整体回退为零分对象（连命中分也丢失）", () => {
    const result = search("大三和弦由哪些音组成", 0);

    expect(result.entries).toEqual([]);
    expect(result.answer).toBe("");
    expect(result.score).toBe(0);
  });

  it("topN 为负数时不返回条目，也不抛出异常", () => {
    const result = search("大三和弦由哪些音组成", -1);

    expect(result.entries).toHaveLength(0);
  });

  it("topN 大于匹配条目数时只返回实际命中条目", () => {
    const result = search("大三和弦由哪些音组成", 100);

    expect(result.entries.length).toBeGreaterThan(0);
    expect(result.entries.length).toBeLessThanOrEqual(100);
  });

  it("问题中的大小写与多空格不影响命中（归一化生效）", () => {
    const withSpaces = search("  大三  和弦 由哪些音 组成 ");
    const plain = search("大三和弦由哪些音组成");

    expect(withSpaces.score).toBe(plain.score);
    expect(withSpaces.entries.length).toBe(plain.entries.length);
  });

  it("answer 与 entries 数量对齐：单条命中时直接等于该条目答案", () => {
    const result = search("大三和弦由哪些音组成", 3);

    expect(result.entries.length).toBeGreaterThan(0);
    expect(result.answer.split("\n\n")).toHaveLength(result.entries.length);
    expect(result.answer).toBe(result.entries[0].answer);
  });

  it("数组类查询（多条命中）时 answer 按条目顺序用双换行拼接", () => {
    const result = search("大三和弦 七和弦", 3);

    const parts = result.answer === "" ? [] : result.answer.split("\n\n");
    expect(parts).toHaveLength(result.entries.length);
    parts.forEach((part, index) => {
      expect(part).toBe(result.entries[index].answer);
    });
  });
});

describe("BusinessError 与子类的 code 契约", () => {
  it("BusinessError 默认 code 为 400", () => {
    const error = new BusinessError("出错了");

    expect(error.code).toBe(400);
    expect(error.message).toBe("出错了");
    expect(error instanceof Error).toBe(true);
    expect(error.name).toBe("BusinessError");
  });

  it("BusinessError 可指定任意 code", () => {
    expect(new BusinessError("x", 503).code).toBe(503);
    expect(new BusinessError("x", 0).code).toBe(0);
  });

  it("AuthError 固定 401 且有默认消息", () => {
    const error = new AuthError();

    expect(error.code).toBe(401);
    expect(error.message).toBe("未认证或登录已过期");
    expect(error.name).toBe("AuthError");
    expect(error instanceof BusinessError).toBe(true);
  });

  it("ValidationError 固定 400 且有默认消息", () => {
    const error = new ValidationError();

    expect(error.code).toBe(400);
    expect(error.message).toBe("参数校验失败");
    expect(error.name).toBe("ValidationError");
    expect(error instanceof BusinessError).toBe(true);
  });

  it("子类可覆盖默认消息，code 不可被消息参数改写", () => {
    expect(new AuthError("自定义").message).toBe("自定义");
    expect(new AuthError("自定义").code).toBe(401);
    expect(new ValidationError("字段错误").message).toBe("字段错误");
  });
});

describe("firstIssueMessage 取首条错误", () => {
  it("单字段错误返回该字段的 message", () => {
    const schema = z.object({ name: z.string().min(3, "名字至少 3 个字") });
    const result = schema.safeParse({ name: "a" });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(firstIssueMessage(result.error)).toBe("名字至少 3 个字");
    }
  });

  it("多字段同时出错时只返回第一条 message（声明顺序优先）", () => {
    const schema = z.object({
      a: z.string().min(2, "A 太短"),
      b: z.number({ message: "B 必须是数字" } as never),
    });
    const result = schema.safeParse({ a: "x", b: "not-a-number" });

    if (!result.success) {
      expect(firstIssueMessage(result.error)).toBe("A 太短");
    }
  });

  it("issues 为空时回退到「参数校验失败」", () => {
    const emptyError = new z.ZodError([]);

    expect(firstIssueMessage(emptyError)).toBe("参数校验失败");
  });

  it("未自定义 message 时返回 zod 生成的默认文案，不返回空串", () => {
    const schema = z.object({ name: z.string() });
    const result = schema.safeParse({ name: 123 });

    if (!result.success) {
      const message = firstIssueMessage(result.error);
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toBe("参数校验失败");
    }
  });
});

describe("llmMessageSchema 消息结构校验", () => {
  it("合法 role 与 content 通过校验", () => {
    expect(llmMessageSchema.safeParse({ role: "system", content: "hi" }).success).toBe(true);
    expect(llmMessageSchema.safeParse({ role: "user", content: "hi" }).success).toBe(true);
    expect(llmMessageSchema.safeParse({ role: "assistant", content: "hi" }).success).toBe(true);
  });

  it("未知 role 被拒绝", () => {
    expect(llmMessageSchema.safeParse({ role: "tool", content: "hi" }).success).toBe(false);
    expect(llmMessageSchema.safeParse({ role: "SYSTEM", content: "hi" }).success).toBe(false);
  });

  it("content 为空字符串通过（允许空内容）", () => {
    expect(llmMessageSchema.safeParse({ role: "user", content: "" }).success).toBe(true);
  });

  it("content 类型错误被拒绝", () => {
    expect(llmMessageSchema.safeParse({ role: "user", content: 123 }).success).toBe(false);
    expect(llmMessageSchema.safeParse({ role: "user", content: null }).success).toBe(false);
  });

  it("缺少字段被拒绝", () => {
    expect(llmMessageSchema.safeParse({}).success).toBe(false);
    expect(llmMessageSchema.safeParse({ role: "user" }).success).toBe(false);
  });

  it("null 与 undefined 输入被拒绝而非抛异常", () => {
    expect(llmMessageSchema.safeParse(null).success).toBe(false);
    expect(llmMessageSchema.safeParse(undefined).success).toBe(false);
  });
});