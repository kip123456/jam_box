#!/usr/bin/env bash
# k6 压测入口（Linux / macOS / Git Bash）
# 用法：
#   ./bench.sh                # 默认跑混合场景，压 http://localhost:3000
#   ./bench.sh login          # 只压登录（bcrypt CPU 上限）
#   ./bench.sh writes         # 只压写路径
#   ./bench.sh ai             # 压 AI 链路（自动拉起 mock LLM）
#   BACKEND_URL=http://host:3000 ./bench.sh mixed
#
# 可选：START_BACKEND=1 ./bench.sh mixed 会用一个隔离数据库(.bench.db)临时起后端，跑完自动清理，不会污染 dev.db。

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

SCENARIO="${1:-mixed}"
BACKEND_URL="${BACKEND_URL:-http://localhost:3000}"
BACKEND_PORT="${BACKEND_PORT:-$(echo "$BACKEND_URL" | sed -E 's#.*:([0-9]+).*#\1#')}"
START_BACKEND="${START_BACKEND:-0}"
MOCK_LLM_PORT="${MOCK_LLM_PORT:-4010}"
BENCH_DB_URL="${BENCH_DB_URL:-file:../.bench.db}"

RATE="${RATE:-50}"
DURATION="${DURATION:-1m}"
RAMP="${RAMP:-30s}"
MAX_VUS="${MAX_VUS:-200}"
P95_MS="${P95_MS:-}"
MAX_FAIL_RATE="${MAX_FAIL_RATE:-0.01}"

SCENARIO_FILE="benchs/scenarios/${SCENARIO}.js"

if [[ ! -f "$SCENARIO_FILE" ]]; then
  echo "未知场景：$SCENARIO"
  echo "可用场景：login | reads | writes | ai | mixed"
  exit 1
fi

if command -v k6 >/dev/null 2>&1; then
  K6_EXE="k6"
elif [[ -x "/c/Program Files/k6/k6.exe" ]]; then
  K6_EXE="/c/Program Files/k6/k6.exe"
else
  echo "未找到 k6，请先安装：https://grafana.com/docs/k6/latest/set-up/install-k6/"
  exit 1
fi

MOCK_LLM_PID=""
BACKEND_PID=""

cleanup() {
  [[ -n "$MOCK_LLM_PID" ]] && kill "$MOCK_LLM_PID" 2>/dev/null || true
  [[ -n "$BACKEND_PID" ]] && kill "$BACKEND_PID" 2>/dev/null || true
}
trap cleanup EXIT

if [[ "$SCENARIO" == "ai" ]]; then
  echo "启动 mock LLM：127.0.0.1:${MOCK_LLM_PORT}"
  MOCK_LLM_PORT="$MOCK_LLM_PORT" node benchs/mock-llm.mjs &
  MOCK_LLM_PID=$!
fi

if [[ "$START_BACKEND" == "1" ]]; then
  echo "重建隔离压测库 ${BENCH_DB_URL}"
  rm -f "$ROOT_DIR/.bench.db" "$ROOT_DIR/backend/.bench.db" 2>/dev/null || true
  ( cd backend && DATABASE_URL="$BENCH_DB_URL" node node_modules/prisma/build/index.js migrate deploy )

  echo "启动后端：端口 ${BACKEND_PORT}，数据库 ${BENCH_DB_URL}"
  (
    cd backend
    NODE_ENV=bench \
    BACKEND_PORT="$BACKEND_PORT" \
    DATABASE_URL="$BENCH_DB_URL" \
    JWT_SECRET="${JWT_SECRET:-bench-secret-change-me}" \
    LLM_BASE_URL="${LLM_BASE_URL:-http://127.0.0.1:${MOCK_LLM_PORT}/v1}" \
    LLM_MODEL="${LLM_MODEL:-mock-llm}" \
    LLM_API_KEY="${LLM_API_KEY:-mock-key}" \
    node -r ts-node/register src/index.ts > "$ROOT_DIR/benchs/.bench-backend.log" 2>&1 &
    echo $! > "$ROOT_DIR/benchs/.bench-backend.pid"
  )
  BACKEND_PID="$(cat benchs/.bench-backend.pid)"

  echo "等待后端就绪：${BACKEND_URL}/health"
  for _ in $(seq 1 60); do
    if curl -fsS "${BACKEND_URL}/health" >/dev/null 2>&1; then break; fi
    sleep 1
  done
  if ! curl -fsS "${BACKEND_URL}/health" >/dev/null 2>&1; then
    echo "后端未就绪，日志见 benchs/.bench-backend.log"
    exit 1
  fi
fi

echo "开始压测：场景=${SCENARIO} 目标=${BACKEND_URL} 速率=${RATE}/s 持续=${DURATION}"

set +e
P95_ARG=()
[[ -n "$P95_MS" ]] && P95_ARG=(-e P95_MS="$P95_MS")
"$K6_EXE" run \
  -e BACKEND_URL="$BACKEND_URL" \
  -e RATE="$RATE" \
  -e DURATION="$DURATION" \
  -e RAMP="$RAMP" \
  -e MAX_VUS="$MAX_VUS" \
  "${P95_ARG[@]}" \
  -e MAX_FAIL_RATE="$MAX_FAIL_RATE" \
  "$SCENARIO_FILE" | tee "benchs/report-${SCENARIO}.txt"
K6_EXIT=${PIPESTATUS[0]}
set -e

echo "报告已保存：benchs/report-${SCENARIO}.txt"
exit "$K6_EXIT"