#Requires -Version 5.1
# k6 压测入口（Windows PowerShell）
# 用法：
#   .\bench.ps1                 # 默认跑混合场景，压 http://localhost:3000
#   .\bench.ps1 login           # 只压登录（bcrypt CPU 上限）
#   .\bench.ps1 reads           # 只压读路径
#   .\bench.ps1 writes          # 只压写路径
#   .\bench.ps1 ai              # 压 AI 链路（自动拉起 mock LLM）
#   $env:BACKEND_URL="http://host:3000"; .\bench.ps1 mixed
#   $env:START_BACKEND=1; .\bench.ps1 mixed   # 用隔离库(.bench.db)临时起后端，跑完自动清理

param(
  [Parameter(Position = 0)]
  [string]$Scenario = "mixed"
)

$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
Set-Location $RootDir

$BackendUrl = if ($env:BACKEND_URL) { $env:BACKEND_URL } else { "http://localhost:3000" }
$BackendPort = if ($env:BACKEND_PORT) { $env:BACKEND_PORT } else {
  $m = [regex]::Match($BackendUrl, ":(\d+)")
  if ($m.Success) { $m.Groups[1].Value } else { "3000" }
}
$StartBackend = if ($env:START_BACKEND) { $env:START_BACKEND } else { "0" }
$MockLlmPort = if ($env:MOCK_LLM_PORT) { $env:MOCK_LLM_PORT } else { "4010" }
$BenchDbUrl = if ($env:BENCH_DB_URL) { $env:BENCH_DB_URL } else { "file:../.bench.db" }

$Rate = if ($env:RATE) { $env:RATE } else { "50" }
$Duration = if ($env:DURATION) { $env:DURATION } else { "1m" }
$Ramp = if ($env:RAMP) { $env:RAMP } else { "30s" }
$MaxVus = if ($env:MAX_VUS) { $env:MAX_VUS } else { "200" }
$P95Ms = if ($env:P95_MS) { $env:P95_MS } else { "" }
$MaxFailRate = if ($env:MAX_FAIL_RATE) { $env:MAX_FAIL_RATE } else { "0.01" }

$ScenarioFile = Join-Path $RootDir "benchs\scenarios\$Scenario.js"

if (-not (Test-Path $ScenarioFile)) {
  Write-Host "未知场景：$Scenario"
  Write-Host "可用场景：login | reads | writes | ai | mixed"
  exit 1
}

$K6Exe = if (Get-Command k6 -ErrorAction SilentlyContinue) { "k6" } elseif (Test-Path "C:\Program Files\k6\k6.exe") { "C:\Program Files\k6\k6.exe" } else { $null }

if (-not $K6Exe) {
  Write-Host "未找到 k6，请先安装：https://grafana.com/docs/k6/latest/set-up/install-k6/"
  Write-Host "或把 k6.exe 放到 C:\Program Files\k6\ 下 / 加入 PATH"
  exit 1
}

$MockLlmProcess = $null
$BackendProcess = $null
$BackendPidFile = Join-Path $RootDir "benchs\.bench-backend.pid"

try {
  if ($Scenario -eq "ai") {
    Write-Host "启动 mock LLM：127.0.0.1:$MockLlmPort"
    $env:MOCK_LLM_PORT = $MockLlmPort
    $MockLlmProcess = Start-Process -FilePath "node" -ArgumentList "benchs/mock-llm.mjs" `
      -WorkingDirectory $RootDir -PassThru -NoNewWindow
    Start-Sleep -Seconds 1
  }

  if ($StartBackend -eq "1") {
    Write-Host "重建隔离压测库 $BenchDbUrl"
    Push-Location (Join-Path $RootDir "backend")
    try {
      $benchDbPath = Join-Path $RootDir ".bench.db"
      if (Test-Path $benchDbPath) { Remove-Item $benchDbPath -Force -ErrorAction SilentlyContinue }
      $env:DATABASE_URL = $BenchDbUrl
      $prevEap = $ErrorActionPreference
      $ErrorActionPreference = "Continue"
      node node_modules/prisma/build/index.js migrate deploy
      $migrateExit = $LASTEXITCODE
      $ErrorActionPreference = $prevEap
      if ($migrateExit -ne 0) { throw "prisma migrate deploy 失败" }
    }
    finally {
      Pop-Location
    }

    Write-Host "启动后端：端口 $BackendPort，数据库 $BenchDbUrl"
    $backendLog = Join-Path $RootDir "benchs\.bench-backend.log"
    $env:NODE_ENV = "bench"
    $env:BACKEND_PORT = $BackendPort
    $env:DATABASE_URL = $BenchDbUrl
    if (-not $env:JWT_SECRET) { $env:JWT_SECRET = "bench-secret-change-me" }
    if (-not $env:LLM_BASE_URL) { $env:LLM_BASE_URL = "http://127.0.0.1:$MockLlmPort/v1" }
    if (-not $env:LLM_MODEL) { $env:LLM_MODEL = "mock-llm" }
    if (-not $env:LLM_API_KEY) { $env:LLM_API_KEY = "mock-key" }

    $backendScript = Join-Path $RootDir "backend\src\index.ts"
    $BackendProcess = Start-Process -FilePath "node" `
      -ArgumentList "-r", "ts-node/register", $backendScript `
      -WorkingDirectory (Join-Path $RootDir "backend") -PassThru -NoNewWindow `
      -RedirectStandardOutput $backendLog -RedirectStandardError "$backendLog.err"
    Set-Content -Path $BackendPidFile -Value $BackendProcess.Id

    Write-Host "等待后端就绪：$BackendUrl/health"
    $ready = $false
    for ($i = 0; $i -lt 60; $i++) {
      try {
        Invoke-WebRequest -Uri "$BackendUrl/health" -UseBasicParsing -TimeoutSec 2 | Out-Null
        $ready = $true
        break
      }
      catch {
        Start-Sleep -Seconds 1
      }
    }
    if (-not $ready) {
      throw "后端未就绪，日志见 benchs\.bench-backend.log"
    }
  }

  Write-Host "开始压测：场景=$Scenario 目标=$BackendUrl 速率=$Rate/s 持续=$Duration"

  $reportPath = Join-Path $RootDir "benchs\report-$Scenario.txt"
  $k6Args = @(
    "run",
    "-e", "BACKEND_URL=$BackendUrl",
    "-e", "RATE=$Rate",
    "-e", "DURATION=$Duration",
    "-e", "RAMP=$Ramp",
    "-e", "MAX_VUS=$MaxVus",
    "-e", "MAX_FAIL_RATE=$MaxFailRate"
  )
  if ($P95Ms) { $k6Args += @("-e", "P95_MS=$P95Ms") }
  $k6Args += $ScenarioFile

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & $K6Exe @k6Args 2>&1 | Tee-Object -FilePath $reportPath
  $K6Exit = $LASTEXITCODE
  $ErrorActionPreference = $prevEap

  Write-Host "报告已保存：benchs\report-$Scenario.txt"
  exit $K6Exit
}
finally {
  if ($BackendProcess -and -not $BackendProcess.HasExited) {
    Stop-Process -Id $BackendProcess.Id -Force -ErrorAction SilentlyContinue
  }
  if ($MockLlmProcess -and -not $MockLlmProcess.HasExited) {
    Stop-Process -Id $MockLlmProcess.Id -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $BackendPidFile) { Remove-Item $BackendPidFile -Force -ErrorAction SilentlyContinue }
}