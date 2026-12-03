# U1 Windows stable/beta 候选真机验收计划

日期：2026-12-03。状态：作者已批准原文档及修正 beta 资产路径后的步骤；W1–W6 已执行，原安装及原有用户文件已恢复并复核。此计划只覆盖本机手动 NSIS 覆盖、数据核对与恢复，不代表公开 Release 自动发现或签名验收。

## 环境与资产

- 当前 Windows 桌面已有 NovelForge 0.1.7，安装位置和用户数据需在执行前重新读取。Docker Desktop 是 Linux 容器；本机 Windows Sandbox 可执行文件不存在。
- 使用独立测试作品，不打开真实作品，不调用 AI/Embedding API。每次安装前确认所有 NovelForge 进程和项目写入已停止。
- 备份目标固定为 `E:\Projects\NovelForge\cache\u1-2026-12-03-real-machine-backup`，保留安装目录、用户数据、卸载项与快捷方式的逐文件清单及 SHA-256；执行后保留备份供作者复查。
- 以下候选是同一 U1 工作树的**不发布、无签名**构建；两份 package 清单构建后已逐字节恢复至 0.1.7。执行前必须重验实际文件字节和 SHA-256，任何不符即停止。

| 资产 | 路径 | 字节数 | SHA-256 | Authenticode |
| --- | --- | ---: | --- | --- |
| 官方 stable 0.1.7 回退包 | `E:\Projects\NovelForge\repo\release\stable\0.1.7\NovelForge-0.1.7-Installer\NovelForge-0.1.7-Installer.exe` | 229,656,173 | `770e4d6c8556e59b33c9851e16531d935b9e86db2fbc07810a822e710773924b` | 待重验 |
| 官方 beta 0.1.7-beta.3 基线包 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\logs\tmp\u1-beta-legacy\NovelForge-0.1.7-beta.3-Installer.exe` | 236,944,144 | `2f05e66d77426b47649e527d59fa6936f1b781e22e603263af2a8efea27e9097` | NotSigned |
| U1 stable 候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.9\NovelForge-0.1.9-Installer\NovelForge-0.1.9-Installer.exe` | 212,728,783 | `725a4023ad1757149dbedf158d3cbb7f4127e951e1aed124d48cf9223258af85` | NotSigned |
| U1 beta 候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\beta\0.1.9-beta.1\NovelForge-0.1.9-beta.1-Installer\NovelForge-0.1.9-beta.1-Installer.exe` | 212,726,790 | `95442db0264d9f2f7bc2f166a1af2af6aab586dec6be131429acaa6ef777ee46` | NotSigned |

同名排除文件：主项目 `release/beta/0.1.7-beta.3/...exe` 实测 252,699,451 字节、SHA-256 `529db2a58e6fbff4d418b7fac64b311a6ce0ae3d19b26c19ecee6fee54755634`，**不等于公开 Release 资产**，不得用于 beta 基线。修正后的 `logs/tmp/u1-beta-legacy` 文件已重验字节和 SHA-256 与公开记录一致。

## 批准后的操作范围

1. **基线与备份。** 关闭 NovelForge，读取实际安装位置、版本、卸载项、快捷方式和 `%USERPROFILE%\.novelforge`。逐文件复制上述安装目录与用户数据，并导出卸载项/快捷方式；生成清单及 SHA-256 后复核。测试作品新建在 `E:\Projects\NovelForge\cache\u1-2026-12-03-fixture`；只在该作品中保存配置和正文。
2. **stable 覆盖与取消。** 对四个安装包重验名称、字节、SHA-256 与签名状态；核对 stable 候选 `latest.yml` 和 `update-assets.json`。先启动 stable 候选安装器并在最后确认前取消，确认旧程序和测试作品不变；再运行同一包覆盖现有目录。启动候选、打开测试作品，核对程序版本、已保存正文与设置、卸载项和快捷方式，记录升级前后用户数据与正文 hash。
3. **恢复 stable 基线。** 关闭候选，运行已核验的官方 0.1.7 安装器恢复程序；如旧包拒绝降级，停止后续操作并保留备份现场。逐文件恢复**发生变化的**用户数据、卸载项与快捷方式，复核基线清单，不递归删除整个用户数据目录。
4. **beta 覆盖。** 关闭程序，先运行已核验的官方 `0.1.7-beta.3` 安装器，再用独立测试作品确认 beta 基线；核对 beta 候选 `beta.yml` 和 `update-assets.json`，运行候选 `0.1.9-beta.1` 覆盖同一目录。启动并检查版本、正文、设置和卸载项。此项只检验手动 NSIS 覆盖，**不声称旧 beta 自动发现新版**。
5. **最终恢复。** 关闭 beta 候选，运行官方 stable 0.1.7 包恢复原程序，再按备份逐文件恢复变更项，复核安装目录、用户数据、卸载项、快捷方式及关键 SHA-256。保留全部候选、测试作品、日志和备份；不发布 Release，不清理真实作品。

若出现未列出的提权、真实项目迁移、数据清理、安装器无法回退或散列不一致，立即停止并记录现场，不继续覆盖。所有桌面点击仅限上述窗口流程。

## 结果记录

| 编号 | 通过标准 | 实测结果 | 证据路径 |
| --- | --- | --- | --- |
| W1 | 基线、四包及备份逐项核验一致 | 通过：现有安装 `E:\Projects\NovelForge\app` 为 0.1.7；四包字节数与 SHA-256 均与表中一致，Authenticode 均为 `NotSigned`；安装目录和用户数据 1195 个文件、725,479,300 字节复制后源/副本 SHA-256 全部相等，卸载项和两个快捷方式已备份。stable/beta 各自 `update-assets.json` 与同次构建四资产复核通过。 | `E:\Projects\NovelForge\cache\u1-2026-12-03-real-machine-backup\manifest.json`、`uninstall.reg`、`shortcuts`；候选目录内 `update-assets.json` |
| W2 | stable 取消安装后旧版和测试正文不变 | 通过：0.1.9 安装器选择“仅为我安装”，目标显示 `E:\Projects\NovelForge\app`；在“安装(I)”前点击“取消(C)”。安装器退出后主程序 SHA-256 与备份相同，卸载项仍为 0.1.7，测试草稿正文 SHA-256 仍为 `0a0a2ca6c72cf6a85cc991b0f310abbb72503b25c5365fa15788f3347ed22273`。 | 本文 W1 备份清单；测试库 `.novelforge/vela.db` |
| W3 | stable 覆盖后版本、正文、设置与卸载项一致 | 通过：0.1.9 安装器完成覆盖，仍使用 `E:\Projects\NovelForge\app`；卸载项 `DisplayVersion=0.1.9`，主程序产品版本 `0.1.9.0`，两个快捷方式存在。候选启动并打开独立测试作品，状态栏显示 0.1.9，草稿箱 1 章及第 1 章 v1 可打开，小说配置显示 `验收测试`。关闭后测试草稿正文 SHA-256 与 W2 相同，SQLite `quick_check=ok`。 | `E:\Projects\NovelForge\cache\u1-2026-12-03-fixture\U1 升级验收作品\.novelforge\vela.db`；HKCU 卸载项 |
| W4 | stable 回退后基线逐项恢复 | 通过：官方 0.1.7 安装器覆盖回原目录，卸载项及主程序产品版本均恢复为 0.1.7。与 W1 清单对比，安装目录原有文件全部同散列；用户数据有 2 个变更文件和 1 个被日志轮转移除的旧文件，已逐文件从备份恢复并复核，两个快捷方式亦恢复原始字节。原有安装与用户文件散列不符数为 0。测试期间新增 1 个日志文件保留作证据，未递归清理。 | `E:\Projects\NovelForge\cache\u1-2026-12-03-real-machine-backup\stable-rollback-diff.json`、`manifest.json` |
| W5 | beta 基线到 beta 候选手动覆盖保留测试数据 | 通过：公开 0.1.7-beta.3 基线建出的独立 v22 测试库可显示第 1 章草稿；0.1.9-beta.1 候选安装器覆盖同一目录后，卸载项为 `0.1.9-beta.1`，主程序产品版本 `0.1.9.0`。候选打开该作品并显示草稿及 `genre=beta验收测试`；数据库按新版迁移至 v23，正文 SHA-256 仍为 `b028a4f6569aabdad05afc7b49d76a8bbcb01504683d00e916421f8e75190011`，`quick_check=ok`。这是手动覆盖验收，不代表旧 beta 自动发现新版。 | `E:\Projects\NovelForge\cache\u1-2026-12-03-fixture\U1 beta 升级验收作品\.novelforge\vela.db`；HKCU 卸载项 |
| W6 | 最终 0.1.7 与用户数据逐项恢复 | 通过：官方 stable 0.1.7 安装器覆盖后，卸载项为 0.1.7，主程序产品版本 `0.1.7.0`，NovelForge 进程为 0。对 W1 的 1195 项清单逐项重算，原安装和用户文件不符数为 0；2 个变更用户文件、1 个轮转旧日志及两个快捷方式逐个从备份恢复，快捷方式与原件 SHA-256 相同。卸载注册项唯一差异为旧 `InstallDate` 被安装器移除，导入已备份的该注册项后重新导出，字节级相等。测试产生的新日志保留作证据，两个隔离测试作品也保留在 cache；未打开或迁移真实作品。 | `E:\Projects\NovelForge\cache\u1-2026-12-03-real-machine-backup\final-rollback-diff.json`、`manifest.json`、`uninstall.reg`、`final-uninstall.reg` |

失败记录：时间、步骤、安装包 SHA-256、预期与实际、日志或截图路径、备份完整性、停止位置与恢复状态。

测试作品基线：`E:\Projects\NovelForge\cache\u1-2026-12-03-fixture\U1 升级验收作品` 由 0.1.7 创建。因“新建章节”入口会直接进入 AI 创作流程，取消该流程后在应用关闭时只对这个测试库离线插入第 1 章草稿，未调用 AI；正文 SHA-256 为 `0a0a2ca6c72cf6a85cc991b0f310abbb72503b25c5365fa15788f3347ed22273`，SQLite `quick_check=ok`，旧版界面可见第 1 章草稿。测试配置 `genre=验收测试` 也仅写入该测试库。界面曾输入此值并点击“保存”，离线读取仍为空，故不把该次界面操作计作成功保存。

beta 基线适配记录：官方 0.1.7-beta.3 安装与启动成功，卸载项显示该版本。首次文件夹选择耗时超过旧版 `dialog:select-folder` 的 30 秒 IPC 限时，日志出现超时；快速重试后正确选中 stable 测试作品，但其数据库为 v23，旧 beta 只支持 v22，弹出“数据库版本过高”且跳过迁移。该作品没有被降级或写入。随后用 beta 基线在同一测试根目录新建独立 `U1 beta 升级验收作品`，其数据库为 v22；应用关闭后仅在这个测试库离线写入第 1 章草稿和 `genre=beta验收测试`，未调用 AI。旧 beta 界面能打开草稿，正文 SHA-256 `b028a4f6569aabdad05afc7b49d76a8bbcb01504683d00e916421f8e75190011`，`quick_check=ok`。此兼容限制不计作 beta 过桥失败；候选覆盖以 v22 测试库为准。
