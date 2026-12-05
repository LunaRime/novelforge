# U1 独立更新器句柄修正 Windows 真机验收计划

日期：2026-12-05。状态：作者已批准，按 F0–F4 执行。依据 `computer-use` 技能，本页是新候选的独立授权单元。此前 N3 中，0.1.17 实际装入但更新器误报失败；[StdUtils 源码](https://raw.githubusercontent.com/lordmulder/stdutils/master/Contrib/StdUtils/src/StdUtils.cpp) 证明插件返回 `hProc:HEX` 令牌，旧代码误当数值句柄。现已只在独立更新器内解析该令牌并 `/WX` 编译。本轮验证已修复的 **0.1.18 已安装应用 → 0.1.19 本地候选**，结束后恢复本机原有 0.1.7 与原文件。

## 固定资产与恢复基线

| 用途 | 固定路径 | 字节数 | SHA-256 |
| --- | --- | ---: | --- |
| 原版恢复包 | `E:\Projects\NovelForge\repo\release\stable\0.1.7\NovelForge-0.1.7-Installer\NovelForge-0.1.7-Installer.exe` | 229,656,173 | `770e4d6c8556e59b33c9851e16531d935b9e86db2fbc07810a822e710773924b` |
| 已安装基线候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.18\NovelForge-0.1.18-Installer\NovelForge-0.1.18-Installer.exe` | 212,830,944 | `d4fcb1efe9599f87bbf68b699857b0e5f6529a14d4aadb49af93f477b276a6ca` |
| 本地更新目标候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.19\NovelForge-0.1.19-Installer\NovelForge-0.1.19-Installer.exe` | 212,831,337 | `a4216058c02dca32abb3942a0ea21f10d50ce8156956d5566baeb55a00fbfe91` |
| 两包内独立更新器 | 各自便携版 `resources\NovelForgeUpdater.exe` | 112,162 | `dbf64f6ba1293a3442ca676529b93005016ee5aa738c4fe1da2a29620093b2b1` |

两候选均已完成 Windows 完整构建、ASAR 审计和各自 4 项更新资产的字节及 SHA-256 校验，包内更新器完全一致，两个版本清单恢复为 0.1.7。三安装包为 `NotSigned`；签名与公开发布继续搁置。原安装位置 `E:\Projects\NovelForge\app`，原备份 `E:\Projects\NovelForge\cache\u1-2026-12-03-final-backup` 含 1193 项文件、安装目录、用户目录和快捷方式。桌面快捷方式原 SHA-256 `63bd6ae16339fe0e9a8b39435f99c1d480bc2add189963fe5a725ae03c79bad1`，开始菜单原 SHA-256 `119408df2e946fae3f3a59f94b5e77ced0c87f7fffd355c6a278f19f2deb5b6a`。N5 已逐项确认原 1193 项、安装目录额外文件 0、更新缓存文件 0、无相关进程。

## 批准后执行步骤

1. **F0 原状与备份。** 只读复核三安装包和两更新器的固定字节、SHA-256、签名，原 1193 文件、程序与卸载登记 0.1.7、路径、快捷方式、相关进程和更新缓存。若仅旧日志因保留机制缺失，只从原备份恢复同名原文件再复核；其他不符即停止。将当时更新缓存清单与原字节备份至 `E:\Projects\NovelForge\cache\u1-2026-12-05-handle-final-backup`。
2. **F1 安装基线候选。** 用固定 0.1.18 安装包的 `--updated` 模式覆盖原位置，核对退出码、程序与卸载登记 0.1.18、原路径、两快捷方式散列和安装资源中的更新器散列。失败则跳 F4。
3. **F2 应用内独立更新。** 仅在固定更新缓存中写入已核验 0.1.19 安装包副本、固定启动副本 `NovelForge-Verified-Installer.exe`、符合现有 `VerifiedInstallerState` 字段的 `state.json`；回执 URL 为固定格式 `https://github.com/LunaRime/novelforge/releases/download/v0.1.19/NovelForge-0.1.19-Installer.exe`，仅用于本地格式验证，不请求网络、不表示已发布。启动已安装 0.1.18，只打开隔离作品 `E:\Projects\NovelForge\cache\u1-2026-12-03-fixture\U1 升级验收作品`，核对本地回执目标为 0.1.19、应用显示可更新，再点击应用内“立即重启”。用窗口快照、至少两帧截图和只读进程观察记录旧应用退出、独立 425×175 左右的品牌进度窗、苔绿块持续移动、无向导/关闭入口、静默安装器结束和新版自动打开。核对程序与卸载登记 0.1.19、路径和两快捷方式不变、没有错误框。若失败，记录实际状态并跳 F4。
4. **F3 隔离作品与健康。** 仅在 F2 通过后检查新版和同一隔离作品正文标记 `U1-2026-12-03-stable-beta`。关闭程序后只读核对 SQLite `user_version=23`、`quick_check=ok`、正文 SHA-256 `0a0a2ca6c72cf6a85cc991b0f310abbb72503b25c5365fa15788f3347ed22273` 及更新尝试回执 `project-ready`。不打开真实作品，不调用 AI。
5. **F4 必须恢复。** 无论结果，关闭本轮相关进程，用已核验原版 0.1.7 包及 `/S /currentuser /D=E:\Projects\NovelForge\app` 恢复。按 F0 原清单逐文件恢复变化的用户文件和两个快捷方式；仅删除 F0 证明原先不存在且本轮明确创建的 0.1.19 安装包副本、固定启动副本、缓存更新器、`state.json`、`attempt.json`、`download.json` 及本轮生成的快照文件。每个目标先核对确属本轮且位于固定更新缓存，按精确路径处理，不递归删除用户目录或日志。最终核对原 1193 文件、程序与卸载登记 0.1.7、路径、两入口散列、更新缓存清单、无相关进程，并列出原清单外文件。

本轮不重测已在 N2 通过的错误散列拦截；此次代码只改散列校验之后的安装器句柄处理。手动双击安装包的桌面快捷方式选项已在先前 J1 真机验收。若固定资产、操作范围或恢复步骤需要变更，先修订本页并重新申请批准。

## 结果表

| 编号 | 通过标准 | 实测 | 证据 |
| --- | --- | --- | --- |
| F0 | 原机、候选和备份一致 | **通过。** 三安装包与两份更新器字节/散列一致，三安装包 `NotSigned`；原 1193 项不符数 0，程序/卸载登记 0.1.7、原路径、两个快捷方式散列正确，无相关进程。原更新缓存 0 文件，已写独立备份清单。 | 原 `u1-2026-12-03-final-backup/manifest.json`；`u1-2026-12-05-handle-final-backup/updates-manifest.json` |
| F1 | 0.1.18 安装且原路径/入口不变 | **通过。** 固定候选 `--updated` 退出码 0；程序/卸载登记 0.1.18，安装路径与两快捷方式散列保持。安装资源中的独立更新器 112,162 字节、SHA-256 与候选一致，无相关进程。 | 安装器 PID 9628；更新器 SHA-256 `dbf64f6ba1293a3442ca676529b93005016ee5aa738c4fe1da2a29620093b2b1` |
| F2 | 应用内独立更新、滚动条及新版重启 | **通过。** 0.1.18 打开隔离作品后显示“可重启更新”，点击“立即重启”即退出旧进程；独立更新窗约 425×175，只有品牌标题和苔绿滚动条，连续截图中滚动块从左向右移动，无安装向导或可用关闭入口。静默安装结束后更新器退出，新版自动打开，程序/卸载登记均为 0.1.19，安装路径和两快捷方式散列不变，未出现错误框；回执进入 `renderer-ready`。 | 更新尝试 ID `6e67b272-4c3c-45fb-8f82-add23c83396f`；程序版本 `0.1.19.0`；桌面/开始菜单 SHA-256 `63bd6ae1…bad1` / `119408df…b6a`；两帧窗口截图现场核验。 |
| F3 | 隔离作品和健康回执正确 | **通过。** 新版从“最近项目”重新打开同一隔离作品，正文标记仍可见；关闭程序后只读核对 SQLite `user_version=23`、`quick_check=ok`、正文 SHA-256 与预期一致，更新尝试回执为 `project-ready`。 | `.novelforge/vela.db`；正文 SHA-256 `0a0a2ca6c72cf6a85cc991b0f310abbb72503b25c5365fa15788f3347ed22273`；`attempt.json`。 |
| F4 | 原机 0.1.7 与原文件恢复 | **通过（按获批修订的可逆隔离方式）。** 原版安装器 SHA-256 与固定资产相符，静默恢复退出码 0；8 个变化的用户文件从原备份校验后恢复，1193 项全量散列不符 0、安装目录额外文件 0。两个快捷方式原散列恢复；程序/卸载登记为 0.1.7，原路径不变，无相关进程。9 个本轮创建的更新缓存文件逐个移至隔离备份并逐一核验散列，缓存文件 0。原清单外用户文件 3 个（`learning-budget.db`、`logs/vela-2026-12-04.log`、`logs/vela-2026-12-05.log`）保留。 | 恢复安装器 PID 19756；`u1-2026-12-03-final-backup/manifest.json`；`u1-2026-12-05-handle-final-backup/quarantined-updates-manifest.json`（9 项，SHA-256 `81bc8025fd752a5ae3822a0d134ad7ebd7cc1844c930f35ea3229c39247c2d24`）。 |

失败记录：时间、候选 SHA-256、进程和窗口、实际退出/版本、回执阶段、受影响文件和最终恢复状态。

## F4 缓存清理修订（作者已批准并执行）

原版 0.1.7 已用固定恢复包静默装回，退出码 0；8 个变化的用户文件已从原备份逐项核对散列并恢复，原 1193 项全量散列一致，安装目录额外文件 0，无相关进程。原版安装器重建的两个快捷方式也已从已核验备份恢复。更新缓存仍有本轮创建的 9 个文件；自动审批审查以 `blocked by policy` 拒绝批量及单文件 `Remove-Item`，未删除任何缓存文件。

作者已批准本修订。F4 后续改为**逐个固定路径、可逆移动**：先记录 9 个文件的名称、字节和散列，再将以下清单中的文件分别移动至 `E:\Projects\NovelForge\cache\u1-2026-12-05-handle-final-backup\quarantined-updates` 下相同相对路径；移动前核对更新回执 ID `6e67b272-4c3c-45fb-8f82-add23c83396f`、目标 0.1.19、快照散列 `e7819a811b4cfc3e150ef7c1c2ca6659d1ac239fd722e2e2dee0eb4a37cf77c9`，且缓存实际文件集与清单完全一致。实际逐文件移动完成，未覆盖备份文件；缓存文件数 0、隔离备份 9 文件散列一致、原 1193 项及两快捷方式散列、原程序/卸载登记 0.1.7、无相关进程均复核通过。

固定清单：`attempt.json`、`NovelForge-0.1.19-Installer.exe`、`NovelForge-Verified-Installer.exe`、`NovelForgeUpdater.exe`、`state.json`、`project-snapshots/9a466454-59f0-48a1-b2de-f2237afff38c.db`、同名前缀的 `.db.tmp-shm`、`.db.tmp-wal`、`.json`。原缓存 F0 为 0 文件，本轮没有 `download.json`。
