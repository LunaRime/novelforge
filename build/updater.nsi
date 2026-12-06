; 独立更新器：旧应用退出后监督静默 NSIS 安装，并重新启动新版。
; UPDATER_OUT 和 UPDATER_ICON 由构建脚本传入，生成物不提交。
Unicode true
Name "NovelForge"
OutFile "${UPDATER_OUT}"
Icon "${UPDATER_ICON}"
RequestExecutionLevel user
XPStyle on
ShowInstDetails nevershow
BrandingText " "
ChangeUI all "${NSISDIR}\Contrib\UIs\sdbarker_tiny.exe"

!include LogicLib.nsh
!include FileFunc.nsh
!include nsDialogs.nsh
!include WinMessages.nsh
!addincludedir "${UPDATER_INCLUDE_DIR}"
!include StdUtils.nsh
!addplugindir "${UPDATER_PLUGIN_DIR}"

Page custom UpdatePageCreate
Page instfiles

LoadLanguageFile "${NSISDIR}\Contrib\Language files\SimpChinese.nlf"
LoadLanguageFile "${NSISDIR}\Contrib\Language files\English.nlf"
LoadLanguageFile "${NSISDIR}\Contrib\Language files\Russian.nlf"

LangString ErrParams 2052 "更新参数无效，请在应用中重新下载。"
LangString ErrParams 1033 "Invalid update request. Download the update again in NovelForge."
LangString ErrParams 1049 "Неверный запрос обновления. Загрузите обновление снова в NovelForge."
LangString UpdateTitle ${LANG_SIMPCHINESE} "NovelForge 正在更新"
LangString UpdateTitle ${LANG_ENGLISH} "Updating NovelForge"
LangString UpdateTitle ${LANG_RUSSIAN} "Обновление NovelForge"
LangString ErrOldProcess ${LANG_SIMPCHINESE} "旧版程序未能退出，更新已停止。"
LangString ErrOldProcess ${LANG_ENGLISH} "NovelForge did not close. The update has stopped."
LangString ErrOldProcess ${LANG_RUSSIAN} "NovelForge не закрылся. Обновление остановлено."
LangString ErrMissing ${LANG_SIMPCHINESE} "已下载的安装包不存在，请重新下载。"
LangString ErrMissing ${LANG_ENGLISH} "The downloaded installer is missing. Download it again."
LangString ErrMissing ${LANG_RUSSIAN} "Загруженный установщик не найден. Загрузите его снова."
LangString ErrHash ${LANG_SIMPCHINESE} "安装包校验失败，更新已停止。"
LangString ErrHash ${LANG_ENGLISH} "Installer verification failed. The update has stopped."
LangString ErrHash ${LANG_RUSSIAN} "Проверка установщика не удалась. Обновление остановлено."
LangString ErrInstall ${LANG_SIMPCHINESE} "安装未完成，安装包与备份已保留。"
LangString ErrInstall ${LANG_ENGLISH} "Installation did not finish. The installer and backup were kept."
LangString ErrInstall ${LANG_RUSSIAN} "Установка не завершена. Установщик и резервная копия сохранены."
LangString ErrInstallTimeout ${LANG_SIMPCHINESE} "安装等待超时。安装器可能仍在后台运行；请待其结束后手动检查。安装包与备份已保留。"
LangString ErrInstallTimeout ${LANG_ENGLISH} "Installation timed out. The installer may still be running. Check it after it exits; the installer and backup were kept."
LangString ErrInstallTimeout ${LANG_RUSSIAN} "Превышено время ожидания установки. Установщик может ещё работать. Проверьте его после завершения; установщик и копия сохранены."
LangString ErrScope ${LANG_SIMPCHINESE} "安装范围不明确，请手动检查现有安装后重试。"
LangString ErrScope ${LANG_ENGLISH} "The installation scope is ambiguous. Check existing installations before retrying."
LangString ErrScope ${LANG_RUSSIAN} "Область установки не определена. Проверьте существующие установки и повторите попытку."
LangString ErrVersion ${LANG_SIMPCHINESE} "新版版本核对失败，请手动检查安装。"
LangString ErrVersion ${LANG_ENGLISH} "The installed version could not be verified. Check the installation."
LangString ErrVersion ${LANG_RUSSIAN} "Не удалось проверить установленную версию. Проверьте установку."
LangString ErrMissingApp ${LANG_SIMPCHINESE} "新版程序不存在，请手动检查安装。"
LangString ErrMissingApp ${LANG_ENGLISH} "The updated app is missing. Check the installation."
LangString ErrMissingApp ${LANG_RUSSIAN} "Обновленное приложение не найдено. Проверьте установку."
LangString ErrLaunch ${LANG_SIMPCHINESE} "新版已安装，但启动失败。可从开始菜单重新打开。"
LangString ErrLaunch ${LANG_ENGLISH} "The update was installed, but the app did not start. Open it from Start."
LangString ErrLaunch ${LANG_RUSSIAN} "Обновление установлено, но приложение не запустилось. Откройте его из меню «Пуск»."

!macro StopUpdate message
  MessageBox MB_ICONSTOP "${message}"
  ; NSIS 的页面定时器回调里 Quit 未结束窗口，直接结束这个不持有作品连接的独立进程。
  System::Call 'kernel32::ExitProcess(i 2)'
!macroend

Var ProgressTrack
Var ProgressThumb
Var ProgressLeft
Var ProgressTop
Var ProgressWidth
Var ProgressHeight
Var ThumbWidth
Var ProgressOffset
Var ExpectedHash
Var TargetVersion
Var OldPid
Var InstallerPath
Var OldHandle
Var InstallerHandle
Var WaitTicks
Var InstallWaitTicks
Var InstallScope

Function .onInit
  ; 参数只携带身份与散列；安装包路径由更新器固定，不接受外部命令。
  ${GetParameters} $0
  ${GetOptions} $0 "--sha256=" $ExpectedHash
  ${GetOptions} $0 "--version=" $TargetVersion
  ${GetOptions} $0 "--old-pid=" $OldPid
  StrLen $1 $ExpectedHash
  ${If} $1 != 64
  ${OrIf} $TargetVersion == ""
  ${OrIf} $OldPid == ""
    MessageBox MB_ICONSTOP "$(ErrParams)"
    Abort
  ${EndIf}
  ; 进程 ID 进入 Win32 调用前必须是规范十进制正整数。
  IntFmt $1 "%u" $OldPid
  ${If} $1 != $OldPid
  ${OrIf} $OldPid == "0"
    MessageBox MB_ICONSTOP "$(ErrParams)"
    Abort
  ${EndIf}
  StrCpy $InstallerPath "$PROFILE\.novelforge\updates\NovelForge-Verified-Installer.exe"
  ; x64 安装器用 64 位注册表视图写入安装位置；独立更新器必须读取同一视图。
  SetRegView 64
  ; 两种安装登记同时存在时，静默安装器也无法唯一选范围，先拒绝以免覆盖或启动错误副本。
  ReadRegStr $0 HKCU "Software\61d817f5-a255-522b-af04-cfe67c81ef75" "InstallLocation"
  ReadRegStr $1 HKLM "Software\61d817f5-a255-522b-af04-cfe67c81ef75" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} $1 == ""
    StrCpy $InstallScope "user"
  ${ElseIf} $1 != ""
  ${AndIf} $0 == ""
    StrCpy $InstallScope "machine"
  ${Else}
    !insertmacro StopUpdate "$(ErrScope)"
  ${EndIf}
FunctionEnd

Function .onUserAbort
  ; 安装期间关闭窗口会让用户误以为已完成，失败由错误对话框显式退出。
  Abort
FunctionEnd

Function UpdatePageCreate
  ; 精简模板的宽高按 DPI 下的实际窗口尺寸缩放，并保持窗口居中。
  System::Alloc 16
  Pop $0
  ${If} $0 == 0
    !insertmacro StopUpdate "$(ErrInstall)"
  ${EndIf}
  System::Call 'user32::GetWindowRect(p $HWNDPARENT, p r0) i .r9'
  ${If} $9 == 0
    System::Free $0
    !insertmacro StopUpdate "$(ErrInstall)"
  ${EndIf}
  System::Call '*$0(i .r1, i .r2, i .r3, i .r4)'
  System::Free $0
  IntOp $5 $3 - $1
  IntOp $6 $4 - $2
  IntOp $7 $5 * 80
  IntOp $7 $7 / 100
  IntOp $8 $6 * 75
  IntOp $8 $8 / 100
  IntOp $5 $5 - $7
  IntOp $5 $5 / 2
  IntOp $5 $5 + $1
  IntOp $6 $6 - $8
  IntOp $6 $6 / 2
  IntOp $6 $6 + $2
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i $5, i $6, i $7, i $8, i 0x0014) i'

  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ; 无百分比回传时，用原生静态控件绘制苔绿滚动色块，底轨取浅色主题活动色。
  StrCpy $ProgressLeft 24
  StrCpy $ProgressTop 34
  StrCpy $ProgressHeight 10
  IntOp $ProgressWidth $7 - 64
  IntOp $ThumbWidth $ProgressWidth / 4
  StrCpy $ProgressOffset 0
  ${NSD_CreateLabel} $ProgressLeft $ProgressTop $ProgressWidth $ProgressHeight " "
  Pop $ProgressTrack
  ${If} $ProgressTrack == error
    !insertmacro StopUpdate "$(ErrInstall)"
  ${EndIf}
  SetCtlColors $ProgressTrack 0x${UPDATER_TRACK} 0x${UPDATER_TRACK}
  ${NSD_CreateLabel} $ProgressLeft $ProgressTop $ThumbWidth $ProgressHeight " "
  Pop $ProgressThumb
  ${If} $ProgressThumb == error
    !insertmacro StopUpdate "$(ErrInstall)"
  ${EndIf}
  SetCtlColors $ProgressThumb 0x${UPDATER_ACCENT} 0x${UPDATER_ACCENT}
  ; 更新期间不提供向导导航或关闭入口，错误时由显式对话框退出。
  SendMessage $HWNDPARENT ${WM_SETTEXT} 0 "STR:$(UpdateTitle)"
  GetDlgItem $0 $HWNDPARENT 1037
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1038
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1028
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1035
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
  System::Call 'user32::GetSystemMenu(p $HWNDPARENT, i 0) p .r0'
  System::Call 'user32::EnableMenuItem(p r0, i 0xF060, i 1) i'
  System::Call 'user32::DrawMenuBar(p $HWNDPARENT) i'
  ${NSD_CreateTimer} AnimateProgress 40
  ${NSD_CreateTimer} RunUpdate 50
  nsDialogs::Show
FunctionEnd

Function AnimateProgress
  ; 固定速度循环移动色块，不把安装时长伪装成完成百分比。
  IntOp $ProgressOffset $ProgressOffset + 5
  IntOp $0 $ProgressWidth - $ThumbWidth
  ${If} $ProgressOffset > $0
    StrCpy $ProgressOffset 0
  ${EndIf}
  IntOp $0 $ProgressLeft + $ProgressOffset
  System::Call 'user32::MoveWindow(p $ProgressThumb, i $0, i $ProgressTop, i $ThumbWidth, i $ProgressHeight, i 1) i'
FunctionEnd

Function RunUpdate
  ${NSD_KillTimer} RunUpdate

  ; 用定时器等待旧进程，保持进度条持续滚动并允许系统消息处理。
  System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i $OldPid) p .r0'
  StrCpy $OldHandle $0
  StrCpy $WaitTicks 0
  ${If} $OldHandle == 0
    Call StartInstall
  ${Else}
    ${NSD_CreateTimer} WaitForOldProcess 200
  ${EndIf}
FunctionEnd

Function WaitForOldProcess
  System::Call 'kernel32::WaitForSingleObject(p $OldHandle, i 0) i .r0'
  ${If} $0 == 0
    ${NSD_KillTimer} WaitForOldProcess
    System::Call 'kernel32::CloseHandle(p $OldHandle)'
    Call StartInstall
    Return
  ${EndIf}
  IntOp $WaitTicks $WaitTicks + 1
  ${If} $WaitTicks >= 300
    ${NSD_KillTimer} WaitForOldProcess
    System::Call 'kernel32::CloseHandle(p $OldHandle)'
    !insertmacro StopUpdate "$(ErrOldProcess)"
  ${EndIf}
FunctionEnd

Function StartInstall
  ; 固定缓存包与旧应用传入的已核验散列必须相同。
  ${IfNot} ${FileExists} "$InstallerPath"
    !insertmacro StopUpdate "$(ErrMissing)"
  ${EndIf}
  ${StdUtils.HashFile} $0 "SHA2-256" "$InstallerPath"
  ${If} $0 != $ExpectedHash
    !insertmacro StopUpdate "$(ErrHash)"
  ${EndIf}

  ; 插件返回 hProc:HEX 令牌；转为 Win32 数值句柄后由定时器轮询，界面才能持续刷新。
  ${StdUtils.ExecShellWaitEx} $0 $InstallerHandle "$InstallerPath" "open" "/S --updated"
  ${If} $0 != "ok"
    !insertmacro StopUpdate "$(ErrInstall)"
  ${EndIf}
  StrLen $1 $InstallerHandle
  StrCpy $0 $InstallerHandle 6
  ${If} $1 != 14
  ${OrIf} $0 != "hProc:"
    !insertmacro StopUpdate "$(ErrInstall)"
  ${EndIf}
  StrCpy $InstallerHandle $InstallerHandle "" 6
  StrCpy $InstallerHandle "0x$InstallerHandle"
  StrCpy $InstallWaitTicks 0
  ${NSD_CreateTimer} WaitForInstall 200
FunctionEnd

Function WaitForInstall
  System::Call 'kernel32::WaitForSingleObject(p $InstallerHandle, i 0) i .r0'
  ${If} $0 == 258
    IntOp $InstallWaitTicks $InstallWaitTicks + 1
    ; 200 ms × 4500 次约 15 分钟；超时后把仍在运行的安装器留给系统完成或人工处理。
    ${If} $InstallWaitTicks >= 4500
      ; 仅结束更新器的等待；不强杀可能正在写盘的安装器，也不启动未经核对的新版。
      ${NSD_KillTimer} WaitForInstall
      System::Call 'kernel32::CloseHandle(p $InstallerHandle)'
      !insertmacro StopUpdate "$(ErrInstallTimeout)"
    ${EndIf}
    Return
  ${EndIf}
  ${NSD_KillTimer} WaitForInstall
  ${If} $0 != 0
    System::Call 'kernel32::CloseHandle(p $InstallerHandle)'
    !insertmacro StopUpdate "$(ErrInstall)"
  ${EndIf}
  System::Call 'kernel32::GetExitCodeProcess(p $InstallerHandle, *i .r0) i .r1'
  System::Call 'kernel32::CloseHandle(p $InstallerHandle)'
  ${If} $1 == 0
  ${OrIf} $0 != 0
    !insertmacro StopUpdate "$(ErrInstall)"
  ${EndIf}

  ${If} $InstallScope == "user"
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\61d817f5-a255-522b-af04-cfe67c81ef75" "DisplayVersion"
  ${Else}
    ReadRegStr $0 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\61d817f5-a255-522b-af04-cfe67c81ef75" "DisplayVersion"
  ${EndIf}
  ${If} $0 != $TargetVersion
    !insertmacro StopUpdate "$(ErrVersion)"
  ${EndIf}
  ${If} $InstallScope == "user"
    ReadRegStr $0 HKCU "Software\61d817f5-a255-522b-af04-cfe67c81ef75" "InstallLocation"
  ${Else}
    ReadRegStr $0 HKLM "Software\61d817f5-a255-522b-af04-cfe67c81ef75" "InstallLocation"
  ${EndIf}
  ${If} $0 == ""
    !insertmacro StopUpdate "$(ErrMissingApp)"
  ${EndIf}
  ${IfNot} ${FileExists} "$0\NovelForge.exe"
    !insertmacro StopUpdate "$(ErrMissingApp)"
  ${EndIf}
  ClearErrors
  Exec '"$0\NovelForge.exe"'
  ${If} ${Errors}
    !insertmacro StopUpdate "$(ErrLaunch)"
  ${EndIf}
  System::Call 'kernel32::ExitProcess(i 0)'
FunctionEnd

Section
SectionEnd
