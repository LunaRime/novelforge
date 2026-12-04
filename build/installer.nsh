; NovelForge 安装程序自定义脚本（electron-builder nsis.include）
;
; 依赖：NSIS 3.08+（electron-builder 缓存已替换为 3.08）
; — ManifestDPIAwareness 需 NSIS 3.08+（3.0.4.1 不支持，导致高 DPI/渲染模糊）

; 声明 DPI 感知：禁止 Windows 位图拉伸（整个界面模糊的根因），
; 安装界面按真实 DPI 渲染（Per-Monitor V2 最佳）
ManifestDPIAwareness "PerMonitorV2"

; 现代界面字体（Segoe UI 替代 MS Shell Dlg）
!define MUI_FONTNAME "Segoe UI"
!define MUI_FONTSIZE "9"

; 安装进度页只显示实际解包进度，避免更新时出现技术细节列表。
!define MUI_INSTFILESPAGE_SHOWDETAILS nevershow

!ifndef BUILD_UNINSTALLER
  !include FileFunc.nsh
  !include nsDialogs.nsh

  Var DesktopShortcutCheckbox
  Var DesktopShortcutSelected

  ; 应用内更新带 --updated：原安装范围与路径由安装记录决定，跳过范围选择。
  !macro customInstallmode
    ${If} ${isUpdated}
      ${If} $hasPerUserInstallation == "1"
      ${AndIf} $hasPerMachineInstallation == "0"
        StrCpy $isForceCurrentInstall "1"
      ${ElseIf} $hasPerMachineInstallation == "1"
      ${AndIf} $hasPerUserInstallation == "0"
        StrCpy $isForceMachineInstall "1"
      ${EndIf}
    ${EndIf}
  !macroend

  ; 手动打开安装包才显示快捷方式选择；更新时只保留进度页。
  !macro customPageAfterChangeDir
    Page custom DesktopShortcutPageCreate DesktopShortcutPageLeave
    ; 只挂在接下来的安装进度页；手动安装仍显示完整向导控件。
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW UpdateProgressPageShow
  !macroend

  Function UpdateProgressPageShow
    ${GetParameters} $0
    ${GetOptions} $0 "--updated" $1
    ${If} ${Errors}
      Return
    ${EndIf}

    ; 该函数在 MUI 声明变量前编译，用标准控件 ID 获取窗口句柄。
    ; 只隐藏说明与导航；真实解包进度条 1004 不动。
    GetDlgItem $0 $HWNDPARENT 1037
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 1038
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 1256
    ShowWindow $0 ${SW_HIDE}
    ; 同时隐藏脚注背景和分隔线，避免仅隐藏文字后仍有可见残留。
    GetDlgItem $0 $HWNDPARENT 1028
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 1035
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 1045
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 3
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 1
    ShowWindow $0 ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 2
    ShowWindow $0 ${SW_HIDE}
    FindWindow $0 "#32770" "" $HWNDPARENT
    GetDlgItem $1 $0 1006
    ShowWindow $1 ${SW_HIDE}
    GetDlgItem $1 $0 1027
    ShowWindow $1 ${SW_HIDE}
  FunctionEnd

  Function DesktopShortcutPageCreate
    ; 此函数也会被卸载器生成阶段解析，使用无插件的参数读取避免编译期依赖。
    ${GetParameters} $0
    ${GetOptions} $0 "--updated" $1
    ${IfNot} ${Errors}
      Abort
    ${EndIf}

    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}

    ; 卸载器预编译时尚未加载语言宏，直接按 Windows LCID 选择三语文案。
    ${If} $LANGUAGE == 2052
      StrCpy $1 "创建桌面快捷方式"
    ${ElseIf} $LANGUAGE == 1049
      StrCpy $1 "Создать ярлык на рабочем столе"
    ${Else}
      StrCpy $1 "Create a desktop shortcut"
    ${EndIf}
    ${NSD_CreateCheckbox} 0u 16u 100% 24u "$1"
    Pop $DesktopShortcutCheckbox

    ; 修复或手动覆盖时沿用原有快捷方式状态；新安装默认不创建。
    ${If} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
      ${NSD_SetState} $DesktopShortcutCheckbox ${BST_CHECKED}
    ${EndIf}
    nsDialogs::Show
  FunctionEnd

  Function DesktopShortcutPageLeave
    ${NSD_GetState} $DesktopShortcutCheckbox $DesktopShortcutSelected
  FunctionEnd

  ; 上游负责程序和入口登记；只按这次显式选择调整桌面入口。
  !macro customInstall
    ${IfNot} ${isUpdated}
      ${If} $DesktopShortcutSelected == ${BST_CHECKED}
        ${IfNot} ${FileExists} "$newDesktopLink"
          CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
          WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
        ${EndIf}
      ${Else}
        Delete "$newDesktopLink"
      ${EndIf}
    ${EndIf}
  !macroend

  ; 已安装用户的应用内更新完成后直接关闭进度页，不再显示完成向导。
  !macro customFinishPage
    !insertmacro skipPageIfUpdated
    !insertmacro MUI_PAGE_FINISH
  !macroend
!endif
