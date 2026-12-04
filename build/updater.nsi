; 独立更新器：旧应用退出后监督静默 NSIS 安装，并重新启动新版。
; UPDATER_OUT 和 UPDATER_ICON 由构建脚本传入，生成物不提交。
Unicode true
Name "NovelForge"
OutFile "${UPDATER_OUT}"
Icon "${UPDATER_ICON}"
RequestExecutionLevel user
XPStyle on
ShowInstDetails nevershow

!include LogicLib.nsh
!include FileFunc.nsh
!include nsDialogs.nsh
!include WinMessages.nsh
!addincludedir "${UPDATER_INCLUDE_DIR}"
!include StdUtils.nsh
!define PBS_MARQUEE 0x08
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
LangString ErrVersion ${LANG_SIMPCHINESE} "新版版本核对失败，请手动检查安装。"
LangString ErrVersion ${LANG_ENGLISH} "The installed version could not be verified. Check the installation."
LangString ErrVersion ${LANG_RUSSIAN} "Не удалось проверить установленную версию. Проверьте установку."
LangString ErrMissingApp ${LANG_SIMPCHINESE} "新版程序不存在，请手动检查安装。"
LangString ErrMissingApp ${LANG_ENGLISH} "The updated app is missing. Check the installation."
LangString ErrMissingApp ${LANG_RUSSIAN} "Обновленное приложение не найдено. Проверьте установку."
LangString ErrLaunch ${LANG_SIMPCHINESE} "新版已安装，但启动失败。可从开始菜单重新打开。"
LangString ErrLaunch ${LANG_ENGLISH} "The update was installed, but the app did not start. Open it from Start."
LangString ErrLaunch ${LANG_RUSSIAN} "Обновление установлено, но приложение не запустилось. Откройте его из меню «Пуск»."

Var ProgressBar
Var ExpectedHash
Var TargetVersion
Var OldPid
Var InstallerPath
Var OldHandle
Var InstallerHandle
Var WaitTicks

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
FunctionEnd

Function .onUserAbort
  ; 安装期间关闭窗口会让用户误以为已完成，失败由错误对话框显式退出。
  Abort
FunctionEnd

Function UpdatePageCreate
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateProgressBar} 16u 54u 90% 16u ""
  Pop $ProgressBar
  ${NSD_AddStyle} $ProgressBar ${PBS_MARQUEE}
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
  ${NSD_CreateTimer} RunUpdate 50
  nsDialogs::Show
FunctionEnd

Function RunUpdate
  ${NSD_KillTimer} RunUpdate
  SendMessage $ProgressBar ${PBM_SETMARQUEE} 1 40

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
    MessageBox MB_ICONSTOP "$(ErrOldProcess)"
    Quit
  ${EndIf}
FunctionEnd

Function StartInstall
  ; 固定缓存包与旧应用传入的已核验散列必须相同。
  IfFileExists "$InstallerPath" +3 0
    MessageBox MB_ICONSTOP "$(ErrMissing)"
    Quit
  ${StdUtils.HashFile} $0 "SHA2-256" "$InstallerPath"
  ${If} $0 != $ExpectedHash
    MessageBox MB_ICONSTOP "$(ErrHash)"
    Quit
  ${EndIf}

  ; ShellExecuteEx 返回安装器句柄；定时器轮询退出码，界面保持可刷新。
  ${StdUtils.ExecShellWaitEx} $0 $InstallerHandle "$InstallerPath" "open" "/S --updated"
  ${If} $0 != "ok"
    MessageBox MB_ICONSTOP "$(ErrInstall)"
    Quit
  ${EndIf}
  ${NSD_CreateTimer} WaitForInstall 200
FunctionEnd

Function WaitForInstall
  System::Call 'kernel32::WaitForSingleObject(p $InstallerHandle, i 0) i .r0'
  ${If} $0 == 258
    Return
  ${EndIf}
  ${NSD_KillTimer} WaitForInstall
  ${If} $0 != 0
    System::Call 'kernel32::CloseHandle(p $InstallerHandle)'
    MessageBox MB_ICONSTOP "$(ErrInstall)"
    Quit
  ${EndIf}
  System::Call 'kernel32::GetExitCodeProcess(p $InstallerHandle, *i .r0) i .r1'
  System::Call 'kernel32::CloseHandle(p $InstallerHandle)'
  ${If} $1 == 0
  ${OrIf} $0 != 0
    MessageBox MB_ICONSTOP "$(ErrInstall)"
    Quit
  ${EndIf}

  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\61d817f5-a255-522b-af04-cfe67c81ef75" "DisplayVersion"
  ${If} $0 == ""
    ReadRegStr $0 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\61d817f5-a255-522b-af04-cfe67c81ef75" "DisplayVersion"
  ${EndIf}
  ${If} $0 != $TargetVersion
    MessageBox MB_ICONSTOP "$(ErrVersion)"
    Quit
  ${EndIf}
  ReadRegStr $0 HKCU "Software\61d817f5-a255-522b-af04-cfe67c81ef75" "InstallLocation"
  ${If} $0 == ""
    ReadRegStr $0 HKLM "Software\61d817f5-a255-522b-af04-cfe67c81ef75" "InstallLocation"
  ${EndIf}
  ${If} $0 == ""
    MessageBox MB_ICONSTOP "$(ErrMissingApp)"
    Quit
  ${EndIf}
  IfFileExists "$0\NovelForge.exe" +3 0
    MessageBox MB_ICONSTOP "$(ErrMissingApp)"
    Quit
  ClearErrors
  Exec '"$0\NovelForge.exe"'
  ${If} ${Errors}
    MessageBox MB_ICONSTOP "$(ErrLaunch)"
  ${EndIf}
  Quit
FunctionEnd

Section
SectionEnd
