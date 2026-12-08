# 一条命令完成测试前准备并跑全部测试，可重复运行（Windows / PowerShell 版本）。
# 用法：
#   .\test.ps1
#   .\test.ps1 --report_file reports/latest.md
# 不需要提前启动前端或后端：所有测试均为进程内执行。

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

Write-Host "==> Checking Node.js..."
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Error "Node.js not found. Please install Node.js 18+ first."
  exit 1
}
Write-Host "    node $(node -v)"

function Install-IfMissing {
  param([string]$Dir, [string]$Marker, [string]$Label)

  $markerPath = Join-Path $Dir $Marker
  if (-not (Test-Path $markerPath)) {
    Write-Host "==> Installing $Label dependencies (missing $markerPath)..."
    Push-Location $Dir
    try {
      & npm install
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
      Pop-Location
    }
  } else {
    Write-Host "==> $Label dependencies present, skip install."
  }
}

Install-IfMissing -Dir "." -Marker "node_modules" -Label "root"
Install-IfMissing -Dir "backend" -Marker "node_modules" -Label "backend"
Install-IfMissing -Dir "frontend" -Marker "node_modules" -Label "frontend"

Write-Host "==> Ensuring env files (each service reads only its own .env)..."
foreach ($svc in @("backend", "frontend")) {
  $envFile = Join-Path $svc ".env"
  $exampleFile = Join-Path $svc ".env.example"
  if (-not (Test-Path $envFile) -and (Test-Path $exampleFile)) {
    Copy-Item $exampleFile $envFile
  }
}

Write-Host "==> Ensuring Prisma client is generated..."
Push-Location "backend"
try {
  & npx prisma generate | Out-Null
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Pop-Location
}

Write-Host "==> Running tests..."
& node tests/run-tests.mjs @args
$code = $LASTEXITCODE
if ($code -ne 0) { exit $code }

Write-Host "==> Done!"