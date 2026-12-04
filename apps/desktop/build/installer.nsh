!include LogicLib.nsh

; A pre-install safety copy must exist before an older uninstaller can run.
; Embed the script in the installer so it never depends on the old resources.
; Never copy an open PGlite database. The script fails closed if Nabta is
; still running, including an orphaned embedded host.
!macro NabtaCreatePreInstallBackup
  InitPluginsDir
  File "/oname=$PLUGINSDIR\nabta-create-preinstall-backup.ps1" "${BUILD_RESOURCES_DIR}\installer-tools\create-preinstall-backup.ps1"
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\nabta-create-preinstall-backup.ps1" -AppDataPath "$APPDATA" -InstallRoot "$INSTDIR"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint "Nabta data backup failed: $1"
    MessageBox MB_ICONSTOP|MB_OK "Nabta could not create the required data backup. Close Nabta and its background server, then retry. Your data will not be removed.$\r$\n$\r$\nDetails: $1" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

!macro customInit
  !insertmacro NabtaCreatePreInstallBackup
!macroend

; The new installer is self-contained: no provisioning, tunnel, or cloud key.
!macro customUnInstall
  !insertmacro NabtaCreatePreInstallBackup
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop NabtaPOSServer'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" delete NabtaPOSServer'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "Unregister-ScheduledTask -TaskName ''NabtaPOSServer'' -Confirm:$$false -ErrorAction SilentlyContinue"'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "Get-NetFirewallRule -DisplayName ''Nabta POS API'',''Nabta POS Discovery'' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue"'
!macroend
