# StreamX Agent scheduled-task entry: keep Agent alive, append stdout/stderr to local log
$ErrorActionPreference = 'Continue'

$repo = Split-Path -Parent $PSScriptRoot
$agentDir = Join-Path $repo 'apps\agent'
if (-not $env:STREAMX_DATA_DIR) { $env:STREAMX_DATA_DIR = Join-Path $env:LOCALAPPDATA 'StreamX' }
$logDir = Join-Path $env:STREAMX_DATA_DIR 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir 'agent-task.log'

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
if (-not (Test-Path $node)) {
  Add-Content -Path $logFile -Value ("[{0}] node not found" -f (Get-Date -Format o))
  exit 1
}

function Test-AgentHealth {
  try {
    $health = Invoke-WebRequest -Uri 'http://127.0.0.1:17892/local/health' -TimeoutSec 3 -UseBasicParsing
    return ($health.StatusCode -eq 200)
  } catch {
    return $false
  }
}

# Double protection: exit if a healthy instance is already running
if (Test-AgentHealth) {
  Add-Content -Path $logFile -Value ("[{0}] Agent already running, skip start" -f (Get-Date -Format o))
  exit 0
}

Set-Location $agentDir
while ($true) {
  & $node 'src\main.js' *>> $logFile
  $code = $LASTEXITCODE
  Add-Content -Path $logFile -Value ("[{0}] Agent exited with code {1}" -f (Get-Date -Format o), $code)
  Start-Sleep -Seconds 5
  if (Test-AgentHealth) {
    Add-Content -Path $logFile -Value ("[{0}] another healthy Agent instance is running, stop wrapper" -f (Get-Date -Format o))
    exit 0
  }
  Add-Content -Path $logFile -Value ("[{0}] restarting Agent..." -f (Get-Date -Format o))
}
