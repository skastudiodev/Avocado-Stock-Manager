# ============================================================================
# run-gateway.ps1 — idempotent launcher used by Task Scheduler (AtLogon) and
# the HKCU Run key to start the Avocado Stock Gateway tray from a clean boot.
#
# Behaviour: probe http://127.0.0.1:3001/health first; if the API is already up
# do nothing (so a second logon never spawns a duplicate). Otherwise spawn
# runtime\node.exe tray\dist\main.js detached.
# ============================================================================
$ErrorActionPreference = 'Continue'

# Resolve the install folder next to this script (run-gateway.ps1 sits beside
# tray/ and runtime/ inside Program Files).
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$ApiDir    = Join-Path $ScriptDir 'api'
$Runtime   = Join-Path $ApiDir '..' 'runtime\node.exe'
$TrayMain  = Join-Path $ScriptDir 'tray\dist\main.js'
$LogFile   = Join-Path $ScriptDir '..' 'logs\gateway.log'
$StateFile = Join-Path $ScriptDir '..' 'gateway.state.json'

function Log-Launcher([string]$message) {
  try { Add-Content -Path (Join-Path (Split-Path $LogFile -Parent) 'launcher.log') -Value "($(Get-Date)) $message" -ErrorAction Stop } catch { }
}

# Idempotency: if the API already answers /health, some other tray instance
# owns it — exit quietly.
try {
  $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://127.0.0.1:3001/health"
  if ($r.StatusCode -eq 200) {
    Log-Launcher "gateway already up on port 3001 (no action)"
    exit 0
  }
} catch { }

if (-not (Test-Path $Runtime)) {
  Log-Launcher "ERROR: $Runtime missing — reinstall Avocado Stock Server"
  exit 1
}
if (-not (Test-Path $TrayMain)) {
  Log-Launcher "ERROR: $TrayMain missing — reinstall Avocado Stock Server"
  exit 1
}

# Spawn detached so the scheduler / parent can exit cleanly.
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName        = 'powershell.exe'
$psi.Arguments       = '-NoProfile -ExecutionPolicy Bypass -Command & { Start-Process "' + $Runtime + '" -ArgumentList "' + $TrayMain + '" -WorkingDirectory "' + $ScriptDir + '" -WindowStyle Hidden }'
$psi.WorkingDirectory = $ScriptDir
$psi.UseShellExecute = $false
$psi.CreateNoWindow  = $true

$p = [System.Diagnostics.Process]::Start($psi)
Log-Launcher "started gateway tray (pid $($p.Id))"
