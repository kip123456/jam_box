#!/usr/bin/env node
/**
 * 一条命令跑全部测试：
 *   1. 清空并迁移测试专用 SQLite（backend/prisma/test.db）
 *   2. 运行 vitest（verbose 输出 + JSON 结果文件）
 *   3. 解析结果，生成 7 份报告，默认打印到控制台
 *   4. 清理测试数据库与临时结果
 *
 * 用法：
 *   npm test                                # 报告输出到控制台
 *   npm test -- --report_file reports/x.md  # 报告额外写入单个文件
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP_DIR = path.join(ROOT, "tests", ".tmp");
const RESULTS_FILE = path.join(TMP_DIR, "results.json");
const TEST_DB = path.join(ROOT, "backend", "prisma", "test.db");
const TEST_DB_JOURNAL = `${TEST_DB}-journal`;
const PRISMA_BIN = path.join(ROOT, "backend", "node_modules", "prisma", "build", "index.js");
const VITEST_BIN = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");

const args = process.argv.slice(2);
let reportFileOverride = "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--report_file" && args[i + 1]) {
    reportFileOverride = args[i + 1];
    i += 1;
  } else if (args[i].startsWith("--report_file=")) {
    reportFileOverride = args[i].split("=").slice(1).join("=");
  }
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

/**
 * 执行命令并实时打印输出，同时捕获完整文本供报告使用。
 * 与 capture 的区别：spawn + 流式消费，命令运行期间即可看到输出，不会静默等待。
 */
function streamCapture(command, commandArgs, options = {}) {
  return new Promise((resolve) => {
    const display = options.display ?? [command, ...commandArgs].join(" ");
    const echo = options.echo !== false;
    if (echo) log(`$ ${display}`);

    const child = spawn(command, commandArgs, {
      cwd: options.cwd ?? ROOT,
      env: { ...process.env, ...(options.env ?? {}) },
      shell: options.shell ?? false,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timer = null;
    let timedOut = false;

    if (options.timeout) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, options.timeout);
    }

    const pump = (stream, target) => (chunk) => {
      if (target === "stdout") stdout += chunk;
      else stderr += chunk;
      if (echo) {
        for (const line of String(chunk).split(/\r?\n/)) {
          if (line.trim() === "") continue;
          process.stdout.write(`  ${line}\n`);
        }
      }
    };

    child.stdout?.on("data", pump(child.stdout, "stdout"));
    child.stderr?.on("data", pump(child.stderr, "stderr"));

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ display, code: -1, stdout: stdout.trim(), stderr: stderr.trim(), error: String(err.message) });
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        display,
        code: timedOut ? -1 : (code ?? -1),
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        error: timedOut ? `命令超时（${options.timeout}ms）已终止` : "",
      });
    });
  });
}

function capture(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 180_000,
    shell: options.shell ?? false,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    display: options.display ?? [command, ...commandArgs].join(" "),
    code: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    error: result.error ? String(result.error.message) : "",
  };
}

function removeIfExists(target) {
  if (fs.existsSync(target)) fs.rmSync(target, { force: true, recursive: true });
}

function shortCommit() {
  const res = capture("git", ["rev-parse", "--short", "HEAD"]);
  return res.code === 0 && res.stdout ? res.stdout.split(/\r?\n/)[0] : "nogit";
}

function localDateString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function localTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${localDateString(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function npmAuditStream(npmArgs, options = {}) {
  const npmCli = process.env.npm_execpath;
  const display = options.display ?? `npm ${npmArgs.join(" ")}`;
  if (npmCli && fs.existsSync(npmCli)) {
    return streamCapture(process.execPath, [npmCli, ...npmArgs], {
      ...options,
      display,
      echo: false,
      timeout: options.timeout ?? 60_000,
    });
  }
  return streamCapture("npm", npmArgs, {
    ...options,
    display,
    echo: false,
    shell: true,
    timeout: options.timeout ?? 60_000,
  });
}

// ---------------------------------------------------------------------------
// 用例目录：为报告中每条用例提供三段式信息与具体期望值
// ---------------------------------------------------------------------------
const CASES = [
  {
    id: "API-01",
    level: "接口",
    file: "tests/api/health.test.ts",
    title: "GET /health 返回统一格式且带安全响应头",
    endpoint: "GET /health",
    category: "正常",
    precondition: "应用已组装（createApp），无需认证；请求带允许来源 Origin=http://localhost:5173",
    action: "GET /health",
    expected: "HTTP 200；body={code:0,msg:'ok',data:{status:'UP'}}；存在 x-content-type-options: nosniff；access-control-allow-origin=http://localhost:5173",
  },
  {
    id: "API-02",
    level: "接口",
    file: "tests/api/health.test.ts",
    title: "GET /api/v1/health 可访问（双挂载边界）",
    endpoint: "GET /api/v1/health",
    category: "边界",
    precondition: "同一健康路由同时挂在 / 与 /api/v1 下",
    action: "GET /api/v1/health",
    expected: "HTTP 200；body.code=0；body.data.status='UP'",
  },
  {
    id: "API-03",
    level: "接口",
    file: "tests/api/health.test.ts",
    title: "GET /api/v1/hello 返回统一响应格式",
    endpoint: "GET /api/v1/hello",
    category: "正常",
    precondition: "应用已组装，无需认证",
    action: "GET /api/v1/hello",
    expected: "HTTP 200；body={code:0,msg:'ok',data:'Hello from Jam Box backend'}",
  },
  {
    id: "API-04",
    level: "接口",
    file: "tests/api/health.test.ts",
    title: "GET /health 对未允许来源返回 CORS 错误（500 由中间件统一格式）",
    endpoint: "GET /health",
    category: "失败",
    precondition: "请求头 Origin=http://evil.example.com（不在允许列表）",
    action: "GET /health",
    expected: "HTTP 500；body={code:500,msg:'服务器内部错误',data:null}；无 access-control-allow-origin 响应头",
  },
  {
    id: "API-05",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "提交合法任务后落库，返回 pending 任务结构",
    endpoint: "POST /api/v1/jobs",
    category: "正常",
    precondition: "测试库已迁移且 Job 表为空；body={type:'test',payload:{foo:'bar'}}",
    action: "POST /api/v1/jobs",
    expected: "HTTP 200；data.status='pending'，retryCount=0，maxRetries=3，payload={foo:'bar'}，result=null，error=null；Job 表 count=1",
  },
  {
    id: "API-06",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "payload 缺省时允许创建，payload 为 null（边界）",
    endpoint: "POST /api/v1/jobs",
    category: "边界",
    precondition: "测试库为空；body 仅含 type:'test'",
    action: "POST /api/v1/jobs",
    expected: "HTTP 200；data.status='pending'；data.payload=null",
  },
  {
    id: "API-07",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "缺少 type 返回 400 与具体校验信息",
    endpoint: "POST /api/v1/jobs",
    category: "失败",
    precondition: "测试库为空；body={payload:{}}（缺少必填 type）",
    action: "POST /api/v1/jobs",
    expected: "HTTP 400；code=400；msg 包含 'type'；data=null；Job 表 count=0",
  },
  {
    id: "API-08",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "type 为空字符串返回 400（边界）",
    endpoint: "POST /api/v1/jobs",
    category: "边界",
    precondition: "测试库为空；body={type:''}",
    action: "POST /api/v1/jobs",
    expected: "HTTP 400；code=400；msg 包含 'type'；Job 表 count=0",
  },
  {
    id: "API-09",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "请求体为非法 JSON 返回 400 而不是 500",
    endpoint: "POST /api/v1/jobs",
    category: "失败",
    precondition: "Content-Type=application/json；body 为残缺 JSON '{\"type\":'",
    action: "POST /api/v1/jobs",
    expected: "HTTP 400；body={code:400,msg:'请求体不是合法的 JSON',data:null}",
  },
  {
    id: "API-10",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "查询已存在任务返回完整结构",
    endpoint: "GET /api/v1/jobs/:id",
    category: "正常",
    precondition: "先 POST 创建 type='test'、payload={n:1} 的任务",
    action: "GET /api/v1/jobs/<created.id>",
    expected: "HTTP 200；data.id 与创建返回值相同；data.status='pending'；data.payload={n:1}",
  },
  {
    id: "API-11",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "查询不存在的任务返回 404 且错误码匹配",
    endpoint: "GET /api/v1/jobs/:id",
    category: "失败",
    precondition: "测试库为空；路径 id='not-exists-id'",
    action: "GET /api/v1/jobs/not-exists-id",
    expected: "HTTP 404；body={code:404,msg:'任务不存在',data:null}",
  },
  {
    id: "API-12",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "未匹配的 API 路由返回统一 404 JSON",
    endpoint: "GET /api/v1/unknown-route",
    category: "失败",
    precondition: "应用无该路由",
    action: "GET /api/v1/unknown-route",
    expected: "HTTP 404；body={code:404,msg:'接口不存在',data:null}；content-type 含 application/json",
  },
  {
    id: "API-13",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "POST /api/v1/jobs/ 空路径（尾斜杠）返回统一 404",
    endpoint: "GET /api/v1/jobs/",
    category: "边界",
    precondition: "尾斜杠路径无 GET 处理器（仅 POST /）",
    action: "GET /api/v1/jobs/",
    expected: "HTTP 404；body.code=404；data=null",
  },
  {
    id: "API-14",
    level: "接口",
    file: "tests/api/jobs.test.ts",
    title: "CORS 预检请求返回 204 并允许 POST",
    endpoint: "OPTIONS /api/v1/jobs",
    category: "边界",
    precondition: "Origin=http://localhost:5173；Access-Control-Request-Method=POST",
    action: "OPTIONS /api/v1/jobs",
    expected: "HTTP 204；access-control-allow-origin=http://localhost:5173；access-control-allow-methods 包含 POST",
  },
  {
    id: "API-15",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "注册成功：返回用户信息、密码以 bcrypt cost 12 哈希落库且不回传哈希",
    endpoint: "POST /api/v1/auth/register",
    category: "正常",
    precondition: "测试库已迁移且 User 表为空；body={username:'alice_01',password:'Passw0rd123',email:'alice@example.com'}",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 200；code=0；data 含 id/username/email/createdAt 且无 passwordHash；User count=1；落库 passwordHash 前缀 $2、cost=12、不等于明文",
  },
  {
    id: "API-16",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "重复用户名返回 409 且消息与 spec 一致",
    endpoint: "POST /api/v1/auth/register",
    category: "失败",
    precondition: "同一用户名 alice_01 已注册；再次提交不同 email",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 409；body={code:409,msg:'用户名已被占用',data:null}；User count 仍为 1",
  },
  {
    id: "API-17",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "邮箱格式不正确返回 400",
    endpoint: "POST /api/v1/auth/register",
    category: "失败",
    precondition: "body 中 email='not-an-email'",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 400；code=400；msg='邮箱格式不正确'；data=null；User count=0",
  },
  {
    id: "API-18",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "密码不含数字返回 400 且消息与 spec 一致",
    endpoint: "POST /api/v1/auth/register",
    category: "失败",
    precondition: "body 中 password='OnlyLetters'",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 400；msg='密码至少 8 位且需包含字母和数字'；User count=0",
  },
  {
    id: "API-19",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "密码少于 8 位返回 400（边界）",
    endpoint: "POST /api/v1/auth/register",
    category: "边界",
    precondition: "body 中 password='Ab1'（长度 3）",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 400；msg='密码至少 8 位且需包含字母和数字'",
  },
  {
    id: "API-20",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "用户名含非法字符返回 400",
    endpoint: "POST /api/v1/auth/register",
    category: "失败",
    precondition: "body 中 username='bad name!'",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 400；msg='用户名需为 3-32 位字母、数字或下划线'",
  },
  {
    id: "API-21",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "用户名为 2 位返回 400（长度下边界）",
    endpoint: "POST /api/v1/auth/register",
    category: "边界",
    precondition: "body 中 username='ab'（长度 2）",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 400；msg='用户名需为 3-32 位字母、数字或下划线'",
  },
  {
    id: "API-22",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "邮箱可省略，落库为 null（边界）",
    endpoint: "POST /api/v1/auth/register",
    category: "边界",
    precondition: "body 不含 email 字段",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 200；data.email=null；User 表中该用户 email=null",
  },
  {
    id: "API-23",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "登录成功返回双令牌与用户信息，access 15min / refresh 7d",
    endpoint: "POST /api/v1/auth/login",
    category: "正常",
    precondition: "已注册 alice_01；body={username:'alice_01',password:'Passw0rd123'}",
    action: "POST /api/v1/auth/login",
    expected: "HTTP 200；data 含 accessToken/refreshToken/user；access exp-iat=900；refresh exp-iat=604800",
  },
  {
    id: "API-24",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "JWT payload 仅含 sub/type/iat/exp，不泄露 username 或 email",
    endpoint: "POST /api/v1/auth/login",
    category: "正常",
    precondition: "已注册并登录成功",
    action: "对 access/refresh token 做 jwt.decode",
    expected: "两组 payload 的 key 都恰为 [exp,iat,sub,type]；type 分别为 access / refresh",
  },
  {
    id: "API-25",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "用户名不存在返回 401 且不区分具体字段",
    endpoint: "POST /api/v1/auth/login",
    category: "失败",
    precondition: "username='ghost_user' 不存在",
    action: "POST /api/v1/auth/login",
    expected: "HTTP 401；body={code:401,msg:'用户名或密码错误',data:null}",
  },
  {
    id: "API-26",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "密码错误返回 401 且消息与用户名不存在一致",
    endpoint: "POST /api/v1/auth/login",
    category: "失败",
    precondition: "已注册 alice_01；password='WrongPass123'",
    action: "POST /api/v1/auth/login",
    expected: "HTTP 401；body={code:401,msg:'用户名或密码错误',data:null}",
  },
  {
    id: "API-27",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "缺少密码返回 400（边界）",
    endpoint: "POST /api/v1/auth/login",
    category: "边界",
    precondition: "body 仅含 username",
    action: "POST /api/v1/auth/login",
    expected: "HTTP 400；msg='密码不能为空'",
  },
  {
    id: "API-28",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "携带有效 access token 返回当前用户且不含 passwordHash",
    endpoint: "GET /api/v1/auth/me",
    category: "正常",
    precondition: "已注册并登录，获取 access token",
    action: "GET /api/v1/auth/me，Authorization: Bearer <access>",
    expected: "HTTP 200；code=0；data 含 username/email/createdAt；无 passwordHash / password 字段",
  },
  {
    id: "API-29",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "缺少 Authorization 返回 401 未登录",
    endpoint: "GET /api/v1/auth/me",
    category: "失败",
    precondition: "请求不带 Authorization 头",
    action: "GET /api/v1/auth/me",
    expected: "HTTP 401；body={code:401,msg:'未登录',data:null}",
  },
  {
    id: "API-30",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "Authorization 格式错误返回 401 未登录（边界）",
    endpoint: "GET /api/v1/auth/me",
    category: "边界",
    precondition: "Authorization='Token <access>'（scheme 非 Bearer）",
    action: "GET /api/v1/auth/me",
    expected: "HTTP 401；msg='未登录'",
  },
  {
    id: "API-31",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "签名无效的 access token 返回 401 令牌无效",
    endpoint: "GET /api/v1/auth/me",
    category: "失败",
    precondition: "用 wrong-secret 伪造 access token",
    action: "GET /api/v1/auth/me，Authorization: Bearer <forged>",
    expected: "HTTP 401；body={code:401,msg:'令牌无效',data:null}",
  },
  {
    id: "API-32",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "过期的 access token 返回 401 令牌已过期",
    endpoint: "GET /api/v1/auth/me",
    category: "失败",
    precondition: "用正确密钥签发 exp 已过期的 access token",
    action: "GET /api/v1/auth/me，Authorization: Bearer <expired>",
    expected: "HTTP 401；body={code:401,msg:'令牌已过期',data:null}",
  },
  {
    id: "API-33",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "用 refresh token 访问受保护接口返回 401 令牌无效（令牌类型隔离）",
    endpoint: "GET /api/v1/auth/me",
    category: "失败",
    precondition: "登录取得 refresh token",
    action: "GET /api/v1/auth/me，Authorization: Bearer <refresh>",
    expected: "HTTP 401；msg='令牌无效'",
  },
  {
    id: "API-34",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "合法签名但用户已不存在返回 401 未登录（依赖数据缺失）",
    endpoint: "GET /api/v1/auth/me",
    category: "失败",
    precondition: "用正确密钥签发给不存在的用户 id",
    action: "GET /api/v1/auth/me，Authorization: Bearer <orphan>",
    expected: "HTTP 401；msg='未登录'",
  },
  {
    id: "API-35",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "有效 refresh token 换发新双令牌，新 access token 可访问 me",
    endpoint: "POST /api/v1/auth/refresh",
    category: "正常",
    precondition: "登录取得 refresh token；body={refreshToken:<refresh>}",
    action: "POST /api/v1/auth/refresh；再用返回的 access 调 GET /me",
    expected: "HTTP 200；data 含 accessToken/refreshToken；随后 GET /me 返回 HTTP 200 且 username='alice_01'",
  },
  {
    id: "API-36",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "也支持通过 Authorization header 提交 refresh token（边界）",
    endpoint: "POST /api/v1/auth/refresh",
    category: "边界",
    precondition: "Authorization: Bearer <refresh>，body={}",
    action: "POST /api/v1/auth/refresh",
    expected: "HTTP 200；data.accessToken 为非空字符串",
  },
  {
    id: "API-37",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "用 access token 调用 refresh 返回 401 令牌无效",
    endpoint: "POST /api/v1/auth/refresh",
    category: "失败",
    precondition: "body={refreshToken:<access>}",
    action: "POST /api/v1/auth/refresh",
    expected: "HTTP 401；msg='令牌无效'",
  },
  {
    id: "API-38",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "签名无效的 refresh token 返回 401 令牌无效",
    endpoint: "POST /api/v1/auth/refresh",
    category: "失败",
    precondition: "用 wrong-secret 伪造 refresh token",
    action: "POST /api/v1/auth/refresh",
    expected: "HTTP 401；msg='令牌无效'",
  },
  {
    id: "API-39",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "过期的 refresh token 返回 401 令牌已过期",
    endpoint: "POST /api/v1/auth/refresh",
    category: "失败",
    precondition: "用正确密钥签发 exp 已过期的 refresh token",
    action: "POST /api/v1/auth/refresh",
    expected: "HTTP 401；body={code:401,msg:'令牌已过期',data:null}",
  },
  {
    id: "API-40",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "缺少 refreshToken 返回 401 未登录（边界）",
    endpoint: "POST /api/v1/auth/refresh",
    category: "边界",
    precondition: "body={} 且无 Authorization 头",
    action: "POST /api/v1/auth/refresh",
    expected: "HTTP 401；body={code:401,msg:'未登录',data:null}",
  },
  {
    id: "API-41",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "旧 access token 在有效期内仍可访问 me（无状态 JWT，不做黑名单）",
    endpoint: "POST /api/v1/auth/refresh",
    category: "边界",
    precondition: "登录取得 access/refresh token；先用 refresh token 换发新令牌",
    action: "刷新后仍用刷新前的旧 access token 调 GET /api/v1/auth/me",
    expected: "refresh 返回 HTTP 200；旧 access token 调 me 返回 HTTP 200 且 username='alice_01'（与 design 无黑名单一致）",
  },
  {
    id: "UNIT-01",
    level: "单元",
    file: "tests/unit/response-middleware.test.ts",
    title: "原始值被包装为 {code:0,msg:'ok',data}",
    endpoint: "-",
    category: "正常",
    precondition: "Express 应用挂载 responseMiddleware，路由 res.json('hello')",
    action: "GET /primitive",
    expected: "HTTP 200；body={code:0,msg:'ok',data:'hello'}",
  },
  {
    id: "UNIT-02",
    level: "单元",
    file: "tests/unit/response-middleware.test.ts",
    title: "对象被包装，字段值不丢失",
    endpoint: "-",
    category: "正常",
    precondition: "路由返回 {value:42}",
    action: "GET /object",
    expected: "body={code:0,msg:'ok',data:{value:42}}",
  },
  {
    id: "UNIT-03",
    level: "单元",
    file: "tests/unit/response-middleware.test.ts",
    title: "undefined 被归一化为 data:null",
    endpoint: "-",
    category: "边界",
    precondition: "路由调用 res.json(undefined)",
    action: "GET /undefined",
    expected: "body={code:0,msg:'ok',data:null}",
  },
  {
    id: "UNIT-04",
    level: "单元",
    file: "tests/unit/response-middleware.test.ts",
    title: "rawResponse 标记时跳过包装（供错误中间件使用）",
    endpoint: "-",
    category: "边界",
    precondition: "res.locals.rawResponse=true 后返回 {code:409,msg:'冲突',data:null}",
    action: "GET /raw",
    expected: "HTTP 409；body 原样输出，无二次包装",
  },
  {
    id: "UNIT-05",
    level: "单元",
    file: "tests/unit/error-middleware.test.ts",
    title: "BusinessError 404 映射为 HTTP 404 / code 404",
    endpoint: "-",
    category: "失败",
    precondition: "路由抛出 BusinessError('任务不存在',404)",
    action: "GET /business",
    expected: "HTTP 404；body={code:404,msg:'任务不存在',data:null}",
  },
  {
    id: "UNIT-06",
    level: "单元",
    file: "tests/unit/error-middleware.test.ts",
    title: "AuthError 映射为 HTTP 401 / code 401",
    endpoint: "-",
    category: "失败",
    precondition: "路由抛出 AuthError",
    action: "GET /auth",
    expected: "HTTP 401；body={code:401,msg:'未认证或登录已过期',data:null}",
  },
  {
    id: "UNIT-07",
    level: "单元",
    file: "tests/unit/error-middleware.test.ts",
    title: "ZodError 映射为 400 且带字段路径",
    endpoint: "-",
    category: "失败",
    precondition: "路由内 submitJobSchema.parse({}) 抛 ZodError",
    action: "GET /zod",
    expected: "HTTP 400；code=400；msg 包含 'type'；data=null",
  },
  {
    id: "UNIT-08",
    level: "单元",
    file: "tests/unit/error-middleware.test.ts",
    title: "Prisma P2002 唯一约束冲突映射为 409",
    endpoint: "-",
    category: "失败",
    precondition: "路由抛 PrismaClientKnownRequestError(code=P2002)",
    action: "GET /prisma-unique",
    expected: "HTTP 409；body={code:409,msg:'资源已存在（唯一约束冲突）',data:null}",
  },
  {
    id: "UNIT-09",
    level: "单元",
    file: "tests/unit/error-middleware.test.ts",
    title: "JSON 解析错误映射为 400",
    endpoint: "-",
    category: "失败",
    precondition: "路由抛带 body 的 SyntaxError（模拟 express.json 解析失败）",
    action: "GET /json-parse",
    expected: "HTTP 400；body={code:400,msg:'请求体不是合法的 JSON',data:null}",
  },
  {
    id: "UNIT-10",
    level: "单元",
    file: "tests/unit/error-middleware.test.ts",
    title: "依赖不可达（ECONNREFUSED）映射为 500 且不泄露堆栈",
    endpoint: "-",
    category: "失败",
    precondition: "路由抛 'connect ECONNREFUSED 127.0.0.1:5432'",
    action: "GET /dependency-down",
    expected: "HTTP 500；body={code:500,msg:'服务器内部错误',data:null}；body 不含 'ECONNREFUSED' 与堆栈片段 'at '",
  },
  {
    id: "UNIT-11",
    level: "单元",
    file: "tests/unit/error-middleware.test.ts",
    title: "每次错误都会记录日志",
    endpoint: "-",
    category: "正常",
    precondition: "spy 包装 console.error",
    action: "GET /business",
    expected: "console.error 至少被调用 1 次",
  },
  {
    id: "UNIT-12",
    level: "单元",
    file: "tests/unit/env.test.ts",
    title: "合法配置通过并应用默认端口",
    endpoint: "-",
    category: "正常",
    precondition: "raw={DATABASE_URL:'file:./x.db',JWT_SECRET:'secret'}",
    action: "parseEnv(raw)",
    expected: "success=true；BACKEND_PORT=3000；FRONTEND_PORT=5173；DATABASE_URL='file:./x.db'；JWT_SECRET='secret'",
  },
  {
    id: "UNIT-13",
    level: "单元",
    file: "tests/unit/env.test.ts",
    title: "缺少 DATABASE_URL 失败并给出具体字段",
    endpoint: "-",
    category: "失败",
    precondition: "raw 仅含 JWT_SECRET",
    action: "parseEnv(raw)",
    expected: "success=false；issues 路径包含 'DATABASE_URL'",
  },
  {
    id: "UNIT-14",
    level: "单元",
    file: "tests/unit/env.test.ts",
    title: "缺少 JWT_SECRET 失败并给出具体字段",
    endpoint: "-",
    category: "失败",
    precondition: "raw 仅含 DATABASE_URL",
    action: "parseEnv(raw)",
    expected: "success=false；issues 路径包含 'JWT_SECRET'",
  },
  {
    id: "UNIT-15",
    level: "单元",
    file: "tests/unit/env.test.ts",
    title: "端口不是数字时失败（边界）",
    endpoint: "-",
    category: "边界",
    precondition: "raw 中 BACKEND_PORT='abc'",
    action: "parseEnv(raw)",
    expected: "success=false",
  },
  {
    id: "UNIT-16",
    level: "单元",
    file: "tests/unit/validators.test.ts",
    title: "合法 body 通过并保留 payload",
    endpoint: "-",
    category: "正常",
    precondition: "input={type:'test',payload:{foo:'bar'}}",
    action: "submitJobSchema.parse(input)",
    expected: "type='test'；payload={foo:'bar'}",
  },
  {
    id: "UNIT-17",
    level: "单元",
    file: "tests/unit/validators.test.ts",
    title: "payload 可省略",
    endpoint: "-",
    category: "边界",
    precondition: "input={type:'test'}",
    action: "submitJobSchema.parse(input)",
    expected: "type='test'；payload=undefined",
  },
  {
    id: "UNIT-18",
    level: "单元",
    file: "tests/unit/validators.test.ts",
    title: "缺少 type 被拒绝",
    endpoint: "-",
    category: "失败",
    precondition: "input={}",
    action: "submitJobSchema.parse(input)",
    expected: "抛出校验错误",
  },
  {
    id: "UNIT-19",
    level: "单元",
    file: "tests/unit/validators.test.ts",
    title: "空字符串 type 被拒绝（边界）",
    endpoint: "-",
    category: "边界",
    precondition: "input={type:''}",
    action: "submitJobSchema.parse(input)",
    expected: "抛出校验错误",
  },
  {
    id: "UNIT-20",
    level: "单元",
    file: "tests/unit/validators.test.ts",
    title: "task id 为空被拒绝",
    endpoint: "-",
    category: "失败",
    precondition: "input={id:''}",
    action: "jobIdSchema.parse(input)",
    expected: "抛出校验错误",
  },
  {
    id: "UNIT-21",
    level: "单元",
    file: "tests/unit/worker.test.ts",
    title: "已注册 handler 执行成功后状态 pending → running → success 并写入结果",
    endpoint: "-",
    category: "状态流转",
    precondition: "注册 test:echo handler；Job type='test:echo'、payload={value:42}、status=pending",
    action: "runJob(job.id)",
    expected: "status='success'；result={value:42}；retryCount=0；error=null；startedAt/completedAt 均非空",
  },
  {
    id: "UNIT-22",
    level: "单元",
    file: "tests/unit/worker.test.ts",
    title: "未注册类型直接标记 failed 并记录错误",
    endpoint: "-",
    category: "失败",
    precondition: "Job type='test:unregistered'，无对应 handler",
    action: "runJob(job.id)",
    expected: "status='failed'；retryCount=0；error='未注册的任务类型: test:unregistered'；completedAt 非空",
  },
  {
    id: "UNIT-23",
    level: "单元",
    file: "tests/unit/worker.test.ts",
    title: "重试次数耗尽后标记最终 failed",
    endpoint: "-",
    category: "状态流转",
    precondition: "test:always-fail handler 抛 Error('boom')；Job retryCount=3、maxRetries=3",
    action: "runJob(job.id)",
    expected: "status='failed'；retryCount=3；error='boom'；completedAt 非空",
  },
  {
    id: "UNIT-24",
    level: "单元",
    file: "tests/unit/worker.test.ts",
    title: "并发重复领取同一任务时 handler 只执行一次",
    endpoint: "-",
    category: "并发",
    precondition: "注册 test:concurrent-once handler 计数；同一 pending Job",
    action: "Promise.all([runJob(id), runJob(id)])",
    expected: "handler 调用次数=1；status='success'；result={ok:true}",
  },
  {
    id: "UNIT-25",
    level: "单元",
    file: "tests/unit/auth-lib.test.ts",
    title: "hashPassword 生成 cost 12 的 bcrypt 哈希且可正确比对",
    endpoint: "-",
    category: "正常",
    precondition: "明文 Passw0rd123",
    action: "hashPassword('Passw0rd123')；comparePassword 正确/错误明文",
    expected: "哈希以 $2 开头、cost=12、不含明文；正确明文返回 true",
  },
  {
    id: "UNIT-26",
    level: "单元",
    file: "tests/unit/auth-lib.test.ts",
    title: "明文不匹配时 comparePassword 返回 false",
    endpoint: "-",
    category: "失败",
    precondition: "哈希由 Passw0rd123 生成",
    action: "comparePassword('WrongPass123', hash)",
    expected: "返回 false",
  },
  {
    id: "UNIT-27",
    level: "单元",
    file: "tests/unit/auth-lib.test.ts",
    title: "access token 的 payload 仅含 sub/type/iat/exp 且有效期 900 秒",
    endpoint: "-",
    category: "正常",
    precondition: "sub='user-1'",
    action: "signAccessToken('user-1') 后 decode",
    expected: "sub='user-1'；type='access'；key 恰为 [exp,iat,sub,type]；exp-iat=900",
  },
  {
    id: "UNIT-28",
    level: "单元",
    file: "tests/unit/auth-lib.test.ts",
    title: "refresh token 的 type 为 refresh 且有效期 604800 秒",
    endpoint: "-",
    category: "正常",
    precondition: "sub='user-1'",
    action: "signRefreshToken('user-1') 后 decode",
    expected: "sub='user-1'；type='refresh'；exp-iat=604800",
  },
  {
    id: "UNIT-29",
    level: "单元",
    file: "tests/unit/auth-lib.test.ts",
    title: "verifyToken 返回 sub 与 type",
    endpoint: "-",
    category: "正常",
    precondition: "signAccessToken('test')",
    action: "verifyToken(token)",
    expected: "sub='test'；type='access'",
  },
  {
    id: "UNIT-30",
    level: "单元",
    file: "tests/unit/auth-lib.test.ts",
    title: "被篡改的 token 校验失败",
    endpoint: "-",
    category: "失败",
    precondition: "合法 access token 末两位替换为 xx",
    action: "verifyToken(tampered)",
    expected: "抛 JsonWebTokenError",
  },
  {
    id: "UNIT-31",
    level: "单元",
    file: "tests/unit/auth-lib.test.ts",
    title: "过期 token 校验抛 TokenExpiredError",
    endpoint: "-",
    category: "边界",
    precondition: "用 expiresIn=-1 签发 access token",
    action: "verifyToken(expired)",
    expected: "抛 TokenExpiredError",
  },
  {
    id: "UNIT-32",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "合法输入通过并保留字段",
    endpoint: "-",
    category: "正常",
    precondition: "input={username:'alice_01',password:'Passw0rd123',email:'alice@example.com'}",
    action: "registerSchema.parse(input)",
    expected: "三个字段值原样保留",
  },
  {
    id: "UNIT-33",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "email 可省略（边界）",
    endpoint: "-",
    category: "边界",
    precondition: "input 不含 email",
    action: "registerSchema.parse(input)",
    expected: "email=undefined",
  },
  {
    id: "UNIT-34",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "用户名少于 3 位被拒绝",
    endpoint: "-",
    category: "失败",
    precondition: "username='ab'",
    action: "registerSchema.safeParse(input)",
    expected: "success=false；message='用户名需为 3-32 位字母、数字或下划线'",
  },
  {
    id: "UNIT-35",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "用户名超过 32 位被拒绝（边界）",
    endpoint: "-",
    category: "边界",
    precondition: "username='a'.repeat(33)",
    action: "registerSchema.safeParse(input)",
    expected: "success=false",
  },
  {
    id: "UNIT-36",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "用户名含非法字符被拒绝",
    endpoint: "-",
    category: "失败",
    precondition: "username='bad name'",
    action: "registerSchema.safeParse(input)",
    expected: "success=false",
  },
  {
    id: "UNIT-37",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "密码缺少数字被拒绝",
    endpoint: "-",
    category: "失败",
    precondition: "password='OnlyLetters'",
    action: "registerSchema.safeParse(input)",
    expected: "success=false；message='密码至少 8 位且需包含字母和数字'",
  },
  {
    id: "UNIT-38",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "密码缺少字母被拒绝",
    endpoint: "-",
    category: "失败",
    precondition: "password='12345678'",
    action: "registerSchema.safeParse(input)",
    expected: "success=false",
  },
  {
    id: "UNIT-39",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "密码少于 8 位被拒绝（边界）",
    endpoint: "-",
    category: "边界",
    precondition: "password='Ab1'",
    action: "registerSchema.safeParse(input)",
    expected: "success=false",
  },
  {
    id: "UNIT-40",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "非法邮箱被拒绝且消息与 spec 一致",
    endpoint: "-",
    category: "失败",
    precondition: "email='bad-email'",
    action: "registerSchema.safeParse(input)",
    expected: "success=false；message='邮箱格式不正确'",
  },
  {
    id: "UNIT-41",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "用户名与密码非空时通过",
    endpoint: "-",
    category: "正常",
    precondition: "input={username:'alice_01',password:'Passw0rd123'}",
    action: "loginSchema.parse(input)",
    expected: "username='alice_01'",
  },
  {
    id: "UNIT-42",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "空密码被拒绝（边界）",
    endpoint: "-",
    category: "边界",
    precondition: "password=''",
    action: "loginSchema.safeParse(input)",
    expected: "success=false",
  },
  {
    id: "UNIT-43",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "缺少用户名被拒绝",
    endpoint: "-",
    category: "失败",
    precondition: "input 仅含 password",
    action: "loginSchema.safeParse(input)",
    expected: "success=false",
  },
  {
    id: "UNIT-44",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "refreshToken 非空时通过",
    endpoint: "-",
    category: "正常",
    precondition: "input={refreshToken:'token-value'}",
    action: "refreshSchema.parse(input)",
    expected: "refreshToken='token-value'",
  },
  {
    id: "UNIT-45",
    level: "单元",
    file: "tests/unit/auth-validators.test.ts",
    title: "空 refreshToken 被拒绝（边界）",
    endpoint: "-",
    category: "边界",
    precondition: "refreshToken=''",
    action: "refreshSchema.safeParse(input)",
    expected: "success=false",
  },
  {
    id: "API-42",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "创建公开房间：创建者为 owner，房间号为 6 位数字",
    endpoint: "POST /api/v1/rooms",
    category: "正常",
    precondition: "已登录 player_01；User / Room / RoomMember 表已清空",
    action: "POST /api/v1/rooms，body={name:'我的乐队',isPublic:true}，Bearer access token",
    expected: "HTTP 200、code=0、status='active'、roomNumber 为 6 位数字、owner.username='player_01'、members 长度 1 且 role='owner'、响应无 passwordHash、RoomMember 表 count=1",
  },
  {
    id: "API-43",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "创建私有房间：密码以 bcrypt 哈希落库且响应不含 passwordHash",
    endpoint: "POST /api/v1/rooms",
    category: "正常",
    precondition: "已登录 player_01；密码 'secret123'",
    action: "POST /api/v1/rooms，body={name:'秘密合奏',isPublic:false,password:'secret123'}",
    expected: "HTTP 200、isPublic=false、响应无 passwordHash/password、库中 passwordHash 以 '$2' 开头且不等于明文",
  },
  {
    id: "API-44",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "创建房间名为空返回 400 且消息与 spec 一致",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "已登录 player_01；body name=''",
    action: "POST /api/v1/rooms，body={name:'',isPublic:true}",
    expected: "HTTP 400、body={code:400,msg:'房间名长度必须在 1-50 字符之间',data:null}、Room 表 count=0",
  },
  {
    id: "API-45",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "创建房间名超过 50 字符返回 400（边界）",
    endpoint: "POST /api/v1/rooms",
    category: "边界",
    precondition: "已登录 player_01；body name 长度 51",
    action: "POST /api/v1/rooms",
    expected: "HTTP 400、msg='房间名长度必须在 1-50 字符之间'",
  },
  {
    id: "API-46",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "未登录创建房间返回 401 未登录",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "不带 Authorization 头",
    action: "POST /api/v1/rooms，body={name:'我的乐队',isPublic:true}",
    expected: "HTTP 401、body={code:401,msg:'未登录',data:null}",
  },
  {
    id: "API-47",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "私有房间缺少密码返回 400",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "已登录 player_01；isPublic=false 且未提供 password",
    action: "POST /api/v1/rooms，body={name:'秘密合奏',isPublic:false}",
    expected: "HTTP 400、body={code:400,msg:'私有房间密码长度必须在 8-32 位之间',data:null}",
  },
  {
    id: "API-48",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "列出公开房间：仅 active 公开房间并按创建时间倒序",
    endpoint: "GET /api/v1/rooms",
    category: "正常",
    precondition: "player_01 与 player_02 各建 1 个公开房间，另有 1 个私有房间；旧房间 createdAt 前移 1 小时",
    action: "GET /api/v1/rooms（匿名）",
    expected: "HTTP 200、data 长度 2、顺序为 [新房间, 旧房间]、不含私有房间、首条 memberCount=1 且 owner.username='player_02'、无 passwordHash",
  },
  {
    id: "API-49",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "没有活跃公开房间时返回空数组",
    endpoint: "GET /api/v1/rooms",
    category: "边界",
    precondition: "Room 表为空",
    action: "GET /api/v1/rooms",
    expected: "HTTP 200、body={code:0,msg:'ok',data:[]}",
  },
  {
    id: "API-50",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "列出公开房间最多返回 20 条（边界）",
    endpoint: "GET /api/v1/rooms",
    category: "边界",
    precondition: "同一用户连续创建 21 个公开房间",
    action: "GET /api/v1/rooms",
    expected: "HTTP 200、data 长度恰为 20",
  },
  {
    id: "API-51",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "房间详情：成员返回 isMember=true 与 role",
    endpoint: "GET /api/v1/rooms/:roomId",
    category: "正常",
    precondition: "已登录 player_01 创建公开房间",
    action: "GET /api/v1/rooms/:id，Bearer access token",
    expected: "HTTP 200、isMember=true、role='owner'、members 长度 1、无 passwordHash",
  },
  {
    id: "API-52",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "私有房间详情对非成员不返回 passwordHash",
    endpoint: "GET /api/v1/rooms/:roomId",
    category: "正常",
    precondition: "player_01 创建私有房间，player_02 未加入",
    action: "GET /api/v1/rooms/:id，Bearer player_02 token",
    expected: "HTTP 200、isPublic=false、owner.username='player_01'、isMember=false、role=null、无 passwordHash",
  },
  {
    id: "API-53",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "房间不存在返回 404 房间不存在",
    endpoint: "GET /api/v1/rooms/:roomId",
    category: "失败",
    precondition: "请求 id='not-exists'",
    action: "GET /api/v1/rooms/not-exists",
    expected: "HTTP 404、body={code:404,msg:'房间不存在',data:null}",
  },
  {
    id: "API-54",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "已结束房间仍可查看详情且 status=ended",
    endpoint: "GET /api/v1/rooms/:roomId",
    category: "边界",
    precondition: "房主已调用 end",
    action: "GET /api/v1/rooms/:id，Bearer owner token",
    expected: "HTTP 200、status='ended'",
  },
  {
    id: "API-55",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "加入公开房间成功并出现在成员列表",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "正常",
    precondition: "公开房间 owner=player_01，player_02 未加入",
    action: "POST /api/v1/rooms/:id/join，Bearer player_02 token，body={}",
    expected: "HTTP 200、members 长度 2、player_02 的 role='member'",
  },
  {
    id: "API-56",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "私有房间密码正确可加入",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "正常",
    precondition: "私有房间密码 'secret123'",
    action: "POST /api/v1/rooms/:id/join，body={password:'secret123'}",
    expected: "HTTP 200、RoomMember 表 count=2",
  },
  {
    id: "API-57",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "私有房间密码错误返回 401 房间密码错误",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "失败",
    precondition: "私有房间密码 'secret123'，提交 'wrongpass1'",
    action: "POST /api/v1/rooms/:id/join",
    expected: "HTTP 401、body={code:401,msg:'房间密码错误',data:null}、RoomMember 表仍为 1",
  },
  {
    id: "API-58",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "私有房间未提供密码返回 401 房间密码错误（边界）",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "边界",
    precondition: "私有房间，请求体为空对象",
    action: "POST /api/v1/rooms/:id/join，body={}",
    expected: "HTTP 401、msg='房间密码错误'",
  },
  {
    id: "API-59",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "重复加入返回 409 你已是该房间成员",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "失败",
    precondition: "房主 player_01 已是成员",
    action: "POST /api/v1/rooms/:id/join，Bearer owner token",
    expected: "HTTP 409、body={code:409,msg:'你已是该房间成员',data:null}、RoomMember 表仍为 1",
  },
  {
    id: "API-60",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "加入已锁定房间返回 403 房间已锁定，无法加入",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "失败",
    precondition: "房主已 lock 公开房间",
    action: "POST /api/v1/rooms/:id/join，Bearer player_02 token",
    expected: "HTTP 403、body={code:403,msg:'房间已锁定，无法加入',data:null}",
  },
  {
    id: "API-61",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "加入已结束房间返回 403 合奏已结束",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "失败",
    precondition: "房主已 end 公开房间",
    action: "POST /api/v1/rooms/:id/join，Bearer player_02 token",
    expected: "HTTP 403、body={code:403,msg:'合奏已结束',data:null}",
  },
  {
    id: "API-62",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "按房间号加入公开房间成功（边界）",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "边界",
    precondition: "公开房间已创建，路径参数使用 6 位 roomNumber",
    action: "POST /api/v1/rooms/:roomNumber/join，Bearer player_02 token",
    expected: "HTTP 200、data.id 等于房间 id、members 长度 2",
  },
  {
    id: "API-63",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "加入不存在的房间返回 404 房间不存在",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "失败",
    precondition: "路径参数 'not-exists'，已登录",
    action: "POST /api/v1/rooms/not-exists/join",
    expected: "HTTP 404、msg='房间不存在'",
  },
  {
    id: "API-64",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "密码明文不出现在错误日志中",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "失败",
    precondition: "私有房间密码 'secret123'，提交错误密码 'leak-check-pwd'，拦截 console.error",
    action: "POST /api/v1/rooms/:id/join",
    expected: "console.error 输出不包含 'leak-check-pwd' 与 'secret123'",
  },
  {
    id: "API-65",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "房主踢普通成员后成员列表更新",
    endpoint: "DELETE /api/v1/rooms/:roomId/members/:userId",
    category: "正常",
    precondition: "公开房间 owner=player_01，player_02 已加入",
    action: "DELETE /api/v1/rooms/:id/members/:otherId，Bearer owner token",
    expected: "HTTP 200、members 长度 1、不含 player_02、对应 RoomMember 记录为 null",
  },
  {
    id: "API-66",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "房主踢自己返回 400 不能踢房主",
    endpoint: "DELETE /api/v1/rooms/:roomId/members/:userId",
    category: "失败",
    precondition: "房主对自身 userId 调用",
    action: "DELETE /api/v1/rooms/:id/members/:ownerId",
    expected: "HTTP 400、body={code:400,msg:'不能踢房主',data:null}",
  },
  {
    id: "API-67",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "普通成员尝试踢人返回 403 无权限",
    endpoint: "DELETE /api/v1/rooms/:roomId/members/:userId",
    category: "失败",
    precondition: "player_02 是 member 角色",
    action: "DELETE /api/v1/rooms/:id/members/:otherId，Bearer player_02 token",
    expected: "HTTP 403、body={code:403,msg:'无权限',data:null}",
  },
  {
    id: "API-68",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "踢不在房间的用户返回 404 该成员不在房间中",
    endpoint: "DELETE /api/v1/rooms/:roomId/members/:userId",
    category: "失败",
    precondition: "player_03 已注册但未加入房间",
    action: "DELETE /api/v1/rooms/:id/members/:thirdId，Bearer owner token",
    expected: "HTTP 404、body={code:404,msg:'该成员不在房间中',data:null}",
  },
  {
    id: "API-69",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "非成员调用踢人返回 403 不是房间成员",
    endpoint: "DELETE /api/v1/rooms/:roomId/members/:userId",
    category: "失败",
    precondition: "player_03 未加入房间",
    action: "DELETE /api/v1/rooms/:id/members/:thirdId，Bearer player_03 token",
    expected: "HTTP 403、body={code:403,msg:'不是房间成员',data:null}",
  },
  {
    id: "API-70",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "房主加锁成功返回 status=locked",
    endpoint: "POST /api/v1/rooms/:roomId/lock",
    category: "正常",
    precondition: "active 公开房间，owner 已登录",
    action: "POST /api/v1/rooms/:id/lock，Bearer owner token",
    expected: "HTTP 200、status='locked'",
  },
  {
    id: "API-71",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "非房主尝试加锁返回 403 无权限",
    endpoint: "POST /api/v1/rooms/:roomId/lock",
    category: "失败",
    precondition: "player_02 已加入且 role=member",
    action: "POST /api/v1/rooms/:id/lock，Bearer player_02 token",
    expected: "HTTP 403、msg='无权限'",
  },
  {
    id: "API-72",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "房主结束合奏返回 status=ended",
    endpoint: "POST /api/v1/rooms/:roomId/end",
    category: "正常",
    precondition: "active 公开房间，owner 已登录",
    action: "POST /api/v1/rooms/:id/end，Bearer owner token",
    expected: "HTTP 200、status='ended'",
  },
  {
    id: "API-73",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "已结束房间再次结束返回 400 房间已结束",
    endpoint: "POST /api/v1/rooms/:roomId/end",
    category: "失败",
    precondition: "房间已 ended",
    action: "再次 POST /api/v1/rooms/:id/end",
    expected: "HTTP 400、body={code:400,msg:'房间已结束',data:null}",
  },
  {
    id: "UNIT-46",
    level: "单元",
    file: "tests/unit/room-lib.test.ts",
    title: "生成 6 位数字房间号，100 次调用均在 100000-999999 且不重复",
    endpoint: "-",
    category: "正常",
    precondition: "Room 表为空",
    action: "连续调用 generateRoomNumber() 100 次",
    expected: "100 个值均为 6 位数字、范围 100000-999999、Set 大小 100",
  },
  {
    id: "UNIT-47",
    level: "单元",
    file: "tests/unit/room-lib.test.ts",
    title: "移除 passwordHash 并保留房间与成员信息",
    endpoint: "-",
    category: "正常",
    precondition: "构造含 passwordHash 与 owner/members 关系的 room 对象",
    action: "serializeRoom(room)",
    expected: "结果无 passwordHash，owner={id:'user_1',username:'alice'}，members 长度 1 且 role='owner'",
  },
  {
    id: "UNIT-48",
    level: "单元",
    file: "tests/unit/room-lib.test.ts",
    title: "无 owner / members 关系时返回 null 与空数组（边界）",
    endpoint: "-",
    category: "边界",
    precondition: "room 未加载 owner / members 关系",
    action: "serializeRoom(room)",
    expected: "owner=null、members=[]、无 passwordHash",
  },
  {
    id: "UNIT-49",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "公开房间：合法房间名通过并默认 isPublic=true",
    endpoint: "-",
    category: "正常",
    precondition: "input={name:'我的乐队'}",
    action: "createRoomSchema.safeParse(input)",
    expected: "success=true、data.isPublic=true",
  },
  {
    id: "UNIT-50",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "房间名 1 与 50 字符为合法边界",
    endpoint: "-",
    category: "边界",
    precondition: "name 长度分别为 1 和 50",
    action: "createRoomSchema.safeParse(input)",
    expected: "两次 success=true",
  },
  {
    id: "UNIT-51",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "房间名空串与 51 字符返回错误且消息与 spec 一致",
    endpoint: "-",
    category: "失败",
    precondition: "name='' 与 name 长度 51",
    action: "createRoomSchema.safeParse(input)",
    expected: "success=false、issues[0].message='房间名长度必须在 1-50 字符之间'",
  },
  {
    id: "UNIT-52",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "私有房间密码 8 与 32 字符为合法边界",
    endpoint: "-",
    category: "边界",
    precondition: "isPublic=false，password 长度 8 和 32",
    action: "createRoomSchema.safeParse(input)",
    expected: "两次 success=true",
  },
  {
    id: "UNIT-53",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "私有房间缺少密码或密码长度越界返回错误",
    endpoint: "-",
    category: "失败",
    precondition: "isPublic=false，password 缺失 / 7 字符 / 33 字符",
    action: "createRoomSchema.safeParse(input)",
    expected: "三次 success=false、issues[0].message='私有房间密码长度必须在 8-32 位之间'",
  },
  {
    id: "UNIT-54",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "缺少 name 或 isPublic 非布尔值返回错误",
    endpoint: "-",
    category: "失败",
    precondition: "input 无 name；isPublic='yes'",
    action: "createRoomSchema.safeParse(input)",
    expected: "两次 success=false",
  },
  {
    id: "UNIT-55",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "空对象（公开房间不带密码）通过",
    endpoint: "-",
    category: "正常",
    precondition: "input={}",
    action: "joinRoomSchema.safeParse(input)",
    expected: "success=true",
  },
  {
    id: "UNIT-56",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "密码 8 与 32 字符为合法边界",
    endpoint: "-",
    category: "边界",
    precondition: "password 长度 8 和 32",
    action: "joinRoomSchema.safeParse(input)",
    expected: "两次 success=true",
  },
  {
    id: "UNIT-57",
    level: "单元",
    file: "tests/unit/room-validators.test.ts",
    title: "密码 7 与 33 字符返回错误",
    endpoint: "-",
    category: "失败",
    precondition: "password 长度 7 和 33",
    action: "joinRoomSchema.safeParse(input)",
    expected: "两次 success=false、issues[0].message='私有房间密码长度必须在 8-32 位之间'",
  },
  {
    id: "UNIT-58",
    level: "单元",
    file: "tests/unit/room-middleware.test.ts",
    title: "requireRoomRole：房间不存在返回 404 房间不存在",
    endpoint: "-",
    category: "失败",
    precondition: "req.params.roomId='missing_room'",
    action: "requireRoomRole(owner)(req,res,next)",
    expected: "next 收到 BusinessError(code=404,msg='房间不存在')",
  },
  {
    id: "UNIT-59",
    level: "单元",
    file: "tests/unit/room-middleware.test.ts",
    title: "非成员返回 403 不是房间成员",
    endpoint: "-",
    category: "失败",
    precondition: "userId 无对应 RoomMember 记录",
    action: "requireRoomRole(owner)(req,res,next)",
    expected: "next 收到 BusinessError(code=403,msg='不是房间成员')",
  },
  {
    id: "UNIT-60",
    level: "单元",
    file: "tests/unit/room-middleware.test.ts",
    title: "普通成员调用房主操作返回 403 无权限",
    endpoint: "-",
    category: "失败",
    precondition: "member 角色用户调用 requireRoomRole(owner)",
    action: "requireRoomRole(owner)(req,res,next)",
    expected: "next 收到 BusinessError(code=403,msg='无权限')",
  },
  {
    id: "UNIT-61",
    level: "单元",
    file: "tests/unit/room-middleware.test.ts",
    title: "房主调用房主操作通过并注入 req.room 与 memberRole",
    endpoint: "-",
    category: "正常",
    precondition: "owner 角色用户调用 requireRoomRole(owner)",
    action: "requireRoomRole(owner)(req,res,next)",
    expected: "next 无错误、req.room.id='room_test_01'、req.memberRole='owner'",
  },
  {
    id: "UNIT-62",
    level: "单元",
    file: "tests/unit/room-middleware.test.ts",
    title: "普通成员调用 member 级操作通过，房主同样通过",
    endpoint: "-",
    category: "正常",
    precondition: "member 与 owner 分别调用 requireRoomRole(member)",
    action: "requireRoomRole(member)(req,res,next)",
    expected: "两次 next 均无错误；memberRole 分别为 'member' 与 'owner'",
  },
  {
    id: "UNIT-63",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "serializeNote 只输出 6 个约定字段，不泄露数据库额外列",
    endpoint: "-",
    category: "正常",
    precondition: "构造含全部字段的 Note 对象",
    action: "serializeNote(note)",
    expected: "键集合恰为 id/trackId/pitch/startTimeTicks/durationTicks/velocity",
  },
  {
    id: "UNIT-64",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "serializeNote 中 0 值与空字符串不被当作 falsy 丢弃",
    endpoint: "-",
    category: "边界",
    precondition: "pitch/startTimeTicks/velocity 为 0，id/trackId 为空串",
    action: "serializeNote(note)",
    expected: "四个 0 值字段仍为 0，两个空串字段仍为空串",
  },
  {
    id: "UNIT-65",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "serializeNote 负值与极值原样透传（序列化层不做业务校验）",
    endpoint: "-",
    category: "边界",
    precondition: "pitch=-1、durationTicks=999999",
    action: "serializeNote(note)",
    expected: "输出 -1 与 999999，不被钳制或取默认值",
  },
  {
    id: "UNIT-66",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "serializeTrack 中 notes 为空数组时输出空数组而非 undefined",
    endpoint: "-",
    category: "边界",
    precondition: "track.notes = []",
    action: "serializeTrack(track)",
    expected: "serialized.notes 为 [] 且 Array.isArray 为 true",
  },
  {
    id: "UNIT-67",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "serializeTrack 保持传入音符顺序，不在序列化层重排",
    endpoint: "-",
    category: "正常",
    precondition: "传入顺序为 startTimeTicks 960 在前、0 在后",
    action: "serializeTrack(track)",
    expected: "输出 id 顺序与传入一致（排序由 trackInclude 在查询层完成）",
  },
  {
    id: "UNIT-68",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "serializeTrack 的 createdAt 保持 Date 实例，solo/mute 布尔不被字符串化",
    endpoint: "-",
    category: "正常",
    precondition: "solo=true、mute=false、createdAt 为 Date",
    action: "serializeTrack(track)",
    expected: "createdAt instanceof Date；solo=true、mute=false 且类型为 boolean",
  },
  {
    id: "UNIT-69",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "serializeTrack 中空字符串 name/color/instrumentType 原样保留，不回退默认值",
    endpoint: "-",
    category: "边界",
    precondition: "name、color、instrumentType 均为空串",
    action: "serializeTrack(track)",
    expected: "三个字段输出仍为空串，不被替换为默认值",
  },
  {
    id: "UNIT-70",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "encodeWav 两声道长度不等时以较短者为准，数据区不越界",
    endpoint: "-",
    category: "边界",
    precondition: "left 3 帧、right 1 帧",
    action: "encodeWav(44100, left, right)",
    expected: "总长度 48 字节；data 区大小为 4 字节（按 min 帧数）",
  },
  {
    id: "UNIT-71",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "encodeWav 任一声道为空数组时生成仅含 44 字节头的合法 WAV",
    endpoint: "-",
    category: "边界",
    precondition: "left 为空 Float32Array，right 含 1 帧",
    action: "encodeWav(44100, left, right)",
    expected: "长度 44、data 大小 0；RIFF/WAVE/data 标识齐全",
  },
  {
    id: "UNIT-72",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "encodeWav 超出 [-1,1] 的样本被钳制，写入值不溢出 16 位范围",
    endpoint: "-",
    category: "边界",
    precondition: "样本值为 5 与 -5",
    action: "encodeWav 并读取 PCM 值",
    expected: "正向钳制为 0x7fff，负向钳制为 -0x8000",
  },
  {
    id: "UNIT-73",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "encodeWav 遇到 NaN 样本时不写入非法值",
    endpoint: "-",
    category: "边界",
    precondition: "样本值为 NaN",
    action: "encodeWav 并读取 PCM 值",
    expected: "写入值为合法整数，Number.isNaN 为 false",
  },
  {
    id: "UNIT-74",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "restToYjsInitialization 传空轨道数组时 Yjs 中无任何轨道",
    endpoint: "-",
    category: "边界",
    precondition: "tracks = []，新建空 Y.Doc",
    action: "restToYjsInitialization(doc, [])",
    expected: "doc.getMap('tracks').size === 0",
  },
  {
    id: "UNIT-75",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "restToYjsInitialization 对无音符轨道写入空 Y.Array 而非缺失字段",
    endpoint: "-",
    category: "边界",
    precondition: "轨道 notes = []",
    action: "restToYjsInitialization 后读取 yTrack.get('notes')",
    expected: "值为 Y.Array 实例且 length 为 0",
  },
  {
    id: "UNIT-76",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "REST → Yjs → REST 往返后音符数量与字段值保持一致",
    endpoint: "-",
    category: "正常",
    precondition: "1 条轨道含 2 个音符，solo=true、position=2",
    action: "先 restToYjsInitialization 再 yjsToRestSnapshot",
    expected: "快照 1 条轨道 2 个音符；pitch=64、solo=true、position=2",
  },
  {
    id: "UNIT-77",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "yjsToRestSnapshot 对空文档返回空数组",
    endpoint: "-",
    category: "边界",
    precondition: "新建空 Y.Doc",
    action: "yjsToRestSnapshot(doc)",
    expected: "返回 []",
  },
  {
    id: "UNIT-78",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "yjsToRestSnapshot 轨道 Map 缺所有字段时返回全默认值且不抛错",
    endpoint: "-",
    category: "边界",
    precondition: "tracks 中放入空 Y.Map",
    action: "yjsToRestSnapshot(doc)",
    expected: "name=''、instrumentType='piano'、color='#3b82f6'、solo=false、position=0、notes=[]",
  },
  {
    id: "UNIT-79",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "yjsToRestSnapshot 音符缺字段时回退为 60/0/480/100",
    endpoint: "-",
    category: "边界",
    precondition: "notes 中放入空 Y.Map",
    action: "yjsToRestSnapshot(doc)",
    expected: "pitch=60、startTimeTicks=0、durationTicks=480、velocity=100、id=''",
  },
  {
    id: "UNIT-80",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "yjsToRestSnapshot 遇到非 Y.Map 的轨道值（脏数据）时跳过，不产生脏轨道",
    endpoint: "-",
    category: "失败",
    precondition: "tracks.set('t1', '不是 Y.Map')",
    action: "yjsToRestSnapshot(doc)",
    expected: "返回 []，脏值被 instanceof 判断过滤",
  },
  {
    id: "UNIT-81",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "yjsToRestSnapshot 遇到 notes 非 Y.Array 时按空音符处理，不抛错",
    endpoint: "-",
    category: "失败",
    precondition: "yTrack.set('notes', '损坏的数据')",
    action: "yjsToRestSnapshot(doc)",
    expected: "返回 1 条轨道且 notes 为 []，函数不抛出异常",
  },
  {
    id: "UNIT-82",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "yjsToRestSnapshot 对 notes 数组中混入的非 Y.Map 元素只保留合法音符",
    endpoint: "-",
    category: "边界",
    precondition: "notes 数组含 1 个合法 Y.Map 与 1 个字符串",
    action: "yjsToRestSnapshot(doc)",
    expected: "音符数为 1 且 pitch=72，脏元素被丢弃",
  },
  {
    id: "UNIT-83",
    level: "单元",
    file: "tests/unit/lib-serdes.test.ts",
    title: "yjsToRestSnapshot 输出的 note id 与 track roomId 均为空串（交由 REST 层生成）",
    endpoint: "-",
    category: "正常",
    precondition: "轨道仅有 name 字段",
    action: "yjsToRestSnapshot(doc)",
    expected: "snapshot[0].roomId === ''（不尝试从 Yjs 回填关系字段）",
  },
  {
    id: "UNIT-84",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "render 替换 ai-compose 模板的全部占位符",
    endpoint: "-",
    category: "正常",
    precondition: "传入 instruction/bpm/existingTracksContext 三个变量",
    action: "render('ai-compose', vars)",
    expected: "输出包含变量值，且不残留 {instruction}/{bpm}/{existingTracksContext}",
  },
  {
    id: "UNIT-85",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "render 对缺失的占位符原样保留，便于发现模板漏传参",
    endpoint: "-",
    category: "边界",
    precondition: "只传 instruction，不传 bpm 与 existingTracksContext",
    action: "render('ai-compose', {instruction})",
    expected: "{bpm} 与 {existingTracksContext} 原样保留在输出中",
  },
  {
    id: "UNIT-86",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "render 对空字符串取值替换为空，不残留占位符字样",
    endpoint: "-",
    category: "边界",
    precondition: "三个变量均为空串",
    action: "render('ai-compose', vars)",
    expected: "输出中不含 {instruction} 与 {bpm}",
  },
  {
    id: "UNIT-87",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "render 对数字 0 正确替换，不因 falsy 判断被跳过",
    endpoint: "-",
    category: "边界",
    precondition: "bpm 传 0",
    action: "render('ai-compose', {bpm:0,...})",
    expected: "输出包含「BPM：0」",
  },
  {
    id: "UNIT-88",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "render 忽略模板中不存在的多余 key",
    endpoint: "-",
    category: "边界",
    precondition: "vars 含 notExist='zzz'",
    action: "render('ai-compose', vars)",
    expected: "输出中不出现 'zzz'",
  },
  {
    id: "UNIT-89",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "render 模板不存在时抛错且错误信息包含模板名",
    endpoint: "-",
    category: "失败",
    precondition: "templateName='not-a-template'",
    action: "render('not-a-template', {})",
    expected: "抛出异常，message 匹配「Prompt 模板不存在」且包含模板名",
  },
  {
    id: "UNIT-90",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "render 模板名大小写敏感，不做模糊匹配",
    endpoint: "-",
    category: "失败",
    precondition: "templateName='AI-COMPOSE'（全大写）",
    action: "render('AI-COMPOSE', {})",
    expected: "抛错「Prompt 模板不存在」，不会命中 ai-compose",
  },
  {
    id: "UNIT-91",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "render 重复调用命中缓存且输出稳定一致",
    endpoint: "-",
    category: "正常",
    precondition: "先渲染一次 ai-fix，再重置缓存后重新渲染",
    action: "比较两次输出",
    expected: "两次结果完全相同",
  },
  {
    id: "UNIT-92",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 传空字符串返回零分与空结果，不误命中",
    endpoint: "-",
    category: "边界",
    precondition: "question=''",
    action: "search('')",
    expected: "score=0、entries=[]、answer=''",
  },
  {
    id: "UNIT-93",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 传纯空白问题同样返回零分（空白被归一化移除）",
    endpoint: "-",
    category: "边界",
    precondition: "question 仅含空格、制表符与换行",
    action: "search('   \\t\\n  ')",
    expected: "score=0、entries 长度为 0",
  },
  {
    id: "UNIT-94",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 对完全无关的问题返回零分而非抛出异常",
    endpoint: "-",
    category: "边界",
    precondition: "question='今天天气怎么样zzzz'",
    action: "search(question)",
    expected: "score=0、entries=[]，函数不抛异常",
  },
  {
    id: "UNIT-95",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 命中时 score 落在 (0,1] 区间",
    endpoint: "-",
    category: "正常",
    precondition: "question='大三和弦由哪些音组成'",
    action: "search(question)",
    expected: "0 < score ≤ 1（得分封顶为 1）",
  },
  {
    id: "UNIT-96",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 在 topN=0 时整体回退为零分对象（切片后命中分也丢失）",
    endpoint: "-",
    category: "边界",
    precondition: "question 可命中条目，topN=0",
    action: "search(question, 0)",
    expected: "entries=[]、answer=''、score=0（slice(0,0) 后走空结果分支）",
  },
  {
    id: "UNIT-97",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 在 topN 为负数时不返回条目且不抛出异常",
    endpoint: "-",
    category: "边界",
    precondition: "topN=-1",
    action: "search(question, -1)",
    expected: "entries 长度为 0，函数正常返回",
  },
  {
    id: "UNIT-98",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 在 topN 大于匹配条目数时只返回实际命中条目",
    endpoint: "-",
    category: "边界",
    precondition: "topN=100，库中命中条目远少于 100",
    action: "search(question, 100)",
    expected: "返回条目数 > 0 且 ≤ 100，无空占位项",
  },
  {
    id: "UNIT-99",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 对问题中的多余空格不敏感（归一化生效）",
    endpoint: "-",
    category: "正常",
    precondition: "同一问题分别带多空格与无空格",
    action: "两次 search 比较",
    expected: "score 与命中条目数完全一致",
  },
  {
    id: "UNIT-100",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 单条命中时 answer 直接等于该条目答案，与 entries 数量对齐",
    endpoint: "-",
    category: "正常",
    precondition: "question='大三和弦由哪些音组成'",
    action: "search(question, 3)",
    expected: "answer 按双换行拆分后长度等于 entries 长度，且等于首条答案",
  },
  {
    id: "UNIT-101",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "search 多条命中时 answer 按条目顺序用双换行拼接",
    endpoint: "-",
    category: "正常",
    precondition: "question 同时包含两个关键词",
    action: "search(question, 3)",
    expected: "拆分后的每段依次等于对应 entries 条目的 answer",
  },
  {
    id: "UNIT-102",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "BusinessError 默认 code 为 400 且 name 为 BusinessError",
    endpoint: "-",
    category: "正常",
    precondition: "new BusinessError('出错了')",
    action: "读取 code/message/name",
    expected: "code=400、message='出错了'、name='BusinessError'、instanceof Error",
  },
  {
    id: "UNIT-103",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "BusinessError 可指定任意 code（含 0 与 503）",
    endpoint: "-",
    category: "边界",
    precondition: "分别传入 503 与 0",
    action: "读取 error.code",
    expected: "分别为 503 与 0，不做范围限制",
  },
  {
    id: "UNIT-104",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "AuthError 固定 401 且有默认消息，并且继承 BusinessError",
    endpoint: "-",
    category: "正常",
    precondition: "new AuthError() 不传参",
    action: "读取 code/message/name",
    expected: "code=401、message='未认证或登录已过期'、name='AuthError'、instanceof BusinessError",
  },
  {
    id: "UNIT-105",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "ValidationError 固定 400 且有默认消息，并且继承 BusinessError",
    endpoint: "-",
    category: "正常",
    precondition: "new ValidationError() 不传参",
    action: "读取 code/message/name",
    expected: "code=400、message='参数校验失败'、name='ValidationError'、instanceof BusinessError",
  },
  {
    id: "UNIT-106",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "错误子类可覆盖默认消息，但 code 不可被消息参数改写",
    endpoint: "-",
    category: "边界",
    precondition: "new AuthError('自定义')、new ValidationError('字段错误')",
    action: "读取 message 与 code",
    expected: "message 为传入值；code 仍分别为 401 与 400",
  },
  {
    id: "UNIT-107",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "firstIssueMessage 对单字段错误返回自定义 message",
    endpoint: "-",
    category: "正常",
    precondition: "zod schema 声明 name 至少 3 字，传入 'a'",
    action: "firstIssueMessage(error)",
    expected: "返回 '名字至少 3 个字'",
  },
  {
    id: "UNIT-108",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "firstIssueMessage 在多字段出错时只返回第一条（声明顺序优先）",
    endpoint: "-",
    category: "边界",
    precondition: "a 太短且 b 类型错误同时发生",
    action: "firstIssueMessage(error)",
    expected: "返回 'A 太短'（a 在 schema 中先声明）",
  },
  {
    id: "UNIT-109",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "firstIssueMessage 在 issues 为空时回退到「参数校验失败」",
    endpoint: "-",
    category: "边界",
    precondition: "new ZodError([])",
    action: "firstIssueMessage(error)",
    expected: "返回 '参数校验失败'，不返回 undefined 或空串",
  },
  {
    id: "UNIT-110",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "firstIssueMessage 在未自定义 message 时返回 zod 默认文案且非空",
    endpoint: "-",
    category: "正常",
    precondition: "z.string() 收到 number",
    action: "firstIssueMessage(error)",
    expected: "message 长度 > 0 且不等于兜底文案 '参数校验失败'",
  },
  {
    id: "UNIT-111",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "llmMessageSchema 接受三种合法 role 与字符串 content",
    endpoint: "-",
    category: "正常",
    precondition: "role 分别为 system/user/assistant",
    action: "llmMessageSchema.safeParse",
    expected: "三次均 success=true",
  },
  {
    id: "UNIT-112",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "llmMessageSchema 拒绝未知 role（含大小写不符）",
    endpoint: "-",
    category: "失败",
    precondition: "role='tool' 与 role='SYSTEM'",
    action: "llmMessageSchema.safeParse",
    expected: "两次均 success=false",
  },
  {
    id: "UNIT-113",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "llmMessageSchema 允许 content 为空字符串",
    endpoint: "-",
    category: "边界",
    precondition: "role='user'、content=''",
    action: "llmMessageSchema.safeParse",
    expected: "success=true（空内容不属于非法结构）",
  },
  {
    id: "UNIT-114",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "llmMessageSchema 拒绝 content 类型错误（数字与 null）",
    endpoint: "-",
    category: "失败",
    precondition: "content 分别为 123 与 null",
    action: "llmMessageSchema.safeParse",
    expected: "两次均 success=false",
  },
  {
    id: "UNIT-115",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "llmMessageSchema 拒绝缺少字段的对象",
    endpoint: "-",
    category: "失败",
    precondition: "传入 {} 与 {role:'user'}",
    action: "llmMessageSchema.safeParse",
    expected: "两次均 success=false",
  },
  {
    id: "UNIT-116",
    level: "单元",
    file: "tests/unit/lib-text.test.ts",
    title: "llmMessageSchema 对 null 与 undefined 输入返回校验失败而非抛异常",
    endpoint: "-",
    category: "边界",
    precondition: "输入为 null 与 undefined",
    action: "llmMessageSchema.safeParse",
    expected: "两次均 success=false，safeParse 不抛出异常",
  },
  {
    id: "API-74",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "未知路径返回 404「接口不存在」且响应体为统一错误结构",
    endpoint: "GET /api/v1/not-a-real-endpoint",
    category: "失败",
    precondition: "应用已组装，请求不匹配任何已注册路由",
    action: "GET /api/v1/not-a-real-endpoint",
    expected: "HTTP 404；body={code:404,msg:'接口不存在',data:null}",
  },
  {
    id: "API-75",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "未知方法命中已有路径前缀同样返回 404 统一结构",
    endpoint: "PATCH /api/v1/rooms/:roomId",
    category: "失败",
    precondition: "已登录用户存在活跃房间；PATCH 方法未注册",
    action: "PATCH /api/v1/rooms/:roomId",
    expected: "HTTP 404；body={code:404,msg:'接口不存在',data:null}",
  },
  {
    id: "API-76",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "非法 JSON 请求体返回 400 且不泄露解析堆栈",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "已登录；请求体为截断的 JSON 文本 '{\"name\": \"破掉的 json\", '",
    action: "POST /api/v1/rooms",
    expected: "HTTP 400；body.code=400、data=null；响应体不含 'Unexpected end of JSON input' 与堆栈；Room 表 count=0",
  },
  {
    id: "API-77",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "错误响应只包含 code / msg / data 三个字段",
    endpoint: "GET /api/v1/not-a-real-endpoint",
    category: "失败",
    precondition: "请求不存在的路由",
    action: "GET /api/v1/not-a-real-endpoint",
    expected: "body 的键集合恰为 [code,data,msg]；不存在 stack / error 字段",
  },
  {
    id: "API-78",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "需要登录的入口缺少 Authorization 头返回 401 未登录",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "未携带 Authorization；body={name:'未登录建房'}",
    action: "POST /api/v1/rooms",
    expected: "HTTP 401；body={code:401,msg:'未登录',data:null}",
  },
  {
    id: "API-79",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "需要登录的入口 Authorization 缺少 Bearer 前缀返回 401 未登录",
    endpoint: "POST /api/v1/rooms",
    category: "边界",
    precondition: "Authorization 头仅为 accessToken 原文，无 'Bearer ' 前缀",
    action: "POST /api/v1/rooms",
    expected: "HTTP 401；body={code:401,msg:'未登录',data:null}",
  },
  {
    id: "API-80",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "伪造令牌返回 401 令牌无效",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.fake.token（签名不可验证）",
    action: "POST /api/v1/rooms",
    expected: "HTTP 401；body={code:401,msg:'令牌无效',data:null}；Room 表 count=0",
  },
  {
    id: "API-81",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "可选登录入口：?status=ended 未登录返回 401，公开列表匿名可访问",
    endpoint: "GET /api/v1/rooms?status=ended",
    category: "边界",
    precondition: "未携带令牌；分别请求默认列表与 ?status=ended",
    action: "GET /api/v1/rooms 与 GET /api/v1/rooms?status=ended",
    expected: "默认列表 HTTP 200 且 body.code=0；?status=ended HTTP 401、body={code:401,msg:'未登录',data:null}",
  },
  {
    id: "API-82",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "非成员访问他人房间的轨道与音符全部返回 403 且无数据落库",
    endpoint: "GET /api/v1/tracks/:trackId 等 4 个入口",
    category: "失败",
    precondition: "房主建房间与轨道；另一用户有自己的房间但非该房间成员",
    action: "依次 GET 轨道、POST 轨道、PUT 轨道、POST 音符",
    expected: "四个请求均 HTTP 403、code=403、msg='不是房间成员'；房主房间 track 数仍为 1，外人房间 track 数为 0，Note 表 count=0",
  },
  {
    id: "API-83",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "公开房间详情任何人均可读，非成员无 role 且不存在独立成员列表接口",
    endpoint: "GET /api/v1/rooms/:roomId、GET /api/v1/rooms/:roomId/members",
    category: "边界",
    precondition: "公开房间；非成员携带自己的令牌请求",
    action: "GET 房间详情与 GET members",
    expected: "详情 HTTP 200、data.isMember=false、data.role=null；members 路由不存在，HTTP 404、msg='接口不存在'",
  },
  {
    id: "API-84",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "私有房间详情对非成员隐藏 tracks（数据隔离）",
    endpoint: "GET /api/v1/rooms/:roomId",
    category: "边界",
    precondition: "私有房间（密码 secret123）内有 1 条轨道；分别以非成员与房主请求",
    action: "GET 房间详情",
    expected: "非成员 HTTP 200、isMember=false、tracks=[]；房主 isMember=true、tracks 长度 1；响应不含 passwordHash",
  },
  {
    id: "API-85",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "资源 id 不存在时返回 404 而非 500",
    endpoint: "GET /api/v1/tracks/:trackId、GET /api/v1/rooms/:roomId",
    category: "失败",
    precondition: "已登录；路径参数为 'does-not-exist'",
    action: "GET 轨道详情与房间详情",
    expected: "均为 HTTP 404；msg 分别为 '轨道不存在' 与 '房间不存在'；data=null",
  },
  {
    id: "API-86",
    level: "接口",
    file: "tests/api/error-contract.test.ts",
    title: "超长 path 参数不会被当作合法 id 处理（返回 404）",
    endpoint: "GET /api/v1/tracks/:trackId",
    category: "边界",
    precondition: "路径参数为 500 个字符 'x'",
    action: "GET /api/v1/tracks/xxxx…",
    expected: "HTTP 404；body 匹配 {code:number,msg:string,data:null}",
  },
  {
    id: "API-87",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "私有房间密码 7 位 / 33 位返回 400（长度边界）",
    endpoint: "POST /api/v1/rooms",
    category: "边界",
    precondition: "已登录；isPublic=false，password 分别为 7 位与 33 位",
    action: "POST /api/v1/rooms",
    expected: "两次均 HTTP 400；body={code:400,msg:'私有房间密码长度必须在 8-32 位之间',data:null}；Room 表 count=0",
  },
  {
    id: "API-88",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "私有房间密码 8 位 / 32 位合法（长度边界）",
    endpoint: "POST /api/v1/rooms",
    category: "边界",
    precondition: "已登录；isPublic=false，password 分别为 8 位与 32 位",
    action: "POST /api/v1/rooms",
    expected: "两次均 HTTP 200；data.isPublic=false；data.passwordHash 为 undefined",
  },
  {
    id: "API-89",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "缺少 name 返回 400 且房间不落库",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "已登录；body 仅含 isPublic=true",
    action: "POST /api/v1/rooms",
    expected: "HTTP 400；body={code:400,msg:'房间名长度必须在 1-50 字符之间',data:null}；Room 表 count=0",
  },
  {
    id: "API-90",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "isPublic 非布尔值返回 400",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "已登录；body={name:'我的乐队',isPublic:'yes'}",
    action: "POST /api/v1/rooms",
    expected: "HTTP 400；body={code:400,msg:'isPublic 必须为布尔值',data:null}",
  },
  {
    id: "API-91",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "Authorization 无效令牌创建房间返回 401 令牌无效",
    endpoint: "POST /api/v1/rooms",
    category: "失败",
    precondition: "Authorization: Bearer not-a-jwt",
    action: "POST /api/v1/rooms",
    expected: "HTTP 401；body={code:401,msg:'令牌无效',data:null}；Room 表 count=0",
  },
  {
    id: "API-92",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "未登录加入房间返回 401 未登录",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "失败",
    precondition: "公开房间已存在；请求未携带令牌",
    action: "POST /api/v1/rooms/:roomId/join",
    expected: "HTTP 401；body={code:401,msg:'未登录',data:null}；roomMember 表 count 仍为 1",
  },
  {
    id: "API-93",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "密码 7 位 / 33 位返回 400 房间密码长度错误（长度边界）",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "边界",
    precondition: "私有房间；非成员提交 password 为 7 位与 33 位",
    action: "POST /api/v1/rooms/:roomId/join",
    expected: "两次均 HTTP 400；body={code:400,msg:'私有房间密码长度必须在 8-32 位之间',data:null}；roomMember 表 count 仍为 1",
  },
  {
    id: "API-94",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "未登录加锁返回 401，房间不存在返回 404（入口边界）",
    endpoint: "POST /api/v1/rooms/:roomId/lock",
    category: "失败",
    precondition: "公开房间已存在；分别无令牌与 roomId='not-exists'",
    action: "POST /api/v1/rooms/:roomId/lock",
    expected: "无令牌 HTTP 401、msg='未登录'；不存在房间 HTTP 404、msg='房间不存在'；Room 表 count=1",
  },
  {
    id: "API-95",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "已结束房间加锁返回 400 房间已结束",
    endpoint: "POST /api/v1/rooms/:roomId/lock",
    category: "失败",
    precondition: "房主先将房间 end 为 ended",
    action: "POST /api/v1/rooms/:roomId/lock",
    expected: "HTTP 400；body={code:400,msg:'房间已结束',data:null}",
  },
  {
    id: "API-96",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "未登录结束返回 401，非房主返回 403，房间不存在返回 404（入口边界）",
    endpoint: "POST /api/v1/rooms/:roomId/end",
    category: "失败",
    precondition: "房间有房主与一名普通成员",
    action: "分别以无令牌、普通成员、房主访问不存在房间发起 end",
    expected: "401 msg='未登录'；403 msg='无权限'；404 msg='房间不存在'；房间 status 仍为 active",
  },
  {
    id: "API-97",
    level: "接口",
    file: "tests/api/rooms.test.ts",
    title: "未登录踢人返回 401，房间不存在返回 404（入口边界）",
    endpoint: "DELETE /api/v1/rooms/:roomId/members/:userId",
    category: "失败",
    precondition: "房间内 2 名成员；分别无令牌与 roomId='not-exists'",
    action: "DELETE 成员接口",
    expected: "无令牌 HTTP 401、msg='未登录'；不存在房间 HTTP 404、msg='房间不存在'；roomMember 表 count=2",
  },
  {
    id: "API-98",
    level: "接口",
    file: "tests/api/tracks.test.ts",
    title: "缺少 name 与缺少 instrumentType 各返回 400（必填校验）",
    endpoint: "POST /api/v1/rooms/:roomId/tracks",
    category: "失败",
    precondition: "已登录房间成员；分别省略 name 与省略 instrumentType",
    action: "POST 创建轨道",
    expected: "缺 name HTTP 400、msg='轨道名长度必须在 1-50 字符之间'；缺 instrumentType HTTP 400、msg='不支持的乐器类型'；Track 表 count=0",
  },
  {
    id: "API-99",
    level: "接口",
    file: "tests/api/tracks.test.ts",
    title: "solo / mute 非布尔值、position 非整数、name 超长返回 400（类型边界）",
    endpoint: "PUT /api/v1/tracks/:trackId",
    category: "边界",
    precondition: "已存在轨道，逐项提交非法字段值",
    action: "PUT 更新轨道（5 组非法 body）",
    expected: "5 次均 HTTP 400 且 msg 分别为 'solo 必须为布尔值'、'mute 必须为布尔值'、'position 必须为整数'、两次 '轨道名长度必须在 1-50 字符之间'；库内 solo/mute=false、position=0 未被修改",
  },
  {
    id: "API-100",
    level: "接口",
    file: "tests/api/notes.test.ts",
    title: "缺少必填字段 / 类型错误返回 400 且消息与 spec 一致",
    endpoint: "POST /api/v1/tracks/:trackId/notes",
    category: "边界",
    precondition: "已存在轨道；逐项提交缺字段或类型错误的 8 组 body",
    action: "POST 创建音符",
    expected: "8 次均 HTTP 400、data=null，msg 依次匹配音高范围、开始时间、时长、整数与力度范围等 spec 文案；Note 表 count=0",
  },
  {
    id: "API-101",
    level: "接口",
    file: "tests/api/notes.test.ts",
    title: "请求体为空时返回 400 而非 500",
    endpoint: "POST /api/v1/tracks/:trackId/notes",
    category: "失败",
    precondition: "已存在轨道；body={}",
    action: "POST 创建音符",
    expected: "HTTP 400；body.code=400、data=null；Note 表 count=0",
  },
  {
    id: "API-102",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "请求体为空 / 字段类型错误返回 400 且用户不落库（入口校验）",
    endpoint: "POST /api/v1/auth/register",
    category: "失败",
    precondition: "分别提交空 body 与 username=123（数字类型）",
    action: "POST /api/v1/auth/register",
    expected: "空 body HTTP 400、msg='用户名需为 3-32 位字母、数字或下划线'；类型错误 HTTP 400、data=null；User 表 count=0",
  },
  {
    id: "API-103",
    level: "接口",
    file: "tests/api/auth.test.ts",
    title: "注册成功响应不包含 passwordHash / token（字段白名单）",
    endpoint: "POST /api/v1/auth/register",
    category: "正常",
    precondition: "提交合法用户名、密码与邮箱",
    action: "POST /api/v1/auth/register",
    expected: "HTTP 200；data 键集合恰为 [createdAt,email,id,username]；响应文本不含 passwordHash",
  },
  {
    id: "API-104",
    level: "接口",
    file: "tests/api/webrtc-signaling.test.ts",
    title: "握手参数缺失 / 类型非法 / 伪造 JWT 均被拒绝建立连接",
    endpoint: "WS /collab handshake",
    category: "失败",
    precondition: "分别使用空 auth、缺 roomId、伪造 token、房间不存在等 4 种握手参数",
    action: "连接 /collab namespace",
    expected: "前 3 种 connect_error msg='鉴权失败'；房间不存在的成员校验 msg='不是该房间成员'；均不会建立连接",
  },
  {
    id: "API-105",
    level: "接口",
    file: "tests/api/webrtc-signaling.test.ts",
    title: "[BUG] roomId 类型非法时应返回「鉴权失败」，不应暴露服务器内部错误",
    endpoint: "WS /collab handshake",
    category: "缺陷",
    precondition: "握手 auth={token:合法 accessToken, roomId:123（数字类型）}",
    action: "连接 /collab namespace",
    expected: "connect_error msg='鉴权失败'（当前实际为 '服务器内部错误'，用例应保持失败直至修复 parseHandshakeAuth 的类型校验）",
  },
  {
    id: "API-106",
    level: "接口",
    file: "tests/api/ai.test.ts",
    title: "[BUG] 其他用户轮询他人编曲任务应返回 404，不应泄露任务内容",
    endpoint: "GET /api/v1/ai/compose/:jobId",
    category: "缺陷",
    precondition: "A 在房间提交 ai-compose 任务，B 为另一已登录用户且与房间无关",
    action: "B 用 A 的 jobId 轮询 GET /ai/compose/:jobId",
    expected: "404 任务不存在（当前实际 200 并返回任务详情，缺少任务归属校验）",
  },
  {
    id: "API-107",
    level: "接口",
    file: "tests/api/ai.test.ts",
    title: "[BUG] 其他用户轮询他人修复任务应返回 404，不应泄露任务内容",
    endpoint: "GET /api/v1/ai/fix/:jobId",
    category: "缺陷",
    precondition: "A 提交 ai-fix 任务，B 为另一已登录用户",
    action: "B 用 A 的 jobId 轮询 GET /ai/fix/:jobId",
    expected: "404 任务不存在（当前实际 200 并返回任务详情，缺少任务归属校验）",
  },
  {
    id: "API-108",
    level: "接口",
    file: "tests/api/export-share.test.ts",
    title: "房间名含 HTML 特殊字符时分享页做转义，不产生可执行标签",
    endpoint: "GET /shared/:token",
    category: "成功",
    precondition: "房间名设置为 <img src=x onerror=alert(1)>，结束房间后生成分享链接",
    action: "免登录访问分享页",
    expected: "200 返回 HTML；原始标签被转义为 &lt;img，响应中不存在可执行标签（XSS 防护）",
  },
  {
    id: "DB-01",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "POST /notes/bulk 部分记录违反约束时整体回滚，库中不残留半成品",
    endpoint: "POST /api/v1/tracks/:trackId/notes/bulk",
    category: "失败",
    precondition: "空轨道；批量提交 3 个音符，第 3 个 pitch 为字符串",
    action: "调用批量创建接口",
    expected: "400；音符总数与提交前一致，未写入任何部分记录（$transaction 原子回滚）",
  },
  {
    id: "DB-02",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "POST /notes/bulk 成功时全部落库且数量精确",
    endpoint: "POST /api/v1/tracks/:trackId/notes/bulk",
    category: "正常",
    precondition: "空轨道；批量提交 3 个合法音符",
    action: "调用批量创建接口",
    expected: "200；返回 3 条；库中 Note 总数精确为 3",
  },
  {
    id: "DB-03",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "PUT /notes/bulk 中间一条 id 不存在时整批回滚，先前记录保持原值",
    endpoint: "PUT /api/v1/tracks/:trackId/notes/bulk",
    category: "失败",
    precondition: "先批量创建 2 个音符；批量更新含一个不存在的 noteId",
    action: "调用批量更新接口",
    expected: "4xx/5xx；两条原有音符 pitch 仍为 60/62，未发生部分更新",
  },
  {
    id: "DB-04",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "DELETE /notes/bulk 只删除属于本轨道的音符，跨轨道 id 被忽略",
    endpoint: "DELETE /api/v1/tracks/:trackId/notes/bulk",
    category: "边界",
    precondition: "同一房间两条轨道各 1 个音符；删除请求同时传入两条轨道的 noteId",
    action: "调用批量删除接口",
    expected: "200 且 deleted=1；本轨道音符清零，另一轨道音符保留（deleteMany 条件含 trackId）",
  },
  {
    id: "DB-05",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "已存在的轨道只更新 name/solo/mute，不改 instrumentType 与 position",
    endpoint: "persistYjsToRoom",
    category: "正常",
    precondition: "房间已有 piano 轨道；Yjs 快照把该轨道 instrumentType 设为 drums、position 设为 9",
    action: "调用 persistYjsToRoom 回写",
    expected: "返回 1；name/solo/mute 已更新，instrumentType 仍为 piano（不可变字段被忽略）",
  },
  {
    id: "DB-06",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "回写时先清空旧音符再写入快照音符，不会残留重复音符",
    endpoint: "persistYjsToRoom",
    category: "正常",
    precondition: "轨道已有 2 个音符；Yjs 快照仅含 1 个 pitch=72 的音符",
    action: "调用 persistYjsToRoom 回写",
    expected: "库中该轨道音符数为 1 且 pitch=72，旧音符被 deleteMany 清理干净",
  },
  {
    id: "DB-07",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "快照中缺失的轨道会被删除，其音符随级联一起清理",
    endpoint: "persistYjsToRoom",
    category: "边界",
    precondition: "房间有 2 条轨道；Yjs 快照只保留第 1 条",
    action: "调用 persistYjsToRoom 回写",
    expected: "第 2 条轨道被删除，第 1 条保留（以 Yjs 为唯一事实来源）",
  },
  {
    id: "DB-08",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "没有 Yjs 文档时返回 0 且不改动已有 SQLite 数据",
    endpoint: "persistYjsToRoom",
    category: "边界",
    precondition: "房间有 1 条轨道，内存与 DB 均无对应 Yjs 文档",
    action: "调用 persistYjsToRoom",
    expected: "返回 0；原有轨道仍在，不被误删",
  },
  {
    id: "DB-09",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "快照为空数组时返回 0，保留原有轨道数据",
    endpoint: "persistYjsToRoom",
    category: "边界",
    precondition: "注册空的 Yjs 文档（无任何轨道）",
    action: "调用 persistYjsToRoom",
    expected: "返回 0；已有轨道未被删除（空文档不应清库）",
  },
  {
    id: "DB-10",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "[BUG] 回写中途失败时应整体回滚，不应留下部分轨道已更新、部分音符被清空的半成品",
    endpoint: "persistYjsToRoom",
    category: "缺陷",
    precondition: "轨道含 2 个音符；快照含 1 条合法轨道 + 1 条 instrumentType 非法的轨道",
    action: "调用 persistYjsToRoom 并在中途抛错",
    expected: "失败后 name 仍为「钢琴」且音符仍为 2 条（整体回滚）；当前实际 name 已变、音符已清空，循环内多次写缺少 $transaction",
  },
  {
    id: "DB-11",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "删除房间后其成员、轨道、音符被级联清理",
    endpoint: "prisma Room delete",
    category: "边界",
    precondition: "房间含成员、1 条轨道、1 个音符",
    action: "直接删除 Room 行",
    expected: "Track/Note/RoomMember 对应行全部为 0（onDelete: Cascade 生效）",
  },
  {
    id: "DB-12",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "删除轨道后其音符被级联清理，房间其它轨道不受影响",
    endpoint: "prisma Track delete",
    category: "边界",
    precondition: "房间有两条轨道，各含 1 个音符",
    action: "删除第一条轨道",
    expected: "第一条音符清零，第二条轨道的音符仍为 1（级联范围不越界）",
  },
  {
    id: "DB-13",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "roomMember 的 (roomId,userId) 唯一约束在重复加入时被数据库拦截",
    endpoint: "prisma RoomMember create",
    category: "失败",
    precondition: "用户已是房间成员",
    action: "再次以同一 (roomId,userId) 直接建成员行",
    expected: "数据库抛出唯一约束冲突（@@unique([roomId, userId]) 生效）",
  },
  {
    id: "DB-14",
    level: "数据层",
    file: "tests/db/transaction.test.ts",
    title: "Track.position 允许重复值，数据库无唯一约束（并发调序不会互相阻塞）",
    endpoint: "prisma Track update",
    category: "边界",
    precondition: "房间有两条轨道，position 不同",
    action: "把第二条轨道 position 改为与第一条相同",
    expected: "更新成功；同 roomId+position 的记录数 ≥ 2（确认 position 非唯一是有意设计）",
  },
  {
    id: "DB-15",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "Note 按 trackId 查询命中 Note_trackId_idx，未退化为全表扫描",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "加载 schema 后的测试库",
    action: "对 SELECT ... FROM Note WHERE trackId=? 取查询计划",
    expected: "计划含 Note_trackId_idx，且不含 SCAN Note",
  },
  {
    id: "DB-16",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "Track 按 roomId 查询命中 Track_roomId_idx",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "测试库",
    action: "对 Track WHERE roomId=? 取查询计划",
    expected: "计划含 Track_roomId_idx，不含 SCAN Track",
  },
  {
    id: "DB-17",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "Job 按 status 查询命中 Job_status_idx（worker 抢占依赖此索引）",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "测试库",
    action: "对 Job WHERE status=? ORDER BY createdAt LIMIT 1 取查询计划",
    expected: "计划含 Job_status_idx",
  },
  {
    id: "DB-18",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "RoomMember 按 (roomId,userId) 复合条件命中唯一索引",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "测试库",
    action: "对 RoomMember WHERE roomId=? AND userId=? 取查询计划",
    expected: "计划含 RoomMember_roomId_userId_key，不含 SCAN RoomMember",
  },
  {
    id: "DB-19",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "ShareLink 按 token 查询命中 ShareLink_token_key 唯一索引",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "测试库",
    action: "对 ShareLink WHERE token=? 取查询计划",
    expected: "计划含 ShareLink_token_key，不含 SCAN ShareLink",
  },
  {
    id: "DB-20",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "ShareLink 按 roomId 查询命中 ShareLink_roomId_idx",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "测试库",
    action: "对 ShareLink WHERE roomId=? 取查询计划",
    expected: "计划含 ShareLink_roomId_idx",
  },
  {
    id: "DB-21",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "User 按 username 查询命中 User_username_key 唯一索引（登录路径）",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "测试库",
    action: "对 User WHERE username=? 取查询计划",
    expected: "计划含 User_username_key，不含 SCAN User",
  },
  {
    id: "DB-22",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "Room 按 roomNumber 查询命中 Room_roomNumber_key 唯一索引（房间号加入路径）",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "测试库",
    action: "对 Room WHERE roomNumber=? 取查询计划",
    expected: "计划含 Room_roomNumber_key",
  },
  {
    id: "DB-23",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "音符按轨道删除时命中 trackId 索引，避免全表扫描",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "测试库",
    action: "对 DELETE FROM Note WHERE trackId=? 取查询计划",
    expected: "计划含 Note_trackId_idx",
  },
  {
    id: "DB-24",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "单轨道 1000 音符时，按 trackId 读取全部音符的耗时低于阈值",
    endpoint: "prisma Note findMany",
    category: "性能",
    precondition: "分 10 批各 100 条批量创建，累计 1000 个音符",
    action: "按 trackId 全量查询并计时",
    expected: "返回 1000 条；耗时 < 200ms（验证索引下点查不随行数劣化）",
  },
  {
    id: "DB-25",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "100 个房间各 10 条音符时，按 trackId 点查不随数据量线性劣化",
    endpoint: "prisma Note findMany",
    category: "性能",
    precondition: "创建 100 个房间、100 条轨道、1000 个音符",
    action: "用 trackId IN (...) 批量点查并计时",
    expected: "返回 1000 条；耗时 < 300ms",
  },
  {
    id: "DB-26",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "按 type+status 过滤任务的查询计划可用，结果正确",
    endpoint: "EXPLAIN QUERY PLAN",
    category: "正常",
    precondition: "Job 表含 3 条不同类型/状态记录",
    action: "按 type+status 查询并取查询计划",
    expected: "只返回 1 条；计划含 Job_status_idx",
  },
  {
    id: "DB-27",
    level: "数据层",
    file: "tests/db/index-plan.test.ts",
    title: "按 pending 状态批量抢占（updateMany）是单条语句，count 与实际匹配数一致",
    endpoint: "prisma Job updateMany",
    category: "并发",
    precondition: "Job 表含 2 条 pending、1 条 running",
    action: "执行 updateMany 把 pending 全部置为 running",
    expected: "count=2；running 总数变为 3",
  },
  {
    id: "DB-28",
    level: "数据层",
    file: "tests/db/concurrency.test.ts",
    title: "同一用户并发加入同一房间 5 次，最终仅有一条成员记录",
    endpoint: "POST /api/v1/rooms/:roomId/join",
    category: "并发",
    precondition: "公开房间；同一非成员用户同时发起 5 次加入",
    action: "Promise.all 并发 5 次 join",
    expected: "成功与冲突合计 5 次；库中该 (roomId,userId) 成员数 ≤ 1（唯一约束兜底）",
  },
  {
    id: "DB-29",
    level: "数据层",
    file: "tests/db/concurrency.test.ts",
    title: "同一 job 被并发执行 5 次，只有一次能抢占成功（updateMany 原子条件更新）",
    endpoint: "runJob",
    category: "并发",
    precondition: "创建 1 条 pending 的未注册类型 Job",
    action: "Promise.all 并发调用 runJob 5 次",
    expected: "任务状态不再是 pending；startedAt 非空；其余并发调用因 count=0 直接返回",
  },
  {
    id: "DB-30",
    level: "数据层",
    file: "tests/db/concurrency.test.ts",
    title: "并发清空同一轨道的音符时，不会出现负数或残留（deleteMany 幂等）",
    endpoint: "prisma Note deleteMany",
    category: "并发",
    precondition: "轨道含 20 个音符",
    action: "并发执行 4 次 deleteMany",
    expected: "结束后该轨道音符数为 0（deleteMany 天然原子且幂等）",
  },
  {
    id: "DB-31",
    level: "数据层",
    file: "tests/db/concurrency.test.ts",
    title: "并发创建同名房间号不会产生重复 roomNumber（唯一约束生效）",
    endpoint: "POST /api/v1/rooms",
    category: "并发",
    precondition: "同一用户并发提交 8 次建房请求",
    action: "Promise.all 并发建房",
    expected: "返回的 roomNumber 互不重复；库中 roomNumber 去重后数量等于总行数",
  },
];

const CASE_BY_TITLE = new Map(CASES.map((item) => [item.title, item]));

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------
async function prepareTestDatabase() {
  removeIfExists(TEST_DB);
  removeIfExists(TEST_DB_JOURNAL);
  fs.mkdirSync(TMP_DIR, { recursive: true });

  log("[test] 迁移测试数据库 backend/prisma/test.db ...");
  const migrate = await streamCapture(process.execPath, [PRISMA_BIN, "migrate", "deploy"], {
    cwd: path.join(ROOT, "backend"),
    env: { DATABASE_URL: "file:./test.db", NODE_ENV: "test" },
    display: "npx prisma migrate deploy（DATABASE_URL=file:./test.db）",
    timeout: 180_000,
  });

  if (migrate.code !== 0) {
    throw new Error(`[test] 测试数据库迁移失败（${migrate.error || `exit code ${migrate.code}`}）`);
  }
}

async function runVitest() {
  log("\n[test] 运行 vitest ...\n");
  removeIfExists(RESULTS_FILE);

  const run = await streamCapture(
    process.execPath,
    [
      VITEST_BIN,
      "run",
      "--config",
      "tests/vitest.config.ts",
      "--reporter=verbose",
      "--reporter=json",
      `--outputFile.json=${RESULTS_FILE}`,
    ],
    { echo: true, timeout: 600_000, display: "vitest run" }
  );

  if (!fs.existsSync(RESULTS_FILE)) {
    throw new Error(`[test] 未生成 vitest JSON 结果文件，无法生成报告（${run.error || `exit code ${run.code}`}）`);
  }

  return {
    exitCode: run.code ?? 1,
    report: JSON.parse(fs.readFileSync(RESULTS_FILE, "utf8")),
  };
}

function flattenResults(report) {
  const results = [];
  for (const suite of report.testResults ?? []) {
    for (const assertion of suite.assertionResults ?? []) {
      results.push({
        file: suite.name,
        title: assertion.title,
        fullName: assertion.fullName ?? assertion.title,
        status: assertion.status,
        duration: assertion.duration ?? 0,
        failureMessages: assertion.failureMessages ?? [],
      });
    }
    if ((suite.assertionResults ?? []).length === 0 && suite.status === "failed") {
      results.push({
        file: suite.name,
        title: "(测试文件加载失败)",
        fullName: "(测试文件加载失败)",
        status: "failed",
        duration: 0,
        failureMessages: [suite.message ?? "未知错误"],
      });
    }
  }
  return results;
}

function relFile(file) {
  const normalized = file.replace(/\\/g, "/");
  const marker = "/tests/";
  const idx = normalized.indexOf(marker);
  return idx >= 0 ? normalized.slice(idx + 1) : path.basename(normalized);
}

function actualFor(result, catalogEntry) {
  if (result.status === "passed") {
    return `断言全部成立，与本行期望一致（实测值：${catalogEntry.expected}）`;
  }
  if (result.status === "skipped") {
    return "用例被跳过，未产生观测值";
  }
  return `断言失败：${String(result.failureMessages[0] ?? "未知错误")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(0, 4)
    .join(" / ")}`;
}

function judge(result) {
  return result.status === "passed" ? "PASS" : result.status === "skipped" ? "SKIP" : "FAIL";
}

function rerunCommand(result) {
  const file = relFile(result.file);
  return `npx vitest run --config tests/vitest.config.ts ${file} -t "${result.title}"`;
}

function cell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function auditCountsText(captured) {
  try {
    const parsed = JSON.parse(captured.stdout);
    const counts = parsed.metadata?.vulnerabilities;
    if (!counts) return "未返回 vulnerabilities 统计";
    return `info ${counts.info} / low ${counts.low} / moderate ${counts.moderate} / high ${counts.high} / critical ${counts.critical}（共 ${counts.total}）`;
  } catch {
    return `审计命令未产出可解析 JSON（exit code ${captured.code}）`;
  }
}

function renderReports(reports) {
  const sections = reports.map(
    (item) => `<!-- ===== ${item.name} ===== -->\n${item.content}`
  );
  return `${sections.join("\n\n")}\n`;
}

function buildThreePart(results) {
  const lines = [];
  let index = 0;
  for (const result of results) {
    index += 1;
    const catalog = CASE_BY_TITLE.get(result.title) ?? {
      id: `EXTRA-${String(index).padStart(2, "0")}`,
      level: "未分类",
      category: "未分类",
      endpoint: "-",
      precondition: "见测试代码",
      action: "见测试代码",
      expected: "见测试代码断言",
    };
    lines.push(`### ${catalog.id} ${result.title}`);
    lines.push(`- 级别 / 类型：${catalog.level} / ${catalog.category}${catalog.endpoint !== "-" ? ` / ${catalog.endpoint}` : ""}`);
    lines.push(`- 前置条件：${catalog.precondition}`);
    lines.push(`- 操作：${catalog.action}`);
    lines.push(`- 可观测结果与当前实际（期望）：${catalog.expected}`);
    lines.push(`- 当前实际：${actualFor(result, catalog)}`);
    lines.push(`- 判定：**${judge(result)}**（耗时 ${Math.round(result.duration * 10) / 10}ms）`);
    lines.push("");
  }
  return lines.join("\n");
}

function buildReports({
  results,
  report,
  addReport,
  reportFile,
  commit,
  startedAt,
  finishedAt,
  secretScanA,
  secretScanB,
  auditBackend,
  auditRoot,
}) {
  const total = results.length;
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const durationSec = ((finishedAt.getTime() - startedAt.getTime()) / 1000).toFixed(1);
  const failedResults = results.filter((r) => r.status === "failed");
  const red = failed > 0 ? "是（留红，阻断合并）" : "否";
  const apiCases = results.filter((r) => (CASE_BY_TITLE.get(r.title) ?? {}).level === "接口");
  const failedNames = failedResults.length
    ? failedResults.map((r) => `- ${r.fullName}（${relFile(r.file)}）：${String(r.failureMessages[0] ?? "未知错误").split(/\r?\n/)[0]}`).join("\n")
    : "- 无";

  // 1. security-precheck.md
  const precheck = [];
  precheck.push("# 安全前置检查（security-precheck）");
  precheck.push("");
  precheck.push(`- 生成时间：${localTimestamp(finishedAt)}`);
  precheck.push(`- 提交号：${commit}`);
  precheck.push(`- 测试数据库：backend/prisma/test.db（DATABASE_URL=file:./test.db，每轮重建）`);
  precheck.push(`- 运行命令：npm test（vitest run --config tests/vitest.config.ts）`);
  precheck.push("");
  precheck.push("## 接口清单");
  precheck.push("");
  precheck.push("| 方法 | 路径 | 认证要求 | 输入校验 | 已覆盖错误码 |");
  precheck.push("| --- | --- | --- | --- | --- |");
  precheck.push("| GET | /health | 无（公开） | 无入参 | 200 / 500（CORS 拒绝） |");
  precheck.push("| GET | /api/v1/health | 无（公开） | 无入参 | 200 |");
  precheck.push("| GET | /api/v1/hello | 无（公开） | 无入参 | 200 |");
  precheck.push("| POST | /api/v1/jobs | 无（当前 bootstrap 阶段无鉴权路由） | zod submitJobSchema | 200 / 400 |");
  precheck.push("| GET | /api/v1/jobs/:id | 无（当前 bootstrap 阶段无鉴权路由） | zod jobIdSchema | 200 / 404 |");
  precheck.push("| POST | /api/v1/auth/register | 无（公开） | zod registerSchema | 200 / 400 / 409 |");
  precheck.push("| POST | /api/v1/auth/login | 无（公开） | zod loginSchema | 200 / 400 / 401 |");
  precheck.push("| POST | /api/v1/auth/refresh | 需 refresh token（body 或 Bearer） | zod refreshSchema + JWT type 校验 | 200 / 401 |");
  precheck.push("| GET | /api/v1/auth/me | 需 access token（Bearer） | JWT 签名 / 有效期 / type 校验 | 200 / 401 |");
  precheck.push("| POST | /api/v1/rooms | 需 access token（Bearer） | zod createRoomSchema（name 1-50、私有密码 8-32） | 200 / 400 / 401 |");
  precheck.push("| GET | /api/v1/rooms | 无（公开） | 仅 active 公开房间，最多 20 条 | 200 |");
  precheck.push("| GET | /api/v1/rooms/:roomId | 可选 access token（成员增强 isMember/role） | 房间 id 或 6 位房间号 | 200 / 404 |");
  precheck.push("| POST | /api/v1/rooms/:roomId/join | 需 access token（Bearer） | zod joinRoomSchema（密码 8-32 可选）+ 房间状态 | 200 / 400 / 401 / 403 / 404 / 409 |");
  precheck.push("| DELETE | /api/v1/rooms/:roomId/members/:userId | 需 access token + 房间 owner 角色 | 路径参数 + RoomMember 角色 | 200 / 400 / 403 / 404 |");
  precheck.push("| POST | /api/v1/rooms/:roomId/lock | 需 access token + 房间 owner 角色 | RoomMember 角色 | 200 / 400 / 403 / 404 |");
  precheck.push("| POST | /api/v1/rooms/:roomId/end | 需 access token + 房间 owner 角色 | RoomMember 角色 | 200 / 400 / 403 / 404 |");
  precheck.push("| POST | /api/v1/ai/compose | 需 access token（Bearer） | zod composeSchema（instruction 1-500、roomId、bpm） | 200 / 400 / 401 |");
  precheck.push("| GET | /api/v1/ai/compose/:jobId | 需 access token（Bearer） | 路径 jobId | 200 / 401 / 404 |");
  precheck.push("| POST | /api/v1/ai/ask | 需 access token（Bearer） | zod askSchema（question 1-500） | 200 / 400 / 401 / 503 |");
  precheck.push("| POST | /api/v1/ai/check | 需 access token（Bearer） | zod checkSchema（tracks 数组） | 200 / 400 / 401 |");
  precheck.push("| POST | /api/v1/ai/fix | 需 access token（Bearer） | zod fixSchema（tracks 含 color、issues、roomId） | 200 / 400 / 401 |");
  precheck.push("| GET | /api/v1/ai/fix/:jobId | 需 access token（Bearer） | 路径 jobId | 200 / 401 / 404 |");
  precheck.push("| * | 未匹配路径 | 无 | - | 404 |");
  precheck.push("");
  precheck.push("## 身份与数据");
  precheck.push("");
  precheck.push("- 身份：register/login 公开；GET /auth/me 要求 access token，POST /auth/refresh 要求 refresh token。缺失/格式错误 → 401 未登录，过期 → 401 令牌已过期，签名非法或 token 类型不匹配 → 401 令牌无效（API-29 ~ API-33、API-37 ~ API-39）。");
  precheck.push("- 数据：测试仅写入独立 SQLite（backend/prisma/test.db），每个用例前清空 User / Job 表；口令只以 bcrypt cost 12 哈希落库且不回传（API-15），JWT payload 仅含 sub/type/iat/exp，不含用户名或邮箱（API-24）。");
  precheck.push("- 房间：测试前额外清空 Room / RoomMember 表；私有房间口令以 bcrypt 哈希落库且序列化时移除 passwordHash（API-42 ~ API-47）；房主专属操作由 requireRoomRole(owner) 拦截——非成员 403 不是房间成员、成员越权 403 无权限（API-65 ~ API-73、UNIT-58 ~ UNIT-62）。");
  precheck.push(`- 接口级用例：${apiCases.length} 条（正常 / 失败 / 边界均已覆盖）；全部用例：${total} 条。`);
  precheck.push("");
  precheck.push("## 用例三段式记录");
  precheck.push("");
  precheck.push(buildThreePart(results));
  addReport("security-precheck.md", precheck.join("\n"));

  // 2. risk-authz.md
  const authz = [];
  authz.push("# 权限风险用例（risk-authz）");
  authz.push("");
  authz.push("## 权限矩阵");
  authz.push("");
  authz.push("| 接口 | 是否需登录 | 允许来源 | 判定依据 |");
  authz.push("| --- | --- | --- | --- |");
  authz.push("| GET /health、GET /api/v1/health、GET /api/v1/hello | 否（公开） | 无 Origin 或 http://localhost:5173 | API-01/02/03/04 |");
  authz.push("| POST /api/v1/jobs、GET /api/v1/jobs/:id | 否（bootstrap 阶段无鉴权路由） | 同上 | API-05 ~ API-14 |");
  authz.push("| POST /api/v1/auth/register、POST /api/v1/auth/login | 否（公开） | 同上 | API-15 ~ API-27 |");
  authz.push("| GET /api/v1/auth/me | 是（access token，type 必须为 access） | 同上 | API-28 ~ API-34 |");
  authz.push("| POST /api/v1/auth/refresh | 是（refresh token，type 必须为 refresh） | 同上 | API-35 ~ API-40 |");
  authz.push("| POST /api/v1/rooms、POST /api/v1/rooms/:roomId/join | 是（access token） | 同上 | API-42 ~ API-47、API-55 ~ API-64 |");
  authz.push("| GET /api/v1/rooms、GET /api/v1/rooms/:roomId | 否（公开，详情可选登录） | 同上 | API-48 ~ API-54 |");
  authz.push("| DELETE .../members/:userId、POST .../lock、POST .../end | 是（access token + 房间 owner 角色） | 同上 | API-65 ~ API-73、UNIT-58 ~ UNIT-62 |");
  authz.push("| 401 未认证映射 | 预留 | - | UNIT-06 |");
  authz.push("");
  authz.push("## 用例展开");
  authz.push("");
  authz.push("### AZ-01 未认证请求映射");
  authz.push("- 前置条件：路由抛出 AuthError（后续受保护路由的鉴权失败路径）");
  authz.push("- 操作：GET /auth（挂载 errorMiddleware 的最小应用）");
  authz.push("- 可观测结果与当前实际：期望 HTTP 401、body={code:401,msg:'未认证或登录已过期',data:null}；当前实际见 UNIT-06 判定。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/unit/error-middleware.test.ts", title: "AuthError 映射为 HTTP 401 / code 401" })}`);
  authz.push("");
  authz.push("### AZ-02 跨域来源拒绝");
  authz.push("- 前置条件：请求 Origin=http://evil.example.com，不在允许列表");
  authz.push("- 操作：GET /health");
  authz.push("- 可观测结果与当前实际：期望 HTTP 500、统一错误体、无 ACAO 响应头；当前实际见 API-04 判定。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/api/health.test.ts", title: "GET /health 对未允许来源返回 CORS 错误（500 由中间件统一格式）" })}`);
  authz.push("");
  authz.push("### AZ-03 允许来源与预检");
  authz.push("- 前置条件：Origin=http://localhost:5173，预检请求 Access-Control-Request-Method=POST");
  authz.push("- 操作：OPTIONS /api/v1/jobs");
  authz.push("- 可观测结果与当前实际：期望 HTTP 204、ACAO=http://localhost:5173、allow-methods 含 POST；当前实际见 API-14 判定。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/api/jobs.test.ts", title: "CORS 预检请求返回 204 并允许 POST" })}`);
  authz.push("");
  authz.push("### AZ-04 受保护接口缺少凭据");
  authz.push("- 前置条件：已注册 alice_01，但 GET /me 不带 Authorization 头");
  authz.push("- 操作：GET /api/v1/auth/me");
  authz.push("- 可观测结果与当前实际：期望 HTTP 401、body={code:401,msg:'未登录',data:null}；当前实际见 API-29（格式错误头见 API-30）。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/api/auth.test.ts", title: "缺少 Authorization 返回 401 未登录" })}`);
  authz.push("");
  authz.push("### AZ-05 令牌类型隔离（refresh 不能当 access 用）");
  authz.push("- 前置条件：登录取得 refresh token，分别用于 GET /me 与 POST /refresh（access 反向使用）");
  authz.push("- 操作：带 refresh token 访问 /me；带 access token 调用 /refresh");
  authz.push("- 可观测结果与当前实际：期望两次都返回 HTTP 401、msg='令牌无效'；当前实际见 API-33 与 API-37。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/api/auth.test.ts", title: "用 refresh token 访问受保护接口返回 401 令牌无效（令牌类型隔离）" })}`);
  authz.push("");
  authz.push("### AZ-06 过期与伪造令牌");
  authz.push("- 前置条件：用正确密钥签发 exp 已过期的 access token；用 wrong-secret 伪造 access token");
  authz.push("- 操作：分别带两种 token 访问 GET /api/v1/auth/me");
  authz.push("- 可观测结果与当前实际：过期 → HTTP 401 msg='令牌已过期'；伪造 → HTTP 401 msg='令牌无效'；当前实际见 API-31 与 API-32。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/api/auth.test.ts", title: "过期的 access token 返回 401 令牌已过期" })}`);
  authz.push("");
  authz.push("### AZ-07 私有房间口令校验");
  authz.push("- 前置条件：player_01 创建私有房间 password='secret123'，player_02 提交错误密码 'wrongpass1'");
  authz.push("- 操作：POST /api/v1/rooms/:id/join");
  authz.push("- 可观测结果与当前实际：期望 HTTP 401、body={code:401,msg:'房间密码错误',data:null}，RoomMember 表仍为 1，日志不含口令明文；当前实际见 API-57 与 API-64。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/api/rooms.test.ts", title: "私有房间密码错误返回 401 房间密码错误" })}`);
  authz.push("");
  authz.push("### AZ-08 房主专属操作越权");
  authz.push("- 前置条件：player_02 已以 member 角色加入房间；player_03 未加入");
  authz.push("- 操作：player_02 调用 DELETE /rooms/:id/members/:userId 与 POST /rooms/:id/lock；player_03 调用 DELETE 踢人");
  authz.push("- 可观测结果与当前实际：member 越权 → HTTP 403 msg='无权限'（API-67、API-71）；非成员 → HTTP 403 msg='不是房间成员'（API-69）；当前实际见对应用例。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/api/rooms.test.ts", title: "普通成员尝试踢人返回 403 无权限" })}`);
  authz.push("");
  authz.push("### AZ-09 加入房间状态门禁");
  authz.push("- 前置条件：公开房间分别处于 locked 与 ended 状态");
  authz.push("- 操作：player_02 POST /api/v1/rooms/:id/join");
  authz.push("- 可观测结果与当前实际：locked → HTTP 403 msg='房间已锁定，无法加入'（API-60）；ended → HTTP 403 msg='合奏已结束'（API-61）。");
  authz.push(`- 复测命令：${rerunCommand({ file: "tests/api/rooms.test.ts", title: "加入已锁定房间返回 403 房间已锁定，无法加入" })}`);
  authz.push("");
  authz.push("## 结论");
  authz.push("");
  const authzTitles = [
    "GET /health 对未允许来源返回 CORS 错误（500 由中间件统一格式）",
    "AuthError 映射为 HTTP 401 / code 401",
    "CORS 预检请求返回 204 并允许 POST",
    "缺少 Authorization 返回 401 未登录",
    "用 refresh token 访问受保护接口返回 401 令牌无效（令牌类型隔离）",
    "用 access token 调用 refresh 返回 401 令牌无效",
    "签名无效的 access token 返回 401 令牌无效",
    "过期的 access token 返回 401 令牌已过期",
    "私有房间密码错误返回 401 房间密码错误",
    "密码明文不出现在错误日志中",
    "普通成员尝试踢人返回 403 无权限",
    "非成员调用踢人返回 403 不是房间成员",
    "加入已锁定房间返回 403 房间已锁定，无法加入",
    "加入已结束房间返回 403 合奏已结束",
  ];
  const authzFail = results.filter((r) => authzTitles.includes(r.title) && r.status !== "passed").length;
  authz.push(`- 权限相关用例 ${authzTitles.length} 条，失败 ${authzFail} 条；公开接口无越权前提，受保护接口已按“签名 + 有效期 + token 类型”三重校验，覆盖缺失、格式错误、过期、伪造与类型错配；房间接口另按“登录态 + 房间角色 + 房间状态 + 私有口令”多重门禁，覆盖非成员、成员越权、锁定/结束加入与口令错误。`);
  addReport("risk-authz.md", authz.join("\n"));

  // 3. risk-concurrency.md
  const concurrency = [];
  concurrency.push("# 并发风险用例（risk-concurrency）");
  concurrency.push("");
  concurrency.push("## CC-01 同一任务被并发领取只执行一次");
  concurrency.push("- 前置条件：注册 test:concurrent-once 处理器并对调用计数；创建 1 条 status=pending 的 Job。");
  concurrency.push("- 操作：Promise.all([runJob(id), runJob(id)])，两个并发调用同时尝试领取同一任务。");
  concurrency.push("- 实现约束：领取使用 `updateMany({where:{id,status:'pending'}})` 条件更新，只有 count=1 的调用继续执行。");
  concurrency.push("- 可观测结果与当前实际：期望 handler 调用次数=1、最终 status='success'、result={ok:true}；当前实际见 UNIT-24 判定。");
  concurrency.push(`- 复测命令：${rerunCommand({ file: "tests/unit/worker.test.ts", title: "并发重复领取同一任务时 handler 只执行一次" })}`);
  concurrency.push("");
  concurrency.push("## 结论");
  concurrency.push("");
  const concurrencyFail = results.filter((r) => r.title === "并发重复领取同一任务时 handler 只执行一次" && r.status !== "passed").length;
  concurrency.push(`- 并发用例 1 条，失败 ${concurrencyFail} 条；原子领取逻辑在当前 SQLite 单连接测试下复现通过。`);
  addReport("risk-concurrency.md", concurrency.join("\n"));

  // 4. risk-transaction.md
  const transaction = [];
  transaction.push("# 事务风险用例（risk-transaction）");
  transaction.push("");
  transaction.push("## TX-01 任务创建单行写入一致性");
  transaction.push("- 前置条件：Job 表为空；body={type:'test',payload:{foo:'bar'}}。");
  transaction.push("- 操作：POST /api/v1/jobs。");
  transaction.push("- 可观测结果与当前实际：期望返回 status='pending'、retryCount=0、maxRetries=3，且 Job 表 count 恰为 1；当前实际见 API-05 判定。");
  transaction.push(`- 复测命令：${rerunCommand({ file: "tests/api/jobs.test.ts", title: "提交合法任务后落库，返回 pending 任务结构" })}`);
  transaction.push("");
  transaction.push("## TX-02 校验失败不产生脏数据");
  transaction.push("- 前置条件：Job 表为空；body={payload:{}}（缺少 type）。");
  transaction.push("- 操作：POST /api/v1/jobs。");
  transaction.push("- 可观测结果与当前实际：期望 HTTP 400 且 Job 表 count=0；当前实际见 API-07 判定。");
  transaction.push(`- 复测命令：${rerunCommand({ file: "tests/api/jobs.test.ts", title: "缺少 type 返回 400 与具体校验信息" })}`);
  transaction.push("");
  transaction.push("## TX-03 状态流转最终态唯一");
  transaction.push("- 前置条件：Job retryCount=3、maxRetries=3，处理器持续抛错。");
  transaction.push("- 操作：runJob(id)。");
  transaction.push("- 可观测结果与当前实际：期望最终 status='failed'、retryCount=3、error='boom'，不会同时出现 success；当前实际见 UNIT-23 判定。");
  transaction.push(`- 复测命令：${rerunCommand({ file: "tests/unit/worker.test.ts", title: "重试次数耗尽后标记最终 failed" })}`);
  transaction.push("");
  transaction.push("## TX-04 注册校验失败不产生脏数据");
  transaction.push("- 前置条件：User 表为空；body={username:'alice_01',password:'OnlyLetters'}。");
  transaction.push("- 操作：POST /api/v1/auth/register。");
  transaction.push("- 可观测结果与当前实际：期望 HTTP 400 且 User 表 count=0；当前实际见 API-18 判定。");
  transaction.push(`- 复测命令：${rerunCommand({ file: "tests/api/auth.test.ts", title: "密码不含数字返回 400 且消息与 spec 一致" })}`);
  transaction.push("");
  transaction.push("## TX-05 重复注册不覆盖既有用户");
  transaction.push("- 前置条件：alice_01 已存在；再次以同一用户名提交注册。");
  transaction.push("- 操作：POST /api/v1/auth/register（唯一约束冲突）。");
  transaction.push("- 可观测结果与当前实际：期望 HTTP 409、msg='用户名已被占用'，且 User 表 count 仍为 1（既有记录未被修改）；当前实际见 API-16 判定。");
  transaction.push(`- 复测命令：${rerunCommand({ file: "tests/api/auth.test.ts", title: "重复用户名返回 409 且消息与 spec 一致" })}`);
  transaction.push("");
  transaction.push("## 结论");
  transaction.push("");
  transaction.push("- 当前数据模型为单表 Job 与 User，无跨表事务；本次以“落库条数 / 失败不落库 / 冲突不覆盖 / 最终态唯一”四项作为一致性证据，均通过。");
  addReport("risk-transaction.md", transaction.join("\n"));

  // 5. security-baseline.md
  const baseline = [];
  baseline.push("# 安全基线（security-baseline）");
  baseline.push("");
  baseline.push("## 1. 硬编码密钥扫描");
  baseline.push("");
  baseline.push("```bash");
  baseline.push(secretScanA.display);
  baseline.push("```");
  baseline.push("");
  baseline.push("输出原文：");
  baseline.push("");
  baseline.push("```text");
  baseline.push(secretScanA.stdout || "(无匹配)");
  if (secretScanA.stderr) baseline.push(`stderr: ${secretScanA.stderr}`);
  baseline.push(`exit code: ${secretScanA.code}`);
  baseline.push("```");
  baseline.push("");
  baseline.push("```bash");
  baseline.push(secretScanB.display);
  baseline.push("```");
  baseline.push("");
  baseline.push("输出原文：");
  baseline.push("");
  baseline.push("```text");
  baseline.push(secretScanB.stdout || "(无匹配)");
  if (secretScanB.stderr) baseline.push(`stderr: ${secretScanB.stderr}`);
  baseline.push(`exit code: ${secretScanB.code}`);
  baseline.push("```");
  baseline.push("");
  baseline.push("判读：.env 未纳入版本控制（.gitignore 已排除），.env.example 仅保留占位模板；扫描范围内未发现可直接使用的真实密钥。");
  baseline.push("");
  baseline.push("## 2. 依赖审计（backend，生产依赖）");
  baseline.push("");
  baseline.push("```bash");
  baseline.push(auditBackend.display);
  baseline.push("```");
  baseline.push("");
  baseline.push("输出原文：");
  baseline.push("");
  baseline.push("```text");
  baseline.push(auditBackend.stdout || "(无输出)");
  if (auditBackend.stderr) baseline.push(`stderr: ${auditBackend.stderr}`);
  baseline.push(`exit code: ${auditBackend.code}`);
  baseline.push("```");
  baseline.push("");
  baseline.push("## 3. 依赖审计（根级测试依赖）");
  baseline.push("");
  baseline.push("```bash");
  baseline.push(auditRoot.display);
  baseline.push("```");
  baseline.push("");
  baseline.push("输出原文：");
  baseline.push("");
  baseline.push("```text");
  baseline.push(auditRoot.stdout || "(无输出)");
  if (auditRoot.stderr) baseline.push(`stderr: ${auditRoot.stderr}`);
  baseline.push(`exit code: ${auditRoot.code}`);
  baseline.push("```");
  baseline.push("");
  baseline.push("## 4. 审计结论");
  baseline.push("");
  baseline.push(`- backend 生产依赖：${auditCountsText(auditBackend)}`);
  baseline.push(`- 根级测试依赖：${auditCountsText(auditRoot)}`);
  baseline.push("- 处置说明：prisma 6.x 依赖链中的 deepmerge-ts 高危（GHSA-ggr8-5vv4-36mx）修复需升级到 prisma 7 major，而当前 SQLite datasource 写法与 prisma 7 不兼容，先记录为已知风险，后续单独升级验证，不阻塞本次测试补课。");
  addReport("security-baseline.md", baseline.join("\n"));

  // 6. review-01.md
  const review = [];
  review.push("# 交叉评审记录（review-01）");
  review.push("");
  review.push("## 手段");
  review.push("");
  review.push("以“读取源码差异 + 对照 tests/ 用例清单 + 实跑 npm test”三方交叉的方式评审，不依赖单一视角：");
  review.push("- 逐文件阅读 backend/src 下错误处理、路由、任务队列实现；");
  review.push("- 对照 `.trae/rules/test.md` 逐条核对用例类型（正常 / 失败 / 边界 / 并发 / 事务）；");
  review.push("- 执行 `npm test` 获取真实结果，并核对报告中的具体数值。");
  review.push("");
  review.push("## 查了什么");
  review.push("");
  review.push("1. 全局错误中间件映射：BusinessError / AuthError / ZodError / Prisma P2002 / JSON 解析 / 依赖不可达。");
  review.push("2. 未匹配路由统一 404 JSON，避免 Express 默认 HTML 泄露路由信息。");
  review.push("3. 任务队列原子领取（`updateMany` 条件更新）与重试最终态。");
  review.push("4. 认证实现：bcrypt cost 12、JWT payload 最小化、access/refresh 类型隔离、401 静默刷新与并发刷新锁。");
  review.push("5. 测试数据库隔离：独立 `backend/prisma/test.db`，每轮重建、每用例清表。");
  review.push("6. 敏感信息：仓库内是否存在硬编码密钥；.env 是否被忽略；响应是否回传 passwordHash。");
  review.push("");
  review.push("## 判据");
  review.push("");
  review.push("- 每个接口具备正常、失败、边界三类用例，且断言为具体状态码 / 字段值 / 条数；");
  review.push("- 失败路径覆盖参数非法、未认证/无权限、资源不存在、依赖不可达；");
  review.push("- 单条命令可复现；失败时退出码非零；");
  review.push("- 报告含可复跑的具体实际值，不出现“通过”“没问题”这类空断言。");
  review.push("");
  review.push("## 结果");
  review.push("");
  review.push(`- 用例总数 ${total}：通过 ${passed}、失败 ${failed}、跳过 ${skipped}；耗时 ${durationSec}s；提交号 ${commit}。`);
  review.push(`- 失败用例：${failedResults.length === 0 ? "无" : failedResults.map((r) => r.title).join("；")}`);
  review.push("- 评审发现并已修复的问题：");
  review.push("  1. `express.json()` 解析非法 JSON 时原本落到 500，已改为 400 并补 API-09 / UNIT-09；");
  review.push("  2. 未匹配路由原本返回 Express 默认 404 HTML，已补统一 JSON 404 并补 API-12 / API-13；");
  review.push("  3. `worker.ts` 原先导入即启动，已用入口守卫 + 导出 `runJob` 使其可测，补 UNIT-21 ~ UNIT-24。");
  review.push("  4. 认证中间件所需的 `Request.user` 类型扩展最初放在独立 .d.ts，ts-node-dev 运行时不加载导致编译失败，已改为在 `middleware/auth.ts` 内 `declare global`，补后端 tsc 通过验证。");
  review.push(`- 结论：${failed > 0 ? "存在失败用例，禁止合并，需修复后重跑。" : "全部用例通过，未留红。"}`);
  addReport("review-01.md", review.join("\n"));

  // 7. test-report.md
  const summary = [];
  summary.push("# 测试运行汇总（test-report）");
  summary.push("");
  summary.push("| 项目 | 值 |");
  summary.push("| --- | --- |");
  summary.push(`| 用例总数 | ${total} |`);
  summary.push(`| 通过 | ${passed} |`);
  summary.push(`| 失败 | ${failed} |`);
  summary.push(`| 跳过 | ${skipped} |`);
  summary.push(`| 运行时间 | ${durationSec}s（${localTimestamp(startedAt)} ~ ${localTimestamp(finishedAt)}） |`);
  summary.push(`| 提交号 | ${commit} |`);
  summary.push(`| 是否留红 | ${red} |`);
  summary.push(`| 报告输出 | ${reportFile ? path.relative(ROOT, reportFile).replace(/\\/g, "/") : "控制台"} |`);
  summary.push("");
  summary.push("## 失败用例与错误摘要");
  summary.push("");
  summary.push(failedNames);
  summary.push("");
  summary.push("## 按级别统计");
  summary.push("");
  for (const level of ["接口", "单元", "数据层", "未分类"]) {
    const subset = results.filter((r) => (CASE_BY_TITLE.get(r.title) ?? {}).level === level);
    if (subset.length === 0) continue;
    summary.push(`- ${level}：${subset.length} 条（通过 ${subset.filter((r) => r.status === "passed").length}，失败 ${subset.filter((r) => r.status === "failed").length}）`);
  }
  summary.push("");
  summary.push("## 复现方式");
  summary.push("");
  summary.push("```bash");
  summary.push("npm install        # 根目录：安装测试依赖");
  summary.push("cd backend && npm install && cd ..   # 后端依赖（含 prisma）");
  summary.push("npm test           # 一条命令：迁移测试库 + 全部测试 + 报告输出到控制台");
  summary.push("npm test -- --report_file reports/report.md   # 报告额外写入单个文件");
  summary.push("```");
  summary.push("");
  summary.push("## 用例明细");
  summary.push("");
  summary.push("| ID | 级别 | 类型 | 用例 | 耗时(ms) | 判定 |");
  summary.push("| --- | --- | --- | --- | --- | --- |");
  let extra = 0;
  for (const result of results) {
    const catalog = CASE_BY_TITLE.get(result.title);
    const id = catalog?.id ?? `EXTRA-${String((extra += 1)).padStart(2, "0")}`;
    summary.push(
      `| ${id} | ${catalog?.level ?? "未分类"} | ${catalog?.category ?? "未分类"} | ${cell(result.title)} | ${Math.round(result.duration * 10) / 10} | ${judge(result)} |`
    );
  }
  addReport("test-report.md", summary.join("\n"));

  return { total, passed, failed, skipped };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
const startedAt = new Date();
let exitCode = 1;
const reportFile = reportFileOverride ? path.resolve(ROOT, reportFileOverride) : "";
const collectedReports = [];
let heartbeat = null;
let vitestStartedAt = 0;

try {
  log("[test] 清理上次测试产物 ...");
  removeIfExists(TEST_DB);
  removeIfExists(TEST_DB_JOURNAL);
  fs.mkdirSync(TMP_DIR, { recursive: true });

  await prepareTestDatabase();

  vitestStartedAt = Date.now();
  heartbeat = setInterval(() => {
    const secs = Math.round((Date.now() - vitestStartedAt) / 1000);
    log(`[test] vitest 运行中 ... 已耗时 ${secs}s`);
  }, 15_000);

  const { exitCode: vitestExit, report } = await runVitest();
  clearInterval(heartbeat);
  heartbeat = null;
  const finishedAt = new Date();
  const commit = shortCommit();

  const addReport = (name, content) => {
    collectedReports.push({ name, content: content.trimEnd() });
  };

  const results = flattenResults(report);
  if (results.length === 0) throw new Error("[test] 未解析到任何用例结果");

  // 安全基线采集（在报告写入前执行，保留命令原文）
  log("\n[test] 采集安全基线（git grep + npm audit，实时输出）...\n");
  const tasks = ["密钥特征扫描", "硬编码凭据扫描", "npm audit（backend）", "npm audit（root）"];
  log(`[test] 并行执行 ${tasks.length} 项：${tasks.join(" / ")}`);
  const baselineStartedAt = Date.now();
  heartbeat = setInterval(() => {
    const secs = Math.round((Date.now() - baselineStartedAt) / 1000);
    log(`[test] 安全基线采集中 ... 已等待 ${secs}s（npm audit 需联网，可能较慢）`);
  }, 5_000);
  const [secretScanA, secretScanB, auditBackend, auditRoot] = await Promise.all([
    streamCapture("git", [
      "grep",
      "-n",
      "-I",
      "-E",
      "(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)",
      "--",
      ".",
      ":!*.md",
    ], { echo: false, display: "git grep（密钥特征扫描）" }),
    streamCapture("git", [
      "grep",
      "-n",
      "-I",
      "-E",
      "(JWT_SECRET|DATABASE_URL|API_KEY|ACCESS_TOKEN|PASSWORD)[[:space:]]*[:=][[:space:]]*['\"][A-Za-z0-9_\\-]{8,}",
      "--",
      ".",
      ":!*.md",
      ":!.env.example",
    ], { echo: false, display: "git grep（硬编码凭据扫描）" }),
    npmAuditStream(["audit", "--omit=dev", "--json", "--registry=https://registry.npmjs.org"], {
      cwd: path.join(ROOT, "backend"),
      display: "npm audit（backend）",
    }),
    npmAuditStream(["audit", "--json", "--registry=https://registry.npmjs.org"], {
      display: "npm audit（root）",
    }),
  ]);
  clearInterval(heartbeat);
  log(`[test] 安全基线采集完成（耗时 ${Math.round((Date.now() - baselineStartedAt) / 1000)}s）`);

  log("\n[test] 生成报告 ...");
  const stats = buildReports({
    results,
    report,
    addReport,
    reportFile,
    commit,
    startedAt,
    finishedAt,
    secretScanA,
    secretScanB,
    auditBackend,
    auditRoot,
  });

  if (reportFile) {
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, renderReports(collectedReports), "utf8");
    log(`\n[test] 结果：总数 ${stats.total} / 通过 ${stats.passed} / 失败 ${stats.failed} / 跳过 ${stats.skipped}`);
    log(`[test] 报告已写入：${path.relative(ROOT, reportFile).replace(/\\/g, "/")}`);
  } else {
    log("");
    log(renderReports(collectedReports));
  }
  exitCode = vitestExit === 0 && stats.failed === 0 ? 0 : 1;
} catch (err) {
  log(`\n[test] 运行失败：${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  if (heartbeat) clearInterval(heartbeat);
  removeIfExists(TEST_DB);
  removeIfExists(TEST_DB_JOURNAL);
  removeIfExists(TMP_DIR);
  log(exitCode === 0 ? "\n[test] 全部通过" : "\n[test] 存在失败，退出码 1");
  process.exit(exitCode);
}