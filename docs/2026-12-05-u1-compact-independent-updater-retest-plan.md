# U1 紧凑独立更新器 Windows 真机重验计划

日期：2026-12-05。状态：待批准，尚未运行。本页为 `computer-use` 技能要求的新授权单元。前轮 [真机计划](2026-12-05-u1-compact-independent-updater-real-machine-test-plan.md) 的 M1 使用普通 `/S` 静默参数，触发手动安装路径的桌面快捷方式选择默认值，导致桌面入口删除；M2–M4 未执行，M5 已完整恢复 0.1.7。本轮基线安装改用已在 0.1.14 真机通过的 `--updated` 路径，实际应用内更新器仍使用自身固定的 `/S --updated` 参数。

## 固定资产和恢复基线

| 用途 | 固定路径 | 字节数 | SHA-256 |
| --- | --- | ---: | --- |
| 原版恢复包 | `E:\Projects\NovelForge\repo\release\stable\0.1.7\NovelForge-0.1.7-Installer\NovelForge-0.1.7-Installer.exe` | 229,656,173 | `770e4d6c8556e59b33c9851e16531d935b9e86db2fbc07810a822e710773924b` |
| 基线候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.16\NovelForge-0.1.16-Installer\NovelForge-0.1.16-Installer.exe` | 212,834,636 | `89bfba33084b396eaa5e8cdbf46dc5119ecdbb299b1c96a8895ce44b04fcaacb` |
| 本地目标候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.17\NovelForge-0.1.17-Installer\NovelForge-0.1.17-Installer.exe` | 212,834,553 | `a5bb817ed4845bb829110c73001582e2fa48810ba3b04e12c4dde37ed362e7f1` |
| 两包内更新器 | 各自便携版 `resources\NovelForgeUpdater.exe` | 112,096 | `68eabf30a38f2505e32696115f4ffc59e289a8d0c092219252faba69d1eb3c07` |

原安装位置为 `E:\Projects\NovelForge\app`。原备份 `E:\Projects\NovelForge\cache\u1-2026-12-03-final-backup` 含 1193 项文件清单、安装目录、用户目录和快捷方式。桌面快捷方式原 SHA-256 `63bd6ae16339fe0e9a8b39435f99c1d480bc2add189963fe5a725ae03c79bad1`，开始菜单快捷方式原 SHA-256 `119408df2e946fae3f3a59f94b5e77ced0c87f7fffd355c6a278f19f2deb5b6a`。前轮 M5 已核对 1193 项不符数 0、安装目录多余文件 0、更新缓存 0 文件、无相关进程。两候选无签名；签名与公开发布继续搁置。

## 批准后执行步骤

1. **N0 原状与备份。** 只读复核三包和更新器的固定长度、SHA-256、签名，原 1193 文件、程序及卸载登记 0.1.7、路径、快捷方式、进程和更新缓存。若仅旧日志因保留机制缺失，只从原备份恢复同名原文件再复核；其他不符即停止。将当时更新缓存文件清单及原字节备份至 `E:\Projects\NovelForge\cache\u1-2026-12-05-compact-updater-retest-backup`；原目录以外不写用户文件。
2. **N1 安装基线候选。** 对固定 0.1.16 包使用 `--updated` 覆盖原安装路径。核对退出码、程序及卸载登记 0.1.16、路径、桌面和开始菜单快捷方式散列，以及安装资源中的更新器字节与散列。若任一不符，跳 N5。
3. **N2 错误散列与界面。** 在固定更新缓存写入已核验 0.1.17 安装包副本、固定启动副本 `NovelForge-Verified-Installer.exe`、`state.json` 和从已安装资源复制的 `NovelForgeUpdater.exe`。回执使用现有 `VerifiedInstallerState` 字段及固定格式 URL `https://github.com/LunaRime/novelforge/releases/download/v0.1.17/NovelForge-0.1.17-Installer.exe`，仅供本地格式验证，不请求网络，不表示已发布。以 64 个 `0` 的错误散列、版本 0.1.17、旧 PID `99999999` 启动。用快照与截图记录品牌标题窗尺寸、滚动色块、无安装向导/关闭入口；确认散列错误后点击“确定”，核对更新器进程以退出码 2 结束，旧版本和固定安装包不变。失败则跳 N5。
4. **N3 应用内更新。** 启动 0.1.16，只打开隔离作品 `E:\Projects\NovelForge\cache\u1-2026-12-03-fixture\U1 升级验收作品`。在更新界面看到本地已核验 0.1.17 后点击“安装”；通过控件快照、截图与只读进程观察记录旧应用退出、独立更新器持续滚动的色块、后台静默安装、无 NSIS 向导以及新版自动打开。核对程序及卸载登记 0.1.17、原路径、两个快捷方式散列保持。失败则跳 N5。
5. **N4 隔离作品与健康。** 只在 N3 通过后检查新版和同一隔离作品的 `U1-2026-12-03-stable-beta` 标记；关闭程序，只读核对 SQLite `user_version=23`、`quick_check=ok`、正文 SHA-256 `0a0a2ca6c72cf6a85cc991b0f310abbb72503b25c5365fa15788f3347ed22273` 和更新尝试回执 `project-ready`。不打开真实作品，不调用 AI。
6. **N5 必须恢复。** 无论结果，关闭本轮相关进程，用已核验原版 0.1.7 包以 `/S /currentuser /D=E:\Projects\NovelForge\app` 恢复原路径，逐文件恢复 N0 清单中变化的原文件、快捷方式、原更新缓存字节。只对 N0 证实原先不存在且本轮创建的 0.1.17 安装包副本、固定启动副本、缓存更新器、`state.json`、`attempt.json`、`download.json` 及本轮新增快照文件按精确路径删除；每个删除前核对属于本轮，不递归删除用户目录或日志。最终核对原 1193 文件、程序及卸载登记 0.1.7、路径、快捷方式散列、缓存清单和无相关进程，列出清单外文件。

若候选字节、操作范围或恢复步骤需要变更，先修订本页并重新申请批准。

## 结果表

| 编号 | 通过标准 | 实测 | 证据 |
| --- | --- | --- | --- |
| N0 | 原机、资产和备份一致 | 待执行 | |
| N1 | 0.1.16 更新路径安装且原入口不变 | 待执行 | |
| N2 | 紧凑窗、滚动色块、散列拦截并退出 | 待执行 | |
| N3 | 应用内独立进程更新并重启 0.1.17 | 待执行 | |
| N4 | 隔离作品与健康回执正确 | 待执行 | |
| N5 | 原机 0.1.7 和原文件恢复 | 待执行 | |

失败记录：时间、步骤、候选 SHA-256、窗口与进程、预期差异、受影响文件和恢复状态。
