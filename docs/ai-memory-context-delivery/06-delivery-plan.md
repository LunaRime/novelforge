# 分阶段实施、迁移与联合验收计划

> 本文件是专题设计的分期施工计划。P0 的基线、共享契约和旧入口回归已落实，实测证据见本阶段的实施记录。

日期：2026-11-22。源码基线 `a18fc09`。本计划统筹[小说记忆](01-novel-memory-design.md)、[聊天压缩](02-agent-compaction-design.md)、[检索](03-retrieval-design.md)、[自更新](04-installed-app-update-design.md)、[安装器](05-installer-defaults-design.md)与[Agent 写作和定稿审查](07-agent-writing-review-design.md)。

**交付目标。** 作者可以从单章续写或整书任务取得版本明确的草稿，经过可核验的审查定稿。超长篇记忆和检索消费正式稿回执，压缩和程序升级后仍能恢复任务。

**Architecture：** 先建立来源身份、事务与统一预算，再接长期记忆和新检索；自学习依赖可观测的压缩基线。更新/安装器单独成线，过桥更新先于有格式变化的大功能全面启用。

**Tech Stack：** 现有 TypeScript/Electron/React/Zustand、SQLite、LanceDB、jieba-wasm、Vitest、electron-builder/NSIS；新增 updater 依赖须经锁定版本原型验证。

## 1. 全局约束

- 不转换普通项目与文件项目的正文事实源；章号/标题/名称不能当稳定主键。
- core 不引入 Electron/React/原生数据库；渲染 store 只管理界面态和用例订阅。
- 每个异步提交校验 projectId、连接身份、分支、来源 revision/hash；会话写入用 revision CAS。
- 新表定义覆盖 fresh 和 upgrade 两条路径；版本只在关键步骤全部成功后原子递增，重复升级幂等。
- 记忆/索引失败不把正文保存变成失败；正文保存失败也不能生成代表“已采纳”的记忆。
- 输出预算、工具协议、摘要模型窗口与最终 provider 发送都要受同一预算服务约束。
- 用户可见文本中英俄齐全；保存结果/错误/日志齐全；UI 使用项目颜色、层级、布局和交互标准。
- 原文/人工记忆/凭据默认保留，更新不清理项目；旧客户端不能靠新增版本表获得本来没有的保护。
- 本地门禁和远端 CI 分开记账，远端状态必须绑定实际提交 SHA、ref 与触发事件。

## 2. 文件分工与改造入口

“新增”均为建议路径，实施前核对最新分支避免重名；不要求一次创建空文件骨架。每个模块随实际可验证功能一起新增。

| 子系统 | 新增路径与职责 | 修改现有入口 |
| --- | --- | --- |
| 来源/记忆领域 | `src/core/memory/types.ts`、`validity.ts`、`conflicts.ts`：类型、时点与冲突规则 | `src/core/index.ts` 按公共接口导出 |
| 记忆端口/用例 | `src/core/ports/memory.ts`；`src/core/application/memory/ingest.ts`、`build-context.ts`、`invalidate.ts` | 定稿、修稿合并、设定/角色编辑对应应用用例 |
| 记忆持久化 | `electron/memory/schema.ts`、`repository.ts`、`job-worker.ts`、`source-adapter.ts` | `electron/controllers/memory-controller.ts` 与项目生命周期 |
| 会话/压缩领域 | `src/core/agent-context/types.ts`、`budget.ts`、`compaction-plan.ts`、`fidelity.ts` | 现有 `token-budget.ts`/`context-policy.ts` 通过桥接逐步收口 |
| 会话/压缩用例 | `src/core/ports/conversation.ts`；`src/core/application/agent-context/compact.ts`、`prepare-request.ts` | `src/stores/agent-store.ts`、`src/services/agent/agent-engine.ts`、`ccr-summary.ts` |
| 会话持久化 | `electron/agent-context/schema.ts`、`conversation-repository.ts`、`archive-migration.ts`、`blob-store.ts` | 原会话 fs 通道逐步转发到新仓储；原归档仍可导出 |
| 写作、审查与定稿 | 在 core 新增共享准入判定，扩展报告及操作回执 | `start-workflow.ts`、`book-pipeline-workflow.ts`、`self-review.command.ts`、`draft-feedback.ts`、`commit-draft-finalization.ts`、`file-draft-lifecycle.ts`，完整路径见 07 |
| 经验、策略与模型学习 | 经验观察器、策略评估器、独立训练作业和适配器版本登记 | `compression-learning.ts`、`ContextCompactionSection.tsx`，摘要模型路由按能力加载适配器 |
| 检索门面 | `src/core/ports/retrieval.ts`；`src/core/application/retrieval/retrieve.ts` | `src/services/agent/rag-context-provider.ts` 及写稿/修稿/审稿入口 |
| 检索适配 | `electron/retrieval/lexical-store.ts`、`space-registry.ts`、`index-builder.ts`、`rank-fusion.ts` | `electron/vector-store.ts`、`knowledge-base.ts`、embedding 三条来源路径 |
| 更新业务 | `electron/update/service.ts`、`backend.ts`、`state-store.ts`、`prepare-update.ts` | `electron/controllers/update-controller.ts`、`src/stores/update-store.ts` |
| updater 适配 | `electron/update/electron-updater-backend.ts`；失败前保留 legacy backend | `package.json`、`pnpm-lock.yaml`、`build/app-package.json`、打包依赖白名单（按原型结果） |
| 安装与资产 | `scripts/verify-update-assets.mjs`、`scripts/verify-installer-toolchain.mjs` | `electron-builder.json5`、`build/installer.nsh`、`scripts/build.cjs`、`scripts/organize-release.cjs` |
| 共同契约/界面 | `src/shared/memory-v2.ts`、`agent-context-v2.ts`、`retrieval-v2.ts`、`update-state.ts` | `src/shared/ipc-channels.ts`、preload、`ipc-client`、相关设置/面板/locale 字典 |
| 可重复评测 | `scripts/evaluate-memory.mjs`、`evaluate-retrieval.mjs`、`evaluate-compaction.mjs`、`tests/fixtures/ai-longform/` | 项目测试配置按需纳入；大样本生成到 logs/tmp，不提交完整千万字语料 |

现有文件避免整体复制；新用例开始负责真实业务后，删除旧重复分支和无用状态。`src/shared` 只放跨 IPC 序列化契约，core 类型由无平台依赖的模块定义，防止 core 反向导入 electron 或渲染服务。

## 3. 跨模块接口及版本约定

| 服务 | 消费 | 产出 |
| --- | --- | --- |
| 定稿准入及存储适配器 | 稿件引用和版本、报告、覆盖清单、作者授权、operationId | 已提交回执或可恢复阻断原因。回执绑定源版本，供记忆任务和工作流对账 |
| `MemoryApplication.ingestSourceChange()` | 已提交 source receipt，项目连接 token，来源 revision | jobId；不返回虚假“记忆完成” |
| `MemoryApplication.buildWritingContext()` | 01 的 WritingContextRequest | WritingContextPacket：有效记忆、证据、缺项、水位和 token |
| `CompactionApplication.request()` | 会话/分支/来源 revision、mode、focus/target、预算快照 | jobId、no-op 或冲突；完成由事件返回 checkpointId |
| `ContextBudgetPlanner.plan()` | 有效 ModelCapabilities、完整序列化段、输出要求 | 输入额度、分段额度、预留、估算级别、不可满足原因 |
| `RequestApplication.prepare()` | 活动检查点、记忆包、历史、当前输入和目标适配器 | 可发送请求与 ContextUsageSnapshot；不满足则结构化失败 |
| `RetrievalApplication.retrieve()` | 03 的 RetrievalRequest | RetrievalResult，含来源/代际/降级原因 |
| `ExperienceLearner.observe()` | 已完成聊天事件与真实采纳/拒绝回执 | 可幂等交付的经验候选 outbox |
| `StrategyEvaluator.evaluate()` | 固定样本、候选版本、预算、留出集 ID | 指标、门槛判定、晋级/拒绝理由；无工具副作用 |
| `UpdateService.prepareAndInstall()` | 已验证 targetId、用户安装意图 | 保存屏障结果、安装尝试回执或保持应用运行的错误 |

契约测试要检查完整字段、错误码和幂等语义；上述方法名是本方案约定，实施时变更必须同步所有调用者与文档，禁止各层自行发明另一种字段含义。

新增 IPC 通道建议采用 `memory-v2:*`、`agent-context:*`、`retrieval:*`，复用 `update:*` 对外产品入口；新前缀只有在 shared 声明、preload 白名单、主进程参数校验和 renderer typed client 同批完成后可调用。渲染层只传 ID 和语义参数，不能指挥主进程写任意记忆/更新路径。

## 4. 分期计划

### P0：固定基线、身份与失败恢复契约（3–5 人日）

- [x] 记录开工 SHA、普通/文件项目来源身份、会话归档形状与现有请求序列化方式，确认设计仍适用。
- [x] 固定 500 条合成记忆/检索问题和 100 条压缩样例，建立容量生成器和保真标注。
- [x] 为同消息 ID 正文变化、同维不同 embedding、未来和异分支证据、原文写失败建立回归用例。
- [x] 明确剧情分支、聊天分支和压缩试验分支的身份及版本水位，完成共享契约及端口。
- [x] 跑当前实现的合成基线，记录召回、压缩保真、token、耗时、安装包大小及逐项原始数据。

交付：可复现基线与失败用例、端口契约。未确定来源版本前不启用新记忆写入。

#### P0 实施记录

- 2026-11-22 从源码基线 `a18fc09` 和设计提交 `1a2f106` 开始实施。Windows 本地修改前执行 `pnpm run test`，376 个测试文件、3,987 项用例通过。
- 普通项目的 SQLite 项目 schema 为 v23。草稿行 ID 标识独立稿件，`branch_id` 标识剧情分支。定稿在草稿 ID 上校验章节和预期正文。文件项目用项目 ID、文件编辑器会话令牌和 `doc://chapter/<chapterId>` 确认来源，当前章文件的 revision 是包括 frontmatter 的完整文件文本 SHA-256。Agent 的异步项目守卫同时核对项目 ID、路径和渲染层会话序号。
- 聊天归档以会话 ID 为键，包含消息、压缩批次、回退记录和子会话。分卷为同一个 ID 下的 `{ version: 1, batches: { ... } }`，批次序号在会话内使用。聊天分叉使用 `parentId`、`forkMessageId` 和回退记录，压缩策略试验分支尚未接入现有全局规则统计。
- OpenAI 兼容适配器发送 `messages` 及 `max_tokens`。Anthropic 把系统消息合并至顶层 `system`，Gemini 转换为 `contents` 和 `systemInstruction`，使用 `maxOutputTokens`。当前 Agent 历史裁剪先于适配器序列化，完整请求预算仍按 P1 实施。
- 首批回归覆盖同 ID 正文变化、分卷写入失败、不可读分卷、同一渲染进程内并发写入，以及精简后的归档写入失败。自动压缩收到原文写入回执并复验来源后，才替换会话历史。旧原文清理等待新归档回执。
- 首批改动后的 Windows 本地验证通过 376 个测试文件、3,998 项用例和 29 项独立存储契约。应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。
- 第二批修复了知识库专用 API 单文本缓存跨模型、端点、凭据和协议复用的路径。检索准入契约已测试项目、剧情分支、来源水位、时点、视角和向量空间。P3 需要在存量索引补齐各通道元数据，并在排序前应用准入契约。通用向量服务的二级缓存、LLM 兜底和代际隔离仍需统一到空间身份。
- 第二批 Windows 本地全量通过 4,028 项测试，长篇采集用例通过独立运行验证。29 项独立存储契约、类型检查、Lint、边界检查和 Vite 生产构建均通过。
- [合成基线与原始数据定位](p0-baseline.md)记录了旧检索和压缩保真检查的缺口。
- 第三批将回退和恢复触发的摘要失效限定为目标会话。旧版自动压缩与手动重生成复用来源快照检查。手动重生成在分卷、配置及模型调用返回时复核项目会话、消息、压缩批次及摘要模型 ID，结果到达时也要求来源会话处于激活状态。
- 第三批 Windows 本地验证通过 380 个测试文件、4,045 项用例和 41 项独立契约。应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。

#### 共享身份与版本水位

| 身份 | 作用域 | 版本与水位 |
| --- | --- | --- |
| 剧情分支 | `projectId + storyBranchId` | `sourceWatermark` 是已提交来源事件的包含上界。证据携带 `sourceId/revisionId/contentHash/sourceEventSeq`。检索另带 `acceptedThroughSeq` 表示剧情时点。 |
| 聊天分支 | `kind: chat`、`conversationId + branchId` | `revision` 是持久写入版本，`eventWatermark` 是该分支可见事件的包含上界。检查点提交同时绑定首尾事件序号和原文清单 hash。 |
| 压缩试验分支 | `kind: compression-experiment`、同一 `conversationId` 下独立的 `branchId` | 捕获基线聊天的身份、revision 和事件水位。试验身份只能用于评估，活动检查点提交要求聊天身份。 |

记忆入队、检索候选读取和检查点提交的端口分别位于 `src/core/ports/memory.ts`、`retrieval.ts` 和 `conversation.ts`。用例提交时复制来源，异步等待期间保留原水位。契约测试覆盖越界拒绝、来源修改、请求重放回执和分支隔离。端口用测试适配器验证。生产适配依次由 P1 会话仓储、P2 记忆账本和 P3 检索代际接入。旧会话 JSON 的本地快照用于当前渲染进程的来源复验，跨窗口 revision CAS 和 `shared.md` 的 outbox 迁移留在 P1。

### P1：统一请求预算、会话账本与命令/自动压缩（7–10 人日）

- [x] 在独立临时库测试 fresh/upgrade、事件追加、revision CAS、blob 引用与事务回滚，并实现会话仓储。
- [x] 实现旧 archive、originals、rewound 与 subSessions 的影子导入；核对消息/内容 hash，测试损坏原文和未知项目归属。
- [ ] 完成统一请求预算与能力快照。已覆盖 8K/32K/128K/1M、独立输入和输出上限、未知 tokenizer 回退、CCR 小模型分块、文本发送前校验、目录端点限制和用量回报校准。端点能力的跨重启保留、远端厂商实发用量及非文本计量待验收。
- [ ] 接入 `/compact` 预览/提交/恢复和自动阈值。手动命令、聊天首轮及工具续行自动阈值已接入旧归档和试点 SQLite。试点空闲时准备本地闭合范围，远端厂商和桌面联合实测待完成。
- [ ] 将 engine 每个工具循环与工作流模型调用接入发送前最终校验。主聊天、子 Agent 和写稿工作流的文本出站已接入渲染端预检和主进程厂商封套终检，图像与原生工具请求仍待接入。
- [x] 关闭压缩对 `shared.md` 的直接写入。试点压缩随检查点提交到 outbox，旧会话随已保存的批次登记候选，启用账本时同事务核验与入队。
- [ ] 覆盖双窗口、取消、项目/模型切换、满盘/锁库/迟到响应，逐项通过后再将 v2 按会话启用。

交付：两种确定性压缩入口与可恢复原文，第三种学习入口暂不晋级策略。验收使用 [02 的矩阵](02-agent-compaction-design.md#11-验收矩阵)。

#### P1 会话账本实施记录

- 独立仓储位于 `electron/agent-context/conversation-repository.ts`。通过调用方指定的目录打开 `sessions.db`，独立 `application_id` 和 schema version 用于识别会话库。首建、v1 与 v2 升级共用 v3 迁移路径，作品 SQLite 的 schema 版本不受影响。
- 追加以会话写入 revision 和分支事件水位为前置条件。在同一事务写事件、推进版本与水位并记录操作回执。相同操作重试返回原版本，复用操作 ID 改动内容时返回冲突。事件内容包含固定序列化和哈希，历史读取可按旧水位重放。
- 原文和候选摘要在独立 `blobs/` 目录按 SHA-256 寻址，引用前校验哈希和字节数。检查点安装前复核当前版本、消息范围及原文清单。检查点回执、活动指针和版本一起提交，原始事件仍可读取。缺损原文、缺损摘要或旧版本会阻断安装。
- 真实临时数据库契约覆盖重启、两条连接的版本冲突、重复操作、迁移失败回滚、事件和检查点写入中断、损坏分卷、错误项目及其他 SQLite 文件。Windows 的 Electron Node 24.22.1 也验证了临时库建库、追加及分卷读取。
- Windows 本地通过 381 个测试文件、4,056 项测试及 52 项独立契约。应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。

#### P1 旧归档迁移记录

- `electron/agent-context/archive-migration.ts` 提供按会话和按目录的影子导入入口。先将主档及分卷逐字节写入 `migration-backups/`，再保存可恢复记录、复核旧文件快照，并在同一 SQLite 事务写入根会话、消息和导入清单。清单保存文件哈希、消息数、消息 SHA-256 及历史引用。
- 新事件按旧归档顺序分配序号，事件载荷保留旧消息 ID 和完整内容。回退记录和子会话按原始 JSON 记录保存，读取投影阶段再处理显示净化。旧摘要以独立兼容 ID 保存；原文缺失、损坏、两份来源冲突或消息数不符时保留摘要与诊断，标记为不可恢复。
- 作品身份由调用方核验旧路径后解析，无法确认时保持未绑定。源文件在准备期间变动则暂缓。同一来源重复执行复用原回执，来源或作品归属变化及同名新会话都返回冲突，保留已写历史。
- 已验证 v2 升至 v3 时原活动检查点可读，导入回执写入中断时根会话和消息同时回滚。迁移入口仍用于影子验证，实际归档批量导入和 SQLite 写入切换随产品启用交付。
- Windows 本地通过 382 个测试文件、4,067 项测试和 63 项独立契约。应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。Electron Node 24.22.1 以临时库验证了导入、重开后的幂等回执及备份逐字节回读。

#### P1 会话账本试点接入

- [x] 仓储登记与旧档校验。显式登记复核导入清单中的作品身份、水位和逐字节备份，旧 ID 重复时保留事件序号。缺失原文的批次在兼容视图中带不可恢复标记。Windows `pnpm run test:contracts --silent=passed-only` 通过 79 项，覆盖真实临时库的导入、重开及幂等登记。
- [x] 仓储写入与检查点事务。快照版本和事件水位同时比较，重复操作返回原回执，冲突保留当前版本。检查点、摘要、统计和 outbox 同一事务生效，恢复先验证仍可用的较早检查点，再回到完整原文。上述 79 项契约包含写入冲突、注入 outbox 失败后事务回滚及重开恢复。
- [x] 仓储工具引用与分叉授权。只继承分叉位置前可达、已核验的内容。摘要提交前核对原文所带工具结果，缺损引用保留不可用状态。上述 79 项契约包含分叉重试、不同作品拒绝、损坏内容拒绝与重启回读。
- [x] 主进程入口与冻结备份。安装按会话启用、读写、分叉和兼容导出 IPC，启用后旧入口仅回读账本视图。作品经已打开的 SQLite 核验后登记可随目录移动的身份。同路径重开也拒绝排队的旧请求。`pnpm exec vitest run electron/controllers/fs-conversation-pilot.test.ts electron/controllers/fs-file-project.test.ts src/shared/ipc-channel-parity.test.ts --silent=passed-only` 通过 13 项，覆盖锁库、解锁重试、过期版本、作品移动和单独导出目录。
- [x] 聊天入口与重试。`/ledger --enable`、`/ledger --retry`、`/ledger --export` 分别启用、重试和导出。消息、编辑、删除、分叉、回退走版本化写入，重复旧消息 ID 按实际位置区分。锁库后普通待写意图可跨主进程重开再对账，过期压缩候选从当前来源重新生成。
- [x] 压缩事务与 outbox。试点手动、自动和重生成先确认来源及完整分卷，再提交摘要、统计、活动指针和事实候选。试点关闭该链路的 `shared.md` 写入。预览与恢复不会调用写入工具。`pnpm exec vitest run src/stores/agent-store.test.ts src/services/agent/ccr-summary.test.ts src/services/agent/compact-command.test.ts src/services/agent/compaction-originals.test.ts src/components/panels/agent/AgentMessage.test.tsx electron/controllers/fs-conversation-pilot.test.ts src/shared/i18n-key-guard.test.ts --silent=passed-only` 通过 213 项，覆盖重启后的待写重试、原文恢复、预览无落盘、取消后迟到回复和自动压缩。
- [x] 旧会话事实候选移交。自动压缩和重生成只随归档批次保存事实候选，已有 `shared.md` 仍经记忆读取入口兼容读取。启用账本时，核对来源会话、作品、原文 SHA-256 和候选记录的原文指纹后入队。缺失、已失效、篡改原文或分叉带出的候选保留在冻结备份中。重生成写归档失败时保留此前摘要。Windows 定向测试 6 个文件、185 项通过，含 outbox 注入失败时启用回滚、重试无重复、自动压缩与重生成归档。
- [x] 工具对账和容量验证。`pnpm exec vitest run src/contracts/conversation-ledger-scale.contract.test.ts src/contracts/conversation-pilot.contract.test.ts electron/agent-context/tool-result-reconciliation.test.ts electron/agent-context/pilot-tool-references.test.ts --silent=passed-only` 通过 18 项。10 万条旧消息经试点导入、压缩、重生成、分叉及重开后按 SHA-256 核对原文和工具结果。另用 200 个会话验证隔离，用真实 SQLite 页数限制和竞争连接复现 `SQLITE_FULL`、`SQLITE_BUSY`。
- [x] 重启恢复与回执核验。读取活动检查点时复核有序来源事件清单。重放已经提交的旧操作只确认回执，保留已经恢复的较新水位。`pnpm exec vitest run src/contracts/conversation-pilot.contract.test.ts electron/controllers/fs-conversation-pilot.test.ts --silent=passed-only` 通过 8 项，`pnpm exec vitest run src/stores/agent-store.test.ts --silent=passed-only` 通过 130 项。
- [x] 活动原文分卷故障。新写入的标准分卷保存独立批次引用。合并文件损坏后，重启可从批次重组，并复核完整 SHA-256 与字节数。缺失批次时返回不可用并保留损坏文件。旧格式继续按原始字节读取，既有仅有合并文件的分卷需要完整原件。Windows 定向运行试点、容量和主进程入口契约，3 个文件、14 项通过。
- [x] 损坏分卷恢复后的分叉。子会话复用字节相同且已核验的原文引用。分叉与重放在合并文件损坏的情况下通过，原损坏文件留存。Windows 定向运行试点、容量和主进程入口契约，3 个文件、14 项通过。
- [x] 独立批次损坏后的继续压缩。合并分卷仍完整时，可以提交下一批。损坏的独立副本先留样，随后用已核验原文原子重建。真实 SQLite 契约覆盖修复、继续提交与再次重启。
- [x] Electron 双窗口 IPC 并发。Electron 43.8.4 下两个独立渲染进程经生产 preload 及主进程会话通道读取相同会话版本，并发写入只提交一次，另一个窗口收到冲突。两窗口回读同一水位，重放返回原回执，冻结旧档字节一致。证据来自隔离应用数据目录和两个隐藏测试窗口。
- [ ] 试点完整矩阵。正式聊天面板的双窗口操作和远端厂商用量仍待联合验收。物理磁盘无法写入时，新的待写意图只能保留在内存至磁盘恢复。

#### P1 请求预算实施记录

- `src/core/runtime/request-budget.ts` 分别计算总窗口、独立输入和输出上限。对已核验的硬限制取更小值。缺少窗口时按 8,192 回退；旧配置和新目录的回退值保留显示用途，预算根据来源标记识别。旧配置里已存为明确数值且无来源标记的窗口仍按现有配置处理。
- CCR 先解析摘要模型，再计入固定指令、旧摘要、学习提示和文本消息封套。按 JSON 的 UTF-8 字节量保守估算，沿 Unicode 边界分块，逐块将上一块结果与下一段原文合并。应用按该模型上限设置请求的实际输出额度。
- 单次压缩最多提交 32 次摘要请求。原文确定放不下时在首个请求前停止；后续失败、空摘要或来源失效时保留当前历史。所有分块成功且来源仍有效后才归并候选，由归档或版本化检查点提交。
- OpenAI 兼容、Anthropic 和 Gemini 的流式与非流式请求在协议转换后检查完整文本输入。计入合并后的系统提示、消息封套及消息内的文本工具协议。预算和 HTTP 请求共用已序列化的输入，网络重试复用已生成的请求体。隐式输出按剩余窗口收紧，显式预留放不下时返回预算错误。
- CCR 规划分块时共用厂商文本封套。普通 Agent 工具轮超限时，若还有可移除的历史，使用必需消息重试一次。保留用户原任务及有副作用的工具调用与结果，验证预算重试没有重复执行测试工具。工作流流式请求使用所选路由，预算拒绝后通用重试封装停止重发同一份输入。
- Windows 本地 384 个测试文件通过，共 4,103 项通过、1 项跳过。独立契约 71 项通过。应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。
- 原生工具和附件计量、能力跨重启恢复与远端厂商实际用量仍待验收。CCR 作业的调用额度独立于普通聊天的续行判定。
- [x] 文本请求用量校准。三个协议的流式与非流式响应把厂商回报的完整输入交给主进程预算服务。仅补足观察到的低估，按协议、端点、模型和凭据隔离，主进程保留最近 30 分钟的低估样本，继续使用保守安全余量。缓存输入仍占上下文。OpenAI 官方端点请求流式用量并读到结束标记或 EOF，兼容端点读取主动返回的用量。Anthropic 合并普通、缓存读写输入，Gemini 记录缓存输入与思考输出。Windows 定向测试 4 个文件、40 项通过，使用合成厂商响应。协议字段见 [OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events)、[Anthropic](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) 和 [Gemini](https://ai.google.dev/api/generate-content)。
- [x] 目录端点限制接入主进程终检。目录分别解析总窗口、输入和输出，只接收有效的正整数。用户拉取实际端点目录后，当前主进程按协议、地址、凭据和模型复用该快照，和有效配置逐项取较小限制。显式输出不足时拒绝发送，默认输出可以收紧。生成沿用现有网络入口，内置目录保持本地查表。Windows 定向测试 6 个文件、104 项通过，覆盖目录字段、切换凭据、默认收紧及超限不发 HTTP。主进程重启或内存目录缓存淘汰后需重新拉取端点目录。
- [x] 当前端点快照接入渲染端预算。模型列表 IPC 回传匹配实际凭据的临时能力，聊天预检、自动压缩和 CCR 摘要规划统一合并能力与配置。设置保存剔除临时快照，主进程发送前仍核对当前端点。Windows 定向测试 7 个文件、133 项通过，覆盖模型设置往返、切换端点、凭据隔离、无快照回退和旧配置读取。
- [x] 模型列表的凭据解析入口。续跑类型检查发现上一批少传了草稿密钥参数，已统一改用现有的已保存模型解析入口。`pnpm run typecheck` 与模型控制器定向回归已通过。
- [x] 子 Agent 与写稿工作流文本出站。渲染端按当前模型配置和协议封套预检，预算拒绝通过统一错误码返回。主进程复用同一输出预算，按实际请求体里的文本输入再次校验。`pnpm exec vitest run src/stores/llm-store.temperature.test.ts electron/llm/request-budget.test.ts src/services/workflows/file-import-inference.test.ts src/services/agent/subagent/runner.test.ts src/services/workflows/workflow-utils.test.ts --silent=passed-only` 通过 69 项。

#### P1 手动压缩实施记录

- 聊天支持 `/compact`、`--preview`、`--focus`、`--target` 和 `--restore <checkpointId>`，并进入斜杠自动补全及 `/help`。无效参数和没有可压回合时本地处理。生成中的命令在回复结束后运行，可取消排队或丢弃迟到候选。
- 只选择连续闭合的旧回合，保留最近两个完整回合及未闭合的历史。预览展示摘要、估算占用、可计算费用和检测到的缺项。它不写会话、原文分卷或项目记忆。应用检查必需分节、写入目标、预算和收益，并复用已有候选。
- 提交先等原文分卷写入回执，再保存会话视图。稳定检查点 ID 和消息锚点支持重启后恢复，恢复时先检查分卷完整性，按原顺序还原原文。兼容归档的自动清理保留手动检查点及恢复所需的后续批次。
- Windows 本地 386 个测试文件通过，4,132 项通过、1 项跳过。独立契约 71 项通过，应用和 core 类型检查、Lint、架构边界检查、Vite 生产构建通过。
- 当前手动入口沿用旧归档。同一渲染进程会复核会话、作品和模型。跨窗口原子 CAS 和语义保真基准仍在 P1 待办。已发出的非流式摘要请求取消后可能仍完成计费，结果会丢弃。

#### P1 自动压缩首轮实施记录

- 已装载模型配置的主 Agent 聊天在发出首个模型请求前，将系统提示、历史消息和本轮用户输入计入厂商文本封套。使用与主进程相同的 UTF-8 字节保守估算，规划时为正文最多预留 1,024 个输出 token。模型窗口、独立输入上限和主进程发送前校验继续约束请求。
- 默认达到可用输入的 70% 时在本地计算压缩计划，达到 85% 时触发压缩，历史选取目标约为可用输入的 55%。现有历史预算偏好继续生效。只选择连续闭合的旧回合，保留最近两个完整回合及未闭合内容。本轮用户原文在当前输入里发送一次。
- 摘要确认能进入系统提示并节省空间后，才写入原文分卷并切换会话历史。聊天首轮立即使用新摘要。实际超窗时先移除自动召回；压缩失败或收益不足时，只从本轮发送副本移除可省略的旧闭合回合。必需输入、写入回执或受保护的历史仍放不下时，本地显示预算错误。
- Windows 本地 387 个测试文件通过，4,144 项通过、1 项跳过。独立契约 71 项通过，应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。
- 此批自动压缩覆盖主聊天首轮，工具续行见下节。工作流自动压缩和模型切换专项验收仍待交付，SQLite 写入切换见试点记录。
- [x] 空闲准备闭合回合范围。试点仅在轮次成功落盘、估算达到预备线后准备本地候选。下次发送验证同一作品、模型和历史前缀，并按新请求重算阈值。`pnpm exec vitest run src/services/agent/compact-command.test.ts src/services/agent/auto-compaction-budget.test.ts src/stores/agent-store.test.ts --silent=passed-only` 通过 152 项，覆盖空闲阶段无摘要调用、无账本写入和下一轮按最新预算选取范围。预生成模型摘要保留为后续选项。

#### P1 工具续行预算与上下文查看

- 主聊天工具轮在工具调用和结果齐备后，按所选模型的文本协议预检下一次请求。通过与首轮共用的厂商封套计量，从发送副本缩减可省略的历史，保留当前任务、最近一组工具调用与结果及本轮写入回执。必需内容仍超窗时直接报告，已执行的工具不重跑。主进程继续做最终校验。
- 聊天支持 `/context`。从键盘输入、命令自动补全或工作流命令菜单执行时打开底部圆环的上下文明细。生成中或空会话也可以查看。面板展示本地估算及最近一次发送的历史观测。命令不调用模型、不写聊天消息。可按 Esc 或点击外部关闭。
- [x] `/context` 展示厂商输入回报。最近一次成功收到用量的聊天或工具续行显示输入总量和其中的缓存命中，发送前后历史数仍标为本地估算。窗口分母与请求预算共用有效模型能力。显示范围随会话和所选模型变化，三语文案齐全。Windows 定向测试 5 个文件、174 项通过，使用合成厂商用量。
- Windows 本地 387 个测试文件通过，4,148 项通过、1 项跳过。独立契约 71 项通过，应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。

#### P1 主聊天工具结果预测

- 执行工具前预估整批返回的文本输入。同一用户请求内，已执行过的工具使用最大实测封套；无样本时按现有工具结果上限估算。预测输入超过硬上限，或实际输入达到常规阈值时，在工具结果和审批齐备后评估自动压缩。
- 只选择连续闭合的旧回合，保留最近两个完整回合和正在执行的任务。首轮和后续工具续行共用一次摘要额度。新摘要必须节省实发空间，且当前任务与必需回执仍能装入请求。原文分卷写入确认后，续行携带新摘要与本轮工具回执，工具执行次数不受压缩影响。
- 验收覆盖只有预测越限的情况、同工具样本复用、首轮用完摘要额度、归档原文回读与连续写入回执保留。预测目前在主聊天的单次请求内生效。子 Agent、工作流和跨重启对账仍待接入。
- Windows 本地 387 个测试文件通过，4,151 项通过、1 项跳过。独立契约 71 项通过，应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。

#### P1 按预算引用只读工具结果

- 主聊天续行实际超出模型硬上限时，从必需的工具观察中按体量优先替换成功的只读结果。引用包含可供 `read_file` 回读的路径和 SHA-256，在预算允许时附短摘录。应用复测整份发送副本的实际节省，只有确认足以填补缺口才替换。写入回执、失败结果、工具调用顺序和聊天卡片原值保留。`read_file` 结果继续分段，避免回读生成新的引用链。
- 主进程按全文 SHA-256 保存工具结果。同一内容的并发请求共享完成并校验过的文件，主进程签发精确路径的只读授权。新结果回读时重新核验内容，全量和分段都使用核验后的字节。旧路径仍使用原有读取流程。
- 覆盖预算充足、落盘成功、落盘失败、缺少哈希回执、并发保存和文件内容变化。此批的绝对路径引用沿用当前进程的文件授权；持久引用见下节。
- Windows 本地 387 个测试文件通过，4,156 项通过、1 项跳过。独立契约 71 项通过，应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。

#### P1 工具结果的跨重启回读

- 主聊天新写的工具结果使用 `agent-result://<SHA-256>`。主进程确认原文字节后，按已打开作品、来源会话和内容哈希登记持久回执。`read_file` 由运行时传入发起会话，始终分段回读并验证哈希。相同引用在其他作品或会话中不可用。
- 引用和归档工具状态一起写入。恢复后，从当前会话保留的历史中重新带入已验证形状的引用，计入文本预算，不改变聊天卡片正文。空正文但有结果引用的工具消息也能恢复。
- 覆盖重新注册读入口后的回读、错误作品或会话、模型参数试图指定会话、旧绝对路径兼容和会话归档恢复。已压缩回合的引用合并、分支授权继承、旧绝对路径迁移及 SQLite 事务对账仍待接入。
- Windows 本地 387 个测试文件通过，4,159 项通过、1 项跳过。独立契约 71 项通过，应用和 core 类型检查、Lint、架构边界检查及 Vite 生产构建通过。

### P2：小说记忆账本、增量生成与临时工作集（8–12 人日）

- [ ] 完成独立 memory.db fresh/upgrade、实体/证据/有效性/依赖/任务表；迁移导入仅生成候选。
- [ ] 分别验证采纳到草稿、提交正式稿、改名、撤销和分支合并。采纳到工作分支只更新临时记忆，正式正文提交后接 outbox 及启动对账。
- [ ] 实现证据定位、候选校验、冲突处理与有效状态投影；先展示来源，再自动激活通过校验的机器条目。
- [ ] 实现 10 章弧检查点、卷结束合并和有界全书状态，不再只拼接全部章节条目。
- [ ] 增加临时任务快照、完成归档、草稿差量隔离和重启恢复，完成用户可见更新状态及重试。
- [ ] 在 SQLite 与文件项目各做中断/恢复/原文变化对账；同章并发改稿不得提交旧来源记忆。

交付：长期/临时记忆可解释、可纠错、可导出；先用现有检索适配器与结构化查询，增强检索随后接入。

### P3：向量空间、FTS5 与多范围证据检索（7–10 人日）

- [ ] 实现稳定 source/chunk/revision 命中契约和距离单位原型，固定单位向量预期，再调整分数转换。
- [ ] 建立 spaceId 与全链缓存键；同维异模型/前缀改变必须拒绝混查，旧未知空间降为词法。
- [ ] 实现 FTS5 预分词、实体精确召回及 RRF；保留当前实现作对照，比较真实 top-K 而不只比较候选并集。
- [ ] 接入局部+全局、剧情/知情过滤、邻段补全、来源 hash 复验及整包 token 预算。
- [ ] 实现代际构建、delta 追平、lease 切换与失败保留旧代际；验证重建期间仍可写稿。
- [ ] 跑 500 万/1,200 万字容量样本与标注集，收益/延迟过门槛后再评估可选重排与 ANN。

交付：满足 [03 质量与性能矩阵](03-retrieval-design.md#9-数据集与验收) 的新检索默认候选。没有来源定位的结果不得进入自动写稿证据包。

### P4：每轮经验与压缩策略分支学习（7–11 人日）

- [ ] 将聊天结束、采纳/拒绝、显式“记住”接经验观察器；普通轮次验证零新增模型调用。
- [ ] 实现候选、证据、反证、项目/profile 作用域、激活和撤销；从聊天库到记忆库使用幂等 outbox。
- [ ] 迁移既有固定规则统计，新增收费试验开关与额度；原开关不能自动授权新的收费影子任务。
- [ ] 实现只读试验分支、基线/候选冻结对照与留出集；验证候选不能运行任何真实写工具。
- [ ] 实现晋级门槛、模型/任务分池、小范围试用与失败自动回滚，保留策略版本及原因。
- [ ] 与基线比较硬约束、问答、任务完成、成本和恢复率；不满足门槛保持 baseline，不强求出现“学习成功”。

交付：第三种压缩入口包含两条学习链，默认配置与关闭行为有成本证据。

### W：Agent 写作、审查与定稿（8–13 人日）

- [ ] W1 用同一聊天请求重复启动、并发另存草稿、压缩后续跑，验证 runId 和稿件身份。
- [ ] W2 接入完整覆盖的报告、证据定位与作者处置，长章中段埋错、报告解析失败和换模型均有独立用例。
- [ ] W3 在普通项目事务和文件项目提交日志中核对准入，验证旧报告、版本变动、撤销授权和提交中断。再接 P2/P3 的来源与证据接口。

交付以[07](07-agent-writing-review-design.md)的错稿、重复定稿、未授权定稿三项零容忍回归为准。可以用现有来源适配器先验收 W1/W2。

### T：训练与评估压缩模型适配器（5–9 人日）

- [ ] 在选定可训练基础模型完成一次本地数据预览、分组留出、权重适配、影子评估和回退，记录显存、耗时及费用。
- [ ] 验证撤回数据后隔离受影响版本，只推理的服务继续执行策略学习。实现排期假设已有可用硬件和模型，采购及训练机器排队另计。

### U1：更新引擎原型、过桥与存稿屏障（5–8 人日）

- [ ] 先以现有旧安装包验证 release 发现限制，确定 stable/beta 两条过桥路线与可用资产命名。
- [ ] 完成锁定 updater 版本原型；代理、缓存、全量、差分、签名和平台分流不通过时先保留 legacy backend。
- [ ] 写更新状态机与缓存重验测试，接入单飞检查、下载/安装互斥、重启恢复和渠道选择。
- [ ] 接入多窗口 prepareForUpdate，验证未保存稿/写入中/满盘时不退出，恢复会话与任务。
- [ ] 生成并验证平台/渠道元数据；编排构建不发布，所有资产名称、字节数和 hash 对照同次构建。
- [ ] 在实际旧 stable 和 beta 环境完成过桥验收，再开放新链路；签名条件尚未建立时如实列为发布准入依赖。

交付：已安装用户可按受验证路径升级；此线可独立于 P1–P4 提前发布。

### U2：安装默认值、工具链与包验收（4–6 人日）

- [ ] 对照 [05 默认矩阵](05-installer-defaults-design.md) 把配置、NSIS include 与首次启动职责分开。
- [ ] 先验证当前 builder 对安装范围/快捷方式的实际行为，再实现新装默认和升级保留，不猜选项语义。
- [ ] 固定 NSIS 二进制/语言/插件版本与 hash，干净环境重建；验证字体、DPI 和完成页响应。
- [ ] 用真实安装器检查新装、修复、覆盖升级、取消、卸载重装、中文自定义目录和标准用户。
- [ ] 审计公开包依赖/原生模块与两份 package 清单；比较体积和时间，保留实际数据。

交付：可靠默认值与可重复安装，和 U1 联合构成过桥发布候选。

### C：渐进角色管理与按章读取（4–7 人日）

- [ ] C1 在人物卡和作品设置中区分待定、明确没有和已有计划，定稿来源、别名和人工裁决复用 P2。
- [ ] C2 基于 P3 将按时点、分支和视角筛选的角色视图接入写稿、精修、审稿及 Agent 工具。以无 CP、后期揭密及中途登场的角色做固定回放。

### R：联合长篇与发布验收（4–7 人日）

联合验收同时运行[草稿与角色方案](08-draft-versions-and-characters.md)的并发错稿、无 CP 和终局身份提前泄露用例。D1 随 W1/W2 实现。角色侧在 P2/P3 数据契约之上单独排 C。

- [ ] 在新装和真实旧包升级环境各导入 500 万字样本，完成第 2000 章续写、人物改名、旧章改稿、分支和伏笔问答。
- [ ] 连续 100 轮活动聊天，至少 5 次压缩与模型大/小窗口往返；核验原文与关键任务约束。
- [ ] 在长章中段植入跨卷矛盾，作者审后再编辑并切换模型，压缩聊天后安装更新。恢复后只能提交经复审的新版本，前章正式回执被记忆系统消费一次。
- [ ] 写作中下载升级，安装前存稿并重启，核验正文/会话/记忆水位，完成隔离回退恢复演练。
- [ ] 跑完整门禁、真实平台安装与 CI，记录精确 SHA/资产 hash，按结果决定灰度或保留功能开关。

交付：实际证据文件，格式建议另建本目录 `acceptance/<构建版本>/`；未运行的用例标为未验证，不能勾选完成。

## 5. 排期与依赖

计至聊天续行与 Markdown 工具展示的范围为 98–159 人日。桌面资源基线、前两项实测热点及混合负载验收另计 6–10 人日。**完整范围合计 104–169 人日**，按单人每周 5 个工作日约 21–34 周，加 20% 缓冲约 25–41 周。这是全计划估算，包含已开展的工作；平台审批、账号、签名及设备等待另计。

### G：酒馆（6–10 人日）

沿用 P1 的会话恢复、C 的角色视图和 W 的修订提案。先交付单人开桌，再验收群戏、私语和分支，最后接入带回书稿的操作。[酒馆验收](09-tavern-roleplay.md)

### N：小说网站连接（8–14 人日）

先交付手动资料兼容和只读订阅，再接批量拉取及冲突比较。投稿依赖 W 的正式稿回执，首批覆盖自有站点与人工稿包交接。商业站点后续专属接口单独估算。[站点验收](10-novel-site-connectors.md)

### I：作品画册（7–12 人日）

中央标签页和选段捕获可与 N 并行；先落地本地图像任务和封面文字层，再验证一个云端适配器。封面交付与 N 共用已采用的资产版本。原有 R 承担基础发布验证，G、N、I 各自进入发布候选前，额外演练一次「酒馆选段 → 草稿采纳 → 定稿 → 画册封面 → 测试站草稿」并核对每个回执。[画册验收](11-illustration-and-cover-studio.md)

### L：国际化维护、缺失检查与性能（7–12 人日）

L1 建立词条检索和可复现漏译样本，L2 将检查接入变更与全库 CI，L3 核验三语界面和运行性能。各产品阶段继续负责自身文案，L 交付共享规则和证据。L1/L2 可与产品功能开发并行，L3 复用联合验收的桌面场景。[国际化分期与验收](12-i18n-maintenance-and-coverage.md)

```mermaid
flowchart LR
  P0[来源与评测基线] --> P1[统一预算与两种压缩]
  P0 --> P2[小说记忆]
  P2 --> P3[检索增强]
  P2 --> C[角色管理与按章读取]
  P3 --> C
  C --> R
  P1 --> P4[经验与策略学习]
  P2 --> P4
  P0 --> U1[过桥更新]
  U1 --> U2[安装器与默认]
  P3 --> R[联合验收]
  P4 --> R
  U2 --> R
  P0 --> W[工作流与定稿审查]
  W --> R
  P4 --> T[压缩模型适配器]
  T --> R
  C --> G[酒馆]
  P1 --> G
  W --> G
  W --> N[站点连接]
  P0 --> I[作品画册]
  G --> X[扩展功能联调]
  I --> X
  N --> X
  L[国际化检查与性能验收] --> X
  P1 --> A[聊天完成判定与续行]
  W --> A
  A --> X
  M[Markdown 工具展示] --> X
```

优先级：先过桥与可靠原文/预算，再长期记忆与检索，最后启用有费用的自学习。阶段可由独立实施单元并行开发，但集成按图中依赖进行；这不是授权本轮自动创建线程、发布包或执行真实升级。

### A：普通聊天完成判定与续行（5–8 人日）

优先给正式版已知结束路径标注原因；执行续行复用 P1 检查点和 W 的写入回执。用同一条用户消息跨分段完成指定产物，验收父子任务共享预算、超时写入对账与用户取消。[详细方案](13-agent-turn-completion.md)

### M：Markdown 工具展示（3–5 人日）

先收敛角色和蓝图表单，再迁移其他字段；旧工具卡的确认、错误与恢复保持可发现。测试键盘、右键、触屏及只读路径。[详细方案](14-markdown-tool-placement.md)

### F：桌面资源占用与功能等价验收（6–10 人日）

F1 可从现有打包版开始采集；F2 按占用与用户等待选两项热点。F3 在 A 的聊天续行、M 的界面改动及 P3 的检索接入时复用同一混合负载，独立验收资源、公平性和输出等价。新增画册和站点能力在对应模块可用后加入回归。[桌面优化与验收矩阵](15-desktop-resource-performance.md)

## 6. 迁移、兼容与回退

1. 盘点用户格式而非假定全部 v0.1.7。以 `electron/database.ts` 实际常量核对项目 schema，当前记录为 v23；新独立库各用自己的 schemaVersion，不随意占用项目 v24。
2. 备份使用一致性快照并写来源 hash/版本/计数清单。主 DB 含 WAL 时用备份 API；不能把 `.db` 单文件拷贝当作完整备份。
3. 迁移分批、幂等、有完成标记；崩溃恢复从最后已提交游标继续。新增必需列失败隔离模块并停止推进版本；可重建索引失败只记待处理。
4. 新系统先兼容读与离线导入，再按项目/会话显式激活。激活后旧路径停止写入；不得长期双写两套权威记忆或会话。
5. 每种迁移覆盖新库、历史库、重复运行、半迁移、损坏候选、未知高版本、只读和满盘。
6. 旧版不认识新 schema 标记时无法远程阻止旧写入，保留隔离导出/恢复流程。打开文件项目继续遵守已有 F3 隔离与恢复协议，不另造绕过入口。
7. 回退到匹配程序+数据快照时先保留最新数据副本；项目/会话恢复可以导出到新目录，不覆盖唯一原件。

## 7. 联合质量门禁

代码实施批次按影响运行针对性测试；每个可发布合流点完整执行并检查退出码：

```powershell
pnpm run typecheck
pnpm run lint
pnpm run test
pnpm run typecheck:core
pnpm run check:boundaries
pnpm run test:contracts
pnpm run build:vite
```

发布候选还需 `pnpm run build`、公开包审计、安装器/便携包真实运行与资产 hash 核对。Windows 采用 PowerShell 7 和当前构建要求的三个环境变量；不要更改打包版本字段来让测试过关。

CI 的 Electron binary 默认不下载，所有触达 Electron 的测试须 mock Electron 或经受控适配器隔离；原生 SQLite/LanceDB 集成另用实际 ABI 环境执行。mock 测试只能证明业务契约，不能取代原生模块、中文 wasm、真实 embedding、安装与恢复验收。

远端 CI 按实际提交 SHA 与事件检查 Ubuntu、Windows 分片、macOS 分片、静态、存储契约及构建；tag 还检查平台打包。真实 mac 自动更新未验证时保持手动入口，不由 Windows 成功推定跨平台通过。

#### P1 会话账本批次门禁

- [x] Windows 本地。`pnpm run typecheck`、`pnpm run lint`、`pnpm run typecheck:core`、`pnpm run check:boundaries` 和 `pnpm run build:vite` 均退出 0。`pnpm run test --silent=passed-only --maxWorkers=4` 通过 392 个文件、4,198 项测试，跳过 1 项。`pnpm run test:contracts --silent=passed-only` 通过 11 个文件、80 项契约。Vite 输出了配置弃用、CSS 优化和分包体积告警，生产构建仍成功。
- [x] Electron 随包 Node 的 SQLite。通过 `ELECTRON_RUN_AS_NODE=1` 用 `node_modules/electron/dist/electron.exe` 执行 `node_modules/vitest/vitest.mjs run src/contracts/conversation-pilot.contract.test.ts src/contracts/conversation-ledger-scale.contract.test.ts electron/controllers/fs-conversation-pilot.test.ts --silent=passed-only`，3 个文件、13 项通过。
- [ ] 远端 CI。本批提交保留在本地分支 `codex/novel-ai-delivery`，暂无本批次的远端 SHA、ref 或触发事件。

## 8. 风险与停止条件

| 风险 | 预警信号 | 处理与停止条件 |
| --- | --- | --- |
| 错稿或未授权定稿 | 新版本沿用旧报告、同章重复回执、旧任务被授予自动定稿 | 暂停自动定稿，保留候选稿与报告，按操作身份核对真实提交 |
| 记忆污染 | 推测变正式事实、修改后仍 fresh | 停用自动激活，保留来源与候选，修复版本/冲突规则 |
| 自学习劣化 | 硬约束丢失或恢复率上升 | 立即回 baseline；候选不再晋级 |
| 跨模型超限 | 最终序列化输入仍大于预算 | 阻止发送，补适配器计数，不能靠删用户指令“修复” |
| 检索空间污染 | 同维异模型命中看似正常 | 禁用该代际语义通道，FTS 保底并重建空间 |
| 迁移失败 | hash/数量不一致或断点重复提交 | 不激活新格式，不递增完成版本，继续旧路径或隔离恢复 |
| 升级丢状态 | 重启少稿/少聊天/任务重复写入 | 停止分发候选，修复保存屏障与回执；不强推下一轮安装 |
| 依赖/签名条件不齐 | updater 版本/代理/平台原型不通过 | 保留受控手动完整安装；不宣称差分或签名已交付 |
| 成本膨胀 | 后台模型调用超过配额 | 取消影子与重试任务，保留本地/词法能力 |

## 9. 本次文档交付自审

- [x] 明确已有三级记忆、自学习 v1、RRF、自定义更新器，避免把已有功能当新增。
- [x] 覆盖长期/临时记忆、生成/更新/失效、存储、原文与人工数据保留。
- [x] 覆盖 500 万与 1,200 万字样本、容量/费用估算、质量/性能验收及承诺边界。
- [x] 三压缩入口共享内核，每轮经验与策略试验两条学习链均有开关、来源、额度和撤回。
- [x] 模型窗口、输入/输出、reasoning、工具、附件、摘要模型与最终发送均纳入预算。
- [x] 向量空间而非仅维度隔离；近/远章、时间/分支/知情、证据定位有明确处理。
- [x] 已安装用户过桥、程序/数据回滚、安装默认与升级保留、平台限制有独立方案。
- [x] 单章、整书、审查、返修和作者签收均绑定稿件版本，文档列有两种存储模式的提交和恢复用例。
- [x] 模型微调包含单独的数据选择、留出评估、费用边界、晋级和撤回。
- [x] 目标与估算保留为计划，实施复选框按实测证据更新。
