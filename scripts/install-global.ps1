$ErrorActionPreference = "Stop"

$packageRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Write-Host "Installing worktree-flow globally from: $packageRoot"

& pi install $packageRoot
if ($LASTEXITCODE -ne 0) {
    throw "pi install failed with exit code $LASTEXITCODE"
}

Write-Host "worktree-flow installed. Restart Pi or run /reload."
