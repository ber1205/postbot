# StreamX Agent watchdog: runs every 5 minutes, restarts Agent task if health check fails
$ErrorActionPreference = 'Continue'

$logDir = Join-Path $env:LOCALAPPDATA 'StreamX\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir 'agent-watchdog.log'

try {
  $health = Invoke-WebRequest -Uri 'http://127.0.0.1:17892/local/health' -TimeoutSec 4 -UseBasicParsing
  if ($health.StatusCode -eq 200) { exit 0 }
} catch {
  Add-Content -Path $logFile -Value ("[{0}] health check failed: {1}" -f (Get-Date -Format o), $_.Exception.Message)
}

try {
  $task = Get-ScheduledTask -TaskName 'StreamX Agent' -ErrorAction Stop
  if ($task.State -ne 'Running') {
    Start-ScheduledTask -TaskName 'StreamX Agent'
    Add-Content -Path $logFile -Value ("[{0}] restarted scheduled task StreamX Agent" -f (Get-Date -Format o))
  }
} catch {
  Add-Content -Path $logFile -Value ("[{0}] failed to start task: {1}" -f (Get-Date -Format o), $_.Exception.Message)
}
