# Rebuild download packages (components + local helper) under apps/web/public/downloads and refresh SHA256SUMS
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$downloads = Join-Path $repo 'apps\web\public\downloads'
$buildExt = Join-Path $repo 'extension\build\chrome-mv3-prod'
$agentSrc = Join-Path $repo 'apps\agent\src'
$agentPkg = Join-Path $repo 'apps\agent\package.json'
$agentZip = Join-Path $downloads 'streamx-local.zip'
$extZip = Join-Path $downloads 'streamx-components.zip'

$stage = Join-Path $env:TEMP ('streamx-pack-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stage | Out-Null

try {
  # 1) Components package: build output at zip root
  Compress-Archive -Path (Join-Path $buildExt '*') -DestinationPath $extZip -Force

  # 2) Local helper package: README/start.bat at root, program under apps\agent
  $stageAgent = Join-Path $stage 'apps\agent'
  New-Item -ItemType Directory -Force -Path (Join-Path $stageAgent 'src') | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $stageAgent 'resources') | Out-Null
  Copy-Item (Join-Path $repo 'apps\agent\README.txt') (Join-Path $stage 'README.txt') -Force
  Copy-Item (Join-Path $repo 'start.bat') (Join-Path $stage 'start.bat') -Force
  Copy-Item (Join-Path $agentSrc '*') (Join-Path $stageAgent 'src') -Recurse -Force
  Copy-Item $agentPkg (Join-Path $stageAgent 'package.json') -Force
  Copy-Item $buildExt (Join-Path $stageAgent 'resources\extension') -Recurse -Force

  Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $agentZip -Force
} finally {
  if (Test-Path -LiteralPath $stage) {
    $fullStage = [System.IO.Path]::GetFullPath($stage)
    $tempRoot = [System.IO.Path]::GetFullPath($env:TEMP)
    if ($fullStage.StartsWith($tempRoot) -and $fullStage -ne $tempRoot) {
      Remove-Item -LiteralPath $fullStage -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

$h1 = (Get-FileHash $agentZip -Algorithm SHA256).Hash.ToLower()
$h2 = (Get-FileHash $extZip -Algorithm SHA256).Hash.ToLower()
Set-Content -Path (Join-Path $downloads 'SHA256SUMS.txt') -Value ("$h1  streamx-local.zip`n$h2  streamx-components.zip") -NoNewline
Write-Host 'Downloads rebuilt:'
Write-Host ("  streamx-local.zip      {0}" -f $h1)
Write-Host ("  streamx-components.zip {0}" -f $h2)
