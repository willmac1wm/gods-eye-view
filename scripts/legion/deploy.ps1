<#
  Deploy Cape May Dispatch on Legion: update the prod checkout to origin/main,
  reinstall dependencies, rebuild dist/, restart the GodsEyeView service
  (node server/prod.mjs) AND the CapeSidecar service (the Python API the
  property/news endpoints actually run on), and verify both answer.

  The sidecar restart is not optional garnish: on 2026-12-16 a deploy
  updated the checkout and restarted only GodsEyeView, reported "live
  from <new commit>", and the property API kept serving the OLD sidecar
  code from memory until the sidecar was restarted by hand. A deploy
  that leaves a service running stale code while reporting success is
  a silent failure -- this script now restarts the sidecar and checks
  its /health (which reports the property store it sees) before it
  prints OK.

  Run from an elevated PowerShell on Legion (stopping a service needs admin):
    powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\willm\gods-eye-view-prod\scripts\legion\deploy.ps1

  Roll back to the commit that was live before (printed at the start):
    ... deploy.ps1 -Ref <commit>

  Never run this without William's go-ahead (AGENTS.md).
#>
param(
  [string]$Ref = 'origin/main',
  [string]$Dir = 'C:\Users\willm\gods-eye-view-prod',
  [string]$Service = 'GodsEyeView',
  [int]$Port = 4173,
  [string]$SidecarService = 'CapeSidecar',
  [int]$SidecarPort = 8120
)
$ErrorActionPreference = 'Stop'
Set-Location $Dir

$before = (git rev-parse HEAD).Trim()
Write-Host "Live before deploy: $before  (roll back with -Ref $before)"

git fetch origin --prune
if ($LASTEXITCODE -ne 0) { throw 'git fetch failed' }
$target = (git rev-parse $Ref).Trim()
Write-Host "Deploying: $target"

# The property store is built on Legion and is no longer tracked (its folder
# is gitignored): a locally rebuilt copy is data, not a code edit. If it is
# the ONLY dirty path, set it aside before checkout and restore it after,
# verifying size/hash. Any other local edit still refuses the deploy.
$storeRel = 'sidecar/data/property_store.sqlite'
$storeBak = "$storeRel.predeploy.bak"
$storeHash = $null
$dirty = @(git status --porcelain --untracked-files=no)
$otherDirty = @($dirty | Where-Object { (($_ -replace '^.{3}', '') -replace '"', '') -ne $storeRel })
if ($otherDirty.Count -gt 0) { throw "Prod checkout has local edits; not touching it:`n$($otherDirty -join "`n")" }
if ($dirty.Count -gt 0) {
  if (-not (Test-Path $storeRel)) { throw "Prod checkout has local edits; not touching it:`n$($dirty -join "`n")" }
  $storeHash = (Get-FileHash $storeRel -Algorithm SHA256).Hash
  Copy-Item $storeRel $storeBak -Force
  git checkout -- $storeRel
  if ($LASTEXITCODE -ne 0) { throw 'Could not set the property store aside; not touching the checkout.' }
  Write-Host "Property store set aside (SHA256 $storeHash); it will be restored after checkout."
}

Write-Host "Stopping $Service..."
Stop-Service $Service
try {
  git checkout --detach $target
  if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
  if ($storeHash) {
    Copy-Item $storeBak $storeRel -Force
    if ((Get-FileHash $storeRel -Algorithm SHA256).Hash -ne $storeHash) { throw 'Property store restore failed its hash check.' }
    Write-Host "Property store restored and verified."
  }
  # npm ci needs the service stopped: Windows locks files the server uses.
  npm ci --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
  # The service runs server/prod.mjs, which serves the built dist/ folder.
  # Without a build, visitors keep getting the previous build.
  npm run build
  if ($LASTEXITCODE -ne 0) { throw 'npm run build failed' }
} catch {
  Write-Warning "Deploy failed: $_  Restoring $before."
  git checkout --detach $before
  if ($storeHash) {
    try {
      Copy-Item $storeBak $storeRel -Force
      if ((Get-FileHash $storeRel -Algorithm SHA256).Hash -ne $storeHash) { Write-Warning 'Property store restore failed its hash check during rollback.' }
    } catch { Write-Warning "Property store restore during rollback failed: $_" }
  }
  npm ci --no-audit --no-fund
  npm run build
  Start-Service $Service
  throw
}
Start-Service $Service
Write-Host "Started $Service. Waiting for it to answer..."

$ok = $false
for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
  Start-Sleep -Seconds 4
  try {
    $page = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 "http://127.0.0.1:$Port/"
    $ok = $page.StatusCode -eq 200 -and $page.Content -match 'Cape May Dispatch'
  } catch {}
}
if (-not $ok) {
  throw "Service did not answer with the Cape May Dispatch page on port $Port. Roll back with -Ref $before"
}
# The page must load this build's scripts, not an older dist/ still in memory.
$scripts = [regex]::Matches($page.Content, 'src="/assets/([^"?]+\.js)"') | ForEach-Object { $_.Groups[1].Value }
$missing = @($scripts | Where-Object { -not (Test-Path (Join-Path $Dir "dist\assets\$_")) })
if ($scripts.Count -eq 0 -or $missing.Count -gt 0) {
  throw "The page is not serving this build (scripts: $($scripts -join ', ')). Roll back with -Ref $before"
}

# Restart the sidecar so it loads the deployed code and the current
# property store, then prove it answers. The app above stays live either
# way; a sidecar that does not come back fails this deploy LOUDLY rather
# than leaving stale API behavior behind a green "OK".
Write-Host "Restarting $SidecarService..."
Restart-Service $SidecarService
$sidecarOk = $false
$sidecarHealth = $null
for ($i = 0; $i -lt 15 -and -not $sidecarOk; $i++) {
  Start-Sleep -Seconds 4
  try {
    $sidecarHealth = Invoke-RestMethod -TimeoutSec 10 "http://127.0.0.1:$SidecarPort/health"
    $sidecarOk = $null -ne $sidecarHealth
  } catch {}
}
if (-not $sidecarOk) {
  throw "The app is live from $target, but $SidecarService did not answer /health on port $SidecarPort after restart -- the API may be serving stale code. Check the sidecar before trusting this deploy."
}
Write-Host "Sidecar health: $($sidecarHealth | ConvertTo-Json -Compress)"
Write-Host "OK: Cape May Dispatch is live from $target (was $before)."
