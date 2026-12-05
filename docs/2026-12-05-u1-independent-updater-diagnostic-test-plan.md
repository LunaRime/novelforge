# U1 独立更新器安装结果误判诊断真机计划

日期：2026-12-05。状态：**× 取消，未执行任何 D0–D3 操作**。本页原拟作为 `computer-use` 技能的独立真机授权单元。重验 N3 中，应用内更新已将程序和卸载登记升级至 0.1.17，独立更新器却提示“安装未完成”且未重启新版，N5 已把本机 0.1.7 和原 1193 文件全部恢复。申请真机诊断后，通过只读检查 StdUtils 插件源码找到了根因：`${StdUtils.ExecShellWaitEx}` 返回的第二值是 `hProc:HEX` 文本令牌，生产更新器把它直接交给 Win32 `WaitForSingleObject` 当数值句柄，导致安装器实际完成却被误判为等待失败。[插件源码](https://raw.githubusercontent.com/lordmulder/stdutils/master/Contrib/StdUtils/src/StdUtils.cpp) 约第 975–1054 行可核对令牌格式与 `WaitForProcEx` 的解析方式；无需再运行本诊断候选。

## 固定资产和诊断差异

| 用途 | 固定路径 | 字节数 | SHA-256 |
| --- | --- | ---: | --- |
| 原版恢复包 | `E:\Projects\NovelForge\repo\release\stable\0.1.7\NovelForge-0.1.7-Installer\NovelForge-0.1.7-Installer.exe` | 229,656,173 | `770e4d6c8556e59b33c9851e16531d935b9e86db2fbc07810a822e710773924b` |
| 基线候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.16\NovelForge-0.1.16-Installer\NovelForge-0.1.16-Installer.exe` | 212,834,636 | `89bfba33084b396eaa5e8cdbf46dc5119ecdbb299b1c96a8895ce44b04fcaacb` |
| 本地目标候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.17\NovelForge-0.1.17-Installer\NovelForge-0.1.17-Installer.exe` | 212,834,553 | `a5bb817ed4845bb829110c73001582e2fa48810ba3b04e12c4dde37ed362e7f1` |
| 临时诊断更新器 | `E:\Projects\NovelForge\cache\u1-updater-diagnostics\NovelForgeUpdater-Diagnostic.exe` | 112,191 | `ae27d0c9b54a7ac794747e0151a3d5c6e7c4e7f622e9613d23e060f9d8ee5c4e` |

诊断更新器由当前 `build/updater.nsi` 用同一 NSIS 及插件编译，`/WX` 通过。它只在失败对话框附加 `[DBG 阶段|返回值0|返回值1|进程句柄]`，在启动、等待、读退出码三处登记阶段；其余控制流、固定路径、散列、安装参数和退出行为与 0.1.16 包内更新器相同。诊断源码及 EXE 均在隔离缓存目录，不作为发布资产。三安装包与诊断 EXE 均未签名；签名和公开发布仍搁置。

原备份 `E:\Projects\NovelForge\cache\u1-2026-12-03-final-backup` 含原 1193 项文件、安装目录、用户目录与快捷方式。原安装位置 `E:\Projects\NovelForge\app`，原程序/卸载登记 0.1.7；桌面快捷方式原 SHA-256 `63bd6ae16339fe0e9a8b39435f99c1d480bc2add189963fe5a725ae03c79bad1`，开始菜单原 SHA-256 `119408df2e946fae3f3a59f94b5e77ced0c87f7fffd355c6a278f19f2deb5b6a`。前轮 N5 已复核原 1193 项不符数 0、安装目录额外文件 0、更新缓存 0 文件、无相关进程。

## 批准后执行步骤

1. **D0 原状与备份。** 只读核对四资产字节与 SHA-256、原 1193 项、程序及卸载登记 0.1.7、安装路径、两个快捷方式、进程和更新缓存。若仅旧日志因保留机制缺失，从原备份恢复同名原文件再复核；其他不符即停止。将当前更新缓存原文件清单及字节备份至 `E:\Projects\NovelForge\cache\u1-2026-12-05-updater-diagnostic-backup`。
2. **D1 安装诊断基线。** 以 `--updated` 运行固定 0.1.16 包，核对退出码、程序及卸载登记 0.1.16、原路径、快捷方式散列不变。失败直接跳 D3。
3. **D2 单次诊断更新。** 只在 `%USERPROFILE%\.novelforge\updates` 写入已核验 0.1.17 安装包的固定启动副本 `NovelForge-Verified-Installer.exe` 和诊断更新器副本 `NovelForgeUpdater.exe`，核对副本 SHA-256。以正确 SHA-256 `a5bb817ed4845bb829110c73001582e2fa48810ba3b04e12c4dde37ed362e7f1`、版本 0.1.17、旧 PID `99999999` 启动诊断更新器。观察独立窗口与色块两帧、安装器进程和结束状态；若报错，仅记录 `[DBG]` 三个值并点击“确定”，不在现场重试。若成功自动启动 0.1.17，只核对版本后关闭应用，不打开任何项目。无论结果，核对程序/卸载登记、进程与缓存，转 D3。
4. **D3 必须恢复。** 关闭本轮相关进程，用已核验原版 0.1.7 包和 `/S /currentuser /D=E:\Projects\NovelForge\app` 恢复原位置，按 D0 清单逐文件恢复变化的原有文件与快捷方式。仅删除 D0 证明原先不存在且本轮创建的固定启动副本、诊断更新器副本和本轮新增更新缓存/快照文件，逐个核对并按精确路径处理；不递归删除用户目录或日志。最终核对原 1193 文件、程序及卸载登记 0.1.7、路径、两入口散列、更新缓存清单和无相关进程，列出清单外文件。

本轮诊断不打开作品或调用 AI。若固定资产或操作范围需要变更，先修订本页并重新取得批准。

## 结果表

| 编号 | 通过标准 | 实测 | 证据 |
| --- | --- | --- | --- |
| D0 | 原机、资产及备份一致 | **× 取消：已从静态源码定位根因，无诊断候选运行。** | 前轮 N5 已恢复原机 |
| D1 | 0.1.16 基线更新且原入口不变 | **× 取消：无需重复安装。** | |
| D2 | 获得具体误判阶段和返回值；观察色块 | **× 取消：插件令牌格式已由源码确认。** | [StdUtils 源码](https://raw.githubusercontent.com/lordmulder/stdutils/master/Contrib/StdUtils/src/StdUtils.cpp) |
| D3 | 原机 0.1.7 和原文件恢复 | **× 取消：本计划未改变本机文件。** | 前轮 N5 原 1193 项不符数 0 |

失败记录：时间、诊断 EXE SHA-256、窗口与进程、`[DBG]` 数值、安装结果、受影响文件和最终恢复状态。
