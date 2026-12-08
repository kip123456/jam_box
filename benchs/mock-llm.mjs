import http from "node:http";

const PORT = Number(process.env.MOCK_LLM_PORT || 4010);
const LATENCY_MS = Number(process.env.MOCK_LLM_LATENCY_MS || 300);

const TEXT_ANSWER =
  "五度圈是十二个调按纯五度关系排列成的循环图。顺时针每走一步是升五度，逆时针是降五度，相邻两个调只差一个升降号，所以可以靠它快速推断调号与和弦进行。";

function answerFor(messages) {
  const wantsJson = messages.some(
    (m) => typeof m.content === "string" && m.content.includes("JSON Schema")
  );
  if (!wantsJson) return TEXT_ANSWER;

  return JSON.stringify({
    name: "主旋律",
    instrumentType: "piano",
    notes: [
      { pitch: 60, startTimeTicks: 0, durationTicks: 480, velocity: 90 },
      { pitch: 64, startTimeTicks: 480, durationTicks: 480, velocity: 90 },
      { pitch: 67, startTimeTicks: 960, durationTicks: 480, velocity: 90 },
      { pitch: 72, startTimeTicks: 1440, durationTicks: 480, velocity: 90 },
    ],
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== "POST" || !req.url.includes("/chat/completions")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }

  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    let messages = [];
    try {
      const parsed = JSON.parse(body);
      messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    } catch (_err) {
      messages = [];
    }

    const payload = {
      id: "mock-chatcmpl",
      object: "chat.completion",
      model: "mock-llm",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: answerFor(messages) },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 },
    };

    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    }, LATENCY_MS);
  });
});

server.listen(PORT, () => {
  console.log(`[mock-llm] listening on http://127.0.0.1:${PORT}/v1 (latency ${LATENCY_MS}ms)`);
});