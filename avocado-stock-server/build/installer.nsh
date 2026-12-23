/* ============================================================================
   Avocado Stock Server — NSIS installer hooks.
   Included by electron-builder via nsis.include = "build/installer.nsh"

   Adds:
   - Windows Firewall rule for port 3001 (TCP inbound, any profile)
   - Task Scheduler AtLogon task "AvocadoStockServer_gw_logon" (HKCU fallback)
   ============================================================================ */

!include LogicLib.nsh

; -- Firewall rule -------------------------------------------------------------
!macro customInstall
  ; Port 3001 inbound: netsh advfirewall firewall add rule
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="Avocado Stock Server API" dir=in action=allow protocol=TCP localport=3001'
  Pop $0
  ; $0 holds success (0) or failure - not used further, but kept for clarity

  ; Task Scheduler AtLogon task (requires admin; falls back to HKCU Run key)
  nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$t=New-ScheduledTaskAction -Execute powershell.exe -Argument ''-NoProfile -ExecutionPolicy Bypass -File $$INSTDIR\run-gateway.ps1''; $$tr=New-ScheduledTaskTrigger -AtLogOn; $$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew; Register-ScheduledTask -TaskName ''AvocadoStockServer_gw_logon'' -Action $$t -Trigger $$tr -Settings $$s -ErrorAction SilentlyContinue"'
  Pop $0

  ; If the scheduler task wasn't registered (Access denied), fall back to HKCU
  ${If} $0 != 0
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "AvocadoStockGateway" `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\run-gateway.ps1"`
  ${EndIf}

  ; Create data directories
  CreateDirectory "$APPDATA\..\avocado-stock"
  CreateDirectory "$APPDATA\..\avocado-stock\backups"
  CreateDirectory "$APPDATA\..\avocado-stock\logs"
!macroend

!macro customUnInstall
  ; Remove firewall rule
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Avocado Stock Server API"'

  ; Remove scheduled task
  nsExec::ExecToLog 'schtasks.exe /Delete /TN "AvocadoStockServer_gw_logon" /F'

  ; Remove HKCU Run fallback entry
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "AvocadoStockGateway"
!macroend
