$ErrorActionPreference = 'Stop'

$sourceDir = $PSScriptRoot
$pluginsDir = Join-Path $HOME '.gemini\config\plugins'
$targetDir = Join-Path $pluginsDir 'thought-monitor'

New-Item -ItemType Directory -Path $targetDir -Force | Out-Null

$copyItems = @('plugin.json', 'README.md', 'LICENSE', 'assets', 'skills', 'sidecars')
foreach ($item in $copyItems) {
  $src = Join-Path $sourceDir $item
  if (Test-Path -LiteralPath $src) {
    $dst = Join-Path $targetDir $item
    if (Test-Path -LiteralPath $dst) {
      Remove-Item -LiteralPath $dst -Recurse -Force
    }
    Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force
  }
}

$nodePath = $null
$candidates = @()
$cmdNode = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
if ($cmdNode) { $candidates += $cmdNode.Source }
$candidates += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
$candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe')

foreach ($candidate in $candidates) {
  if (-not $candidate -or -not (Test-Path -LiteralPath $candidate)) { continue }
  $major = & $candidate -e "console.log(Number(process.versions.node.split('.')[0]))" 2>$null
  if ($LASTEXITCODE -eq 0 -and ([int]"$major".Trim()) -ge 22) {
    $nodePath = $candidate.Replace('\', '/')
    break
  }
}

$sidecarJsonPath = Join-Path $targetDir 'sidecars\monitor\sidecar.json'
if ($nodePath -and (Test-Path -LiteralPath $sidecarJsonPath)) {
  $cfg = Get-Content -LiteralPath $sidecarJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $cfg.command = $nodePath
  $json = $cfg | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($sidecarJsonPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "已检测到 Node.js (>= 22): $nodePath"
} else {
  Write-Warning '未检测到 Node.js >= 22，sidecar.json 保留为默认 "node"。请确认已安装 Node.js >= 22 并加入 PATH。'
}

Write-Host "已安装 thought-monitor -> $targetDir"
Write-Host '未修改 config.json，也未关闭正在运行的 Antigravity。'
Write-Host '请在完成当前任务后重启一次 Antigravity 以加载 Sidecar 面板。'
