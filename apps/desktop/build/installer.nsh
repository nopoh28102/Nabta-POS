!include LogicLib.nsh

; A pre-install safety copy must exist before an older uninstaller can run.
; Embed the script in the installer so it never depends on the old resources.
; Never copy an open PGlite database. The script fails closed if Nabta is
; still running, including an orphaned embedded host.
!macro NabtaCreatePreInstallBackup
  InitPluginsDir
  File "/oname=$PLUGINSDIR\nabta-create-preinstall-backup.ps1" "${BUILD_RESOURCES_DIR}\installer-tools\create-preinstall-backup.ps1"
  ; The copy and checksum take a few seconds; show why instead of a blank wait.
  ${IfNot} ${Silent}
    Banner::show /set 76 "Nabta" "Saving a verified safety copy of your data before updating..."
  ${EndIf}
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\nabta-create-preinstall-backup.ps1" -AppDataPath "$APPDATA" -InstallRoot "$INSTDIR"'
  Pop $0
  Pop $1
  ${IfNot} ${Silent}
    Banner::destroy
  ${EndIf}
  ${If} $0 != 0
    DetailPrint "Nabta data backup failed: $1"
    MessageBox MB_ICONSTOP|MB_OK "Nabta could not create the required data backup. Close Nabta and its background server, then retry. Your data will not be removed.$\r$\n$\r$\nDetails: $1" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

; The safety copy protects data from the previous version's uninstaller,
; which runs before the new files are written. With no registered previous
; version there is no old uninstaller, so a first install opens immediately
; instead of waiting for PowerShell before the first window is drawn.
!macro NabtaHasPreviousInstall _result
  StrCpy ${_result} "0"
  ReadRegStr $R9 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $R9 != ""
    StrCpy ${_result} "1"
  ${EndIf}
  ReadRegStr $R9 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $R9 != ""
    StrCpy ${_result} "1"
  ${EndIf}
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ReadRegStr $R9 HKLM "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${If} $R9 != ""
      StrCpy ${_result} "1"
    ${EndIf}
    ReadRegStr $R9 HKCU "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${If} $R9 != ""
      StrCpy ${_result} "1"
    ${EndIf}
  !endif
!macroend

!macro customInit
  !insertmacro NabtaHasPreviousInstall $R8
  ${If} $R8 == "1"
    !insertmacro NabtaCreatePreInstallBackup
  ${EndIf}
!macroend

; The new installer is self-contained: no provisioning, tunnel, or cloud key.
!macro customUnInstall
  ; During an update the new installer's customInit has just created and
  ; verified the same snapshot. Copying and hashing the whole store a second
  ; time only doubled the update time; a real uninstall still backs up.
  ${ifNot} ${isUpdated}
    !insertmacro NabtaCreatePreInstallBackup
  ${endIf}
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop NabtaPOSServer'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" delete NabtaPOSServer'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "Unregister-ScheduledTask -TaskName ''NabtaPOSServer'' -Confirm:$$false -ErrorAction SilentlyContinue"'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "Get-NetFirewallRule -DisplayName ''Nabta POS API'',''Nabta POS Discovery'' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue"'
!macroend

; Updates run the installer visibly so the cashier sees its progress bar.
; Same finish page as electron-builder's default for a first install; during
; an update it is skipped and Nabta reopens at once, with no click needed.
!macro customFinishPage
  Function StartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  Function NabtaFinishPagePre
    ${if} ${isUpdated}
      Call StartApp
      Abort
    ${endif}
  FunctionEnd

  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !define MUI_PAGE_CUSTOMFUNCTION_PRE NabtaFinishPagePre
  !insertmacro MUI_PAGE_FINISH
!macroend
