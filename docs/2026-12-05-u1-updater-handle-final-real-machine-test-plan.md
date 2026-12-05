# U1 独立更新器句柄修正 Windows 真机验收计划

日期：2026-12-05。状态：待批准。依据 `computer-use` 技能，本页是新候选的独立授权单元。此前 N3 中，0.1.17 实际装入但更新器误报失败；[StdUtils 源码](https://raw.githubusercontent.com/lordmulder/stdutils/master/Contrib/StdUtils/src/StdUtils.cpp) 证明插件返回 `hProc:HEX` 令牌，旧代码误当数值句柄。现已只在独立更新器内解析该令牌并 `/WX` 编译。本轮验证已修复的 **0.1.18 已安装应用 → 0.1.19 本地候选**，结束后恢复本机原有 0.1.7 与原文件。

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
| F0 | 原机、候选和备份一致 | 待执行 | |
| F1 | 0.1.18 安装且原路径/入口不变 | 待执行 | |
| F2 | 应用内独立更新、滚动条及新版重启 | 待执行 | |
| F3 | 隔离作品和健康回执正确 | 待执行 | |
| F4 | 原机 0.1.7 与原文件恢复 | 待执行 | |

失败记录：时间、候选 SHA-256、进程和窗口、实际退出/版本、回执阶段、受影响文件和最终恢复状态。
