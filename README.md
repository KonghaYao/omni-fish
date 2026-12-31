# omni-fish

> **MiniCPM-o 5.5 全双工全模态前台 × DeepSeek Harness 主 agent 后台** —— 一个自闭合的 DSH（DeepSeek Harness）插件。

omni-fish 把实时语音/视频对话前台（MiniCPM-o 5.5）接到你的 DeepSeek Harness 主 agent 上。你在应用内浮窗用麦克风/摄像头和 omni 对话；需要真正动手的任务，omni 通过 `delegate_task` 交给 DSH 主 agent（及其 subagent）执行，结果再回传回来由 omni 播报。

## 特性

- **设备边界**：摄像头/麦克风/屏幕可能来自用户手持的另一台设备（手机/平板/另一台电脑的浏览器），而后台 agent/CUA 在 host 机器上；两者可以分开。通话开始时客户端会上报用户端设备类型（手机/桌面、系统、浏览器），omni 据此知道摄像头画面不等于 host 桌面；CUA 只操作 host 本机，不能直接操作手机等手持设备。
- **前台职责边界**：Omni 只做实时交流、理解需求，并把需要后台执行的外部工作整理成一条完整的 `delegate_task` 任务派发；不自行拆解子任务、不预设实现方案，具体拆解、规划和执行由后台主 agent 负责。
- **全双工语音 / 视频对话前台**：MiniCPM-o 5.5（semantic-v5 实时协议），麦克风 16kHz PCM16 上行、摄像头 1fps JPEG 上行、24kHz 语音下行播放。
- **摄像头预览与前后摄选择**：开启摄像头时，浮窗内显示预览小窗（4:3，PREVIEW；仅前摄镜像，后摄保持真实朝向），并自动上移避开底部控件。圆球旁的「前摄/后摄」按钮显示当前朝向，点击后在 `facingMode` 前摄/后摄间切换（通过 `navigator.mediaDevices.getUserMedia` 重新打开）；支持枚举 `videoinput`，只有 1 个摄像头时按钮禁用并提示当前设备只有一个摄像头。
- **CUA 桌面操作（可选，默认关闭）**：设置里打开「CUA · 桌面操作」后，DSH 主 agent 才会获得 `agent_desktop` 工具，通过全局安装的 [`agent-desktop`](https://github.com/vercel-labs/agent-desktop) CLI 读取可访问性树并操作桌面应用；omni 负责通过 `delegate_task` 下发目标，后台观察/操作/验证，完成后由用户本人检查。授权、危险操作确认和 headless 规则写在工具说明与 omni 提示词里；开关关闭时工具由 `when` 条件隐藏、不暴露给主 agent。首次使用请先安装：`npm install -g agent-desktop`，并运行 `agent-desktop status` 检查辅助功能/屏幕录制权限。
- **后台专用 agent（显式点名）**：`delegate_task` 的 message 里明确点名「网络搜索 agent」或「computer use agent」时，宿主直接启动独立的 `spawn` 子 agent（不继承主 agent 上下文），不经过主 agent；任务沿用 `standalone` kind 和 `task-N` id，另带 `specialist: 'web' | 'cua'` 标记，结果仍经 tool_result/outbox/取消机制回传。网络搜索只做检索/核验/引用；computer use 只操作 host 桌面。CUA 关闭时点名 computer use agent 会明确失败、不启动，关闭开关也会取消运行中的电脑操作专用任务。**限制**：子 agent 工具隔离目前只靠角色提示词 + 已有 CUA 开关，不是硬工具白名单；CUA 子 agent 无法交互式审批，遇到危险/不可逆动作会停下并返回“需要用户确认”。
- **屏幕共享（录屏）**：通话栏的「屏幕共享」开关通过标准浏览器 `navigator.mediaDevices.getDisplayMedia()` 捕获用户桌面/窗口（浏览器会弹选择器），左下角显示不镜像的屏幕预览小窗，并以 1fps JPEG 通过现有视频帧通道发给 omni。未连接时开启会自动切到视频模式（不强制开摄像头）；已连接的音频模式无法中途切到视频模式，会提示先结束通话再以视频模式开始；屏幕画面优先于摄像头。需要使用 Chrome 打开 Web GUI（安全上下文），桌面 App 的 Electron 权限层通常拒绝媒体采集；断开/停止共享/浏览器选择器里点「停止共享」都会自动清理。
- **手动关闭语音输出与聆听（「闭上耳朵」）**：圆球旁的「闭上耳朵」会同时关闭 omni 语音输出与麦克风聆听：播放链路保持 source → master gain → analyser → destination 并把 master gain 置 0；同时停止麦克风采集与上行（omni 不再接收唤醒/聆听输入，释放 track/AudioContext），通过音频 WebSocket 发送 mute 控制，由后台清空未满 1 秒的音频缓冲并丢弃静音期间的麦克风 PCM16，不再向 MiniCPM 发送 input.append。摄像头/屏幕共享、音频 WebSocket 与 TTS 下行保持连接。需要恢复时点击「恢复聆听」重新开启播放与麦克风采集（仅通话仍连接时）。静音时圆球左上角显示红色叉 + 声音徽标，点击徽标也可恢复；结束通话或组件卸载会自动恢复未静音。收起态若同时有后台任务数量角标，两枚徽标上下错开，右上角展开按钮保持独立。
- **训练版 `delegate_task` 工具面**
  - 与 MiniCPM-o 5.5 训练版一致：`delegate_task` 只有 `message` 一个参数（`required: []`、`additionalProperties: false`、`strict: null`）；发起、追加/收窄条件、换题、取消、催问进度都写在 `message` 里，追加时把新条件并入完整任务。
  - 兼容扩展：旧形态的「`message` 含独立执行」调 subagent、以及 `task_id` 追加仍由宿主兼容处理，但不再出现在训练版工具定义和默认提示词里。
- **异步 subagent 派发 skill**：插件向 DSH 注册常驻 skill `omni-async-subagents`（模型可调用）。每次把 omni 任务插入主 agent 上下文时，消息里都会提示主 agent 先自行检查这个 skill；skill 要求主 agent 只做协调与验收，执行工作必须通过异步、非阻塞的 `subagent` / `subagent_fork` 并发派发，多个子任务同一轮一起启动，主 agent 不等待/轮询，不把 omni 任务串行阻塞在自己这里。
- **工具回复结果**：无论默认主任务还是兼容的独立任务，最终答复都通过这次 `delegate_task` 的 `input.tool_result` 返回（末尾带 `[task_id: …]`）。主任务受理后不阻塞 omni（可继续对话）；宿主给 DSH 主 agent 注册了 `omni_reply` 工具，主 agent 完成任务后必须调用它来把结果回复给 omni（omni 看不到主 agent 的普通聊天文本）。同一主任务里挂起的多个 tool call 会各收到一次结果；失败时也会给所有仍有效的挂起调用各回一次失败结果。发送只有被 WebSocket 确认后才算送达：未连接、断线、`fc_duplex=false` 或 socket 未就绪时不会清空 pending/标 done，而是退回持久 MQ（`.omni-outbox.json`）重试；`session.created` 清掉旧 `tool_call_id` 后，任务仍通过 `awaitingReply` 保留待回复状态，后续提醒/兜底结果走 standalone 或 outbox 送达。
- **可选择声音**：设置页主区域可切换 `refAudioLang`（`zh` / `en` 内置音色）。自定义参考音频 `voiceRef`（16kHz 单声道 PCM16 WAV，作为 `session.init.tts_prompt_audio` 的 `audioRef` 形状 `{source:'base64',format:'wav',data}` 发送）收在设置页的「**高级 · 私有化部署**」折叠区（默认收起）——**音色克隆需要私有化部署的 MiniCPM-o 5.5 实时服务；托管端点 `api.modelbest.cn` 会忽略该字段、仍用默认音色**。`/status.voiceCheck` 会按 `session.created` 回执核对服务端是否采用（`ok` / `replaced` / `unreported`）。
- **长句朗读**：`session.init.max_spoken_tokens` 默认抬到 **256**（官方默认 24（FC）/ 20（no-FC），长句会被截断成约 24 字）；可用 `config.maxSpokenTokens` 覆盖（上限 4096）。
- **长时记忆（滚动 compact）**：对话历史持久化到 `.omni-history.json`；变旧的对话会被一个 subagent **整体压缩**成一段长期记忆（`.omni-memory.json` 的 `compact`），每次压缩都基于「旧 compact + 新变旧的对话」**重写**整段记忆。新会话启动时只注入 `system prompt（含用户端设备标签）→ 长期记忆 compact → 衔接提示（宿主生成的 delegate_task 任务清单 + 继续提示）` 三段，不再注入最近原始对话；compact 改为用户档案/长期偏好与约定/重要项目背景三节，目标 600–1200 字、上限 2000 字；delegate_task 任务清单由宿主从任务记录确定性生成，运行中优先、最多 5 条/1200 字。实时会话上下文优先读取模型 metrics 的 `kv_cache_length`/`context_tokens`，缺失时用本地 token 估算；达到 80% 时后台异步 compact，完成后清掉对应旧消息并用 compact 重建会话；会话结束时也会后台写一次 compact（不清理 transcript）。手动触发接口 `POST /api/omni-fish/v4/compact`。
- **用户语音转写（可选）**：DSH 启用 `@deepseek-ai/dsh-experimental-voice-input-bundle` 并准备好 provider 后，omni-fish 会按句把麦克风语音转写到 transcript（`role: user`，可用本地 SenseVoice 或所选 provider）；未启用时静默跳过，界面仍会显示最新委派任务文本。委派时会把最近已转写的用户原话附加到送达主 agent/subagent 的任务文本后（ASR 仅供参考，和 omni 描述不一致时以用户原话为准），并避免重复注入；需要 provider 已准备模型。
- **语音触发词（软性，已临时隐藏）**：默认关闭、默认 `omni` 的提示词级触发词约束经实测无效，设置项与提示词注入已临时隐藏，见 [issue #1](https://github.com/KonghaYao/omni-fish/issues/1)；后续需改用本地 KWS 硬门控后再恢复。
- **详情日志（独立面板）**：浮动模式在浮窗顶部栏新增「详情日志」按钮，打开独立卡片（不塞进消息详情）；侧边栏模式则作为独立的「详情日志」tab，切走即卸载并停止轮询。用时间线展示宿主内部详细操作：`compile` 上下文编译/注入（会话初始化/compact 后旋转重建时注入了哪些段、字符/token 估算、来源、compact 版本、会话世代）、`compact` 记忆整理（触发原因 80%/结束/manual/force/allPending/rotation、选中的 transcript 条数与时间范围、新旧 compact 完整内容、耗时与成功/失败/超时/取消）、`message-write` 每次写入 transcript 的消息（角色、taskId、文本、消息自身 ts 与实际写入时间）、`task` 状态/取消、`memory-write` / `history-write` 落盘时间。可按类型过滤、自动更新（仅面板挂载时每 2 秒增量拉取，关闭/切走即停止）、重新加载、清空本地；点击行展开完整 detail。日志有界（最多 1000 条，单类型另有配额），持久化 `.omni-detail-logs.json` 以跨重载保留最近记录；写入前对 API key、Authorization、Bearer、URL token 等做脱敏，完整系统提示只记摘要与脱敏预览。独立 API：`GET /api/omni-fish/v4/logs?limit=&since=&kind=`（`since` 可传记录 id 或毫秒时间戳；不占用 `/status` 响应）。
- **清晰的界面**：顶部居中的 omni-fish 浮窗（可拖动到其他位置）。圆球保持原有 WebGL 动效并成为紧凑主体，随麦克风/omni 声音的音量与频率轻微放大；最新 `user` / 委派任务文本作为浮窗外的一行字幕短暂显示（4 秒没有新的回应/动态则自动消失）；向上箭头仅鼠标悬停或键盘聚焦时出现；首次进入直接展开并显示设置页；收起、展开各自恢复到该状态上次的位置，切换时不会互相覆盖。摄像头、前摄/后摄选择、屏幕共享与「闭上耳朵」是圆球旁的悬浮控件；消息详情（紧凑的「后台任务」面板 + 完整 transcript，任务行两行截断、默认只显示最近完成 3 条，可展开全部；transcript 改为左右留白更小的角色时间线）、详情日志和设置分别是可独立打开的卡片；卡片按窗口左右剩余空间自适应，打开/关闭不会移动浮窗位置，多张同时打开时上下堆叠。
- **浮动 / 侧边栏两种显示模式**：默认使用顶部居中的浮动窗口；浮窗顶部栏的「切换到侧边栏模式」按钮会把同一套 omni-fish 界面停靠到 DSH 右侧栏标签（注册 `sidebarRightTabs` 类型、正文与标题，并在 guide 中提供入口）。侧边栏模式下浮动球/浮窗完全不渲染、不捕获鼠标；侧边栏 tab 标题（面板头部）和面板内标题栏都提供「切换到浮动模式」。侧边栏内部改用页面 tab 避免卡片堆叠：**对话**（orb/通话状态/最新回复/输入行/上下文用量/任务数角标）、**消息**（后台任务 + transcript）、**详情日志**、**设置**；一次只显示一个页面，内容区独立滚动，底部通话栏常驻，tab 支持 role=tablist/tab、aria-selected 与左右方向键/Home/End 切换，窄侧栏可横向滚动。浮动模式仍保留独立卡片，不受 tab 影响。模式保存在 localStorage（`ofish.mode.v1`），刷新后保持。切换只改变渲染容器（同一应用实例通过 `ReactDOM.createPortal` 渲染进侧边栏），不卸载通话状态，因此通话连接、音频、状态、消息与设置不会因切换而结束或重连；tab 切换只换页面，也不结束通话。关闭最后一个侧边栏标签会自动回退浮动；会话切换/刷新后若处于侧边栏模式会确保标签存在。
  - 强调色为蓝色；底部通话栏是紧凑两行（摄像头 / 屏幕共享 / 清晰度 + 通话按钮），错误提示行出现时自动增高。
- **密钥安全**：API Key 存 DSH 凭据库（按 `apiKeyRef` 引用），不写入配置文件；面板本地持久化的只有对话历史和偏好。
- **无原生依赖**：源码是 TypeScript，构建产物是纯 JS；运行时只有 `ws` 一个依赖（也可回退使用 DSH 安装里的 `ws`）。

## 架构与数据流

```mermaid
flowchart LR
  subgraph Browser["浏览器 omni-fish 浮窗 (src/client.ts)"]
    Mic["麦克风 PCM16 16k"] --> AudioWS
    Cam["摄像头 1fps JPEG"] --> AudioWS
    Screen["屏幕共享 getDisplayMedia 1fps JPEG"] --> AudioWS
    AudioWS["WebSocket /api/omni-fish/v4/audio"] --> Play["WebAudio 播放 24kHz"]
  end

  AudioWS <-->|音频 / 视频 / 文字 / 工具结果| Host["Host 插件 (src/index.ts)"]
  Host <-->|semantic-v5 WebSocket| Omni["MiniCPM-o 5.5 Realtime API"]

  Omni -->|"response.tool_call.done (delegate_task)"| Host
  Host -->|"主任务: agent.steer / 独立任务: subagents.startActivation"| Bridge["src/lib/dsh-bridge.ts"]
  Bridge --> Agent["DSH 主窗口 agent / subagent"]
  Agent -->|"最终答复"| Host
  Host -->|"input.tool_result / input.standalone_event"| Omni
  Omni -->|"response.spoken.delta (PCM 24k)"| Host
  Host -->|"transcript + tasks"| Client["src/client.ts 浮窗"]

  Host <-->|读写| History[".omni-history.json / .omni-prefs.json"]
  Host -->|"HTTP routes /api/omni-fish/v4/*"| Client
```

**委派流程**

1. 浏览器浮窗通过 `POST /api/omni-fish/v4/start` 启动会话，Host 连上 MiniCPM-o 5.5 实时 WebSocket。
2. 说话/看画面 → Host 上行音频与视频帧；omni 的语音与转写下行播报。
3. omni 认为需要外部执行时调用 `delegate_task`：
   - 主任务（兼容路径）：`agent.steer(message)` 把需求插话进 DSH 主 agent 的当前回合，本次 `tool_call_id` 登记到任务上；主 agent 完成任务后**主动调用 `omni_reply` 工具**，宿主在工具里把 `text` 通过 `input.tool_result` 回填给 omni（同一主任务里挂起的多个调用各回一次，带 `[task_id: main-N]`）。`agent/turn-stopping` 不再自动转发文本：若 agent 没调用工具，宿主会 steer 一句提醒；连续提醒仍无回复时才延迟兜底一次。只有找不到挂起 tool call 时才回退用 `input.standalone_event` 推「【后台任务结果 …】」。
   - 独立任务（兼容路径）：message 含「独立执行」时，通过 `ctx.subagents.startActivation()` 起 subagent 执行，完成后回填 `input.tool_result`；追加用 `sendMessage`。
   - 后台专用 agent：message 明确点名「网络搜索 agent」或「computer use agent」时，宿主在取消解析之后、创建任务之前路由到 `standalone` 任务（`specialist` 标记），固定用 `provider: 'spawn'` 启动独立子 agent；已有 `task_id` 的追加仍沿用原任务。CUA 关闭时拒绝启动并返回失败结果。
   - 重复调用即时合并（ack）：与任务正文或已有 `amendments` 规范化后完全相同的 `delegate_task`，只有当前会话仍有**已实际 steer 且所属主 agent 仍存活**的 pending tool call 时，才立即回一条「已在后台处理中」的 tool_result，不重复 steer、不新增 transcript、不增加 pending；首个有效调用继续等待最终结果。若当前会话没有有效 pending，主任务会真正重新 steer（找不到可用主 agent 时回显式失败 tool_result），绝不只登记 pending 就宣称处理中。不同文本仍按追加（amendment）投递。新会话 `session.created` 会清掉旧会话的 pending tool call（旧 `toolCallId` 不再可用），但任务 `awaitingReply` 保留，后续提醒/最终结果仍可通过 standalone/outbox 送达。
4. 对话历史持续写入 `.omni-history.json`；建立新会话时**不再注入原始对话历史**，只注入 system prompt、compact 和衔接提示。
5. 长期记忆：实时上下文达到 80% 时后台用 subagent（label `omni-memory-compact`）把「旧 compact + 本次未压缩对话」整体重写成新的 `.omni-memory.json`；完成后清理该边界之前的 transcript，丢弃旧 MiniCPM 会话，并用 compact 与任务清单的衔接提示重建会话。通话结束/连接关闭时也会后台补一次 compact，确保短会话也有记忆可衔接；不清理 transcript。同一时间只跑一次、180 秒超时；失败保留旧记忆。

## 安装

**前置条件**

- DeepSeek Harness（DSH）桌面端 / Web 端，**0.2.2+**（在 0.2.2-rc.5 上验证）。
- MiniCPM-o 5.5 实时端点（默认指向 ModelBest 托管 API：`wss://api.modelbest.cn/v1/realtime?mode=audio&model=MiniCPM-o-5.5`）。
- 一个 MiniCPM-o API Key（在设置页保存，或通过 DSH 凭据引用传入）。
- 可选的 CUA：全局 `agent-desktop`（`npm install -g agent-desktop`）及 macOS 辅助功能/屏幕录制权限；未安装时 CUA 开关保持关闭。

**作为 DSH plugin bundle 安装**

1. 在 DSH 的 **Plugins → Add plugin** 里选择本地目录（本仓库根目录），或者：
   ```bash
   dsh plugin --profile <your-profile> add /path/to/omni-fish
   ```
2. 启用 `@konghaoyao/omni-fish` bundle（如需要重启/重载插件）。
3. 打开某个会话后，Web GUI 顶部居中会出现 **omni-fish** 小圆球（默认收起）；首次进入（没有浮窗 localStorage 偏好）时会自动展开并直接显示设置页，完成服务连接后再收起。未连接时点击圆球开始通话；已连接时点击圆球进入消息详情（侧边栏模式会切到「消息」tab）；结束通话点底部「结束通话」按钮；浮窗收起用右上角折叠按钮。悬停圆球后点击右上角的向上箭头展开浮窗；小球可拖动。也可以点击浮窗顶部栏的「切换到侧边栏模式」把它停靠到右侧栏，再从侧边栏面板头部切回浮动。

> 依赖 `ws`：插件装好后 `node_modules/ws` 会被解析；如果宿主没有，Host 会回退到 DSH 安装目录里的 `ws`。

> **构建产物与 `dist/`**：`package.json` 的 `exports` / `main` 指向 `dist/`（Host 入口 `./dist/index.js`，client 入口 `./dist/client.js`），`files` 包含 `dist` 与 `src`。仓库根目录的 `index.js` 只是兼容已经运行的宿主缓存旧入口的薄桥，内容为 `export * from './dist/index.js'`；实际实现只在 `src` 与其编译产物 `dist`。`.omni-*` 状态固定在包根目录，不写入 `dist/`，因此构建清理不会丢历史。发布包自带 `dist/`；从本仓库目录本地安装而 `dist/` 不存在时，先执行 `pnpm install && pnpm build`。

## 开发

源码在 `src/`，`dist/` 是 `tsc` 构建输出（Host 与 client 各用一份 tsconfig）。需要 Node ≥ 20（`package.json` 的 `engines`）与 pnpm（`packageManager` 固定 `pnpm@10.24.0`）。常用脚本：

```bash
pnpm install          # 安装依赖
pnpm build            # clean + 编译 Host / client 到 dist/
pnpm typecheck        # Host + client 类型检查（不产出）
pnpm lint             # eslint
pnpm test             # vitest run
pnpm format           # prettier --write
pnpm format:check     # prettier --check
pnpm check            # format:check + lint + typecheck + test + build
```

其他脚本：`pnpm test:watch`、`pnpm test:coverage`、`pnpm clean`。

## 配置

### `cordis.patch.yml`（bundle 默认值）

```yaml
- insert:
    - id: omni-fish
      name: '@konghaoyao/omni-fish'
      config:
        endpoint: 'wss://api.modelbest.cn/v1/realtime?mode=audio&model=MiniCPM-o-5.5'
        refAudioLang: 'zh' # 'zh' | 'en'，内置参考音色（URL query ref_audio_lang）
        apiKeyRef: 'MINICPM_O_API_KEY' # DSH 凭据名（不是明文 key）
        video: false # 摄像头默认关闭（可在通话栏打开）
        voiceRef: '' # 可选：参考音频 WAV 路径（16kHz 单声道 PCM16）
```

可选字段（Host 读取）：`systemPrompt`（默认系统提示词）、`quality`（`'sd'` | `'hd'`，摄像头帧质量）、`tools`（默认 `true`）、`decodingPolicy`（默认 `raise_protocol_error`）、`maxSpokenTokens`（`session.init.max_spoken_tokens`，默认 `256`）、`ttsPromptShape`（`'audioRef'` 默认 / `'raw'`：`tts_prompt_audio` 的线上形状）、`init`（对象：整段覆盖 `session.init` payload）。

### 设置卡片（浮窗内）

- **服务连接**：一张合并卡片，包含只读 endpoint 与 API Key 输入；Key 保存到 DSH 凭据库（`MINICPM_O_API_KEY` / `apiKeyRef`），不写进配置文件。
- **CUA · 桌面操作**：默认关闭，开关决定后台主 agent 是否获得 `agent_desktop` 工具；运行中切换后，工具在下一个 step 生效；开启会在 omni 系统提示词末尾追加 CUA 指令（下次通话生效）；需要 omni 看当前画面时请同时打开「屏幕共享」。
- **声音**：`refAudioLang`（中文 / English，内置音色）；「高级 · 私有化部署」折叠区（默认收起）里是 `voiceRef`（本地 WAV 路径，16kHz 单声道 PCM16，音色克隆）——**需要私有化部署的 MiniCPM-o 5.5 实时服务；托管端点会忽略它**；保存后下次开始通话生效，持久化在 `.omni-prefs.json`。服务端是否真的用了参考音色可看 `/status` 的 `voiceCheck`（`accepted` / `reason`）。
- **系统提示词**：可直接编辑默认提示词并保存（下次通话生效）；「恢复默认」清掉自定义值。
- **麦克风与摄像头权限**：默认只开启麦克风（摄像头开关默认关闭）；手动打开摄像头或开始视频通话时才会请求摄像头权限；权限被浏览器/系统拒绝时按提示授权并点「重试授权」。摄像头开启后可用圆球旁的「前摄/后摄」按钮切换朝向；权限授予后会重新枚举 `videoinput`，只有单个摄像头时按钮禁用并提示。
  - 屏幕共享同样需要 Chrome 站点权限（首次点击「屏幕共享」时浏览器会让你选择共享的屏幕/窗口）；Electron 桌面壳通常只放行麦克风。
- 桌面 App（Electron 壳）通常仅允许麦克风；摄像头可通过「在浏览器中打开（启用摄像头）」在浏览器 Web GUI 中启用。

### 本地持久化文件（都在包根目录，不写入 `dist/`，已加入 `.gitignore`）

- `.omni-history.json`：transcript（最多 400 条）+ tasks（最多 30 条），原子写 + 600ms debounce；加载时把 `running` 任务恢复为 `error`（「已中断（插件重载或 DSH 重启）」）。transcript 角色有 `user` / `assistant` / `task` / `agent` / `tool` / `error`；omni 每次工具调用都会记一条 `tool` 消息（形如 `delegate_task：<message>`），同一轮 omni 语音产生的相邻 `assistant` 分片会在 3 秒窗口内合并为一条。
- `.omni-prefs.json`：`{ systemPrompt, refAudioLang, voiceRef, cua }`。
- `.omni-memory.json`：`{ compact, compactedThrough, updatedAt }` —— 长期记忆：`compact` 是不断被整体改写的记忆正文（新的压缩只保留用户长期信息、长期约定、重要项目背景；不记录助手/后台的实现细节和临时进度；delegate_task 任务清单由宿主注入，不在 compact 中重复），`compactedThrough` 是已压缩覆盖的 transcript 时间戳游标（同毫秒边界会整组纳入，避免漏 entry）；新会话不注入原始 transcript，只使用 compact 与衔接提示。
- 注入方式：system prompt（含用户端设备标签）＋长期记忆 compact＋衔接提示；任务清单由宿主生成，运行中任务优先、再用最近完成/失败任务补足，最多 5 条/1200 字符，放在衔接提示段内。**不再注入最近原始对话。** 完整检查项见 [常规检查](docs/ROUTINE_CHECKS.md)。

## 使用

1. 首次进入会直接展开浮窗并显示设置页；配置/关闭后，未连接时点击顶部居中的 **omni-fish** 小圆球开始通话；已连接时点击圆球进入消息详情，结束通话用底部按钮；点圆球右上角的向上箭头展开消息/设置浮窗；浮窗收起用右上角折叠按钮。
2. 在「设置」填好 API Key（必要时确认 endpoint / 音色 / 系统提示词）。
3. 点「开始视频通话」——omni 上线后你会看到 orb 与状态（正在聆听…）。
4. 直接说话或打字：omni 会实时回应；需要外部执行时它会派发任务给主 agent。需要暂时不听 omni 播报时点圆球旁「闭上耳朵」，需要恢复时点「恢复聆听」；这会同时关闭 omni 语音输出与麦克风唤醒/聆听输入（停止采集并在后台丢弃未发送音频），摄像头/屏幕共享与通话连接保持不变。
5. 浮窗主视图显示圆球与 omni 最新一条回复；最新用户/委派文本会作为浮窗外的一行字幕短暂出现（4 秒没有新的回应/动态则自动消失）；完整 transcript 与**后台任务**面板在「**消息详情**」卡片中；任务面板默认折叠近期完成项、可展开全部。
6. 任务入口按训练版 `delegate_task` 使用：直接提出需求即可，追加/换题时把完整要求写进 `message`；主 agent 完成后会调用 `omni_reply` 工具，把结果通过这次 `delegate_task` 的 tool_result 返回给 omni 转述（末尾带 `[task_id]`）。
   - 兼容路径：旧版「…，独立执行」与 `task_id` 追加仍可用，但不在训练版工具定义中。
7. 刷新/重载/重启后：历史仍在；再次开始通话时，新会话会带上此前对话历史，上下文连贯。

## 目录结构

```
omni-fish/
├─ index.js                 # 兼容旧宿主入口的薄桥：export * from './dist/index.js'
├─ src/
│  ├─ index.ts              # Host 插件：MiniCPM 客户端、任务、历史、HTTP 路由
│  ├─ client.ts             # 浮窗（圆球 + 悬浮控件 + 消息详情/设置卡片）
│  ├─ globals.d.ts          # client 构建的全局类型声明
│  └─ lib/
│     ├─ minicpm-client.ts  # semantic-v5 实时协议最小 WebSocket 客户端
│     ├─ dsh-bridge.ts      # 进程内 DSH agent 桥（steer / watch / 子 agent）
│     ├─ memory.ts          # 长期记忆 compact 纯函数（挑选/提示词/注入格式化）
│     ├─ context-usage.ts   # 模型 metrics 解析 + 本地 token 估算
│     ├─ transcript.ts      # transcript 合并/去重/工具记录纯函数
│     ├─ specialists.ts     # 后台专用 agent 路由与角色提示词（网络搜索 / computer use）
│     └─ tools.ts           # 训练版 delegate_task 工具定义（zh / en）
├─ dist/                    # tsc 构建输出（package.json exports 指向这里）
├─ test/                    # vitest 测试（*.test.ts）
├─ tsconfig*.json           # Host / client 的构建与类型检查配置
├─ cordis.patch.yml         # bundle patch：单个 host row
├─ locale/{en,zh}.json      # 插件管理器显示信息
├─ docs/
│  ├─ DETAIL.md             # 插件详情页文档
│  └─ DESIGN.md             # 架构与协议设计说明
├─ icon.svg
├─ package.json
├─ LICENSE                  # Apache-2.0
├─ NOTICE
└─ README.md
```

## 已知限制

- **semantic-v5 的换声音**：托管端点 `api.modelbest.cn` 按 `ref_audio_lang`（`zh` / `en`）选择模型内置音色；自定义参考音频 `voiceRef` 已按协议的 `audioRef` 形状发送，但实测该托管端点的 `session.created` **不回报 `resume.tts_prompt_audio_sha256`**（`/status.voiceCheck.reason = 'unreported'`），且 CPM-o-Desktop 文档称 semantic-v5 不上传本机参考音频；目前看托管端**不支持**自定义音色，`voiceRef` 只对私有化部署（或 v4/其他方言）可能有效，因此设置页把它收在「高级 · 私有化部署」折叠区默认隐藏。保持 `voiceRef` 为空即回到默认音色。
- **用户语音转写依赖可选的 DSH 语音输入服务**：只有启用 voice-input bundle 并准备好 provider 后，麦克风语音才会按句转写并以 `role: user` 写入历史；否则只有文本输入、omni 发言转写、任务文本与 agent 结果。本地 SenseVoice 首次使用可能需要下载模型。
- **历史注入**：新会话不注入原始对话，只注入 compact 与衔接提示；模型能保留多少全看 compact 质量，不保证逐字细节。短会话在结束后也会补写 compact。
- **上下文用量**：消息详情卡片顶部显示 `上下文用量` 百分比与 token 数，标记 80% 自动整理线；优先显示模型 metrics 口径，无法取得时显示本地估算。
- **长期记忆压缩**：只由 subagent 改写（需要主 agent 与 subagent 服务在线）；压缩失败/超时会保留旧 compact；`systemPrompt` 与 compact 不会互相覆盖。
- **刷新后需要重新开始通话**：连接断开后新 session 会通过注入历史恢复上下文，但不会恢复之前的 WebSocket 连接。
- **权限**：浏览器/系统需允许麦克风与摄像头；Electron 桌面壳可能只能麦克风，摄像头需用浏览器 Web GUI。CUA 需要 macOS 辅助功能与屏幕录制权限；工具默认 headless，只有用户明确要求可见/物理操作时才使用 `--headed`。
- **CUA 的最终检查由人完成**：后台可以读取/操作桌面，但危险或不可逆动作必须先在对话中确认；完成后应让用户检查结果，不应把工具返回当作已获用户确认。
- **后台专用 agent 的隔离与审批限制**：网络搜索 / computer use 子 agent 是独立上下文（`spawn`）且各有角色提示词，但工具隔离不是硬白名单，仍依赖既有 prefs 与提示词约束；CUA 子 agent 不能进行交互式审批，遇到危险/不可逆动作只能停下并在结果里说明需要用户确认。CUA 开关关闭时不会启动新的 computer use agent，运行中的该专用任务会被取消。
- 需要 DSH 0.2.2+；构建与接口基于该版本验证。

## 致谢 / 参考

- [MiniCPM-o 5.5](https://github.com/OpenBMB/MiniCPM-o)（OpenBMB / ModelBest）——实时全双工全模态模型与协议。
- [CPM-o-Desktop](https://github.com/OpenBMB/CPM-o-Desktop)（Apache-2.0，commit `b34d39e`）——`semantic-v5` 实时协议的 `o5-adapter` 实现参考。
- DeepSeek Harness（DSH）插件与 Agent API。
- [Wensity UI — Siri Orb](https://ui.wensity.com/live-preview/siri-orb) —— orb 的玻璃球与极光丝带 WebGL 实现移植自该组件（页面标记 `access: pro`；授权/许可请使用者自行确认并需持有 Wensity Pro license）。

## License

[Apache-2.0](LICENSE) © 2026 KonghaYao. 详见 [NOTICE](NOTICE)。
