# omni-fish 设计说明

## 定位

一个自闭合的 DSH 插件：**MiniCPM-o 5.5 实时全双工前台** ↔ **DSH 主窗口 agent**。

职责边界：omni 前台只负责实时交流、理解需求并把外部工作整理成一条完整的 `delegate_task` 任务派发；不在前台拆解子任务、设计实现方案或自行研究具体做法，拆解/规划和执行交给 DSH 主 agent。
不引入 CPM-o-Desktop 的重原生依赖（onnxruntime / sherpa-onnx / sharp / sqlite-vec / better-sqlite3 等）；
音/视频/语音感知由 MiniCPM-o 5.5 实时端点负责，持久化由 DSH 会话与插件自身的 JSON 历史完成。

## 组件

| 文件                        | 职责                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `src/index.ts`              | Host 插件：配置/偏好、MiniCpmClient 连接、delegate_task 处理、任务模型、历史持久化与注入、HTTP 路由与音频 WS                         |
| `src/client.ts`             | `shell.overlay` 浮动窗口 + `sidebar.right.pane.tab` 侧边栏模式（同一实例 portal）：圆球 + 摄像头/屏幕共享悬浮控件；浮动模式为消息详情/详情日志/设置卡片，侧边栏模式为「对话/消息/详情日志/设置」页面 tab；麦克风采集、摄像头帧、音频播放、任务与 transcript 轮询；详情日志面板只在打开/激活时拉取/轮询 |
| `src/lib/minicpm-client.ts` | `semantic-v5` 实时协议最小 WebSocket 客户端（先 `import('ws')`，失败回退 DSH 安装内的 `ws`）                                         |
| `src/lib/dsh-bridge.ts`     | 进程内 DSH agent 桥：主 agent `steer` + `watch`（assistant-stream / turn-stopping），以及 `watchTurn` 工具                           |
| `src/lib/memory.ts`         | 长期记忆 compact 纯函数：挑选旧对话、拼整体改写 prompt、格式化注入文本；含宿主生成的 delegate_task 任务清单与同毫秒边界保护          |
| `src/lib/context-usage.ts`  | 实时上下文用量：解析模型 metrics/context_usage 与文本 token 估算                                                                     |
| `src/lib/detail-log.ts`     | 详情日志纯数据层：有界环形存储、按类型/游标查询、快照恢复、敏感文本脱敏与单条截断                                                       |
| `src/lib/transcript.ts`     | transcript 合并/去重、工具调用记录与委派消息前缀纯函数                                                                               |
| `src/lib/tools.ts`          | 训练版 `delegate_task` 工具定义（zh / en）                                                                                           |
| `src/lib/specialists.ts`    | 后台专用 agent 的明确点名路由、`specialist` 标记/标签与角色提示词（网络搜索 / computer use）                                         |
| `src/lib/omni-skill.ts`     | `omni-async-subagents` 常驻 skill 的定义与主 agent 提示文案                                                                          |
| `src/lib/agent-desktop.ts`  | CUA 桥接：agent-desktop 可执行文件发现、参数校验、命令执行、DSH `agent_desktop` 工具定义与 omni CUA 提示词                           |
| `src/lib/user-speech.ts`    | 可选用户语音转写：PCM16 能量端点分段、canonical WAV 与 DSH `speechToText` 队列                                                       |

`src/` 由 `tsc` 构建到 `dist/`；`package.json` 的 `exports`（`.` → `dist/index.js`，`./client` → `dist/client.js`）指向 `dist`，`files` 包含 `dist` 与 `src`。根目录 `index.js` 仅作为已运行宿主缓存旧入口的兼容桥（`export * from './dist/index.js'`）。`.omni-*` 状态固定在包根目录，构建不会清理。

## 实时协议（semantic-v5）

参考 OpenBMB/CPM-o-Desktop 的 `o5-adapter/wire-dialect.ts`（commit b34d39e）。

**上行**

- `session.init`：`protocol_version: '5'`、`input_mode: 'audio' | 'omni'`、`mode: 'full_duplex'`、`fc_duplex`、`generate_audio: true`、`max_spoken_tokens: 256`（`config.maxSpokenTokens`，官方默认 24/20）、`system: { segments: [{ kind: 'text', text: <系统提示词> }, { kind: 'text', text: <历史上下文> }], tools: [delegate_task] }`、`config: { decoding_policy }`；可选 `tts_prompt_audio`（`audioRef`：`{ source: 'base64', format: 'wav', data: <整个 WAV 的 base64> }`；`config.ttsPromptShape: 'raw'` 可回退裸 base64）。
- `input.append`：`audio_base64`（16kHz PCM16，经 `pcm16Base64ToFloat32Base64` 或用协议要求的格式）、`sample_rate: 16000`、可选 `video_frames: [<one JPEG base64>]`。
- `input.tool_result`：`{ tool_call_id, content }`。
- `input.standalone_event`：`{ content, event_id }`（fc_duplex 会话下的文字输入 / 异步结果推送）。

**下行**

- `session.created/queued/queue_update/queue_done/closed/error`。
- `response.unit.started/committed`、`response.tool_call.begin/delta/done/abort`。
- `response.spoken.delta`（`text` + `audio`；audio 为 base64），`response.think.delta`。

## `delegate_task` 与任务模型

- **omni skill**：插件启动时通过 `ctx.skills.register` 注册 `omni-async-subagents`（仅模型可调用），并在每条注入主 agent 的 omni 主任务文本中要求主 agent 先自行检查该 skill。skill 要求执行工作必须以异步、非阻塞的 `subagent` / `subagent_fork` 形态派发，同一轮并发启动多个子任务，主 agent 不调用 `wait_agent` 或轮询阻塞，结果汇总后用 `omni_reply` 回复；独立执行直接走 subagent，不重复注入主 agent 提示。

`tools` 下发给 omni 的工具只有一个 `delegate_task`；训练版工具定义只有 `message` 一个参数（`required: []`、`additionalProperties: false`、`strict: null`），不再下发 `task_id`。宿主仍兼容旧的 `task_id` 追加和「独立执行」message 约定；同时宿主给 DSH 主 agent 注册了 `omni_reply` 工具（参数 `{ text, task_id? }`），用于把任务结果回复给 omni。

- **主任务（兼容路径）**（message 不含「独立执行」）：
  - `ensureMainWatch(mainAgent)` 启动对主 agent 的监听（`agent/assistant-stream` 只用于进度/最近文本，不自动转发）；`bridge.steerNow(agent, message)` 调 `agent.steer()` 插入最近的 step 边界，不等结果。
  - 把本次 `tool_call_id` 登记到任务的 `pendingToolCalls`，不立即回 `input.tool_result`（omni 可以继续对话/聆听）。
  - 结果由 DSH 主 agent **主动调用 `omni_reply` 工具**回复：工具 execute 里把 `text` 作为 `input.tool_result` 回给 `pendingToolCalls` 里的每个 `tool_call_id`（`text + "\n\n[task_id: <task_id>]"`），同时更新 task（done/result）、`push({role:'agent'})` 写入 transcript、清空挂起列表；之后再调用 `omni_reply` 改为 `input.standalone_event` 追加播报，避免同一个 toolCallId 重复回 tool_result。
  - `agent/turn-stopping` 不再自动把 assistant 文本当结果发出去：若任务仍有挂起的 tool call，会 steer 提醒主 agent 调用 `omni_reply`（最多 2 次）；仍无回复才延迟 8s 兜底交付最近文本一次。
  - 失败（steer 抛错等）时给该任务所有仍有效的 pending tool call 各回错误 `input.tool_result`，再清空并标 error；发送未被确认时保留 pending、退回 outbox 重试，避免任务 error 但 Omni 永远收不到失败。成功结果同理：优先回所有有效 pending，没有有效调用时回退 `client.sendStandalone("【后台任务结果 <task_id>】\n" + text)`，仍未确认则进 outbox。
  - 同一主任务可反复追加：不带 `task_id` 的新主任务消息会并入当前仍在进行的 main 任务（`amendments` 数组累积）；带 `task_id` 指向已有主任务也走 `steer`。
  - 重复委派即时合并：与当前任务/已有 `amendments` 规范化后完全相同的调用，只有当前会话仍有已实际 steer 且主 agent 仍存活的 pending 时才回 interim ack；不重复 `steer`、登记 tool call 或写 task transcript。否则主任务会真正重新 steer（无可用主 agent 时回显式失败 tool_result），不会只登记 pending 就宣称处理中。不同文本仍按追加投递。新会话 `session.created` 清理旧会话 pending tool call，但任务上的 `awaitingReply` 标志保留，turn-stopping 提醒/兜底不会因无 pending 被跳过。
- **独立任务（兼容路径）**（message 含「独立执行」）：
  - 通过 `ctx.subagents.startActivation({ provider: 'spawn', label, prompt, parent: mainAgent, delivery: 'caller' })` 启动子 agent，等待 `result` 后回填 `input.tool_result`，`dispose()`。
  - 追加：对已有 childId 用 `subagents.sendMessage(mainAgent, childId, ...)`，`bridge.watchTurn(childAgent)` 监听其下一回合结果。
- **后台专用 agent（独立上下文，显式点名）**：
  - 路由发生在取消解析之后、任务创建之前：message 含明确的「网络搜索 agent」/「web search agent」变体 → `specialist: 'web'`；含「computer use agent」/「电脑操作 agent」/「CUA agent」等明确变体 → `specialist: 'cua'`。只有「电脑操作」「搜索」「CUA」等泛称不路由；同时点名两个也不路由，交回普通后台路径。已有 `task_id` 的追加沿用原任务，不重新路由。
  - 任务仍为 `kind: 'standalone'`、`task-N` id，新增 `specialist` 字段；任务列表/状态 API/历史快照/详情日志都记录它。启动固定用 `provider: 'spawn'`（独立上下文），prompt 前置对应角色提示词；结果仍走既有 tool_result/outbox/取消路径。
  - CUA 路由在入口与启动前都检查 `prefs.cua === true`；关闭时创建失败任务并返回失败结果，不调用 `startActivation`。关闭 CUA 开关时取消所有运行中的 `specialist: 'cua'` 独立任务并写详情日志。独立任务的取消/错误/超时走同一清理：abort controller、dispose activation、`interrupt` 当前子 agent 回合并清空引用。启动被 DSH 并发上限（默认 8 个，`ACTIVATION_LIMIT_REACHED`）拒绝时回明确的“并发已达上限”错误；不改变记忆压缩与主任务的 activation 语义。
- 发送确认与回复 MQ：`MiniCpmClient.sendToolResult/sendStandalone` 返回是否真的写入已打开的 socket，宿主只在返回 true 时清 pending/标 done，并把 `omni_reply` 的 `delivered` 置为 true；未连接、断线、socket 未就绪或 `fc_duplex=false` 时结果（含失败结果）进持久 MQ（`.omni-outbox.json`，按 taskId+text+outcome 去重），任务保持待交付。omni 会话 `created` 后按序用 `input.standalone_event` 补发，确认发出后才收尾；纯语音会话保留队列，`/status` 暴露 `outbox` 摘要与任务 `awaitingReply`。
- 任务列表状态：`id`（`main-N` / `task-N`）、`kind`、`specialist`（`web` / `cua` / `null`）、`task`、`amendments`、`status`、`step`、`progress`、时间戳、结果/错误；最多保留 30 条。

## 历史持久化与上下文注入

- 文件：插件目录 `.omni-history.json`（`.gitignore` 忽略）；prefs 在 `.omni-prefs.json`。
- 写：`push()` 与任务进度/结束时调用 `scheduleHistoryWrite()`（600ms debounce），写临时文件后 `rename` 原子替换（串行化）。`push()` 会把 3000ms 内的相邻 `assistant` 文本分片拼接为一条，并按 1500ms 窗口丢弃重复分片（`agent` / `task` / `assistant` / `tool`）；`user` 消息不做重复拦截。
- 读：插件 `apply()` 时同步加载，裁剪到 400 条 transcript / 30 条 tasks；`taskSeq`、`mainTaskId` 恢复；加载时仍为 `running` 的任务标记为 `error`（「已中断（插件重载或 DSH 重启）」），`pending` 归零、不保留 activation/controller 引用。加载时同样合并相邻 `assistant` 分片（3000ms）并对上述角色做 1000ms 重复清理。
- 注入：新会话**不再注入原始历史**；`session.init.system.segments` 只包含 system prompt（含设备标签）、compact、衔接提示（任务清单 + 继续提示）。`formatRecentTranscript()` 仅作为旧的最近历史格式化工具保留，不参与当前会话装配。
- 记录来源：`spoken` 转写（assistant）、委派任务（task）、agent 结果（agent）、omni 工具调用（tool，`toolCallTranscriptText` 格式化为 `delegate_task：<message>` 之类的单行摘要）、错误（error）、文本输入（user）；启用 DSH `speechToText` 后，麦克风语音按句转写为 `user`（可选的 `src/lib/user-speech.ts`，没有 provider 时静默跳过、不缓存音频）。

## 声音设置

- `refAudioLang`（`zh` | `en`）：写入 URL query `ref_audio_lang`，选择模型内置音色。
- `voiceRef`：本地 WAV 路径（校验：≤32MB、RIFF/WAVE、format=1、1 声道、16000Hz、16 位）；通过后 base64 按 `audioRef` 形状放入 `session.init.tts_prompt_audio`。为空则不发送、行为不变。设置页把它收在「高级 · 私有化部署」折叠区（默认收起）：音色克隆需要私有化部署，托管端点会忽略。
- 音色回执：`session.created` 的 `resume.tts_prompt_audio_sha256` / `system_audio_sha256` 与发出去的参考音频 sha256 对账，结果记在 `/status.voiceCheck`（`accepted`，`reason: ok | replaced | unreported`，只暴露 sha 前 12 位）。
- 两者可通过 `POST /api/omni-fish/v4/voice` 保存到 `.omni-prefs.json`；设置页改动下次 start 生效。
- 手动静音（「闭上耳朵」/「恢复聆听」）：前端按钮同时关闭 omni 语音输出与麦克风唤醒/聆听输入。播放侧只控制 master GainNode，静音时 `gain=0`，播放链路为 source → master gain → AnalyserNode → destination，orb 不再响应播放声音；采集侧停止麦克风并释放 track/AudioContext，发送 mute 控制让后台清空未满 1 秒 buffer、忽略静音期间的二进制音频并停止 `input.append`；摄像头/屏幕共享、音频 WebSocket 与 TTS 下行不关闭。静音时圆球左上角显示红色叉 + 声音图标徽标，点击徽标即可恢复；收起态与后台任务数量角标上下错开，右上角展开按钮保持独立。停止通话或组件卸载时复位为未静音。

## 浮窗与卡片

- **浮动 / 侧边栏模式**：客户端用 localStorage `ofish.mode.v1` 保存模式，默认浮动。`shell.overlay` 只注册一个常驻 `OmniFishFloating` 实例；侧边栏模式下它不渲染浮动根 DOM，而是通过 `ReactDOM.createPortal` 把同一实例的 UI 渲染进 `sidebar.right.pane.tab` 的 portal 容器（当前没有可见标签时返回 null）。因此浮动 orb/launcher/浮窗不渲染、不捕获指针，通话与客户端音视频因组件不卸载而保持。模式变化不重新注册 slot：`sidebarRightTabs`（id `@konghaoyao/omni-fish`、kind `omni-fish`、`multiple: false`、带 guide 入口）与 `sidebar.right.pane.tab` / `.title` 各在 `ctx.effect` 中注册一次。控制器 `enterSidebarMode` 只打开/聚焦当前会话已有标签，`enterFloatingMode` 只关闭当前会话的 omni-fish 标签；`registerCloseHandler` 在最后一个标签关闭时把模式回退浮动；会话切换/刷新时确保标签存在。切换按钮：浮窗顶部栏「切换到侧边栏模式」，侧边栏 tab 标题（面板头部）与侧边栏内标题栏「切换到浮动模式」，均带 title/aria-label。侧边栏模式强制展开（`compact=false`），复用同一实例的 orb/声音控制/底部通话栏与现有 chatPane/messagesPane/logsPane/settingsPane；内部 tab 栏为「对话 / 消息 / 详情日志 / 设置」，只有当前 tab 的页面进入 React 树，内容区独立滚动、底部通话栏常驻，tab 使用 role=tablist/tab、aria-selected、aria-controls、roving tabindex 与左右方向键/Home/End 切换，窄侧栏横向滚动；运行中的任务数量显示在「对话」页状态旁。代码不再把消息详情/详情日志/设置卡片渲染进侧边栏（卡片按钮也只在浮动顶部栏出现）；详情日志切走即卸载并停止增量轮询。
- **浮窗**：通过 `shell.overlay` 注册（同时注册 `sidebarRightTabs` 与 `sidebar.right.pane.tab(.title)` 供侧边栏模式使用）；默认收起为顶部居中 76px 圆球（可拖动到任意位置），悬停后点击箭头展开约 372px 浮窗；圆球和浮窗都可拖动，几何/折叠/卡片状态存 localStorage。首次进入（localStorage 无 `ofish.floating.v2`）时直接展开并打开设置页，已有用户保持上次状态。浮窗用 root `ResizeObserver` 实测 overlay frame，尺寸、卡片和夹紧均以 frame 为基准（不用 `100vw/100vh`），避免被上下左右裁剪；最新 `user` / `task` 文本作为浮窗外的一行字幕短暂出现（4 秒没有新的对话动态则自动消失），不参与浮窗尺寸。浮窗按 `useSessions` 的 `retainedBy.mainView` 绑定当前会话；未加载完/无会话时禁用开始通话。
- **圆球**：保留现有 WebGL/极光/云雾与状态动画，展开时 148px，收起时 76px；未连接时点击圆球开始通话；已连接时点击圆球进入消息详情（若处于收起态则先展开浮窗），不再由圆球结束通话；结束通话走底部按钮；浮窗收起用右上角折叠按钮。向上箭头仅悬停或键盘聚焦时出现，才展开浮窗；圆球可拖动。最小化不停止通话/音频。麦克风与 omni 播放链路各挂一个 `AnalyserNode`，约 33fps 读取 RMS、频谱质心与高频能量，平滑后以 `--ofish-audio-scale` 驱动 orb 轻微放大（不触发 React 重渲染）。圆球旁另有「闭上耳朵」手动静音控件；静音时圆球左上角出现红叉声音徽标，详情见「声音设置」。
- **语音触发词（软性，已临时隐藏）**：`.omni-prefs.json` 保留 `triggerEnabled` / `triggerWord` 配置，但软提示词门控无效，设置项与提示词注入已按 [issue #1](https://github.com/KonghaYao/omni-fish/issues/1) 临时关闭；后续需本地 KWS 硬门控。
- **消息详情 / 详情日志 / 设置**：消息详情卡片顶部是紧凑的「后台任务」面板（主任务/独立标签、状态点、状态、耗时、追加次数；标题两行截断；默认只显示最近完成 3 条，可展开全部），下方是扁平的角色时间线 transcript（去掉厚重卡片背景/阴影）；详情日志是独立卡片，展示宿主内部操作时间线（见下节）；三张独立卡片；已有用户默认关闭，首次进入自动打开设置；从主浮窗顶部按钮打开，各有标题与关闭按钮；窄屏一次只显示一张，宽屏按窗口两侧剩余空间自适应（多张同时打开时上下堆叠并可滚动）；打开/关闭卡片不改变浮窗位置；卡片不独立持有媒体/轮询引擎（详情日志仅在卡片打开时拉取/轮询）。
- **CUA 桌面操作**：设置开关存 `.omni-prefs.json`，默认关闭；`agent_desktop` 始终注册但通过 `when: () => prefs.cua === true` 按 step 决定是否暴露，关闭时不暴露。工具调用全局 `agent-desktop` CLI，参数校验后以 spawn 执行（默认 headless），返回 JSON envelope；工具说明要求先读 `skills get desktop/platform`、snapshot 后按 ref 操作并验证、危险操作先确认、完成后让用户本人检查。`effectiveSystemPrompt()` 在开关开启时把 `CUA_SYSTEM_PROMPT` 追加到用户提示词/默认提示词末尾（下次通话生效）；该提示词仅写给 Omni 前台并要求点名 `computer use agent`，子 agent 使用 `specialists.ts` 中独立的角色提示词。关闭开关时会取消运行中的 computer use 专用任务。专用 agent 的工具隔离目前依赖提示词与既有 prefs，不是硬白名单。
- **摄像头与屏幕共享**：从底部栏移到圆球旁的悬浮圆形控件；默认关闭。未连接时开启摄像头进入视频模式（可先预览）；开启屏幕共享会弹浏览器选择器并进入视频模式。通话中纯语音模式禁止切视频，视频模式可切换；屏幕帧优先于摄像头，结束通话会停止屏幕共享。摄像头旁增加「前摄/后摄」按钮，显示当前 `cameraFacing`（默认 `user`），点击在 `user` / `environment` 间切换；摄像头开启时切换会先 `stopCamera()`（停流 + 清帧定时器），再以新的 `facingMode: { ideal }` 重新打开，失败时回退原朝向并提示；权限授予后用 `navigator.mediaDevices.enumerateDevices()` 重新统计 `videoinput`，只有 1 个摄像头时禁用按钮并显示提示。
- **设置顺序**：服务连接（合并 API Key） → 系统提示词 → CUA · 桌面操作 → 麦克风与摄像头权限 → 声音。强调色统一为蓝色（`--ofish-accent: #2563eb`），不改 DSH 全局主题与 orb WebGL 颜色。
- **摄像头预览**：开启摄像头时显示在浮窗内（`.ofish-cam-preview`，4:3 小窗）；只有前摄加 `.is-mirrored` 做水平镜像，后摄保持真实朝向，上行帧不做镜像处理；根据底部控件高度调整位置，避免遮挡。
- **屏幕共享**：圆球旁「屏幕共享」悬浮控件调用标准 `navigator.mediaDevices.getDisplayMedia({video:true,audio:false})`；成功后显示不镜像的屏幕预览（`.ofish-cam-preview.is-screen`，16:9），每 1s 用 canvas 截 JPEG 通过音频 WebSocket `{type:'video', data}` 发给 Host（与摄像头共用 `currentVideoFrame`）。屏幕优先于摄像头：开启时停止摄像头帧发送，关闭后若摄像头开关仍开则恢复；未连接时开启会进入视频模式；已连接的音频模式会拒绝并提示。`track.onended`、断开连接、卸载都会清理屏幕流与定时器。

## 详情日志（`/api/omni-fish/v4/logs`）

- 数据模型：每条 `{ id, ts, kind, title, detail, ref? }`；`id` 单调递增（`l-N`），`since` 可传记录 id 或毫秒时间戳；`kind` 支持 `compile` / `compact` / `message-write` / `memory-write` / `history-write` / `task` / `session`（`kind` 也可逗号分隔）。
- 采集点：`start()` 发送 `session.init` 成功后记录 `compile`（注入段构成、字符/token 估算、system prompt 来源与 sha256 摘要、CUA、compact 版本/长度、任务清单与衔接提示全文；完整系统提示不落日志，只保留脱敏预览）；`push()` 记录每次 transcript 写入/assistant 分片合并（角色、taskId、toolName、文本、消息 ts 与实际写入时间）；`runMemoryCompaction()` 对每次触发先记“触发”，完成时记成功/失败/超时/取消/跳过，包含触发原因（`context-80`/`session-end`/`manual`/`pre-start`）、选中条目数与时间范围、旧/新 compact 全文、耗时、是否旋转；超时/取消输出绝不采纳，也不会记成成功。`writeMemoryFile()`/`writeHistory()`、任务创建/追加/运行/完成/失败/取消、会话建立/关闭也各有记录。
- 有界与持久化：最多 1000 条（另有单类型配额，消息写入 550 条，避免挤掉 compile/compact）；宿主持久化到 `.omni-detail-logs.json`（500ms debounce + 原子写，插件 dispose 时刷盘），`apply()` 时读回并清洗；单条 detail 上限 16000 字符、title 240 字符，超长带截断标记。
- 脱敏：写入前对 `Authorization`、`Bearer`、`sk-*`、`api_key/token/secret/password` 赋值、URL query token、URL 凭据等模式替换为 `***`；不使用日志框架/数据库。
- 查询：`GET /api/omni-fish/v4/logs?limit=&since=&kind=`；未传 `since` 返回最新 `limit` 条（默认 200，最大 1000），传 `since` 时按时间顺序返回游标之后的条目并给出 `nextSince`/`hasMore`。响应包含 `logs/count/total/limit/nextSince/hasMore/kinds`。独立于 `/status`，面板关闭后客户端卸载并不再轮询。
- 面板：独立 `DetailLogsPane` 组件 + `logsOpen` 状态（localStorage `ofish.floating.v2` 的 `logsOpen`）；浮动模式顶部栏按钮 `ofish-open-logs` 打开独立卡片，侧边栏模式使用「详情日志」tab；按类型过滤、自动更新开关（2 秒增量）、重新加载、清空本地（仅清面板显示，不删宿主日志），点击行展开完整 detail；浮动模式窄屏与其它卡片互斥、宽屏多卡片堆叠，侧边栏模式切走 tab 即卸载并停止轮询。

## HTTP / WS 路由（Host）

- `GET /api/omni-fish/v4/status`、`/config`、`/browser-url`、`/logs`（`limit`/`since`/`kind`）
- `POST /api/omni-fish/v4/start`、`/stop`、`/key`、`/voice`、`/system-prompt`、`/open-browser`
- `WS` upgrade：`/api/omni-fish/v4/audio`（浏览器 ↔ Host 的音频/视频/文字通道）

## 已知限制

- semantic-v5 托管端点实测 `session.created` 不回报 `resume.tts_prompt_audio_sha256`（`voiceCheck.reason = unreported`），且文档称 v5 不上传本机参考音频；托管端很可能不支持自定义音色，默认/实际音色靠 `ref_audio_lang` 选 zh / en。`ttsPromptShape: 'raw'` 可切回旧形状排查；v4/自建部署可能才支持参考音频。
- 启用 DSH `speechToText` 时，用户语音才以 user 文本进入历史；需先安装/启用 voice-input bundle 并准备 provider（本地 SenseVoice 首次使用可能需要下载模型）。新会话不注入原始历史，只注入 compact 与衔接提示。
- 刷新/重启后不会恢复旧 WebSocket 连接，需重新开始通话；上下文靠注入恢复。
- 依赖 DSH 0.2.2+；基于 0.2.2-rc.5 验证。CUA 还需全局 agent-desktop 与系统辅助功能/屏幕录制权限；本仓库只封装其 CLI，不提供权限授予。
