; This product supports current-user installation only, including assisted mode.
!include "${PROJECT_DIR}\.packaging\install-path-limit.nsh"
!include LogicLib.nsh
!include FileFunc.nsh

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

!macro fy1RejectKnownFolder _folderId
  System::Call 'shell32::SHGetKnownFolderPath(g "${_folderId}", i 0x4000, p 0, *p .r2) i .r1'
  ${If} $1 == 0
    System::Call 'kernel32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN}) p'
    System::Call 'ole32::CoTaskMemFree(p r2)'
    ${If} $R7 == $0
      Goto done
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
!else
; Both uninstaller entry points validate the target before process checks or recursive deletion.
; Input: $R7 is the target without trailing slashes. Output: $R9 is 1 for a safe directory.
Function un.fy1IsSafeUninstallDirectory
  Push $0
  Push $1
  Push $2
  StrCpy $R9 0

  StrCpy $0 $R7 2 1
  ${If} $0 != ":\"
    Goto done
  ${EndIf}
  StrLen $0 $R7
  ${If} $0 <= 3
    Goto done
  ${EndIf}
  GetFullPathName $0 "$R7"
  ${If} $0 != $R7
    Goto done
  ${EndIf}

  ${If} $R7 == "$PROFILE"
  ${OrIf} $R7 == "$DESKTOP"
  ${OrIf} $R7 == "$DOCUMENTS"
  ${OrIf} $R7 == "$PROFILE\Downloads"
  ${OrIf} $R7 == "$APPDATA"
  ${OrIf} $R7 == "$LOCALAPPDATA"
  ${OrIf} $R7 == "$LOCALAPPDATA\Programs"
  ${OrIf} $R7 == "$PROGRAMFILES32"
  ${OrIf} $R7 == "$PROGRAMFILES64"
  ${OrIf} $R7 == "$COMMONFILES32"
  ${OrIf} $R7 == "$COMMONFILES64"
  ${OrIf} $R7 == "$STARTMENU"
  ${OrIf} $R7 == "$SMPROGRAMS"
  ${OrIf} $R7 == "$TEMP"
    Goto done
  ${EndIf}
  ${GetParent} "$PROFILE" $0
  ${If} $R7 == $0
    Goto done
  ${EndIf}
  ; Downloads may be redirected. KF_FLAG_DONT_VERIFY also resolves absent known folders.
  !insertmacro fy1RejectKnownFolder "{374DE290-123F-4565-9164-39C4925E467B}" ; Downloads
  !insertmacro fy1RejectKnownFolder "{5CD7AEE2-2219-4A67-B85D-6C9CE15660CB}" ; UserProgramFiles
  !insertmacro fy1RejectKnownFolder "{62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}" ; ProgramData
  !insertmacro fy1RejectKnownFolder "{DFDF76A2-C82A-4D63-906A-5644AC457385}" ; Public

  ; Require real directories all the way to the drive root, with no aliases through reparse points.
  StrCpy $0 $R7
  ${Do}
    ${If} $0 == "$WINDIR"
    ${OrIf} $0 == "$SYSDIR"
      Goto done
    ${EndIf}
    StrCpy $1 $0 1 -1
    ${If} $1 == "."
    ${OrIf} $1 == " "
      Goto done
    ${EndIf}
    System::Call 'kernel32::GetFileAttributesW(w r0) i .r1'
    IntOp $1 $1 & 0x410 ; FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT
    ${If} $1 != 16
      Goto done
    ${EndIf}
    ${GetParent} "$0" $0
    StrLen $1 $0
  ${LoopWhile} $1 > 3
  StrCpy $R9 1

done:
  Pop $2
  Pop $1
  Pop $0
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

!macro fy1RequireUninstallTarget
  !insertmacro fy1StripTrailingSlashes "$INSTDIR" $R7
  ReadRegStr $R6 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  !insertmacro fy1StripTrailingSlashes "$R6" $R6
  Call un.fy1IsSafeUninstallDirectory
  ${If} $R9 == 1
  ${AndIf} $R7 == $R6
    Push $0
    Push $1
    System::Call 'kernel32::GetFileAttributesW(w "$R7\${APP_EXECUTABLE_FILENAME}") i .r0'
    System::Call 'kernel32::GetFileAttributesW(w "$R7\${UNINSTALL_FILENAME}") i .r1'
    IntOp $0 $0 & 0x410 ; FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT
    IntOp $1 $1 & 0x410
    ${If} $0 != 0
    ${AndIf} $1 != 0
      StrCpy $R9 0
    ${EndIf}
    Pop $1
    Pop $0
  ${EndIf}
  ${If} $R9 != 1
  ${OrIf} $R7 != $R6
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "无法确认卸载目标是安全的 Fy1Sync 安装目录，已中止卸载：$\r$\n$INSTDIR"
    ${EndIf}
    SetErrorLevel 2
    Quit
  ${EndIf}
  StrCpy $INSTDIR $R7
!macroend

!macro customUnInit
  !insertmacro fy1RequireUninstallTarget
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
    ; Without executable paths, only the product-specific image is eligible for the fallback.
    nsExec::Exec `"$CmdPath" /D /C "taskkill $0 /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne ${_selfPidVar}" /FI "USERNAME eq %USERNAME%""`
    Pop $1
  ${EndIf}
!macroend

; Pass the normalized "$INSTDIR\" prefix through Win32 environment variables instead of interpolating
; $INSTDIR into a single-quoted PowerShell command string, preventing command injection / quote syntax
; errors and avoiding false-positive process kills on sibling Fy1Sync-* directories.
!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    !insertmacro fy1RequireUninstallTarget
  !else
    !insertmacro fy1StripTrailingSlashes "$INSTDIR" $R7
  !endif
  StrCpy $R7 "$R7\"
  System::Call 'kernel32::GetCurrentProcessId() i .r6'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_CHECK_DIR", t "$R7") i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_SELF_PID", t "$6") i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_UNINSTALL_EXE", t "$R7${UNINSTALL_FILENAME}") i .r0'

  nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "try { Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + $$PID) -ErrorAction Stop | Out-Null; exit 0 } catch { exit 1 }"`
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
      !define _fy1ContinueClose fy1ContinueClose_${__LINE__}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK ${_fy1ContinueClose}
      System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_CHECK_DIR", i 0) i .r0'
      System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_SELF_PID", i 0) i .r0'
      System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_UNINSTALL_EXE", i 0) i .r0'
      Quit
      ${_fy1ContinueClose}:
      !undef _fy1ContinueClose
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
        !define _fy1RetryClose fy1RetryClose_${__LINE__}
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY ${_fy1RetryClose}
        System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_CHECK_DIR", i 0) i .r0'
        System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_SELF_PID", i 0) i .r0'
        System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_UNINSTALL_EXE", i 0) i .r0'
        Quit
        ${_fy1RetryClose}:
        !undef _fy1RetryClose
      ${EndIf}
    ${Loop}
  ${EndIf}

  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_CHECK_DIR", i 0) i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_SELF_PID", i 0) i .r0'
  System::Call 'kernel32::SetEnvironmentVariable(t "FY1SYNC_UNINSTALL_EXE", i 0) i .r0'
!macroend

; Grant Chromium/Electron AppContainer sandbox read+execute access on the install directory.
; Per-user install folders (e.g. %LOCALAPPDATA%\Programs or custom drives) may inherit stray
; S-1-15-2-* AppContainer package ACEs without ALL APPLICATION PACKAGES (S-1-15-2-1) or
; ALL RESTRICTED APPLICATION PACKAGES (S-1-15-2-2), causing Electron 44+ and Chromium GPU/network
; sandboxes to abort immediately with 0x80000003 before any window or log is created.
; Applying (OI)(CI)(RX) on the root install directory propagates via NTFS inheritance to extracted
; files and future A/B core slots without traversing reparse points or requiring elevation.
!macro fy1GrantSandboxReadAccess _rawDir
  Push $0
  Push $R7
  Push $R8
  Push $R9
  !insertmacro fy1StripTrailingSlashes "${_rawDir}" $R7
  StrLen $R8 $R7
  StrCpy $0 $R7 2 1
  ${If} $R8 > 3
  ${AndIf} $0 == ":\"
    StrCpy $0 $R7
    System::Call 'kernel32::GetFileAttributesW(w r0) i .r0'
    IntOp $0 $0 & 0x410 ; FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT
    ${If} $0 == 16
      nsExec::Exec '"$SYSDIR\icacls.exe" "$R7" /grant "*S-1-15-2-1:(OI)(CI)(RX)" /Q'
      Pop $0
      nsExec::Exec '"$SYSDIR\icacls.exe" "$R7" /grant "*S-1-15-2-2:(OI)(CI)(RX)" /Q'
      Pop $0
      ClearErrors
    ${EndIf}
  ${EndIf}
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $0
!macroend

; Register current-user `.fy` plugin package association safely (zero UAC, quoted executable path,
; explicit ProgID `Fy1Sync.fy`, never hijacking an existing third-party HKCU or HKLM handler).
!macro fy1RegisterFyFileAssociation
  Push $R6
  Push $R7
  Push $R8
  Push $R9
  !insertmacro fy1StripTrailingSlashes "$INSTDIR" $R6
  ${If} ${FileExists} "$R6\resources\icons\fy-plugin.ico"
    StrCpy $R7 '"$R6\resources\icons\fy-plugin.ico",0'
  ${Else}
    StrCpy $R7 '"$appExe",0'
  ${EndIf}
  WriteRegStr HKCU "Software\Classes\Fy1Sync.fy" "" "Fy1Sync 插件包"
  WriteRegStr HKCU "Software\Classes\Fy1Sync.fy\DefaultIcon" "" '$R7'
  WriteRegStr HKCU "Software\Classes\Fy1Sync.fy\shell" "" "open"
  WriteRegStr HKCU "Software\Classes\Fy1Sync.fy\shell\open" "" "使用 Fy1Sync 打开"
  WriteRegStr HKCU "Software\Classes\Fy1Sync.fy\shell\open\command" "" '"$appExe" "%1"'
  WriteRegStr HKCU "Software\Classes\.fy\OpenWithProgids" "Fy1Sync.fy" ""

  ClearErrors
  ReadRegStr $R6 HKCU "Software\Classes\.fy" ""
  ClearErrors
  ReadRegStr $R7 HKLM "Software\Classes\.fy" ""
  ClearErrors
  ${If} $R6 == "Fy1Sync.fy"
  ${OrIf} $R6 == "cn.fy1ng.fy1sync.fy"
    WriteRegStr HKCU "Software\Classes\.fy" "" "Fy1Sync.fy"
    WriteRegStr HKCU "Software\Classes\.fy" "Content Type" "application/x-fy1sync-plugin"
  ${ElseIf} $R6 == ""
    ${If} $R7 == ""
    ${OrIf} $R7 == "Fy1Sync.fy"
    ${OrIf} $R7 == "cn.fy1ng.fy1sync.fy"
      WriteRegStr HKCU "Software\Classes\.fy" "" "Fy1Sync.fy"
      WriteRegStr HKCU "Software\Classes\.fy" "Content Type" "application/x-fy1sync-plugin"
    ${EndIf}
  ${EndIf}
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
!macroend

; Cleanly remove only Fy1Sync-owned `.fy` entries on full uninstall, leaving third-party handlers untouched.
!macro fy1UnregisterFyFileAssociation
  Push $R6
  Push $R7
  DeleteRegValue HKCU "Software\Classes\.fy\OpenWithProgids" "Fy1Sync.fy"
  DeleteRegKey HKCU "Software\Classes\Fy1Sync.fy"
  ClearErrors
  ReadRegStr $R6 HKCU "Software\Classes\.fy" ""
  ${If} $R6 == "Fy1Sync.fy"
  ${OrIf} $R6 == "cn.fy1ng.fy1sync.fy"
    DeleteRegValue HKCU "Software\Classes\.fy" ""
    ClearErrors
    ReadRegStr $R7 HKCU "Software\Classes\.fy" "Content Type"
    ${If} $R7 == "application/x-fy1sync-plugin"
      DeleteRegValue HKCU "Software\Classes\.fy" "Content Type"
    ${EndIf}
  ${EndIf}
  DeleteRegKey /ifempty HKCU "Software\Classes\.fy\OpenWithProgids"
  DeleteRegKey /ifempty HKCU "Software\Classes\.fy"
  ClearErrors
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
  Pop $R7
  Pop $R6
!macroend

; Remove electron-builder's unused ~190 MB cached installer copy under %LOCALAPPDATA%\fy1sync-updater,
; ensure sandboxed Chromium/Electron child processes can read the install directory, and register `.fy`.
!macro customInstall
  !insertmacro fy1GrantSandboxReadAccess "$INSTDIR"
  !insertmacro fy1RegisterFyFileAssociation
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
; which keeps what the user chose). Also remove the optional LAN Cast firewall rule only if
; it actually exists (avoiding UAC prompts for users who never enabled firewall allowance).
!macro customUnInstall
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\fy1sync-updater"
  ${ifNot} ${isUpdated}
    !insertmacro fy1UnregisterFyFileAssociation
    WinShell::UninstShortcut "$oldDesktopLink"
    Delete "$oldDesktopLink"
    ${IfNot} ${Silent}
      nsExec::Exec '"$SYSDIR\netsh.exe" advfirewall firewall show rule name="Fy1Sync LAN Cast"'
      Pop $0
      ${If} $0 == 0
        ExecShell "runas" "$SYSDIR\netsh.exe" 'advfirewall firewall delete rule name="Fy1Sync LAN Cast"' SW_HIDE
      ${EndIf}
    ${EndIf}
  ${endIf}
!macroend
