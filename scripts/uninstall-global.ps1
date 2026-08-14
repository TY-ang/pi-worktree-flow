$ErrorActionPreference = "Stop"

$packageRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Write-Host "Removing global worktree-flow package: $packageRoot"

& pi remove $packageRoot
if ($LASTEXITCODE -ne 0) {
    throw "pi remove failed with exit code $LASTEXITCODE"
}

Write-Host "worktree-flow removed. Restart Pi or run /reload."
Write-Host "Project and global worktree-flow JSON configuration files were preserved."
