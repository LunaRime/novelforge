# U1 最新候选 Windows 真机验收计划

日期：2026-12-03。状态：待作者批准，未执行。本计划只覆盖隔离测试作品与本机已安装程序的受控覆盖；不发布 Release，不调用 AI/Embedding，不把无签名候选视为公开过桥验收。每项操作与结果逐条记录在本文。

## 固定资产与环境

当前应用安装于 `E:\Projects\NovelForge\app`，原基线应为 0.1.7；开始前重新核验。测试作品仅使用 `E:\Projects\NovelForge\cache\u1-2026-12-03-fixture` 下的 stable 与 beta 两个作品。新备份置于 `E:\Projects\NovelForge\cache\u1-2026-12-03-final-backup`，保存安装目录、`%USERPROFILE%\.novelforge`、卸载注册项、两个快捷方式、逐文件字节数与 SHA-256。源与备份散列不一致立即停止。

| 用途 | 安装器绝对路径 | 字节数 | SHA-256 |
| --- | --- | ---: | --- |
| 官方 stable 基线与恢复 | `E:\Projects\NovelForge\repo\release\stable\0.1.7\NovelForge-0.1.7-Installer\NovelForge-0.1.7-Installer.exe` | 229,656,173 | `770e4d6c8556e59b33c9851e16531d935b9e86db2fbc07810a822e710773924b` |
| 官方 beta 基线 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\logs\tmp\u1-beta-legacy\NovelForge-0.1.7-beta.3-Installer.exe` | 236,944,144 | `2f05e66d77426b47649e527d59fa6936f1b781e22e603263af2a8efea27e9097` |
| 最新 stable 候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\stable\0.1.10\NovelForge-0.1.10-Installer\NovelForge-0.1.10-Installer.exe` | 212,733,118 | `d1b4073bb59d794e13c816c4f368f2f85543228af3017c766baa1f2b22d9f12e` |
| 最新 beta 候选 | `E:\Projects\NovelForge\cache\novel-ai-update-u1\release\beta\0.1.10-beta.1\NovelForge-0.1.10-beta.1-Installer\NovelForge-0.1.10-beta.1-Installer.exe` | 212,735,413 | `2575f9ccc20d441be5e5c77c4cb16789fee083702aedc07c82d6a3afde7b1c0f` |

四包启动前重新核对签名状态、字节数与 SHA-256；两候选还核对同构建 `update-assets.json`、安装器 blockmap、便携包和渠道 yml。任何资产变化都停止并重新制定文档。

## 批准后的执行步骤

1. **F1 备份与基线。** 关闭全部 NovelForge 进程；读取当前程序版本、卸载项、快捷方式和两个测试库正文 hash、SQLite `quick_check`。只读检查原有用户文件。复制安装目录及用户目录至上述新备份，导出卸载项和快捷方式，逐文件核对数量、字节及 SHA-256。备份失败不启动安装器。
2. **F2 stable 正常升级。** 在同一安装路径，使用官方 0.1.7 包恢复 stable 基线，再运行最新 0.1.10 候选 NSIS 覆盖。启动应用，仅打开 stable 测试作品，检查版本、正文 hash、配置、SQLite 健康、快捷方式和卸载项。关闭应用后对本轮变更做散列记录。
3. **F3 beta 正常升级。** 先关闭应用，用官方 0.1.7-beta.3 包覆盖同一安装路径。之前的 beta 测试库已经迁到 v23，不能作为旧版基线；在旧 beta 界面于上述 cache 目录新建一个独立 v22 测试作品，关闭应用后仅在这个新测试库离线写入固定的第 1 章正文和测试配置，再由旧 beta 界面重开核对。记录整个 v22 作品目录的基线副本及正文 hash 至新备份目录。然后用最新 0.1.10-beta.1 候选覆盖，启动后确认版本、v22→v23 迁移、正文 hash、配置、SQLite 健康、快捷方式和卸载项。
4. **F4 重复正常升级矩阵。** F2 与 F3 分别计作 stable、beta 的第 1 次；再按各自路径各执行 9 次受控“基线安装→候选覆盖→启动并检查测试作品”，最终两渠道各 10 次、共 20 次。每次先关闭进程、复核包散列；beta 每轮从 F3 的 v22 基线副本逐文件恢复**仅新建测试作品**，stable 每轮复核 v23 测试作品基线；记录安装进程退出码、旧/新版本、正文与设置 hash、`quick_check` 及卸载项。某轮失败即停止，不以其余轮次补足通过数。旧 beta 不打开 stable v23 作品。
5. **F5 恢复入口与故障路径。** 在最后一轮候选运行且关闭测试作品后，以 F3 保存的 v22 测试库为来源，通过 SQLite backup API 在用户更新目录生成一个 UUID 命名的一致性快照，按实际字节写清单，并临时写入格式为 `attempt.json` 的**测试回执**（来源 0.1.7-beta.3、目标 0.1.10-beta.1、安装器散列与 beta 测试作品绝对路径）。写入前先逐字节保存已有回执，生成的两个文件路径逐个留痕。打开新版设置页的“导出升级前数据库快照”，选择 `E:\Projects\NovelForge\cache\u1-2026-12-03-final-backup\recovery-export`，验证导出文件正文与清单 SHA-256、SQLite 完整性；第二次选择相同位置应拒绝覆盖。再选择该 beta 测试作品目录内部，确认拒绝。完成后恢复原回执并逐个移走本次生成的测试快照文件；若测试回执或恢复失败，停止该项并保留现场。不得向真实作品写入测试回执。
6. **F6 最终恢复。** 关闭程序，使用官方 stable 0.1.7 包恢复同一安装目录；从 F1 备份逐文件恢复发生变化的用户文件、卸载项和两个快捷方式，不递归清除用户目录。复核原有每一文件 SHA-256、程序版本、注册项、快捷方式及无运行进程。保留备份、测试作品、候选和日志供复核。

本计划中的安装、系统对话框与应用桌面操作仅限上述步骤。出现非预期提权、真实作品被打开或迁移、安装目录变化、散列不符、无法回退、原数据恢复失败时立即停止，记录版本、步骤和现场，不继续下一轮。此计划不覆盖公开自动发现、真实在线下载、签名或断电故障注入。

## 结果表

| 编号 | 通过标准 | 实测 | 证据 |
| --- | --- | --- | --- |
| F1 | 原始安装和用户数据已完整备份且散列一致 | 待执行 | 待填 |
| F2 | stable 新候选保留测试作品正文与配置 | 待执行 | 待填 |
| F3 | beta 新候选保留正文并完成 v22→v23 迁移 | 待执行 | 待填 |
| F4 | stable/beta 各 10 次，共 20 次正常升级全部通过 | 待执行 | 待填 |
| F5 | 快照导出、重复拒绝和作品目录拒绝均正确 | 待执行 | 待填 |
| F6 | 原安装、用户文件、注册项及快捷方式恢复一致 | 待执行 | 待填 |

失败记录：时间、步骤和轮次、包 SHA-256、预期与实际、日志或截图、停止位置、备份完整性和恢复状态。
