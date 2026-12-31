# omni-fish

MiniCPM-o 5.5 全双工全模态前台 + DeepSeek Harness（DSH）主 agent 后台，自闭合插件。

Omni 前台只做实时交流、理解需求并把外部工作整理成一条完整任务派发，不拆解子任务或设计实现方案；拆解和执行交给后台主 agent。

## 功能

- 语音触发词（软性）：曾提供单独开关与词（默认关闭、默认 omni、约 30 秒窗口）；因提示词约束无效，已按 issue #1 临时隐藏，待本地硬门控实现后恢复。
- 浮动 / 侧边栏形态：默认浮动；可在浮窗顶部栏切换到 DSH 右侧栏标签，侧边栏模式隐藏浮动球与浮窗并复用同一通话实例，侧边栏面板头部可切回浮动；模式保存在 localStorage，切换不结束通话。**圆球**（通话主体，保留原有动效，随声音音量/频率轻微放大）、摄像头、前摄/后摄选择、屏幕共享与「闭上耳朵」悬浮控件、**消息详情**（紧凑后台任务面板 + 扁平 transcript 时间线）、**详情日志**与**设置**在浮动模式为独立卡片；侧边栏模式改为「对话 / 消息 / 详情日志 / 设置」页面 tab，一次只显示一页、内容区独立滚动、底部通话栏常驻，详情日志 tab 切走即卸载并停止轮询；最新 `user` / 委派任务文本作为浮窗外的一行字幕短暂显示（4 秒无新回应/动态则自动消失），向上箭头仅悬停/键盘聚焦时出现。
- 实时语音/视频对话：麦克风 16kHz PCM16 上行、摄像头 1fps JPEG 上行、24kHz 语音播放；MiniCPM-o 5.5 semantic-v5 协议。
- 摄像头预览：开启摄像头时，浮窗内显示预览小窗（4:3，PREVIEW），根据底部控件高度调整位置，避免遮挡；仅前摄镜像，后摄不镜像。
- 前摄/后摄选择：圆球旁按钮显示当前朝向（默认前摄），使用 `getUserMedia({ video: { facingMode: { ideal } } })` 打开；`facingMode` 不可靠时按 `enumerateDevices()` 的 `videoinput` 标签回退。摄像头开启时切换会先停止旧流/帧定时器再重开，失败回退原朝向；只有 1 个 `videoinput` 时按钮禁用并提示当前设备只有一个摄像头。
- 屏幕共享（录屏）：标准 `navigator.mediaDevices.getDisplayMedia()`（仅用户点击时触发）捕获桌面；左下角显示不镜像屏幕预览（`屏幕共享` 标签）；每 1s 用 canvas 截 JPEG 经 WebSocket `{type:'video'}` 发送（优先于摄像头帧）。未连接时开启会自动把 `video` 置为 true（视频/omni 模式会话），不强制开摄像头；已连接的音频模式会提示「屏幕共享需要视频模式」；屏幕优先于摄像头，关闭屏幕共享后若摄像头开关仍开则自动恢复摄像头。用户点浏览器「停止共享」/断开连接/卸载时自动清理流与定时器。
- `delegate_task` 任务派发（训练版工具面）：
  - `tools` 只下发一个 `delegate_task`，只有 `message` 一个参数（`required: []`、`additionalProperties: false`、`strict: null`）；发起、追加/换题、取消、催问进度都走 `message`，追加时写完整任务。
  - 兼容路径：message 含「独立执行」时仍调起 subagent；`task_id` 旧形态仍由宿主兼容处理，但不再下发给模型。
  - 后台专用 agent：message 明确点名「网络搜索 agent」或「computer use agent」时，宿主在取消解析之后路由为 `standalone` + `specialist` 任务，用 `provider: 'spawn'` 启动独立上下文子 agent；网络搜索只做检索/核验/引用，computer use 只操作 host 桌面。CUA 关闭时拒绝并返回失败结果，关闭开关会取消运行中的该专用任务。专用 agent 目前靠角色提示词与既有 prefs 限制工具，不是硬隔离；CUA 子 agent 遇到危险/不可逆动作会停下并返回需要用户确认。
  - 重复委派即时合并：完全相同的 `delegate_task` 不再重复 steer/transcript/pending；只有当前会话仍有已实际 steer 且主 agent 存活的 pending 时才回「已在后台处理中」的 interim tool_result；否则主任务重新 steer（无可用主 agent 时回失败 tool_result），不会只登记 pending 就假装成功。不同文本仍按追加投递。新会话会清理旧会话的 pending tool call，但保留任务 `awaitingReply`，后续提醒/结果仍可通过 standalone/outbox 送达。
  - 主任务/兼容独立任务的最终结果都通过这次 `delegate_task` 的 `input.tool_result` 返回（带 `[task_id: <task_id>]`）；主任务等待期间 omni 可继续对话。主任务的结果由 DSH 主 agent 调用宿主注册的 `omni_reply` 工具（参数 `text` / 可选 `task_id`）主动回复；不调用工具时只提醒/延迟兜底，不自动转发 assistant 文本。
- 未连接/未确认时的回复 MQ：`.omni-outbox.json` 持久保存 `omni_reply` 的积压回复（同 taskId+text+outcome 去重）；发送只在 socket 确认后算送达，`delivered:true` 仅用于已确认的 tool_result/standalone；断线、socket 未就绪或纯语音会话（`fc_duplex=false`）无法发 standalone 时保留队列和 pending，任务不标 done。omni 新会话 `session.created` 后按入队顺序用 `input.standalone_event`（「【后台任务结果 <taskId>】」）补发，发送成功才收尾；`/status` 有 `outbox: { pending, blocked, ... }` 摘要与任务 `awaitingReply`。
- CUA 桌面操作：设置页「CUA · 桌面操作」开关，默认关闭；开启后 DSH 主 agent 才会拿到 `agent_desktop` 工具（调用全局 agent-desktop CLI），关闭时由 `when` 条件隐藏、不暴露；omni 提示词会在开关开启时追加桌面委托、屏幕共享、危险操作确认与用户最终检查指令，并引导 Omni 在桌面任务里点名 computer use agent。桌面操作默认 headless；关闭开关会取消运行中的 computer use 专用任务并记录日志。
- 声音设置：`refAudioLang`（zh / en 内置音色）在主区域；`voiceRef`（本地 16kHz 单声道 PCM16 WAV → `session.init.tts_prompt_audio` 的 `audioRef` 形状）收在「高级 · 私有化部署」折叠区（默认收起）——音色克隆需要私有化部署，托管端点会忽略。`/status.voiceCheck` 按 `session.created` 回执核对是否采用（ok / replaced / unreported）。
- 手动静音（「闭上耳朵」/「恢复聆听」）：同时关闭 omni 语音输出与麦克风唤醒/聆听输入。播放侧 master GainNode 置 0（source → master gain → AnalyserNode → destination）；采集侧停止麦克风并释放 track/AudioContext，音频 WebSocket 发送 `{ type: 'mute', muted: true }`，后台清空未满 1 秒的 buffer 并忽略静音期间的二进制音频，不再发送 `input.append`。摄像头/屏幕共享、音频 WebSocket 与 TTS 下行保持连接。静音时圆球左上角显示红叉 + 声音图标徽标，可点击恢复；收起态与后台任务数量角标上下错开，右上角展开按钮保持独立。停止通话或组件卸载时自动恢复未静音。
- 对话历史持久化（`.omni-history.json`）；新会话不注入原始对话，只注入 system prompt、compact 与衔接提示。
- 用户语音转写（可选）：DSH 启用 voice-input bundle 并准备好 provider 时，主机侧把麦克风 PCM16 按 20ms 帧做能量端点分割，包成 16k 单声道 WAV 交给 DSH `speechToText`，结果以 `role: user` 写入 transcript；未启用时完全静默、不缓存音频。
- transcript 记录：omni 每次工具调用都会记一条 `tool` 角色消息（如 `delegate_task：<message>`）；同一轮 omni 语音的相邻 `assistant` 分片会在 3 秒窗口内合并为一条，重复分片会被丢弃。
- 滚动长期记忆：实时上下文用量优先读取 MiniCPM metrics 的 `kv_cache_length`/`context_tokens`（缺失则本地 token 估算），达到 80% 时后台用 subagent 整体压缩/改写进 `.omni-memory.json` 的 `compact`；压缩成功后清理该边界之前的 transcript、丢弃旧 MiniCPM 会话，并用 compact + 任务清单的衔接提示重建会话。新压缩只保留用户长期信息、长期约定、重要项目背景（目标 600–1200 字、上限 2000 字），不记录助手/后台实现细节和临时进度。delegate_task 任务清单由宿主从任务记录生成并拼进衔接提示段（运行中优先，最多 5 条/1200 字），不要求 omni 输出。新会话按「系统提示词 → 长期记忆 compact → 衔接提示（任务清单 + 继续提示）」注入，不再带原始对话。通话结束时也会后台补写一次 compact（不清理 transcript），短会话也能形成记忆。
- 系统提示词可在设置页编辑（覆盖值存 `.omni-prefs.json`，留空恢复默认）。

## 使用

1. 本插件作为 DSH bundle 安装并启用后，Web GUI 顶部居中会出现 **omni-fish** 小圆球（默认收起；默认浮动模式，可在浮窗顶部栏切换到右侧边栏模式，侧边栏面板头部可切回浮动，模式持久化）；首次进入会直接展开并显示设置页；未连接时点击圆球开始通话，已连接时点击圆球进入消息详情（侧边栏模式切到「消息」tab），结束通话用底部按钮；窗口收起用右上角折叠按钮；点右上角向上箭头展开浮窗，小球可拖动。源码目录安装前需确保 `dist/` 已构建（`pnpm install && pnpm build`）；`package.json` 的 `exports` / `main` 指向 `dist/`（Host `./dist/index.js`、client `./dist/client.js`），`files` 包含 `dist` 与 `src`；根目录 `index.js` 只是兼容旧宿主入口缓存的薄桥。
2. 在「设置」填写 API Key（存 DSH 凭据库，默认凭据名 `MINICPM_O_API_KEY`）；可改 endpoint、音色、系统提示词。需要 CUA 时先全局安装 `agent-desktop` 并确认权限，再打开「CUA · 桌面操作」；开启后下一次通话的系统提示词会附带 CUA 指令。
3. 点击「开始视频通话」即可开始实时对话。摄像头在桌面 Electron 壳中通常不可用，需用「在浏览器中打开」。
4. 需要把桌面共享给 omni 时，打开通话栏的「屏幕共享」开关（Chrome/安全上下文下可用）；已连接的音频模式需先结束、以视频模式重新开始。

## 配置（cordis.patch.yml）

- `endpoint`：MiniCPM-o 5.5 实时端点（默认 ModelBest 托管 API）。
- `refAudioLang`：`'zh' | 'en'`，默认音色语言。
- `apiKeyRef`：DSH 凭据名，默认 `MINICPM_O_API_KEY`（不存明文）。
- `video`：是否默认开摄像头，默认 `false`（可在通话栏的摄像头开关打开）。
- `voiceRef`：可选参考音频 WAV 路径（16kHz 单声道 PCM16，音色克隆），留空 = 默认音色；**需要私有化部署的 MiniCPM-o 5.5 实时服务，托管端点会忽略**；`ttsPromptShape` 可选 `audioRef`（默认）|`raw`。
- 可选：`systemPrompt`、`quality`（`'sd' | 'hd'`）、`tools`、`decodingPolicy`、`maxSpokenTokens`（默认 256）、`ttsPromptShape`、`init`。

## 限制

- semantic-v5 托管端点实测不回报 `resume.tts_prompt_audio_sha256`（`voiceCheck.reason='unreported'`），且文档称 v5 不上传本机参考音频——自定义音色在托管端不可用，实际音色仍由 `ref_audio_lang` 选 zh / en；`voiceRef` 只在私有化部署（或 v4/其他方言）可能有效，设置页里收在「高级 · 私有化部署」折叠区。
- 麦克风语音转写依赖可选的 DSH speechToText；未启用 voice-input bundle 时历史里的 `user` 角色仅记录文本输入。新会话不注入原始历史，因此用户原话不会直接进入前台上下文，compact 只能从任务与已记录文本中总结用户需求。
- 新会话不注入原始历史；更旧内容只由长期记忆 compact 承载，压缩失败会保留旧记忆。会话结束会补写 compact。
- 需要 DSH 0.2.2+；在 0.2.2-rc.5 上验证。
- CUA 依赖全局 agent-desktop 与 macOS 辅助功能/屏幕录制权限；完成后必须让用户本人检查结果。
