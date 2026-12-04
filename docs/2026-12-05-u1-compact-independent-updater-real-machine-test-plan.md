# U1 紧凑独立更新器 Windows 真机验收计划

日期：2026-12-05。状态：作者已批准，按 M0–M5 执行。依据 `computer-use` 技能，本页是新候选的独立授权单元。目标是验证收窄后的品牌进度窗、滚动色块、错误退出、应用内更新交接及新版重启；结束时恢复本机原有 0.1.7 和原文件。

## 固定资产与原机基线

| 用途 | 固定路径 | 字节数 | SHA-256 |
| --- | --- | ---: | --- |
| 官方原版恢复包 | `E:\Projects\NovelForge\repo\release\stable\0.1.7\NovelForge-0.1.7-Installer\NovelForge-0.1.7-Installer.exe` | 229,656,173 | `770e4d6c8556e59b33c9851e16531d935b9e86db2fbc07810a822e710773924b` |
| 已安装基线候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.16\NovelForge-0.1.16-Installer\NovelForge-0.1.16-Installer.exe` | 212,834,636 | `89bfba33084b396eaa5e8cdbf46dc5119ecdbb299b1c96a8895ce44b04fcaacb` |
| 本地更新目标候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.17\NovelForge-0.1.17-Installer\NovelForge-0.1.17-Installer.exe` | 212,834,553 | `a5bb817ed4845bb829110c73001582e2fa48810ba3b04e12c4dde37ed362e7f1` |
| 两包内独立更新器 | 各自便携版 `resources\NovelForgeUpdater.exe` | 112,096 | `68eabf30a38f2505e32696115f4ffc59e289a8d0c092219252faba69d1eb3c07` |

两份候选已完整构建，ASAR 审计和各自 4 项更新资产的长度、SHA-256 校验通过；版本清单已恢复，安装包均为 `NotSigned`。签名与公开发布搁置。本机原安装位置 `E:\Projects\NovelForge\app`，程序及卸载登记为 0.1.7，原备份 `E:\Projects\NovelForge\cache\u1-2026-12-03-final-backup` 的 1193 项清单在 2026-12-05 复核不符数为 0。桌面快捷方式 SHA-256 `63bd6ae16339fe0e9a8b39435f99c1d480bc2add189963fe5a725ae03c79bad1`，开始菜单快捷方式 SHA-256 `119408df2e946fae3f3a59f94b5e77ced0c87f7fffd355c6a278f19f2deb5b6a`。当前 `%USERPROFILE%\.novelforge\updates` 为空。原备份中的安装目录、用户目录和快捷方式只用于恢复本次改变的原文件；原清单外日志保留。

## 批准后执行步骤

1. **M0 复核与备份。** 再次只读核对三包和两更新器的字节、SHA-256、签名；复核原 1193 文件、版本、路径、两个快捷方式、进程和更新缓存。若仅旧日志因保留机制缺失，仅从原备份恢复同名原文件并复核；其他原文件不符则停止候选。将当时更新缓存的文件列表与原字节保存至 `E:\Projects\NovelForge\cache\u1-2026-12-05-compact-updater-backup`，并记录原有文件清单。未核对通过不安装候选。
2. **M1 安装基线候选。** 关闭本轮 NovelForge 后，对固定 0.1.16 包使用 `/S /currentuser /D=E:\Projects\NovelForge\app` 安装；核对退出码、程序和卸载登记 0.1.16、安装路径、快捷方式以及安装资源中的更新器散列。失败则直接执行 M5。
3. **M2 散列负向用例与窗口。** 仅在 `%USERPROFILE%\.novelforge\updates` 写入固定 0.1.17 安装包副本、固定启动副本 `NovelForge-Verified-Installer.exe`、`state.json` 及从已安装资源复制的 `NovelForgeUpdater.exe`。`state.json` 使用现有 `VerifiedInstallerState` 字段和固定格式 URL `https://github.com/LunaRime/novelforge/releases/download/v0.1.17/NovelForge-0.1.17-Installer.exe`；该 URL 仅用于本地回执格式验证，不请求网络，也不代表已发布。以 64 个 `0` 的错误散列、版本 0.1.17、旧 PID `99999999` 启动缓存更新器。用窗口快照及截图核对紧凑标题窗、品牌滚动色块、无向导导航与关闭入口；确认弹出散列错误后点击“确定”，核对独立进程退出码 2、窗口消失、0.1.16 未变，缓存安装包保留。若失败，记录实际状态并转 M5。
4. **M3 应用内更新。** 启动已安装的 0.1.16，仅打开 `E:\Projects\NovelForge\cache\u1-2026-12-03-fixture\U1 升级验收作品`。在应用更新界面看到本地已核验 0.1.17 后点击“安装”。通过快照、截图和只读进程观察记录旧应用退出、独立 `NovelForgeUpdater.exe` 窗口与持续移动的色块、无 NSIS 向导、静默安装器退出、独立进程退出和新版自动打开。核对程序及卸载登记 0.1.17、原安装位置、快捷方式不变。失败则记录并转 M5。
5. **M4 隔离作品与健康。** 仅在 M3 通过后检查新版界面及同一隔离作品正文标记 `U1-2026-12-03-stable-beta`。关闭程序后只读核对 SQLite `user_version=23`、`quick_check=ok`、正文 SHA-256 `0a0a2ca6c72cf6a85cc991b0f310abbb72503b25c5365fa15788f3347ed22273`，检查更新尝试回执推进至 `project-ready`。不打开真实作品，不调用 AI。
6. **M5 必须恢复。** 无论结果，关闭本轮 NovelForge、更新器和安装器；用已核验原版 0.1.7 包及 `/S /currentuser /D=E:\Projects\NovelForge\app` 恢复。逐文件恢复 M0 清单中变化的原文件、快捷方式和更新缓存原字节；仅删除 M0 证明原先不存在且本轮明确创建的 0.1.17 安装包副本、固定启动副本、缓存更新器、`state.json`、`attempt.json`、`download.json` 及本轮新增快照文件。每个目标先核对确为本轮生成，按精确路径处理；不递归删除用户目录或日志。最终核对原 1193 文件、程序及卸载登记 0.1.7、路径、快捷方式散列、更新缓存清单和无相关进程，并列出清单外新增文件。

本轮不重复手动双击安装包时的桌面快捷方式选项；该路径已在 0.1.12 的 J1 真机验收通过。若候选散列、操作范围或恢复步骤需变更，先修订本页并重新申请批准。

## 结果表

| 编号 | 通过标准 | 实测 | 证据 |
| --- | --- | --- | --- |
| M0 | 原机、资产和备份一致 | **通过。** 0.1.7 原包、0.1.16/0.1.17 候选及两份更新器的字节和散列一致；两候选 `NotSigned`。原 1193 项不符数 0、0.1.7 程序及卸载登记/路径正确、桌面和开始菜单入口散列一致、无相关进程。原更新缓存 0 文件，已独立记录。 | 原清单 `u1-2026-12-03-final-backup/manifest.json`；`u1-2026-12-05-compact-updater-backup/updates-manifest.json` |
| M1 | 0.1.16 安装并保持原路径 | **×。** `/S /currentuser /D=E:\Projects\NovelForge\app` 退出码 0，程序/卸载登记 0.1.16、原安装路径和更新器 112,096 字节、SHA-256 均正确；但桌面快捷方式消失，开始菜单快捷方式散列改为 `1a425df41bec8ba0b7aff8647a89907f8b9cd72e273fc4963f68edf57069e451`，未达到保留入口要求。按计划直接执行 M5。 | 安装器 PID 15252；原快捷方式散列见基线 |
| M2 | 品牌紧凑窗、错误散列拦截并退出 | **跳过：M1 失败。** | |
| M3 | 应用内更新由独立进程完成并重启 0.1.17 | **跳过：M1 失败。** | |
| M4 | 隔离作品与健康回执正常 | **跳过：M1 失败。** | |
| M5 | 原机 0.1.7 和原文件恢复 | **通过。** 原版包 `/S /currentuser /D=E:\Projects\NovelForge\app` 退出码 0；从原备份恢复两个快捷方式。原 1193 项不符数 0，安装目录额外文件 0，缓存文件 0；程序/卸载登记均为 0.1.7，安装路径和快捷方式散列与原值一致，无 NovelForge/更新器进程。 | 原版恢复安装器 PID 360；原清单与两个快捷方式 SHA-256 |

失败记录：时间、步骤、候选 SHA-256、实际窗口与进程、预期差异、受影响文件、最终恢复状态。
