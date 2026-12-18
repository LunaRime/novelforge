# 退役维护脚本清单

本批来自本仓库，沿用[根许可证](../../LICENSE)。表中 SHA-256 按 Git blob 原始字节计算，Windows 检出时行尾可能变化。两个脚本都包含删除操作，只作历史查阅，请勿直接运行。

| 原路径 | 归档路径 | 来源与最后用途 | SHA-256 |
| --- | --- | --- | --- |
| `scripts/cleanup-releases.ps1` | `archive/unused-resources/scripts/cleanup-releases.ps1` | `10fbc541`，手动清理固定机器目录中的三个 0.1.2 便携构建 | `3cb20f350605d0853da050ebc75d3aca816447bd99c3bf800ce885aabba4e78b` |
| `scripts/organize-historical.cjs` | `archive/unused-resources/scripts/organize-historical.cjs` | `135af994`，手动重排旧版发行目录，会删除当前更新必需的 blockmap 和 YAML | `2839254eaeaae71a5f490bceba6d6e9cd0329b70c410e45778b1c8fa1b534f50` |

在 `806b978a` 上按两个文件名和不含扩展名的名称检索，未发现调用。检查源代码、样式、静态目录、README、Storybook、动态加载及 glob 后，未发现按目录执行任意脚本的入口。当前发布编排调用 `scripts/organize-release.cjs`。CI 测试只从 scripts 收集测试文件，Pages 只部署 site，安装器使用显式文件白名单，更新器按原资产名匹配。

## 恢复

在干净分支中，确认表中原路径空闲。使用 `git mv` 将所需文件从归档路径移回原路径，逐项核对 `git rev-parse HEAD:归档路径` 与 `git hash-object --path=原路径 原路径` 的对象 ID。同步更新本清单和计划书，重跑受影响的调用方、构建契约和包审计。无需执行旧清理脚本。

## 保留项

旧站点图标和设计稿用于历史链接及旧版核对。分词及训练夹具、模型目录刷新脚本、字体与许可、更新资产均保留。用户数据、凭据、聊天、备份、缓存、依赖和未跟踪文件不参与盘点。
