#!/usr/bin/env bash
set -e

# 一条命令完成测试前准备并跑全部测试，可重复运行。
# 用法：
#   ./test.sh                                  # 报告输出到控制台
#   ./test.sh --report_file reports/latest.md  # 报告额外写入单个文件
# 不需要提前启动前端或后端：所有测试均为进程内执行。

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

echo "==> Checking Node.js..."
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js not found. Please install Node.js 18+ first." >&2
  exit 1
fi
echo "    node $(node -v)"

# 依赖是否齐全：以 node_modules 下的关键目录存在与否判断，缺了才安装，因此可重复运行。
install_if_missing() {
  local dir="$1"
  local marker="$2"
  local label="$3"
  if [ ! -d "$dir/$marker" ]; then
    echo "==> Installing $label dependencies (missing $dir/$marker)..."
    (cd "$dir" && npm install)
  else
    echo "==> $label dependencies present, skip install."
  fi
}

install_if_missing "." "node_modules" "root"
install_if_missing "backend" "node_modules" "backend"
install_if_missing "frontend" "node_modules" "frontend"

echo "==> Ensuring env files (each service reads only its own .env)..."
if [ ! -f backend/.env ] && [ -f backend/.env.example ]; then
  cp backend/.env.example backend/.env
fi
if [ ! -f frontend/.env ] && [ -f frontend/.env.example ]; then
  cp frontend/.env.example frontend/.env
fi

echo "==> Ensuring Prisma client is generated..."
(cd backend && npx prisma generate >/dev/null)

echo "==> Running tests..."
node tests/run-tests.mjs "$@"

echo "==> Done!"