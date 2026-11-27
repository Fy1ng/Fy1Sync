; This product supports current-user installation only, including assisted mode.
!include "${PROJECT_DIR}\.packaging\install-path-limit.nsh"
!include LogicLib.nsh

!ifndef APP_EXECUTABLE_FILENAME
  !define APP_EXECUTABLE_FILENAME "${APP_FILENAME}.exe"
!endif
!ifndef UNINSTALL_FILENAME
  !define UNINSTALL_FILENAME "Uninstall ${APP_FILENAME}.exe"
!endif
!ifndef APP_INSTALLER_STORE_FILE
  !define APP_INSTALLER_STORE_FILE "fy1sync-updater\installer.exe"
!endif

; This must be defined before assistedInstaller.nsh expands the directory page.
!define MUI_DIRECTORYPAGE_TEXT_TOP "请选择一个较短的安装目录。最终目录不能超过 ${STREAM_SYNC_MAX_INSTALL_DIR} 个字符，否则无法完整安装和卸载。"

!macro fy1StripTrailingSlashes _inPath _outVar
  StrCpy ${_outVar} "${_inPath}"
  ${Do}
    StrLen $R8 ${_outVar}
    ${If} $R8 == 0
      ${Break}
    ${EndIf}
    StrCpy $R9 ${_outVar} 1 -1
    ${If} $R9 != "\"
      ${Break}
    ${EndIf}
    StrCpy ${_outVar} ${_outVar} -1
  ${Loop}
!macroend

!macro fy1ExtractLeafSegment _cleanPath _leafVar
  StrLen $R8 "${_cleanPath}"
  StrCpy ${_leafVar} "${_cleanPath}"
  ${DoWhile} $R8 > 0
    IntOp $R8 $R8 - 1
    StrCpy $R6 "${_cleanPath}" 1 $R8
    ${If} $R6 == "\"
      IntOp $R8 $R8 + 1
      StrCpy ${_leafVar} "${_cleanPath}" "" $R8
      ${Break}
    ${EndIf}
  ${Loop}
!macroend

!macro fy1NormalizeInstDir _rawPath _outVar
  !insertmacro fy1StripTrailingSlashes "${_rawPath}" ${_outVar}
  !insertmacro fy1ExtractLeafSegment "${_outVar}" $R9
  ; NSIS StrCmp / LogicLib == is case-insensitive, matching Windows filesystem semantics.
  ${If} $R9 != "${APP_FILENAME}"
    StrCpy $R6 "0"
    ${If} ${isUpdated}
    ${AndIf} ${FileExists} "${_outVar}\${UNINSTALL_FILENAME}"
      StrCpy $R6 "1"
    ${EndIf}
    ${If} $R6 == "0"
      StrCpy ${_outVar} "${_outVar}\${APP_FILENAME}"
    ${EndIf}
  ${EndIf}
!macroend

!macro customHeader
!ifndef BUILD_UNINSTALLER
Function .onVerifyInstDir
  !insertmacro fy1NormalizeInstDir "$INSTDIR" $R7
  StrLen $R8 $R7
  ${If} $R8 > ${STREAM_SYNC_MAX_INSTALL_DIR}
    Abort
  ${EndIf}
FunctionEnd
!endif
!macroend

!macro customPageAfterChangeDir
  !ifdef MUI_PAGE_CUSTOMFUNCTION_PRE
    !undef MUI_PAGE_CUSTOMFUNCTION_PRE
  !endif
  !define MUI_PAGE_CUSTOMFUNCTION_PRE fy1InstFilesPre
  Function fy1InstFilesPre
    ; Keep stock instFilesPre referenced for -WX while bypassing its substring StrContains check.
    ${If} $INSTDIR == "__FY1SYNC_UNREACHABLE__"
      Call instFilesPre
    ${EndIf}
    !insertmacro fy1NormalizeInstDir "$INSTDIR" $R7
    StrCpy $INSTDIR $R7
    StrLen $R8 $INSTDIR
    ${If} $R8 > ${STREAM_SYNC_MAX_INSTALL_DIR}
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "安装目录超过 ${STREAM_SYNC_MAX_INSTALL_DIR} 个字符，无法完整安装和卸载：$\r$\n$INSTDIR"
      ${EndIf}
      SetErrorLevel 2
      Quit
    ${EndIf}
  FunctionEnd
!macroend

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInit
  ${If} ${isForAllUsers}
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "Fy1Sync 仅支持当前用户安装，请移除 /allusers 参数后重试。"
    ${EndIf}
    SetErrorLevel 2
    Quit
  ${EndIf}
  !insertmacro fy1NormalizeInstDir "$INSTDIR" $R7
  StrCpy $INSTDIR $R7
  StrLen $R8 $R7
  ${If} $R8 > ${STREAM_SYNC_MAX_INSTALL_DIR}
    ${If} ${Silent}
      SetErrorLevel 2
      Quit
    ${EndIf}
    ${If} ${isUpdated}
      MessageBox MB_OK|MB_ICONSTOP "当前安装目录超过 ${STREAM_SYNC_MAX_INSTALL_DIR} 个字符，无法完整覆盖升级：$\r$\n$R7$\r$\n$\r$\n请直接运行安装包并选择较短的安装目录。"
      SetErrorLevel 2
      Quit
    ${EndIf}
    MessageBox MB_OK|MB_ICONEXCLAMATION "默认安装目录超过 ${STREAM_SYNC_MAX_INSTALL_DIR} 个字符：$\r$\n$R7$\r$\n$\r$\n请在接下来的安装向导中选择较短的安装目录。"
  ${EndIf}
!macroend

!macro customUnInit
  !insertmacro fy1StripTrailingSlashes "$INSTDIR" $R7
  !insertmacro fy1ExtractLeafSegment "$R7" $R9
  ${If} $R9 != "${APP_FILENAME}"
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "卸载目录末级名称不是 ${APP_FILENAME}，已中止卸载以保护父目录文件：$\r$\n$INSTDIR"
    ${EndIf}
    SetErrorLevel 2
    Quit
  ${EndIf}
  StrCpy $INSTDIR $R7
!macroend

!macro fy1FindRunningProcesses _psAvailableVar _outVar
  ${If} ${_psAvailableVar} == 0
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$d = $$env:FY1SYNC_CHECK_DIR; $$self = [int]$$env:FY1SYNC_SELF_PID; $$uninst = $$env:FY1SYNC_UNINSTALL_EXE; if ([string]::IsNullOrEmpty($$d) -or -not $$d.EndsWith('\')) { exit 1 }; $$found = @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$p = if ($$_.ExecutablePath) { $$_.ExecutablePath } else { $$_.Path }; $$_.ProcessId -ne $$PID -and $$_.ProcessId -ne $$self -and $$p -and $$p.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) -and -not $$p.Equals($$uninst, [StringComparison]::OrdinalIgnoreCase) }); if ($$found.Count -gt 0) { exit 0 } else { exit 1 }"`
    Pop ${_outVar}
  ${Else}
    nsExec::Exec `"$CmdPath" /D /C "tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\"""`
    Pop ${_outVar}
  ${EndIf}
!macroend

!macro fy1KillRunningProcesses _psAvailableVar _selfPidVar _force
  ${If} ${_psAvailableVar} == 0
    !if "${_force}" == "1"
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$d = $$env:FY1SYNC_CHECK_DIR; $$self = [int]$$env:FY1SYNC_SELF_PID; $$uninst = $$env:FY1SYNC_UNINSTALL_EXE; if (-not [string]::IsNullOrEmpty($$d) -and $$d.EndsWith('\')) { Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$p = if ($$_.ExecutablePath) { $$_.ExecutablePath } else { $$_.Path }; $$_.ProcessId -ne $$PID -and $$_.ProcessId -ne $$self -and $$p -and $$p.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) -and -not $$p.Equals($$uninst, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue } }"`
    !else
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$d = $$env:FY1SYNC_CHECK_DIR; $$self = [int]$$env:FY1SYNC_SELF_PID; $$uninst = $$env:FY1SYNC_UNINSTALL_EXE; if (-not [string]::IsNullOrEmpty($$d) -and $$d.EndsWith('\')) { Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$p = if ($$_.ExecutablePath) { $$_.ExecutablePath } else { $$_.Path }; $$_.ProcessId -ne $$PID -and $$_.ProcessId -ne $$self -and $$p -and $$p.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) -and -not $$p.Equals($$uninst, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -ErrorAction SilentlyContinue } }"`
    !endif
    Pop $0
  ${Else}
    !if "${_force}" == "1"
      StrCpy $0 "/F"
    !else
      StrCpy $0 ""
    !endif
    nsExec::Exec `"$CmdPath" /D /C "taskkill $0 /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne ${_selfPidVar}" /FI "USERNAME eq %USERNAME%""`
    Pop $1
    nsExec::Exec `"$CmdPath" /D /C "taskkill $0 /IM "browser-credentials.exe" /FI "PID ne ${_selfPidVar}" /FI "USERNAME eq %USERNAME%""`
    Pop $1
    nsExec::Exec `"$CmdPath" /D /C "taskkill $0 /IM "ffmpeg.exe" /FI "PID ne ${_selfPidVar}" /FI "USERNAME eq %USERNAME%""`
    Pop $1
    nsExec::Exec `"$CmdPath" /D /C "taskkill $0 /IM "ffprobe.exe" /FI "PID ne ${_selfPidVar}" /FI "USERNAME eq %USERNAME%""`
    Pop $1
    nsExec::Exec `"$CmdPath" /D /C "taskkill $0 /IM "yt-dlp.exe" /FI "PID ne ${_selfPidVar}" /FI "USERNAME eq %USERNAME%""`
    Pop $1
  ${EndIf}
!macroend

; Pass the normalized "$INSTDIR\" prefix through Win32 environment variables instead of interpolating
; $INSTDIR into a single-quoted PowerShell command string, preventing command injection / quote syntax
; errors and avoiding false-positive process kills on sibling Fy1Sync-* directories.
!macro customCheckAppRunning
  !insertmacro fy1StripTrailingSlashes "$INSTDIR" $R7
  !insertmacro fy1ExtractLeafSegment "$R7" $R9
  !ifdef BUILD_UNINSTALLER
    ${If} $R9 != "${APP_FILENAME}"
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONSTOP "卸载目录末级名称不是 ${APP_FILENAME}，已中止卸载以保护父目录文件：$\r$\n$INSTDIR"
      ${EndIf}
      SetErrorLevel 2
      Quit
    ${EndIf}
  !endif
  StrCpy $R7 "$R7\"
  System::Call 'kernel32::GetCurrentProcessId() i .r6'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_CHECK_DIR", t "$R7") i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_SELF_PID", t "$6") i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_UNINSTALL_EXE", t "$R7${UNINSTALL_FILENAME}") i .r0'

  nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "if ((Get-Command Get-CimInstance -ErrorAction SilentlyContinue) -and ((Get-ExecutionPolicy -Scope Process) -ne 'Restricted')) { exit 0 } else { exit 1 }"`
  Pop $R8
  ${If} $R8 != 0
    StrCpy $R8 1
  ${EndIf}

  ${If} ${isUpdated}
    Sleep 300
  ${EndIf}

  !insertmacro fy1FindRunningProcesses $R8 $R0
  ${If} $R0 == 0
    ${If} ${isUpdated}
      Sleep 1000
    ${Else}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +3
      System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_CHECK_DIR", i 0) i .r0'
      Quit
    ${EndIf}

    DetailPrint "$(appClosing)"
    !insertmacro fy1KillRunningProcesses $R8 $6 0
    Sleep 300

    StrCpy $R1 0
    ${Do}
      IntOp $R1 $R1 + 1
      !insertmacro fy1FindRunningProcesses $R8 $R0
      ${If} $R0 != 0
        ${Break}
      ${EndIf}
      Sleep 1000
      !insertmacro fy1KillRunningProcesses $R8 $6 1
      !insertmacro fy1FindRunningProcesses $R8 $R0
      ${If} $R0 != 0
        ${Break}
      ${EndIf}
      DetailPrint `Waiting for "${APP_FILENAME}" to close.`
      Sleep 2000
      ${If} $R1 > 1
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +3
        System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_CHECK_DIR", i 0) i .r0'
        Quit
      ${EndIf}
    ${Loop}
  ${EndIf}

  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_CHECK_DIR", i 0) i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_SELF_PID", i 0) i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_UNINSTALL_EXE", i 0) i .r0'
!macroend

; Remove electron-builder's unused ~190 MB cached installer copy under %LOCALAPPDATA%\fy1sync-updater.
!macro customInstall
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\fy1sync-updater"
!macroend

; The Start menu shortcut is always created (createStartMenuShortcut in the builder config).
; The finish page asks whether to add a desktop shortcut, unticked by default.
!macro customFinishPage
  Function fy1CreateDesktopLink
    CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  FunctionEnd

  ; The finish page's stock checkbox, relabelled. MUI calls the function when the page closes
  ; with the box ticked.
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_NOTCHECKED
  !define MUI_FINISHPAGE_RUN_TEXT "创建桌面快捷方式"
  !define MUI_FINISHPAGE_RUN_FUNCTION fy1CreateDesktopLink
  !insertmacro MUI_PAGE_FINISH
!macroend

; The desktop shortcut exists only if chosen, so remove it on uninstall (not on an update,
; which keeps what the user chose). Also clean any leftover updater cache directory.
!macro customUnInstall
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\fy1sync-updater"
  ${ifNot} ${isUpdated}
    WinShell::UninstShortcut "$oldDesktopLink"
    Delete "$oldDesktopLink"
  ${endIf}
!macroend
