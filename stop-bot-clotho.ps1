param([switch]$WhatIf)

# 兼容入口：沿用 stop-alice.ps1 的原停止逻辑，不扩大结束进程的范围。
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

& (Join-Path $root "stop-alice.ps1") -WhatIf:$WhatIf
exit $LASTEXITCODE
