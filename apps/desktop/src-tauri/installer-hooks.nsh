!define NDM_STARTUP_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

!macro NSIS_HOOK_POSTINSTALL
  ReadRegStr $0 HKCU "${NDM_STARTUP_KEY}" "NDM"
  ${If} $0 == '"$INSTDIR\ndm.exe" --startup-minimized'
    WriteRegStr HKCU "${NDM_STARTUP_KEY}" "NDM" '"$INSTDIR\yeloboi-next-download-manager.exe" --startup-minimized'
  ${EndIf}

  ExecWait '"$INSTDIR\ndm-native-host.exe" --register' $0
  ${If} $0 != 0
    DetailPrint "NDM could not register the browser connection. Open NDM and choose Check connection to retry."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ExecWait '"$INSTDIR\ndm-native-host.exe" --unregister'
  ${If} $UpdateMode <> 1
    ReadRegStr $0 HKCU "${NDM_STARTUP_KEY}" "NDM"
    ${If} $0 == '"$INSTDIR\yeloboi-next-download-manager.exe" --startup-minimized'
      DeleteRegValue HKCU "${NDM_STARTUP_KEY}" "NDM"
    ${EndIf}
  ${EndIf}
!macroend
