# Pilot watchdog (Windows): keeps the school-help app and its free tunnel
# alive on this machine. Run once and leave the window open:
#     powershell -ExecutionPolicy Bypass -File scripts\run-pilot.ps1
#
# - Restarts the chat app if port 4317 stops answering
# - Runs the free localtunnel with the FIXED name https://mivahelp.loca.lt
# - Auto-restarts the tunnel whenever it dies (this network is flaky)
#
# NOTE: the tunnel must be started as a plain blocking child command.
# Start-Process + hidden window + stream redirects silently kills the
# localtunnel client on this machine (the empty-log "Bad Gateway" failure
# of 2026-12-17). Do not "optimize" this back to Start-Process.
$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $PSScriptRoot
$log = Join-Path $env:TEMP "pilot-tunnel.log"

while ($true) {
  # 1) App: (re)start if not listening on 4317.
  if (-not (Get-NetTCPConnection -LocalPort 4317 -State Listen)) {
    Write-Host "[watchdog] starting the app... ($(Get-Date -Format HH:mm:ss))"
    Start-Process -FilePath "node" -ArgumentList "dist/chat/server.js" -WorkingDirectory $root -WindowStyle Hidden
    Start-Sleep -Seconds 6
  }

  # 2) Tunnel: blocking run from the LOCAL install (no npx - it re-downloads
  #    from npm on every restart and dies on this flaky network).
  Write-Host "[watchdog] tunnel -> https://mivahelp.loca.lt  ($(Get-Date -Format HH:mm:ss))"
  Push-Location $root
  & node "node_modules\localtunnel\bin\lt.js" --port 4317 --subdomain mivahelp *>> $log
  Pop-Location

  Write-Host "[watchdog] tunnel exited - restarting in 5s ($(Get-Date -Format HH:mm:ss))"
  Start-Sleep -Seconds 5
}
