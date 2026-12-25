# Register StreamX Agent scheduled task + watchdog via wscript (fully hidden, no console window)
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$agentVbs = Join-Path $repo 'scripts\agent-task.vbs'
$watchVbs = Join-Path $repo 'scripts\agent-watchdog.vbs'
$user = "$env:USERDOMAIN\$env:USERNAME"
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'

$agentAction = New-ScheduledTaskAction -Execute $wscript -Argument "//B //Nologo `"$agentVbs`"" -WorkingDirectory $repo
$agentTrigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$agentSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -MultipleInstances IgnoreNew `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -Hidden

Register-ScheduledTask -TaskName 'StreamX Agent' `
  -Action $agentAction -Trigger $agentTrigger -Settings $agentSettings `
  -User $user -RunLevel Limited -Force `
  -Description 'StreamX local Agent: persistent, auto restart, single instance, hidden' | Out-Null

$watchAction = New-ScheduledTaskAction -Execute $wscript -Argument "//B //Nologo `"$watchVbs`"" -WorkingDirectory $repo
$watchTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$watchSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -Hidden

Register-ScheduledTask -TaskName 'StreamX Agent Watchdog' `
  -Action $watchAction -Trigger $watchTrigger -Settings $watchSettings `
  -User $user -RunLevel Limited -Force `
  -Description 'StreamX Agent watchdog: check /local/health every 5 minutes, restart if down, hidden' | Out-Null

Write-Host 'Registered (hidden, no console window):'
Write-Host '  StreamX Agent          - at logon, auto restart, single instance'
Write-Host '  StreamX Agent Watchdog - health check every 5 minutes'
