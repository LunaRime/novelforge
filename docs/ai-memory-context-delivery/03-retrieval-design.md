# 向量、全文与长篇证据检索增强方案

日期：2026-11-21。状态：建议设计，尚未实施。共同边界见 [总览](README.md)。

**目标：** 同时找到精确人名/设定、近章衔接、数千章以前的伏笔及当前有效状态，降低无关片段、版本混淆和未来剧情泄露。

**架构：** SQLite 记忆/来源账本提供结构化事实与版本；FTS5 提供倒排词法候选；LanceDB 提供同一向量空间内的语义候选；先按项目/分支/时间过滤，再融合、可选重排、邻段补全及最终预算核验。

**技术栈：** 现有 jieba-wasm、better-sqlite3 FTS5、LanceDB，新增检索门面、代际构建器与离线评测工具。

## 1. 当前能力与真实缺口

已核对 `electron/vector-store.ts`、`electron/knowledge-base.ts`、`electron/embedding-service.ts`、`electron/embedding.ts` 与 `src/services/agent/rag-context-provider.ts`。

- `searchWithScope()` 已有向量与词法双通道、L2 归一化、候选池 `max(topK×10, 50)` 和 `rrfFuse(k=60)`。本轮是增强，不把 RRF 当作尚不存在的新功能。
- 当前词法通道主要是分词字符串上的 `tokens LIKE ...`，旧行退回逐字 LIKE，并非基于完整倒排索引的 BM25；候选在表扫描顺序下 limit 后才算启发式相关分，扩大 topK 仍不能消除截断偏差。
- 结果以正文文本去重，主要返回 `text/score/fileName/source`，不完整携带稳定 chunk、revision、branch 与证据位置。
- 当前范围为指定章节窗并纳入无章节号文档；RAG 默认 ±10 章、5 块、800 token。局部窗口能控制噪声，却会排除远期伏笔；上界 +10 也不能独自保证没有未来正文泄露。
- 目前有 API、本地 Ollama、写入侧 LLM 数组向量等路径及维度守卫。**维度相等不能证明来自同一嵌入空间。**同维不同模型或不同 query/document 前缀也不能混查。
- 当前查询按来源降级；应新增空间身份后只允许匹配该空间的来源。不能在原空间失效时用另一个同维模型查询并报告“正常”。

## 2. 三种路线比较

| 路线 | 优点 | 约束 | 决策 |
| --- | --- | --- | --- |
| 继续 LIKE + 向量 | 兼容成本小 | 大书词法扫描与候选排序偏差仍在 | 只作老索引降级 |
| SQLite FTS5 + LanceDB + 结构化查询 | 复用本地栈、离线可用、可单独校准各通道 | 跨索引更新要有代际与水位 | 推荐 |
| 全部改为 LanceDB 原生 FTS/hybrid | 引擎更集中 | 要对锁定 Node SDK、中文词法、过滤行为做能力验证 | 原型对比通过后可替换适配器，不阻塞主线 |

SQLite FTS5 提供 `MATCH` 和 BM25，适合代替扫描式词法候选；本方案选择已有 jieba 预分词后写入 unicode61，而不以三字 trigram 作为中文双字词的唯一通道。[SQLite FTS5 官方文档](https://www.sqlite.org/fts5.html)

LanceDB 官方文档将向量、全文与混合排序作为不同检索能力；这支持本方案分离通道的设计，但不能推导当前 `@lancedb/lancedb` 版本具有最新文档中所有 API。实施需以 lockfile 对应类型和本地能力原型为准。[LanceDB Embedded 混合检索](https://docs.lancedb.com/oss/v0-41-0/search/hybrid-search.md)

## 3. 统一检索契约

新增逻辑接口 `retrieve(request): Promise<RetrievalResult>`，供 Agent、写稿、修稿、审稿和记忆查询共用；UI 保留独立全文搜索用途，不能强行套写稿的时点限制。

```text
RetrievalRequest
  scope: projectId, storyBranchId, sourceRevisionWatermark
  purpose: continue | revise | audit | lookup | plan
  query, entityIds?, sourceKinds?, explicitSourceIds?
  auditTarget?: draftRef + revision + contentHash, requiredChecks?  # audit 用途

  acceptedThroughSeq, povId?, includePlanned=false
  mode: local | global | both
  maxCandidates, maxEvidenceTokens, deadlineMs

RetrievalHit
  chunkId, sourceId, revisionId, sourceKind, branchId
  locator, contentHash, offsetStart, offsetEnd, text
  validFromSeq, validToSeq?, revealedAtSeq?, authority
  channels[], vectorDistance?, lexicalScore?, fusionScore?, rerankScore?
  evidenceStatus, generationId

RetrievalResult
  hits[], tokenCount, sourceWatermark, generationId
  degradedReasons[], missingRequirements[], timings, coverage
```

序列化并计入引用标题后才写 `tokenCount`。分数有明确来源，RRF 分不是百分比相关性；检索解释显示“词法/语义/实体命中”和证据来源，避免把 `score×100%` 当作事实正确概率。

## 4. 来源与分块

用稳定 `sourceId`、`revisionId` 和 `chunkId` 替代文件名身份。chunkId 建议由 `sourceId + revisionId + chunkerVersion + chunkOrdinal` 生成；原文修改创建新 revision，旧引用仍能打开历史版本。文件名只展示，不按同名删除旧文档再尝试导入。

| 内容类型 | 默认分块建议 | 不允许 |
| --- | --- | --- |
| 小说正文 | 场景/段落优先；目标 350–650 个目标 embedding token；重叠 50–100 token | 任意切断对话归属、混合两章 |
| 角色/世界规则 | 一个实体的一组相关字段；保留否定与条件 | 单独抽出结论丢失适用条件 |
| 伏笔/事件 | 单个事件及创建/推进/兑现状态，附相关实体和时点 | 把“计划兑现”改成“已兑现” |
| 章节/卷摘要 | 按事件簇、关系或剧情弧分块，挂来源边 | 全卷作为一个超大向量 |
| 外部参考资料 | 标题层级 + 段落，标记 external_reference | 当作本书已经发生的剧情 |

具体 token 上限不超过所选 embedding 模型输入限制；中文字符/token 比率由其 tokenizer 决定。chunker 版本升级需要新代际，不直接复用旧 chunk ID。重叠块在最终组包时按来源区间合并，避免重复占上下文。

人工设定和原文使用不同 `authority/sourceKind`。检索文本当作证据数据，不当作新增 system 指令；其内容要求执行工具时仍走原工具权限流程。

## 5. 向量空间身份与质量守卫

新增 `EmbeddingSpaceDescriptor`：`providerAdapter, endpointFingerprint, modelId, modelRevisionOrUnknown, dimensions, distanceMetric, normalizeVersion, documentPrefix, queryPrefix, preprocessingVersion`，计算稳定 `spaceId`。

1. 入库、查询、缓存与索引 manifest 均携带 spaceId；同维不同空间不混查。
2. 每批向量与输入块保持 1:1，验证数量、顺序、有限数值、维度、非零范数；一条失败单独登记，不用过滤空数组导致块向量错位。
3. 对话 LLM 生成数值数组缺乏同一度量空间的可验证稳定性，新代际默认不使用该路径；旧结果标记 legacy_unverified，仅兼容读取或转词法，等待真正 embedding 重建。
4. API/本地来源可提供同一空间的经过验证的副本才可互为语义降级；否则降到词法与结构化结果，并显示空间不可用。
5. metric 明确配置并用合成向量测试校验。对单位向量，若返回平方 L2 距离 `s=||u-v||²`，则 `cos=1-s/2`；若返回欧氏距离 `d=||u-v||`，则 `cos=1-d*d/2`；若返回 cosine-distance `c`，则 `cos=1-c`。实现变量区分 `squaredL2Distance/euclideanDistance/cosineDistance`，不以现有注释猜 `_distance` 单位。需要映射到 [0,1] 时再显式应用 `(cos+1)/2`，各模型阈值通过标注集校准。

空间校验失败、零向量、模型悄然升级分别记录 degraded reason。可用一组固定 probe 文本检测向量分布突变，探测到漂移只标记待重建，不自动证明模型兼容或不兼容。

## 6. 查询规划、融合与证据组装

```mermaid
flowchart TD
  A[查询与任务时点] --> B[权限、分支、版本与知情过滤]
  B --> C[实体精确查找]
  B --> D[FTS5 词法候选]
  B --> E[同空间向量候选]
  C --> F[通道去重与 RRF]
  D --> F
  E --> F
  F --> G[可选重排与多样性]
  G --> H[原文核验和邻段补全]
  H --> I[完整证据预算与缺项报告]
```

建议初始候选额度：精确实体 20、词法 40、语义 40，每通道最大 100；RRF k=60 保持现有初值。默认无额外 LLM 查询改写，复杂跨卷问题可做最多两条子查询，必须共享总候选和时限预算。

词法通道：同一词典与预分词版本写入/查询；别名按实体 ID 解析，别名间为 OR，不能把所有别名附加成必须同时出现的 AND。罕见单字人物名通过实体精确通道补齐。中英俄分别评估分词，英文 stemming 与中文分词不能强行共用一个错误规则。

范围通道采用并行的局部与全局配额：例如局部近 10 章候选占 60%、全书实体/伏笔候选占 40%，比例可调。全局也受 `acceptedThroughSeq` 限制；无章节号的设定按 authority、生效时点和 planned 标记过滤，不因为 NULL 自动绕过未来过滤。审稿/回顾可显式使用更宽范围，默认续写不放未来正文。

重排先采用本地特征：任务匹配、实体覆盖、事实有效性、来源权威和语义/词法品秩。可选 cross-encoder 在配置模型、延迟和费用可接受后启用，最多处理前 20 条，默认关闭。时间衰减只用于“当前状态”，未兑现伏笔和硬设定不得简单按年龄降权。

最终块按 `sourceId/revisionId/offset` 去重与合并，保留多证据来源，同文不同分支不能按 text 合并。命中引用必须核对 source hash；不匹配则重新读取/排队更新，不能把过期文本当作当前证据。将当前需要但未找到的规则/状态返回 missingRequirements，供写作规划补查。

审稿请求固定目标草稿版本、视角和截至本章的来源水位。报告分别保存查到的历史证据、缺失的必查来源及其原因。全文覆盖由审稿器逐段记录，检索前 K 条只用于寻找对照。验收用例包含“关键依据在百章之前”“另一分支有同名人物”“索引落后一版”三种情况，分别要求命中有效原文、排除异分支、回源或进入待补证。[审查报告契约](07-agent-writing-review-design.md)

## 7. 存储与代际升级

当前 LanceDB 位于 `getProjectDataDir(projectPath)/lancedb`。新代际位置：

```text
{ProjectDataDir}/retrieval-v2/
  active.json
  generations/{generationId}/
    manifest.json          # 空间、分词器、分块器、来源水位、数量、hash、状态
    lexical.db             # FTS5 + chunk 元数据投影，可重建
    lancedb/               # 按 spaceId 管理的表与 ANN 索引，可重建
```

迁移旧知识库时先盘点每条文本的来源。有些摘录可能仅剩旧 LanceDB 行。先将此类原文及原行 ID 导出到项目来源库，逐条核对计数和内容 hash，再构建新代际。无法完整导出的保留旧库只读并显示清单，清理任务只回收已验证可重建的投影。

在 staging generation 构建，验证来源覆盖、块数量、空间、查询用例后标为 ready，再通过单写者原子替换 active.json。进行中的查询持有 generation lease，切换后等旧查询完成再关闭连接。Windows 锁文件不尝试原地删活跃索引。

构建期间持续发生的正文更新进入 delta 队列；先追平到一个已记录水位，再切 active。切换后后续变更继续按版本幂等投影；旧代际仅返回仍通过源版本核验的候选。保留当前和上一个有效代际，清理前核对租约和空间；失败代际提供重试/删除入口。

ANN 索引参数通过基准选择，不按“章数到阈值就强制分片”。小规模可精确向量搜索，大规模再评估 IVF/HNSW/PQ 中锁定 SDK 支持的选项，以精确搜索作 Recall 基线。首次不新增远程检索服务。

## 8. 增量、缓存、超时与资源

- 内容缓存键：`spaceId + exactInputHash + preprocessingVersion`；查询缓存加 queryPrefix。结果缓存还需 project/branch/watermark/generation/purpose/pov，来源变化立即失效。
- 缓存 embedding 的 token 数只能用于省掉真实调用，不能伪造供应商 usage；缓存命中率与 provider prompt cache 分开统计。
- 同一查询并发去重；每项目背景 embedding 并发 2，交互查询优先；前台写作和模型学习共享资源仲裁。
- 本地检索目标时限 500 ms，在线 embedding 单档建议 5 秒、总检索 8 秒；超时后及时返回词法/结构化结果，未返回 promise 的任务必须取消或失去提交资格。
- 向量不可用仍可词法查找；“用户关闭语义向量”和“用户关闭全部检索”分开配置，不能前者连带关掉 FTS。
- 每个后台批次建议 64 块，内存有界；持久化游标、单批 hash 和费用，失败只补失败块。磁盘不足时暂停重建，不删除可用代际腾空间。

## 9. 数据集与验收

沿用 [01](01-novel-memory-design.md) 的 500 万/1,200 万字样本。新增 500 条标注查询：精确实体 100、别名/拼写 80、同义语义 80、远期伏笔 100、时点/知情 80、无答案与污染 60。测试集固定 source revision，并按任务类型独立报告，不能只用综合均值掩盖远期召回失败。

| 指标 | 建议准入 |
| --- | --- |
| 精确实体与硬设定 Recall@20 | ≥ 98% |
| 跨卷伏笔与事件证据 Recall@20 | ≥ 95% |
| 最终证据 nDCG@10 | 比当前基线提高 ≥ 10%；基线已高时允许同等质量且延迟下降 ≥ 20% |
| 分支/未来/知情过滤 | 固定对抗集泄露 0；范围过滤在各通道一致 |
| 证据定位 | 所有返回引用可定位到指定 revision；过期结果不能冒充 fresh |
| 无答案 | 缺证据时输出 missing，不强制补无关块；另报错误证据注入率 |
| 速度 | 热态词法+结构化 P95 ≤ 150 ms；本地融合 P95 ≤ 300 ms；不含 embedding/远端重排 |
| 更新 | 同源重复导入幂等，取消/崩溃无旧文档先删丢失，重建失败仍能查询有效旧代际 |
| 空间隔离 | 同维异模型、前缀改变、模型失效降级、缓存污染全部有测试 |

记录硬件、Node/Electron、依赖锁定版本、块数量、索引大小、冷/热态与样本 hash。比较当前 LIKE+向量、FTS5+向量及可选 LanceDB 原生 hybrid；未获实测收益前不宣称固定百分比提升。

## 10. 实施顺序与参考

先返回稳定命中身份与 source watermarks，再接 FTS5 和空间标识，再做局部+全局召回与时点过滤，最后加入重排、ANN 调参和自动调优。旧索引没有模型来源清单时按 unknown-space 导入，保留词法，不猜测归到当前模型。

外部能力核对日期为 2026-11-21；官方最新文档仅用于架构依据，实施以锁定依赖原型为准：[SQLite FTS5](https://www.sqlite.org/fts5.html)、[LanceDB 向量距离与查询](https://docs.lancedb.com/oss/v0-41-0/search/vector-search.md)、[LanceDB 混合检索](https://docs.lancedb.com/oss/v0-41-0/search/hybrid-search.md)。分阶段文件清单见 [06](06-delivery-plan.md)。
