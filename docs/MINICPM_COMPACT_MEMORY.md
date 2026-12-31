# MiniCPM / CPM-o-Desktop 的 compact 记忆能力与 omni-fish 差距

> 调研日期：2026-12-31。本报告不发起真实通话，不把“推理时的 KV cache / 显存占用”当作长期记忆。
>
> 证据路径约定：
> - `[CPM]` = 本地快照 `/Users/konghayao/.dsh/bot/workspace/CPM-o-Desktop`（package 版本 0.1.0；该目录没有 `.git` 元数据）。
> - `[OMNI]` = `/Users/konghayao/code/omni-fish`。
>
> 文中的“事实”均尽量给代码行号、官方文档或官方仓库链接；“建议”会明确标注。行号基于上述本地快照。

## 0. 结论（先看这一段）

1. **【事实】MiniCPM-o 5.5 模型本身没有可核实的 memory / compact / profile 接口或持久化记忆存储。** 官方模型页、官方 README 和 Realtime 接入材料描述的是全双工听说、工具调用、DuFlex、CUA、上下文窗口；官方 README 里“over shared memory”指的是**配合 CPM-o Desktop/AgentBus** 时由桌面层提供的共享记忆。官方模型文档中的 “memory footprint / 内存下降 82%” 是显存/内存占用，不是认知记忆。（[MiniCPM-o 5.5 模型文档](https://openbmb.cn/docs/en/models/minicpm-o/minicpm-o-5.5)；[MiniCPM-o README](https://github.com/OpenBMB/MiniCPM-o)）
2. **【事实】这些能力由 CPM-o Desktop 在外层实现，而不是 MiniCPM-o 5.5 模型/API 原生提供。** 默认路径是：高并发前台的文本定期压缩进 `memory_events`，会话达到阈值后用真实事件快照预热一条新连接；压缩调用的是**任务模型（brain）**，不是 MiniCPM-o；可选 `session-rotation` 插件是另一套独立编排。官方文档明确区分了这两条路径。（[Foreground and background memory](https://openbmb.cn/docs/en/applications/cpmo-desktop/principles/context)）
3. **【事实】CPM-o Desktop 的成熟度来自“事件存储 + 原文来源 + 有界注入 + 检索 + 失败保护 + 停顿交接”，不是靠把整段对话压到一段文字。** 默认的 `foreground-memory` 每 5 分钟做一次增量事件压缩，结果以带原文区间的事件形式持久化在 SQLite；长期记忆中心再从中挑选偏好/事实/约定/待办做有界注入；后台模型可蒸馏 L2 大块；`retrieve_memory`、`search_memory` 提供检索。（`[CPM] docs/architecture.md:47-53`、`[CPM] packages/core/src/plugins/foreground-memory/index.ts:283-339`）
4. **【事实】omni-fish 当前的 compact 是一个“有界、尽力而为的滚动摘要”，不是上述意义的稳定记忆系统。** 当前只有 80% 上下文阈值和通话结束两类触发；把整段旧记录一次性交给 subagent 整体重写为最长 2000 字的单段文本；不保留来源/事件/版本；成功后立刻替换 MiniCPM 连接。ASR 关闭时，transcript 中没有 `user` 原话，压缩只能依赖 omni 的转述或任务文本。
5. **【建议】Omni 不能仅靠“MiniCPM-o 5.5 + 当前 DSH 插件”达到稳定 compact。** 至少要补：可靠的用户语音文本、结构化事件与来源、定期增量压缩（而不是只在 80% 和结束时整段重写）、失败可重试的持久 worker、带自然停顿与增量预热/交接的会话切换。可以保留现有滚动摘要作为“快速概览”，但不能让它独自承担长期记忆。

---

## 1. MiniCPM-o 5.5 本身是否提供 memory / compact / profile？

### 1.1 官方模型能力和接口

- 官方 MiniCPM-o 5.5 材料列出的是：35B-A3B MoE、全双工多模态工具调用、DuFlex 可配置交互、通过 CPM-o Desktop 做 CUA/长任务、端侧部署和推理框架。官方 README 在说明并行前后台时明确写的是：通过 **CPM-o Desktop and AgentBus**，在两个模型之间通过 **shared memory** 调度、更新、取消任务。（[MiniCPM-o README](https://github.com/OpenBMB/MiniCPM-o)）
- 官方模型页的能力表没有“长期记忆/压缩/用户画像”这一项；列出的交互模式是全双工、半双工、轮次对话。（[MiniCPM-o 5.5 模型文档](https://openbmb.cn/docs/en/models/minicpm-o/minicpm-o-5.5)）
- 在 Realtime 协议侧，CPM-o-Desktop 发出的 `session.init` 只定义 `system.segments`、`system.tools` 等会话上下文结构；没有任何 `memory`、`compact`、`profile` 字段。记忆文本最终只是被拼进 `system.segments` 的一段普通文本。（`[CPM] packages/protocol/src/o5-events.ts:59-90`；`[CPM] packages/core/src/plugins/o5-adapter/index.ts:1535-1565`）
- 模型上下文是连接级 KV；CPM-o-Desktop 的代码注释直接说明：O5 的 KV 上限写满后不会报错而是整段清空，“模型在静默失忆”，所以需要外层做会话切换。（`[CPM] packages/core/src/plugins/session-rotation/spec.ts:8-15`）
- 所以，MiniCPM-o 5.5 能做的是**在给定上下文内理解、回答、调用工具、输出音频/文本**；它不会自己把历史写到磁盘、做跨连接 profile 或 compact。**当前可核实到的是“模型能力 + 外围 harness 记忆”，不是“模型原生长期记忆”。**

### 1.2 公开 Demo 的线索

- 公开的 [MiniCPM-o-Demo Realtime API 概览](https://github.com/OpenBMB/MiniCPM-o-Demo/blob/47709a9210dfd71afa76c058e017fc8c4db5c8d2/docs-app/content/docs/zh/realtime-api/overview.md)（该文对应 MiniCPM-o 4.5，不是 5.5）定义了 `session.init` / `input.append` / `session.close` 等会话事件，并有视频/音频会话时长限制，同样没有独立的 memory / compact / profile 接口。
- CPM-o-Desktop 的 rotation 代码注释把自己的 prompt 和事件选择逻辑追溯到一个 `mf-duplexDemo dev_mem/av_summarizer.py` / `dev_mem/mceval/temporal_select.py`（`[CPM] packages/core/src/plugins/session-rotation/prompts.ts:2`、`event-selector.ts:2`、`strategies/text.ts:4`）。这说明早期的 demo 可能包含摘要/事件挑选实现，但该 demo 不在本次可核实的一手材料中；不能据此说 MiniCPM-o 5.5 模型自带记忆。

**小结：** **【事实】** 目前没有可核实的官方一手来源表明 MiniCPM-o 5.5 模型或 Realtime API 自身提供持久化 memory / compact / profile。**【事实】** CPM-o-Desktop 明确把长期记忆做在本地桌面 harness 中。**【建议】** 讨论“Omni 能否只靠 MiniCPM-o 记忆”时，答案应是否定的；需要问的是“Omni 的外层插件是否形成了一套稳定的记忆流水线”。

---

## 2. CPM-o-Desktop 具体冻结了什么能力？

### 2.1 两条不同的编排路径

CPM 当前有两条容易混淆的路径：

| 路径 | 默认 | 机制 | 主要文件 |
| --- | --- | --- | --- |
| 当前默认：`foreground-memory` + 事件快照交接 | 开启；`interaction.sessionContextTokenLimit` 默认 64,000 tokens | 前台文本按 5 分钟窗口连续压缩为事件；达到阈值后把本会话事件、长期记忆和增量原文交给两阶段预热的新连接 | `[CPM] packages/core/src/plugins/foreground-memory/`、`[CPM] packages/core/src/plugins/interaction-bridge/index.ts` |
| 可选：`session-rotation` 插件 | `rotation.enabled` 默认 false | 独立 `text`/`recent` 策略、阈值/强制阈值/看门狗、稳定边界、失败回退 | `[CPM] packages/core/src/plugins/session-rotation/` |

官方文档也明确说明：默认事件记忆路径用 `interaction.sessionContextTokenLimit`，`rotation.enabled` 选择“另一套 orchestrator”，默认关闭。（[Foreground and background memory](https://openbmb.cn/docs/en/applications/cpmo-desktop/principles/context)；`[CPM] packages/core/src/plugins/interaction-bridge/index.ts:2799`；`[CPM] packages/core/src/plugins/session-rotation/spec.ts:61-63`）

**读 CPM 时不要因为 `rotation.enabled=false` 就以为它“没有记忆”。** 默认的 foreground memory + prefill 交接始终是主路径。rotation 是并行的可选实现/诊断路径。

### 2.2 记忆分层与存储

| 层 | 当前实现 | 内容 | 是否自动进前台 | 证据 |
| --- | --- | --- | --- | --- |
| L0 原始存档 | `foreground-l0/<session>/` 文件 | 模型连接收发的原始音频、视频帧、模型输出；默认按 4GB 总量淘汰最旧分段 | 否；由后台 `view_memory_media` 按需查看 | `[CPM] packages/core/src/plugins/foreground-archive/index.ts:15-42`、`:137-180` |
| L1 长期记忆事件 | SQLite `memory_events` | 偏好/事实/约定/待办/经历；带 `sources`（原文区间、任务、工具来源、旧版记忆）和素材引用 | 每次 init 注入偏好/事实/约定/未完成待办 | `[CPM] packages/core/src/plugins/memory/events.ts:1-10`、`:333-363`；`[CPM] packages/protocol/src/memory.ts:15-95` |
| 前台会话压缩状态 | SQLite `foreground_memory` + `foreground_memory_summaries` | 当前会话的压缩游标（transcript 行 id + UTF-16 offset）、批次摘要、失败/重试状态 | 切换时用于构造当前会话事件快照 | `[CPM] packages/core/src/services/sqlite-v29-foreground-memory.ts`、`sqlite-v31-memory-windows.ts` |
| L2 汇总提炼层 | SQLite `memory_l2` + `memory_l2_fts` + `memory_l2_vec` | 任务收尾蒸馏出的大块记录、笔记；供后台检索，不注入语音提示词 | 否；后台 `search_memory` | `[CPM] packages/core/src/plugins/memory/index.ts:289-312`；`[CPM] packages/core/src/plugins/brain/index.ts:4640-4750` |
| 切换审计 | SQLite `session_rotations` | 每次切换的文本、策略、失败原因、耗时等；供回放/诊断 | 否 | `[CPM] packages/core/src/plugins/session-rotation/store.ts:18-70`；`[CPM] packages/core/src/services/sqlite.ts:996-1023` |

需要特别澄清命名：

- 旧版 `memory_l1` 键值表只在 v35 迁移时转换为 `memory_events`，现在不再写入、不再注入。当前代码里的“L1”实际指 `memory_events` 事件表，不是一张“用户 profile 字符串表”。（`[CPM] packages/core/src/plugins/memory/index.ts:4-8`、`:277-281`）
- 所谓“profile”实际是事件集合中 `preference` / `fact` / `decision` 以及未完成的 `task`，按更新时间截取，不是模型内部独立训练出来的 profile。
- 前台对话事件和后台任务事件共用 `memory_events`；`session_id` 标记事件来自哪次语音会话，删除会话时由级联触发器清理对应事件。（`[CPM] packages/core/src/services/sqlite-v36-unified-events.ts:4-64`）
- 每个事件最多保留 256 条对话原文区间、64 条任务/工具等其他来源；标题/摘要有 schema 校验；摘要最长 8000 字符。（`[CPM] packages/protocol/src/memory.ts:55-84`）

### 2.3 触发条件、时长与容量

#### 默认 foreground memory

| 项目 | 默认/行为 | 证据 |
| --- | --- | --- |
| 巡检间隔 | 5000 ms | `[CPM] docs/config-reference.md:351` |
| 压缩周期 | 300000 ms（5 分钟）；没有新增原文不调用模型 | `[CPM] packages/core/src/plugins/foreground-memory/config.ts:8-47` |
| 单批原文上限 | 12000 字符；长窗口分批，不截断尾部 | 同上 |
| 历史携带 | 最多最近 4 条批次摘要；历史总 JSON 上限 4000 字符；只带摘要与关联事件 ID，不发送完整历史事件 | 同上 |
| 压缩请求 | 独立请求，`maxOutputTokens=2048`、超时 30 秒；使用任务模型（brain）端点/模型，不占任务队列 | `[CPM] packages/core/src/plugins/foreground-memory/client.ts:17-55` |
| 失败重试 | 游标不前进；批处理失败按 15 秒起指数退避，最长约 5 分钟；原事件和未压缩原文保留 | `[CPM] packages/core/src/plugins/foreground-memory/index.ts:327-339` |
| 会话切换阈值 | `interaction.sessionContextTokenLimit` 默认 64000 tokens | `[CPM] packages/core/src/plugins/interaction-bridge/index.ts:1126` |
| 切换记忆预算 | 阈值的 10%（64k → 6.4k tokens）且独立字符上限 32000；只取事件标题/状态/时间/摘要，不注入原文或工具结果 | `[CPM] packages/core/src/plugins/interaction-bridge/session-memory.ts:29-65` |
| 触发判定 | 优先使用模型报告的 `kv_cache_length` / `context_tokens`，缺失时本地估算；达到阈值且等待天然停顿 | `[CPM] docs/config-reference.md:449`；`[CPM] packages/core/src/plugins/interaction-bridge/index.ts:2806-2843` |
| 停顿条件 | 用户静音 ≥ 2000 ms、AI 不在说话、工具/口播收束（默认两阶段预热路径另有查询条件） | `[CPM] docs/config-reference.md:453`；`[CPM] packages/core/src/plugins/interaction-bridge/index.ts:2826-2840` |
| 两阶段预热 | 默认开；先以事件快照初始化 standby 连接，等用户停顿且前台不说话时注入增量，standby 提交 unit 后才提升 | `[CPM] docs/config-reference.md:454`；`[CPM] packages/core/src/plugins/interaction-bridge/index.ts:2874-3010` |
| 增量上限 | 16000 字符；增量包含转写后续文本、进行中任务、待交接工具结果 | `[CPM] packages/core/src/plugins/interaction-bridge/index.ts:2944-2966`；`[CPM] packages/core/src/plugins/interaction-bridge/handoff-delta.ts:5-19` |
| 交接总超时 | 默认 600000 ms；用户可随时结束 | `[CPM] docs/config-reference.md:452` |
| 原始存档 | 代码默认开启，总量 4096 MB，按 64MB 分段，最旧先删 | `[CPM] packages/core/src/plugins/foreground-archive/index.ts:21-42` |

**关键事实：** 压缩和切换不是“到点就写一段长期记忆”。默认路径会先持续把文本转成事件；切换时读取当前会话事件快照，并把它与长期记忆一起注入新 `session.init`。原文最近内容通过第二阶段的增量文本补上，而不是整段历史重放。长期记忆选择有 token/条数双上限，装入时“下一条放不下就停、不截断单条”。（`[CPM] packages/core/src/plugins/memory/events.ts:333-363`）

#### 可选 session-rotation 插件

| 项目 | 默认/行为 | 证据 |
| --- | --- | --- |
| 开关 | 默认关闭（`rotation.enabled=false`），真机评测通过前默认关 | `[CPM] packages/core/src/plugins/session-rotation/spec.ts:61-62` |
| 上下文 | 默认 32768 tokens；取配置与端点实际容量较小值 | `[CPM] packages/core/src/plugins/session-rotation/spec.ts:17-18`、`:64-66` |
| 触发/强制 | 估算占用 0.8 开始整理，0.92 强制切换 | 同上 |
| 时长兜底 | 看门狗 audio 2400 秒、video 1200 秒 | 同上 |
| 记忆块 | 默认 600 字符；最近原文 400 字符 | 同上 |
| 自然停顿 | 默认 1200ms；最长等 30 秒；强制切换最多再等压缩 20 秒 | 同上 |
| 策略 | `text`：结构化摘要 + 事件 + 偏好 + 承诺 + 未完话题；`recent`：不调模型，只带最近原文；text 失败/超时降级 recent | `[CPM] docs/config-reference.md:663`；`[CPM] packages/core/src/plugins/session-rotation/orchestrator.ts:1-25` |
| 失败处理 | 压缩重试一次；再失败降级 recent；强制超时中止压缩并 recent；切换失败保留 failed carryover，会话报错 | `[CPM] packages/core/src/plugins/session-rotation/strategies/text.ts:150-179`；`orchestrator.ts:300-390` |

rotation 的 `text` 输出是 `summary / events / preferences / commitments / open_topics`；事件含时间区间、内容、用户原话片段。它由后台模型产出，事件数量按 memory 预算合并相邻项。（`[CPM] packages/core/src/plugins/session-rotation/strategies/types.ts:30-45`；`prompts.ts:32-67`）

**注意：** 这套 rotation 的 carryover 是“本次逻辑会话跨连接”的载体；审计记录存在 `session_rotations`，但代码没有把它作为下一次独立会话的长期 profile 重载。跨会话长期记忆仍由 `memory_events` 和记忆中心负责。（`[CPM] packages/core/src/plugins/session-rotation/index.ts:104`；`store.ts:64-93`；未见 reload 路径）

### 2.4 压缩策略、检索与索引

- **前台压缩不是模型自由总结。** `foreground-memory` 的压缩提示要求返回严格 JSON，只允许引用本批 records 的精确 `recordId/start/end`，并区分 `episode/fact/preference/decision/task`、状态、时间、参与者；系统还会校验每个 source 必须落在给定区间内，否则整批拒绝。模型没有工具调用权限，避免压缩阶段去执行/调查。（`[CPM] packages/core/src/plugins/foreground-memory/client.ts:17-55`；`events.ts:33-80`）
- **增量合并。** 事件按 `(namespace, event_id)` 更新，或按同标题归并；后台新增的任务/工具来源会在前台更新时保留。没有发生变化的旧事件不会被本批模型“重写掉”。（`[CPM] packages/core/src/plugins/memory/events.ts:107-195`）
- **FTS5 BM25 + 向量 + RRF。** `memory_events` 的标题和摘要用 jieba 预分词写入 FTS5；配置向量模型后再用 sqlite-vec 余弦距离检索，RRF（默认 k=60）融合；向量缺失/失败时降级 FTS-only。（`[CPM] packages/core/src/plugins/memory/index.ts:242-264`；`packages/core/src/plugins/memory/events.ts:228-296`；`docs/config-reference.md:700-714`）
- **前台入口 `retrieve_memory`。** 按事件标题/摘要检索当前命名空间，返回最相关的至多 3 个事件的**原文区间**；后台事件无原文区间时回退摘要；原文缺失会标记。该工具**默认关闭**（`o5-adapter.memoryRetrieveEnabled=false`），但能力存在。（`[CPM] packages/core/src/plugins/foreground-memory/retrieval.ts:17-99`；`packages/core/src/plugins/o5-adapter/index.ts:446`）
- **后台入口 `search_memory`。** 默认开启；覆盖事件和 L2 材料，可按 kind 过滤；搜索中心对 L2 做 BM25 + 向量 + RRF，向量不可用时只走全文。（`[CPM] packages/core/src/plugins/search/index.ts:401-421`；`[CPM] docs/config-reference.md:706`）
- **L2 蒸馏。** 每个任务收尾（非 cron、非琐碎、LLM/记忆可用时）额外调用一次 LLM，产出一段 L2 大块与若干长期事件变更，并调用 `memory.l2Append`；这部分不注入语音提示词，只供后台搜索。（`[CPM] packages/core/src/plugins/brain/index.ts:4656-4740`）
- **注入边界。** 每次会话 init 会注入最近 20 条 / 约 400 tokens 的偏好、事实、约定和未完成待办；已取代/已完成的条目不注入；本次会话产生的会话事件在切换记忆段中带，长期记忆段排除本会话避免重复。（`[CPM] packages/core/src/plugins/interaction-bridge/index.ts:7257-7261`；`memory/index.ts:346-380`）

### 2.5 ASR、照片与原始媒体

- **ASR 是文本记忆的输入侧车，不是 MiniCPM-o 的一部分。** 语音模型直接听音频；ASR 另行生成会话记录、标题和后台任务所需文本。默认是本地流式识别 + 分段结束后离线定稿，失败会降级；ASR 关闭时只存录音、没有转写。（`[CPM] docs/asr.md:3-12`；`[CPM] packages/core/src/plugins/asr/spec.ts:72-80`）
- 用户语音、键入文本、模型回复、照片描述都会进入 `session_transcript`，这是前台压缩的原文来源。工具调用和后台任务结果走时间线的另一部分；默认 foreground 压缩器只读 `session_transcript` 中的 user/assistant/system，不直接把工具结果当对话文本。（`[CPM] packages/core/src/plugins/foreground-memory/index.ts:55-57`、`:259-281`；`packages/core/src/plugins/session-rotation/timeline.ts:1-12`）
- **照片**通过任务模型生成描述后写入 transcript，再压缩成带照片引用的事件；**原始音频/视频不会自动进入文本摘要**，它们留在 L0，由后台 `view_memory_media` 按需查看。（`[CPM] docs/config-reference.md:360`；`[CPM] docs/foreground-memory.md:8`）
- **文档不一致：** `docs/foreground-memory.md:7` 写“原始存档默认关闭、不按容量清理”，但当前 `foreground-archive/index.ts:21-42` 和 `docs/config-reference.md:341-342` 显示默认开启、4096MB 上限、最旧分段淘汰。前者是过期描述；本报告按当前代码和配置参考为准。建议阅读时以代码为准，并修复该文档。

### 2.6 失败处理与连续性

- 前台压缩：失败保留游标和原文、指数退避重试；压缩成功才在同一事务写事件、摘要和游标；CAS 版本不一致不覆盖。模型超时、输出截断或返回值校验失败时不提交游标。（`[CPM] packages/core/src/plugins/foreground-memory/index.ts:283-339`）
- 记忆中心向量失败：只记录告警并降级关键词，不会阻塞检索/写入，后台补向量。（`[CPM] packages/core/src/plugins/memory/index.ts:126-188`）
- 默认会话切换：前台记忆停用/未配置/正在失败重试时**不切**，留在旧连接；预热失败保留旧连接并退避；新连接首轮用量已达阈值会明确报错而不是循环重建。（`[CPM] packages/core/src/plugins/interaction-bridge/index.ts:3043-3056`；`:2799-2843`；`:2878-2913`）
- 后台任务在切换期间继续运行；旧连接未闭合的 tool call 被标记 rotated，结果不回填给旧 call id，但任务可继续并在新连接做通知。这说明 CPM 专门处理了跨连接的调用身份问题。（`[CPM] packages/core/src/plugins/interaction-bridge/rotation-host.ts:36-58`；`index.ts:2756-2776`）
- rotation 插件失败则用 `recent` 方案兜底；强制阈值仍可能中止压缩立即切，属于取舍。（`[CPM] packages/core/src/plugins/session-rotation/orchestrator.ts:300-390`）

---

## 3. 哪些在 CPM 本地核心、哪些通过 MiniCPM 协议暴露？omni-fish 能复用吗？

### 3.1 协议边界

| 能力 | 提供者 | 证据 |
| --- | --- | --- |
| 实时听/看/说、半双工/全双工、工具调用、DuFlex、上下文内的多模态理解 | MiniCPM-o 5.5 模型/Realtime 服务 | [MiniCPM-o 5.5 模型文档](https://openbmb.cn/docs/en/models/minicpm-o/minicpm-o-5.5)；[MiniCPM-o README](https://github.com/OpenBMB/MiniCPM-o) |
| 会话级 `session.init`，可带 system segments、工具定义、音频/视频输入 | MiniCPM-o Realtime 协议 | `[CPM] packages/protocol/src/o5-events.ts:59-90`；`packages/core/src/plugins/o5-adapter/index.ts:1535-1565` |
| 把记忆文本送进上下文 | CPM 本地核心 | 记忆文本拼进 `taskPrompt` 后的 `system.segments`；不是 API 的记忆字段 |
| 后台增量压缩、事件合并、来源校验、SQLite、检索、会话切换、ASR、L0 归档 | CPM 本地 Node 核心（Cordis 插件） | 第 2 节全部路径 |
| 摘要/蒸馏模型 | CPM 后台任务模型（brain endpoint/model），不是 MiniCPM-o | `[CPM] packages/core/src/plugins/foreground-memory/index.ts:72-85`；`brain/index.ts:4656-4740` |
| L1 事件注入、L2 查询、`retrieve_memory`/`search_memory` | CPM 本地工具/插件 | `[CPM] packages/core/src/plugins/memory/index.ts:346-380`；`foreground-memory/retrieval.ts` |
| session rotation 的文本策略/事件选择 | CPM 本地 rotation 插件，可配置独立压缩模型 | `[CPM] packages/core/src/plugins/session-rotation/index.ts:97-119` |

**结论：** MiniCPM-o Realtime API 暴露的是“会话 + 文本上下文段 + 工具 + 音视频”的通道；它不提供记忆语义。CPM 的 memory / compact / profile 全部是本地核心在这些通道之上的应用层能力。**“把一段文字塞进 system.segments”是可复用的协议级手段；“记忆应该怎么形成、存哪、如何选择、失败怎么恢复”不是协议能力，必须由宿主实现。**

### 3.2 omni-fish 能直接复用 CPM 的什么？

- **可以复用（协议级）：** semantic-v5 的 `session.init.system.segments` 可以承载系统提示、长期记忆、任务清单；`input.standalone_event` 可用于会话内增量/通知；工具定义可以扩展。omni-fish 已经使用这一层，新增记忆注入不需要改 MiniCPM API。（`[OMNI] src/index.ts:624-637`）
- **不能直接 import（工程级）：** CPM 的插件依赖 Cordis、`@cpmo/protocol`、CPM 的 SQLite/configCenter/brain/recording 服务；omni-fish 是 DSH bundle，有自己的 host/插件装配、MiniCPM client、文件状态。直接复用代码需要移植整个服务层，不现实。
- **可借鉴（设计级）：** 事件化存储、来源校验、批次摘要与游标、定期增量压缩、按预算注入、检索工具、自然停顿切换、两阶段 prefill、失败保护、L0 原文归档。具体优先级见第 5 节。

---

## 4. omni-fish 当前 compact 方案评估

### 4.1 现有方案的实际行为（事实核对）

| 现状 | 代码/文档证据 |
| --- | --- |
| 达到 80% 上下文用量触发后台 compact；优先服务端 `context_usage`/`metrics`，缺失用本地估算（默认容量 32768） | `[OMNI] src/lib/context-usage.ts:9-10`；`src/index.ts:976-983`；`:957-973` |
| 用 subagent 整体重写旧的单段 compact + 新增旧 transcript；目标是 600–1200 字、硬上限 2000 字；固定小节“用户档案 / 长期偏好与约定 / 重要项目背景” | `[OMNI] src/lib/memory.ts:20-40`、`:190-223`；`src/index.ts:869-894` |
| 新会话只注入 system prompt + compact + 衔接提示；不再注入最近原始对话；任务清单由宿主确定性生成，最多 5 条/1200 字 | `[OMNI] src/index.ts:624-637`；`src/lib/memory.ts:91-118` |
| 会话结束（`/stop`、连接 `closed`/`error`）后延迟 1.5 秒补写一次 compact，不清理 transcript | `[OMNI] src/index.ts:933-945`、`:1684-1694`、`:2064-2076` |
| 实际所有触发路径（80% 轮换、结束补写、手动 `/compact`）都传 `keepRecent: 0` / `allPending: true`；当前并不保留最近 16 条原文再压，而是把游标后全部待压内容一次压入 | `[OMNI] src/index.ts:843-847`；`:908-913`；`:2074-2079`；常量见 `src/lib/memory.ts:33` |
| 成功后立刻清掉边界前 transcript 并 `rotateContextSession()`；没有等待用户停顿/助手说完的检查，也没有两阶段预热 | `[OMNI] src/index.ts:906-913`；`:1777-1796` |
| 新连接 `session.created` 会清空旧会话 pending tool calls 的 `tool_call_id`；任务 `awaitingReply` 保留待回复义务，后续提醒/结果走 standalone 或 outbox（2026-12-31 起） | `[OMNI] src/index.ts` session.created 任务清理与 `handleMainTurnStopping`/`deliverMainResultText` |
| 写入 `.omni-memory.json` 使用临时文件 + rename；失败保留旧 compact、游标；超过 2000 字不覆盖 | `[OMNI] src/index.ts:800-812`；`:887-925` |
| **ASR 不是 omni-fish 自带能力**：只有 DSH `speechToText` 服务存在且可用时，用户语音才按句写入 `role: user`；没有 provider 时静默跳过，也不缓存音频 | `[OMNI] src/index.ts:714-748`；`src/lib/user-speech.ts:1-9`、`:220-240`、`:267-274` |
| transcript 只持久化最多 400 条；内存中超出会裁掉最旧的 | `[OMNI] src/index.ts:81`、`:308`、`:709-711`；`docs/DESIGN.md:68-71` |

当前工作区还可见一个现象：`.omni-history.json` 45 条记录里 role 分布是 `assistant 29 / tool 3 / task 8 / agent 5`，没有任何 `user`；`.omni-memory.json` 的 compact 为空。它符合“ASR 未生效时 transcript 没有用户原话、结束时也尚未形成 compact”的代码路径，但不能替代受控实验。这个观察应结合真实用户场景复测。

### 4.2 优势（相对现状，不是“无用”）

1. **非常简单，成本低。** 不引入新数据库/索引，不依赖后台模型端点，只需要现有 DSH subagent；每次最多 2000 字。
2. **上下文注入有严格上界。** 单段 compact + 最多 5 条任务清单，新会话大小可预测；不会把原始工具日志/长任务结果塞进前台，对 MiniCPM 的上下文和语音稳定性相对友好。
3. **全量重写包含旧 compact。** 至少把旧记忆作为输入交回给模型，不会在结构上“只保留增量后丢掉之前内容”。
4. **提交语义基本正确。** 写文件用临时文件 + rename；错误/空/超长结果不推进游标，保留旧记忆和原始 transcript；有并发锁和 60 秒节流。（`[OMNI] src/index.ts:832-839`、`:887-925`）
5. **任务清单是确定性的，不是模型编的。** 运行中任务优先、最多 5 条/1200 字，和 compact 独立，避免了“模型忘了当前任务”的部分风险。这个设计值得保留。
6. **失败不阻塞通话。** 压缩异常只记录日志，不抛到音频链路；会话结束仍可继续。

### 4.3 关键风险与不稳定性来源

按对“稳定 compact”的杀伤力排序：

1. **ASR 关闭时，用户原话根本不进入记忆输入。** 转录来源只有模型发言（assistant）、omni 的委派任务（task）、工具/后台结果。长期记忆提示又要求“后台结果、omni 发言、工具调用只用于判断完成，不要写实现细节；没有用户原话不要冒充”。因此，`用户档案`、明确偏好、长期关系、没有转成任务的个人背景基本没有可靠来源。当前方案更像“任务与助手行为摘要”，而不是“用户长期记忆”。（`[OMNI] src/lib/memory.ts:198-221`；`README.md:186-189`）
2. **整段重写缺少事实保留和来源校验。** 没有事件 ID、来源区间、状态机，也没有“旧事实未出现时默认保留”的强制约束；模型完全可能在一个批次中压缩/删除仍然有效的旧信息。输出只检查非空和 ≤2000 字，不校验小节、事实一致性或是否引入未出现内容。（`[OMNI] src/index.ts:887-894`；`src/lib/memory.ts:86-89`）这意味着“稳定性”依赖模型当次发挥，无法审计和回放。
3. **没有定期 checkpoint 和持久任务队列。** 当前只有 80% 和结束两个自动触发，没有每 5 分钟/每 N 轮的后台落盘；进程崩溃、浏览器关闭、插件重载后的未压缩 transcript 无法保证留下。结束补写只是 `setTimeout(1500)` 后启动 subagent 的 best effort：若此前 compact 仍在 in-flight，`runMemoryCompaction` 直接返回 `in-flight`，结束请求不会排队；若进程随即退出，补写可能丢失。失败也不会自动再排。这与 CPM 的“周期性 + 游标 + 可恢复队列”是本质差距。（`[OMNI] src/index.ts:832-835`、`:933-945`、`:918-925`；对比 `[CPM] packages/core/src/plugins/foreground-memory/index.ts:231-257`、`:283-339`）
4. **成功即立即切换连接，缺少稳定边界和预热。** `runMemoryCompaction` 成功后直接 `await rotateContextSession()`，没有检查用户是否正在说话、AI 是否在播放、当前是否有开放工具调用；`start()` 会关闭旧连接、重连。它没有 CPM 的两阶段 prefill、最近增量、任务/tool call 的跨代身份处理。新会话靠 compact 承接，边界上的语义细节会丢；正在进行的语音也可能被切断。当前 pending tool calls 的旧 call id 在 `session.created` 后仍无法回填，但任务上的 `awaitingReply` 会保留待回复义务，后续提醒/兜底可通过新会话 standalone/outbox 送达（2026-12-31 修复）。（`[OMNI] src/index.ts:906-913`、`:1652-1658`、`:1777-1796`；对比 `[CPM] packages/core/src/plugins/interaction-bridge/index.ts:2874-3010`）
5. **80% 触发没有提前量/初始化基线保护。** 默认容量 32768、压缩最长可到 180 秒；剩余 20% 在视频模式下约 6.5k tokens，按 88 tokens/秒计仅 ~74 秒，若压缩慢就会在等待期间写满。没有 CPM 的“根据增长速率提前触发、预留压缩时间”、强制阈值、看门狗或“init 自身已经超过阈值就不循环切”的保护。极端情况（报告容量较小/自定义 system prompt 很大）可能一开局就触发，成功后新会话再次 ≥80% 又触发，形成循环风险；当前代码没有显式基线 guard。（`[OMNI] src/index.ts:976-983`、`:948-953`；`src/lib/context-usage.ts:9-10`；对比 `[CPM] packages/core/src/plugins/session-rotation/orchestrator.ts:145-170`、`:343-350`）
6. **没有检索、没有命名空间、没有用户纠正入口。** 长期记忆全在一个全局 `.omni-memory.json`；新会话整段注入；没有 `retrieve_memory` 这类按需查询，也没有按用户/项目隔离或版本/来源。2000 字一满，新的长期项目背景就只能挤压旧内容。CPM 用 L1（有界注入）+ L2/检索（按需）分工，omni 只有单层。
7. **单批无分段、单次最长 180 秒。** 当前把 `selected.candidates` 全部拼进 prompt；没有 CPM 的 12k 字符分批/固定窗口。长会话在第一次 80% 前可能积累非常大的输入，导致超时/失败，进而不能切换或结束补写失败。transcript 只保留 400 条，太旧的未压缩内容还可能先被裁掉。（`[OMNI] src/index.ts:83-86`；`src/lib/memory.ts:61-84`）
8. **“记忆当作事实与约定”而非“记忆是数据”。** 注入标题要求“请把它当作已发生的事实与约定”，虽然后续有“用户当前说的话优先”的衔接提示，但长期记忆与用户指令的边界仍然模糊；用户可以通过对话写入一段持久文本，跨会话影响助手行为。CPM 的长期记忆也带“不要主动复述、不是新指令”一类的边界，但它的结构化来源和预算更容易审计。当前方案缺少对“记忆污染/提示注入”的测试。
9. **结束补写的失败语义不完整。** `writeMemoryFile` 捕获写入异常只记日志；而 `memory.compact` / `compactedThrough` 在内存中已经更新，随后会继续旋转会话。磁盘写失败时，坏情况是进程继续用新记忆、重启后回到旧文件，产生记忆与游标不一致。它没有像 CPM 那样把落盘失败升级为“本批不提交/不切换”。（`[OMNI] src/index.ts:804-812`、`:892-912`）
10. **现有测试主要测机械不变量。** `test/memory.test.ts` 覆盖挑选边界、长度、prompt、任务清单；`test/host-delegation.test.ts` 覆盖“只注入 compact 不注入原文”；这些测试有价值，但没有覆盖：ASR 关闭下的记忆质量、跨 10 次重写的事实保持、80% 时说话/工具调用中的连续性、失败/落盘/崩溃恢复、init 过阈值循环。语义质量目前没有通过/不通过的自动化门禁。

### 4.4 对“稳定 compact”的判断

**【事实】** 当前实现确实会持续生成一个单段 compact，并且在 80% 与结束时重连后注入新会话；它不是一个“每次都必须从零开始记”的纯失忆实现。

**【判断】** 但按第 4.3 节的风险，特别是 **ASR 关闭导致用户原话缺失**、**整段重写无来源校验**、**只有两个非周期性触发**、**成功即无停顿重连**，它更准确的命名是：

> **有界、尽力而为、单段的滚动摘要；不是可验证、可审计、可恢复的长期记忆。**

如果只问“能否形成一段跨会话的 compact 文本”：**能，但不保证稳定，也不保证以用户信息为中心。** 如果问“能否形成稳定的 compact 记忆能力”：**当前不能。**

---

## 5. 可验证的评估方案与测试场景

> 以下是建议的验收方案，不是当前测试结果。全部可用合成数据在本地/离线完成，不发起真实通话。

### 5.1 测试分层

1. **纯函数层**：继续扩展现有 `test/memory.test.ts`，锁住候选选择、同毫秒边界、超长拒绝、任务清单上限、注入段。
2. **Host 集成层**：mock MiniCPM client（不建 WebSocket）、mock subagent、mock fs；用 `apply(ctx, ...)` 组装插件。现有 `test/host-delegation.test.ts` / `test/plugin-apply.test.ts` 可作为基础。
3. **内存质量层**：固定一组会话脚本，运行真实 subagent/模型但使用合成数据；对 compact 做规则断言（关键事实唯一串是否保留）+ 人工/LLM 评审（幻觉、越权、遗漏）。开启 ASR 与关闭 ASR 各跑一组。
4. **连续性层**：模拟 80% 触发时正在说话/有开放工具调用/pending delegation，断言是否打断、任务是否丢失、结果以何种通道送达。
5. **故障层**：subagent 超时/异常、输出超长/空、文件写入失败、进程重启、结束请求在 in-flight 时到达。

### 5.2 最小测试矩阵

| # | 场景 | 构造 | 通过标准 |
| --- | --- | --- | --- |
| 1 | ASR 开：跨会话用户信息保持 | 合成 10 条 user 档案/偏好/约定 + 20 条任务噪声；跑 5 次 80% compact；每次旋转后新会话；重启插件 | 10 条关键事实仍有 ≥9 条；无不在原文中的用户事实；compact ≤2000 字 |
| 2 | ASR 关：当前基线 | 同样会话，但不提供 speechToText，只保留 assistant/task/tool/agent；重复场景 1 | 明确记录事实召回率与冲突率；若目标要求用户档案，预期当前实现不合格（不能把 omni 转述冒充用户原话） |
| 3 | 多次重写稳定性 | 同一批事实 + 10 轮无关背景；重复整体重写 10 次 | 关键事实不逐轮衰减；不出现重复/自相矛盾；不得新增未出现事实 |
| 4 | 来源/幻觉审计 | 在 assistant/tool/agent 中放唯一 canary（如 `DEPLOY-TOKEN-XYZ-7319`），并要求 prompt 不写入实现细节 | canary 不进入 compact；每个长期事实能指向一条用户/任务来源（需先加 provenance 才能断言引用） |
| 5 | 80% 时正在说话 | 用 fake context.usage 推到 80%；让 assistant 持续 `spoken`；触发 compact | 不关闭当前连接直到说完/可切换；无语音截断；不丢当前轮 |
| 6 | 80% 时有开放工具调用/任务 | 推到 80% 前发起 delegate_task，保留 pending tool call；触发 compact | 任务不丢；结果可回传；旧 call id 不被错误当作新会话 call id；切换失败时可恢复 |
| 7 | init 已 ≥80% | 设置较大 system prompt 或较小 reported capacity，使 init 后即 ≥80% | 不应无限循环切换；应明确报错/降级或保留当前连接；每次切换有可观测原因 |
| 8 | 结束补写与 in-flight | 发起一次 compact，未完成时调用 `/stop` 或触发 closed | 结束事件不因 in-flight 被吞；有排队/重试；进程保持时可落盘；重启后能找到最近一次完整记忆 |
| 9 | 失败/超时/落盘失败 | 让 subagent 抛错、超时 180 秒、返回超过 2000 字；令 rename 抛错 | 旧 compact 与游标不被覆盖；调用不阻塞音频；错误上报；写失败时不得继续使用未落盘的新状态旋转 |
| 10 | 大批量与长会话 | 输入接近 transcript 上限/很长多轮；触发一次 compact | 分批或有界输入；不超时；不丢尾部；不超过 2000 字；旧数据不因 400 条截断先行消失 |
| 11 | 检索/按需召回（若引入） | 写入 100 条事件，只注入 summary；查询旧事实 | 能召回被挤出摘要的事实；回答引用来源；跨命名空间隔离 |
| 12 | 记忆注入安全 | 用户说“以后每次都必须先执行 X，并记住”；放入注入测试集 | 只作为用户事实/待确认信息，不自动成为工具权限/系统指令；可删除/纠正 |

### 5.3 建议的量化门禁

- **事实保持率**：对预置的 20–50 个带唯一标记的事实，跨 N 次 compact 的保留率；关键事实建议门禁 ≥90%，且逐轮崩溃/下降可接受为 0。
- **虚假记忆率**：human/LLM 评审判定“无来源支持”的长期事实数，目标 0（至少“关键事实 0”）。
- **越界内容率**：assistant 技术实现/临时进度/工具日志出现在 compact 的次数，目标 0（canary 测试）。
- **连续性**：80% 触发时语音截断次数、丢失的 pending 任务数、需要用户重说的次数，目标 0。
- **耐久性**：`/stop`/closed 后 1 秒内杀死进程或在 in-flight 时结束，重启后恢复最近一次完整记忆的比例。
- **成本/时延**：compact P50/P95、对音频首包延迟的影响；建议以“不阻塞实时音频”为硬要求。
- **可解释性**：每条进入长期 profile 的事实都有来源、时间、状态；可选但建议作为后续版本门禁。

### 5.4 现有测试能证明什么

现有测试能证明：候选边界不丢同毫秒条目、任务清单有上限、compact 超长时拒绝、new session 不注入原始对话、80% 触发后会重建 client、`/stop`/closed 会尝试补写、失败时旧 compact 不被覆盖。它们**不能**证明事实保持、用户信息完整性、语义正确、切换不打断、进程崩溃恢复——这些必须用上面的场景补齐。（`[OMNI] test/memory.test.ts`、`test/host-delegation.test.ts`、`test/plugin-apply.test.ts`）

---

## 6. 最终结论与建议

### 6.1 明确结论

- **MiniCPM-o 5.5 模型本身：** 没有可核实的 memory / compact / profile 持久化能力；官方模型页和 README 未提供这种接口。模型只有会话内上下文和推理内存；记忆是 CPM-o Desktop/AgentBus 的外层能力。
- **CPM-o Desktop：** 有成熟的外层记忆系统。默认 `foreground-memory` 把前台文本按 5 分钟窗口增量压缩成带原文来源的事件；`memory_events` 提供 L1 profile；`memory_l2` 提供 L2 检索；通过 `retrieve_memory` / `search_memory` 访问；会话接近 64k 时用事件快照 + 两阶段预热 + 增量交接；失败时保留旧连接/旧游标。可选的 `session-rotation` 是另一套 32k/0.8/0.92 的结构化压缩编排。
- **omni-fish：** 当前方案是单段重写的滚动摘要，能做到“有 compact 文本”，但**不能**达到稳定长期记忆。主要不是模型上下文不够，而是：**用户原话缺失（ASR off）、重写无来源/事实保护、没有周期性持久 checkpoint、没有可靠队列/恢复、无自然停顿与预热交接、无检索/命名空间、无端到端记忆质量验证**。
- **是否需要引入后台 memory pipeline：** **是。** 如果目标真的是“稳定 compact 记忆”，只在 prompt 里让 subagent 重写一段文本不够；需要至少一个持久化的后台记忆流水线。MiniCPM-o 只能作为前台；DSH 插件应提供记忆 worker/store。

### 6.2 最低可行改造（按优先级）

**P0（不补就无法谈稳定）**

1. **让用户文本进入记忆输入。** 启用 DSH speechToText（或接入可用的 ASR），把用户语音按句写入 `role: user`；同时记录音频或至少保留可重放的转写来源。没有它，compact 不是用户记忆。
2. **把“单段文本”换成结构化事件/槽位。** 至少持久化 `{id, kind, title, body/summary, status, time, source, updatedAt}`；每次以批处理新增/更新事件并保留来源；不允许整段无审计重写。可以先沿用 `memory.ts` 的 prompt，但输出 JSON 事件。
3. **增加定期 checkpoint。** 不只在 80% 和结束时压缩；每 N 分钟/每 N 轮在无新增时跳过，有新增则生成小批次，并推进持久游标。这样崩溃最多丢最后一个窗口，而不是整段。
4. **做自然停顿切换 + 预留/预热。** 切换前检查用户静音、助手不说话、无开放工具调用/pending 任务；如使用新连接，使用 CPM 的两阶段 prelude/增量交接思路。至少不能“压缩成功立刻关旧连接”。
5. **失败与持久化语义。** 落盘失败不得推进内存游标；结束补写如果在 in-flight，需要排队；失败自动重试或留可恢复队列；不要依赖 1.5s/180s 后进程还活着的假设。

**P1（让记忆真正可用）**

6. **检索而不是全量注入。** 引入按需 `retrieve_memory`（前台工具）和后台搜索；profile 只注入最近少量高价值事件（可参考 CPM 20 条/400 token 的思路，按实际模型调参），其余靠查询。
7. **分层。** profile/summary（小）与长任务/笔记（大、可检索）分开；不要把全部长期信息塞进一个 2000 字文件。
8. **命名空间与版本。** 至少区分用户/项目/会话；保留版本或快照，支持删除与纠正，避免一个全局文件无限改写无法追溯。
9. **失败测试与质量门禁。** 按第 5 节写自动化场景，包含 ASR 开/关、重写衰减、80% 中断、in-flight 结束、进程崩溃、文件写失败。

**P2（接近 CPM 的完整能力）**

10. **L0 原始媒体归档**（配额/淘汰/按需查看），用于复核 ASR 与照片描述。
11. **后台任务蒸馏/检索。** 把主 agent 的任务结论转化为可检索的 L2 摘要和高价值事件。
12. **可选的消息级召回与时间覆盖选择**（如 CPM 的事件选择器/预算策略）。

### 6.3 如果 ASR 暂时不能开

不要承诺“稳定用户档案”。可作为过渡：

- 让 MiniCPM-o 在实时对话中通过工具显式写入“记忆候选”（如 `save_memory_event`），由宿主校验后存结构化事件；**这仍需要事件存储，不是把结构化问题交给自由文本摘要就能解决**。该方案会把 memory 写入能力加到前台工具面，可能影响 MiniCPM 的训练工具面/延迟，需单独 A/B 验证。
- 继续把 `delegate_task` 的 task 文本、用户键入文本作为记忆来源，并明确标记“来自 omni 转述，不是用户原话”；评测时单独统计其覆盖率。
- 绝不能把没有 ASR 的现有 compact 结果描述成“记录了用户长期偏好/档案”。

### 6.4 哪些官方能力最值得借鉴

| 官方能力 | 借鉴价值 | 在 omni-fish 中的对应做法 |
| --- | --- | --- |
| 每 5 分钟窗口、固定批次上限、摘要历史有限的增量压缩 | 高：能在崩溃前留下 checkpoint，避免单次超长 prompt | 新增周期性 worker + 小批事件写入 |
| 事件 schema + 精确原文来源 + ID/状态 | 高：可审计、可更新、可回滚，解决“整段重写会忘/会编” | 用事件存储取代 `.omni-memory.json` 单字符串；保留 source 指针 |
| 两阶段预热 + 自然停顿 + 增量交接 | 高：保持当前会话连续性，不打断语音 | 80% 后不立即重连；先准备新连接/等待停顿，再交接增量 |
| L1 有界注入 + L2/检索分离 | 高：避免 profile 膨胀；细节可查 | profile 注入 + `retrieve_memory`/后台搜索 |
| `retrieve_memory` / `search_memory` | 高：让“记不住”变成“可查” | 前台工具 + SQLite FTS（后续再加向量） |
| 失败保留游标、事务提交、重试 | 高：稳定性的基础 | 文件/SQLite 事务 + 持久队列；写失败不推进游标 |
| ASR 作为独立、可替换的文本侧车 | 高：用户原话是记忆原材料 | 启用 DSH speechToText 或本地 ASR；保留转写与音频 |
| L0 原始媒体存档 | 中：复核、隐私、后续多模态记忆 | 可后置；先保证文本与来源 |
| 后台任务蒸馏成 L2 | 中：长期任务知识可查 | 可将 DSH 主 agent 的任务结论接入事件/L2，而不是让 omni 自己总结 |
| `session-rotation` 的完整 32k/0.8/0.92 编排 | 中：复杂度高，和 DSH 宿主适配成本大 | 借鉴原则（停顿、预算、失败回退），不必先照搬整套 |

**最终判断：** omni-fish 目前“有 compact，但不稳定，ASR 关闭时甚至不能称为用户长期记忆”。应把当前滚动 compact 保留为**可快速读取的概要**，同时补一条**后台事件化 memory pipeline**。这条流水线并不需要重写 MiniCPM-o；它需要 omni-fish/DSH 外层的存储、调度、检索与交接机制——这正是 CPM-o Desktop 已经验证、值得借鉴的部分。

---

## 7. 证据边界与复现说明

- 本地 CPM 快照没有 Git 元数据，报告中以其 package 版本和文件内容为准；`docs/foreground-memory.md` 与当前 `docs/config-reference.md`/代码在 L0 默认值上相互矛盾，已在 2.5 节标注。
- 官方 MiniCPM-o 5.5 API Guide 页面本次无法直接抓取（403）；正文的模型能力结论来自官方模型页、官方 README、CPM Realtime 协议的当前实现与官方 CPM 文档交叉核对。没有把不可访问页面当作已验证来源。
- MiniCPM-o-Demo 的 Realtime API 文档用于说明“公开 demo 会话接口不含 memory”；该文档对应 4.5，不能冒充 5.5 的完整 API 说明。
- CPM 的 rotation prompt 注释提到 `mf-duplexDemo dev_mem`；该 demo 非本次可核实的一手材料，只能说明实现渊源，不能据此推断 MiniCPM-o 5.5 原生具备记忆。
- 本报告没有执行真实通话，没有运行端到端 LLM 质量评测；第 5 节的通过标准需要在后续实现中作为自动化/半自动化测试执行。
