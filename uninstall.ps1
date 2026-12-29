$ErrorActionPreference = 'Stop'

$targetDir = Join-Path $HOME '.gemini\config\plugins\thought-monitor'
if (Test-Path -LiteralPath $targetDir) {
  Remove-Item -LiteralPath $targetDir -Recurse -Force
  Write-Host "已卸载 thought-monitor ($targetDir)"
} else {
  Write-Host "未找到已安装的 thought-monitor ($targetDir)"
}
Write-Host '本地会话日志与 Antigravity 配置均未受影响。'
