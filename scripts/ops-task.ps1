param(
  [Parameter(Position = 0)][string]$TaskMode = 'morning'
)
# Run StreamX daily ops and append logs to %LOCALAPPDATA%\StreamX\ops\logs
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $env:LOCALAPPDATA 'StreamX\ops\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir ('ops-' + $TaskMode + '-' + (Get-Date -Format 'yyyyMMdd') + '.log')
$script = Join-Path $repo 'scripts\ops-daily.mjs'
$out = & node $script ('--' + $TaskMode) 2>&1 | Out-String
if ($out) { [System.IO.File]::AppendAllText($logFile, $out, [System.Text.Encoding]::UTF8) }
exit $LASTEXITCODE
