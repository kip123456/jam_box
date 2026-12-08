# 合奏盒子 🎵

> 让音乐人实时在线合奏、协同编曲的 AI 增强平台

## 前置依赖

- Node.js ≥ 20 · npm ≥ 10
- Docker & Docker Compose

## 配置环境变量

后端与前端各自只读取自己子目录下的 `.env`，仓库根目录不再使用 `.env`。

```bash
cp backend/.env.example backend/.env    # 填入数据库、JWT、LLM API Key 等（后端私有变量）
cp frontend/.env.example frontend/.env  # 按需修改后端 API 基础地址
```

## 方式一：Docker 一键启动

```bash
docker compose up --build
```

访问 http://localhost:5173

### Docker 模式的环境变量传递

容器镜像**不包含** `backend/.env`、`frontend/.env`（两者均在 `.dockerignore` 中排除），因此 Docker 模式下所有变量必须通过 `docker-compose.yml` 传入，而不是改子目录的 `.env`。

传递位置有两种，按需选一种：

**方式 A：仓库根目录 `.env`（推荐，最省事）**

在仓库根目录新建 `.env`（此文件只给 `docker compose` 做变量插值用，不进镜像、不被后端读取），填入要覆盖的变量：

```bash
# 仓库根 .env（仅 docker compose 插值使用）
JWT_SECRET=<强随机密钥，生产必须替换>
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini
LLM_API_KEY=<你的 API Key>
```

然后直接 `docker compose up --build`。

**方式 B：Shell 环境变量 / 启动参数**

```bash
JWT_SECRET=xxx LLM_API_KEY=xxx docker compose up --build
```

两者都设置时，Shell 环境变量优先于仓库根 `.env`。

> 注意：仓库根 `.env` 在后端本地开发（`./start.sh`）时**不会被读取**——后端只读 `backend/.env`。根 `.env` 仅用于 Docker 的 Compose 插值，这是两套彼此独立的机制。

### Docker 模式下可传的变量

| 变量 | 是否必填 | compose 默认值 | 说明 |
|---|---|---|---|
| `JWT_SECRET` | 生产必填 | `dev-secret-change-me` | JWT 签名密钥，未传会静默使用开发占位值 |
| `LLM_BASE_URL` | AI 功能必填 | 空 | OpenAI 兼容接口地址；留空则 AI 能力降级不可用 |
| `LLM_MODEL` | AI 功能必填 | 空 | 模型名称，如 `gpt-4o-mini` |
| `LLM_API_KEY` | AI 功能必填 | 空 | LLM API Key，仅经环境变量传入，禁止提交到仓库 |

以下变量**无需传入**，已在 `docker-compose.yml` 中固定：

- `BACKEND_PORT=3000`、`DATABASE_URL=file:/app/prisma/dev.db`（SQLite 固定落在 `jam_box_data` 命名卷）
- 前端 API 地址在 `frontend/Dockerfile` 构建期通过 `ARG VITE_API_BASE_URL=/api/v1` 固定；容器内由 nginx 同域反代 `backend:3000`，无需配置跨域地址
- `FRONTEND_PORT` 在此模式下不生效（nginx 固定监听 80，对外映射 5173）

## 方式二：本地开发

```bash
./setup.sh    # 安装各服务依赖
./start.sh    # 启动各服务 dev server
```

访问 http://localhost:5173

### 运行测试

测试全部在进程内执行，**无需提前启动前端或后端**（后端用 supertest 直接驱动 app，WebSocket 用随机端口）。

```bash
./test.sh                                   # Linux / macOS / Git Bash
./test.sh --report_file reports/latest.md   # 报告额外写入单个文件
```

```powershell
.\test.ps1                                  # Windows PowerShell
.\test.ps1 --report_file reports/latest.md
```

脚本会先检查并补齐前置条件（Node 版本、三处依赖、子目录 `.env`、Prisma client），再调用 `node tests/run-tests.mjs`，**可重复运行**。依赖齐全时会自动跳过安装。

### 运行性能测试（k6 压测）

压测脚本在仓库根目录，需先安装 [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/)（或把 `k6.exe` 放到 `C:\Program Files\k6\` / 加入 PATH）。脚本会按场景自动拉起后端与 mock LLM，**AI 场景全程不消耗真实 API Key**。

```powershell
.\bench.ps1 <scenario>    # Windows PowerShell
./bench.sh <scenario>     # Linux / macOS / Git Bash
```

场景可选 `login | reads | writes | ai | mixed`（默认 `mixed`）。以下复现参数与 [reports/bench-01.md](reports/bench-01.md) 一致：

```powershell
# AI 场景（Mock LLM 固定延迟 13s）
$env:START_BACKEND="1"; $env:BACKEND_URL="http://localhost:3905"; `
$env:MOCK_LLM_LATENCY_MS="13000"; $env:RATE="3"; $env:DURATION="10s"; `
$env:RAMP="5s"; $env:ACCOUNT_COUNT="6"; $env:P95_MS="14000"; `
.\bench.ps1 ai

# mixed 场景（同样 13s 慢 LLM）
$env:START_BACKEND="1"; $env:BACKEND_URL="http://localhost:3906"; `
$env:MOCK_LLM_LATENCY_MS="13000"; $env:RATE="3"; $env:DURATION="10s"; `
$env:RAMP="5s"; $env:P95_MS="14000"; `
.\bench.ps1 mixed
```

关键参数说明（`START_BACKEND=1` 表示用隔离库 `.bench.db` 临时起后端、跑完自动清理）：

| 变量 | bench-01 取值 | 说明 |
|---|---|---|
| `BACKEND_URL` | `http://localhost:3905` / `3906` | 目标后端地址 |
| `START_BACKEND` | `1` | 自动起隔离后端并清理 |
| `MOCK_LLM_LATENCY_MS` | `13000` | Mock LLM 固定响应延迟 |
| `RATE` | `3` | 每秒到达请求数（稳态速率） |
| `DURATION` | `10s` | 稳态持续时长 |
| `RAMP` | `5s` | 爬坡 / 降坡时长 |
| `MAX_VUS` | `200` | 最大 VU（preAllocatedVUs 上限 50） |
| `ACCOUNT_COUNT` | `6` / `10` | setup 阶段预置账号数 |
| `P95_MS` | `14000` | p95 阈值（AI 场景放宽以匹配 13s 慢 LLM） |
| `MAX_FAIL_RATE` | `0.01` | 失败率阈值 |

原始压测输出保存在 `benchs/` 下（如 `benchs/report-ai.txt`、`benchs/report-mixed.txt`），完整结果分析见 `reports/bench.md`。