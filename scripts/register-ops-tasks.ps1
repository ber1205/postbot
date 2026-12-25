# Register StreamX daily ops scheduled tasks:
#   StreamX Ops Morning  07:30  wake PC + agent, generate language plans, materialize tasks
#   StreamX Ops Evening  22:30  daily report (anomaly classification), receipt, optional hibernate
# Configure %LOCALAPPDATA%\StreamX\ops-config.json first (ops-daily.mjs creates a template on first run).
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$opsVbs = Join-Path $repo 'scripts\ops-task.vbs'
$user = "$env:USERDOMAIN\$env:USERNAME"
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'

function Register-OpsTask {
  param([string]$Name, [string]$Mode, [string]$At, [string]$Description)
  $action = New-ScheduledTaskAction -Execute $wscript -Argument "//B //Nologo `"$opsVbs`" $Mode" -WorkingDirectory $repo
  $trigger = New-ScheduledTaskTrigger -Daily -At $At
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -WakeToRun `
    -StartWhenAvailable -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -Hidden
  Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings `
    -User $user -RunLevel Limited -Force -Description $Description | Out-Null
}

Register-OpsTask -Name 'StreamX Ops Morning' -Mode 'morning' -At '07:30' -Description 'StreamX daily morning: wake agent, generate language plans, materialize tasks (hidden)'
Register-OpsTask -Name 'StreamX Ops Evening' -Mode 'evening' -At '22:30' -Description 'StreamX daily evening: anomaly report, receipt, optional hibernate (hidden)'

Write-Host 'Registered daily ops tasks:'
Write-Host '  StreamX Ops Morning  07:30  wake PC/agent -> generate plans -> materialize tasks'
Write-Host '  StreamX Ops Evening  22:30  daily report (anomalies) -> receipt -> optional hibernate'
Write-Host 'Hibernate: set "hibernateAfterReport": true in ops-config.json; logs in %LOCALAPPDATA%\StreamX\ops\logs'
