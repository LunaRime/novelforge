# U1 独立更新进程 Windows 真机验收计划

日期：2026-12-04。状态：待作者批准。本页是新的 `computer-use` 授权单元；批准前不运行候选安装包、独立更新器或桌面交互。目标是在本机完成 **0.1.14 已安装版 → 0.1.15 本地候选** 的应用内安装交接，最后恢复原有 0.1.7。

## 固定资产与基线

| 用途 | 固定路径 | 字节数 | SHA-256 |
| --- | --- | ---: | --- |
| 官方原版恢复包 | `E:\Projects\NovelForge\repo\release\stable\0.1.7\NovelForge-0.1.7-Installer\NovelForge-0.1.7-Installer.exe` | 229,656,173 | `770e4d6c8556e59b33c9851e16531d935b9e86db2fbc07810a822e710773924b` |
| 独立更新器基线包 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.14\NovelForge-0.1.14-Installer\NovelForge-0.1.14-Installer.exe` | 212,832,080 | `aa537fbd4294ee7ddd3a4d091cebab2cc7f18ecec3643f9a1faf7b97852c6d95` |
| 本地升级目标包 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.15\NovelForge-0.1.15-Installer\NovelForge-0.1.15-Installer.exe` | 212,832,235 | `e4cd4fb9ca99a774551f6800c2860feb6219da79adcc08f606eb6c8acdbf9d36` |
| 两包内独立更新器 | 各自便携版的 `resources\NovelForgeUpdater.exe` | 111,730 | `b455d008b08316eb7c6594153e073e4ddf99687a4f034abab40bd54dbb12e051` |

三包均为 `NotSigned`；签名和公开发布继续搁置。两份候选同次完整构建、ASAR 审计及安装包、blockmap、便携包清单核验通过，包内可列出独立更新器，构建版本清单已恢复 0.1.7。原机安装位置 `E:\Projects\NovelForge\app`；预期原版程序 0.1.7.0、卸载项 0.1.7，桌面快捷方式 SHA-256 `63bd6ae16339fe0e9a8b39435f99c1d480bc2add189963fe5a725ae03c79bad1`，开始菜单快捷方式 SHA-256 `119408df2e946fae3f3a59f94b5e77ced0c87f7fffd355c6a278f19f2deb5b6a`。原备份 `E:\Projects\NovelForge\cache\u1-2026-12-03-final-backup` 含安装目录、用户目录和 1193 项文件清单；原清单外的日志保留。

## 批准后执行步骤

1. **L0 原状和备份。** 只读复核三包和两个更新器的长度、SHA-256、签名状态；逐项比对原 1193 个文件、卸载登记、安装路径、两个快捷方式和 NovelForge 进程。任一原始项不符即停止候选。将当前 `%USERPROFILE%\.novelforge\updates` 的文件列表和各文件字节备份到 `E:\Projects\NovelForge\cache\u1-2026-12-04-independent-updater-backup`，记录清单，后续只按该清单恢复；不删除用户目录。
2. **L1 安装带更新器的基线版。** 原应用关闭后，用固定 0.1.14 包的参数数组 `--updated` 覆盖原安装路径。核对退出码、程序 0.1.14.0、卸载项 0.1.14、路径及两个快捷方式散列；核对安装目录 `resources\NovelForgeUpdater.exe` 与固定 SHA-256。失败则跳到 L5。
3. **L2 本地验收回执与负向校验。** 只在 `%USERPROFILE%\.novelforge\updates` 写入固定的 0.1.15 安装包副本和 `state.json`：版本、文件名、字节数、SHA-256、固定格式的 `https://github.com/LunaRime/novelforge/releases/download/v0.1.15/NovelForge-0.1.15-Installer.exe` URL 及其余现有状态字段。该 URL **仅作本地回执格式测试，不请求网络，也不表示已发布**。先将已核验 0.1.15 包复制到固定启动路径 `NovelForge-Verified-Installer.exe`，从已安装资源复制更新器到固定缓存路径，以 64 个 `0` 的错误散列、版本 0.1.15 和不存在的旧 PID `99999999` 启动。预期显示品牌进度窗口后报告散列失败并退出；程序、卸载项仍为 0.1.14，安装包与备份仍在。若出现安装或其他异常，停止后跳 L5。
4. **L3 应用内点击安装。** 启动已安装 0.1.14，只打开 `E:\Projects\NovelForge\cache\u1-2026-12-03-fixture\U1 升级验收作品`。在应用更新界面看到本地已核验 0.1.15 后点击“安装”。截图和控件树记录旧应用退出、独立 `NovelForgeUpdater.exe` 窗口、滚动进度条及无导航/关闭入口；只读观察独立更新器与静默安装器进程。等待独立进程核对完成并自动打开新版应用。预期程序 0.1.15.0、卸载项 0.1.15、原安装路径、两个快捷方式散列保持；没有 NSIS 安装向导。若失败，记录窗口、错误和进程状态，跳 L5。
5. **L4 隔离作品与健康。** 仅在 L3 通过后，确认新版界面和同一隔离作品正文、`U1-2026-12-03-stable-beta` 标记；关闭程序后只读核对 SQLite `user_version=23`、`quick_check=ok`、正文 SHA-256 `0a0a2ca6c72cf6a85cc991b0f310abbb72503b25c5365fa15788f3347ed22273`，核对更新尝试回执推进到 `project-ready`。不打开真实作品，不调用 AI。
6. **L5 必须恢复。** 无论前面结果如何，关闭本轮 NovelForge/更新器进程，再用已核验官方 0.1.7 包恢复原安装路径。按 L0 清单逐文件恢复变化的原有文件、两个快捷方式、卸载登记和此前更新缓存字节；只删除经 L0 证明原本不存在、且在本轮列名创建的安装包副本、启动副本、更新器和状态文件，不递归删除用户目录或日志。最后逐项核对原 1193 文件、程序 0.1.7.0、卸载项 0.1.7、安装路径、两个快捷方式散列与无 NovelForge 进程，列出清单外新增文件。

本计划不重复测试手动双击安装包时的桌面快捷方式选项；该路径在 0.1.12 的 J1 真机检查已通过，本轮仅改应用内独立更新交接。若候选 SHA-256、恢复步骤或操作范围需要变更，先修订本页并重新取得批准。

## 结果表

| 编号 | 通过标准 | 实测 | 证据 |
| --- | --- | --- | --- |
| L0 | 资产、原机和备份一致 | 待执行 | 文件清单、签名状态、进程 |
| L1 | 0.1.14 带更新器并保持原安装路径 | 待执行 | 退出码、版本、包内更新器散列 |
| L2 | 错误散列被更新器拦截，旧版不变 | 待执行 | 窗口、进程、版本、缓存 |
| L3 | 应用内点击由独立进程安装并重启 0.1.15 | 待执行 | 截图、控件树、进程、版本 |
| L4 | 隔离作品与健康回执正确 | 待执行 | UI、SQLite、尝试回执 |
| L5 | 原机 0.1.7 与原文件完整恢复 | 待执行 | 1193 项复核、入口散列 |

失败记录：时间、步骤、候选 SHA-256、实际控件/进程、预期差异、受影响文件、最终恢复状态。
