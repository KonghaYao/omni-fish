# omni-fish 设计说明

## 定位

一个自闭合的 DSH 插件：**MiniCPM-o 5.5 实时全双工前台** ↔ **DSH 主窗口 agent**。
不引入 CPM-o-Desktop 的重原生依赖（onnxruntime / sherpa-onnx / sharp / sqlite-vec / better-sqlite3 等）；
音/视频/语音感知由 MiniCPM-o 5.5 实时端点负责，持久化由 DSH 会话与插件自身的 JSON 历史完成。

## 组件

| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | Host 插件：配置/偏好、MiniCpmClient 连接、delegate_task 处理、任务模型、历史持久化与注入、HTTP 路由与音频 WS |
| `src/client.ts` | 右侧面板：对话 / 消息详情 / 设置三个 tab；麦克风采集、摄像头帧、音频播放、任务与 transcript 轮询 |
| `src/lib/minicpm-client.ts` | `semantic-v5` 实时协议最小 WebSocket 客户端（先 `import('ws')`，失败回退 DSH 安装内的 `ws`） |
| `src/lib/dsh-bridge.ts` | 进程内 DSH agent 桥：主 agent `steer` + `watch`（assistant-stream / turn-stopping），以及 `watchTurn` 工具 |
| `src/lib/memory.ts` | 长期记忆 compact 纯函数：挑选旧对话、拼整体改写 prompt、格式化注入文本 |
| `src/lib/transcript.ts` | transcript 合并/去重、工具调用记录与委派消息前缀纯函数 |
| `src/lib/tools.ts` | 训练版 `delegate_task` 工具定义（zh / en） |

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

`tools` 下发给 omni 的工具只有一个 `delegate_task`；训练版工具定义只有 `message` 一个参数（`required: []`、`additionalProperties: false`、`strict: null`），不再下发 `task_id`。宿主仍兼容旧的 `task_id` 追加和「独立执行」message 约定；同时宿主给 DSH 主 agent 注册了 `omni_reply` 工具（参数 `{ text, task_id? }`），用于把任务结果回复给 omni。

- **主任务（兼容路径）**（message 不含「独立执行」）：
  - `ensureMainWatch(mainAgent)` 启动对主 agent 的监听（`agent/assistant-stream` 只用于进度/最近文本，不自动转发）；`bridge.steerNow(agent, message)` 调 `agent.steer()` 插入最近的 step 边界，不等结果。
  - 把本次 `tool_call_id` 登记到任务的 `pendingToolCalls`，不立即回 `input.tool_result`（omni 可以继续对话/聆听）。
  - 结果由 DSH 主 agent **主动调用 `omni_reply` 工具**回复：工具 execute 里把 `text` 作为 `input.tool_result` 回给 `pendingToolCalls` 里的每个 `tool_call_id`（`text + "\n\n[task_id: <task_id>]"`），同时更新 task（done/result）、`push({role:'agent'})` 写入 transcript、清空挂起列表；之后再调用 `omni_reply` 改为 `input.standalone_event` 追加播报，避免同一个 toolCallId 重复回 tool_result。
  - `agent/turn-stopping` 不再自动把 assistant 文本当结果发出去：若任务仍有挂起的 tool call，会 steer 提醒主 agent 调用 `omni_reply`（最多 2 次）；仍无回复才延迟 8s 兜底交付最近文本一次。
  - 失败（steer 抛错等）时给该 tool call 回错误 `input.tool_result` 并摘掉登记；只有找不到任何挂起 tool call 时才回退 `client.sendStandalone("【后台任务结果 <task_id>】\n" + text)`。
  - 同一主任务可反复追加：不带 `task_id` 的新主任务消息会并入当前仍在进行的 main 任务（`amendments` 数组累积）；带 `task_id` 指向已有主任务也走 `steer`。
  - 重复委派不再拦截，按追加（amendment）投递：旧版 `findDuplicateDelegation`（相同 message、5 秒窗口、最近受理记录等）拦截已删除，命中也不再返回「重复委派已忽略」；每次 `delegate_task` 都会实际投递（主任务再次 `steer` 并登记 tool call；独立任务再次 `startActivation` 或在已有 child 上 `sendMessage`）。`amendments` 数组只累加规范化后与任务正文或已有追加不同的文本。
- **独立任务（兼容路径）**（message 含「独立执行」）：
  - 通过 `ctx.subagents.startActivation({ provider: 'spawn', label, prompt, parent: mainAgent, delivery: 'caller' })` 启动子 agent，等待 `result` 后回填 `input.tool_result`，`dispose()`。
  - 追加：对已有 childId 用 `subagents.sendMessage(mainAgent, childId, ...)`，`bridge.watchTurn(childAgent)` 监听其下一回合结果。
- 未连接时的回复：`omni_reply` 结果进持久 MQ（`.omni-outbox.json`，同 taskId+text 去重）；omni 会话 `created` 后按序用 `input.standalone_event` 补发并收尾任务；纯语音会话（fc_duplex=false）发不了 standalone 时保留队列，`/status` 暴露 `outbox` 摘要。
- 任务列表状态：`id`（`main-N` / `task-N`）、`kind`、`task`、`amendments`、`status`、`step`、`progress`、时间戳、结果/错误；最多保留 30 条。

## 历史持久化与上下文注入

- 文件：插件目录 `.omni-history.json`（`.gitignore` 忽略）；prefs 在 `.omni-prefs.json`。
- 写：`push()` 与任务进度/结束时调用 `scheduleHistoryWrite()`（600ms debounce），写临时文件后 `rename` 原子替换（串行化）。`push()` 会把 3000ms 内的相邻 `assistant` 文本分片拼接为一条，并按 1500ms 窗口丢弃重复分片（`agent` / `task` / `assistant` / `tool`）；`user` 消息不做重复拦截。
- 读：插件 `apply()` 时同步加载，裁剪到 400 条 transcript / 30 条 tasks；`taskSeq`、`mainTaskId` 恢复；加载时仍为 `running` 的任务标记为 `error`（「已中断（插件重载或 DSH 重启）」），`pending` 归零、不保留 activation/controller 引用。加载时同样合并相邻 `assistant` 分片（3000ms）并对上述角色做 1000ms 重复清理。
- 注入：`transcriptForInit()` 取最近 20 条有效记录（总长 ≤ 6000 字符），role 映射为可读标签（`user=用户`、`assistant=omni`、`task=用户需求/委派任务`、`agent=后台结果`、`error=错误`；`tool` 没有中文标签，按原 role 名输出），追加为 `session.init.system.segments` 的第二个 text 段。
- 记录来源：`spoken` 转写（assistant）、委派任务（task）、agent 结果（agent）、omni 工具调用（tool，`toolCallTranscriptText` 格式化为 `delegate_task：<message>` 之类的单行摘要）、错误（error）、文本输入（user）；麦克风语音本身不做本地转写。

## 声音设置

- `refAudioLang`（`zh` | `en`）：写入 URL query `ref_audio_lang`，选择模型内置音色。
- `voiceRef`：本地 WAV 路径（校验：≤32MB、RIFF/WAVE、format=1、1 声道、16000Hz、16 位）；通过后 base64 按 `audioRef` 形状放入 `session.init.tts_prompt_audio`。为空则不发送、行为不变。设置页把它收在「高级 · 私有化部署」折叠区（默认收起）：音色克隆需要私有化部署，托管端点会忽略。
- 音色回执：`session.created` 的 `resume.tts_prompt_audio_sha256` / `system_audio_sha256` 与发出去的参考音频 sha256 对账，结果记在 `/status.voiceCheck`（`accepted`，`reason: ok | replaced | unreported`，只暴露 sha 前 12 位）。
- 两者可通过 `POST /api/omni-fish/v4/voice` 保存到 `.omni-prefs.json`；设置页改动下次 start 生效。

## 面板

- **对话**：orb 状态区 + 最新一条 `assistant` 回复（没有则空态）；整组水平/垂直居中（`.ofish-chat--center` + `.ofish-chat-group`，内容超高时正常滚动）。
- **消息详情**：任务列表（主/独立、状态、进度、追加数）+ 完整 transcript（role 标签）。
- **设置**：服务连接（只读 endpoint）、API Key、声音、系统提示词、麦克风与摄像头权限。
- 底部通话栏（紧凑两行：第一行 摄像头 / 屏幕共享 / 清晰度 开关，第二行小号 开始/结束通话 按钮；错误提示行按需出现）只在「对话」tab 显示。面板强调色统一为蓝色（`--ofish-accent: #2563eb`，亮 #3b82f6 / 深 #1d4ed8），不改 DSH 全局主题与 orb WebGL 颜色。
- **摄像头预览**：开启摄像头时显示在面板左下角（`.ofish-cam-preview`，4:3 镜像小窗，仅视频模式）；用 `ResizeObserver` 观察底部通话栏高度并动态设置 `bottom`，在「对话」tab 抬到通话栏上方避免遮挡。
- **屏幕共享**：底部通话栏「屏幕共享」开关调用标准 `navigator.mediaDevices.getDisplayMedia({video:true,audio:false})`；成功后在面板左下角显示不镜像的屏幕预览（`.ofish-cam-preview.is-screen`，16:9，`屏幕共享` 标签），每 1s 用 canvas 截 JPEG 通过音频 WebSocket `{type:'video', data}` 发给 Host（与摄像头共用 `currentVideoFrame`）。屏幕优先于摄像头：开启屏幕共享时停止摄像头采集/预览，帧只来自屏幕；关闭后若摄像头开关（`video`）仍开则自动恢复。未连接时开启会 `setVideo(true)` 以便下一次通话进入 omni/视频模式（不强制开摄像头）；已连接的音频模式无法中途切到视频模式，会提示并拒绝，不假装成功。`track.onended`（浏览器「停止共享」）、断开连接、卸载都会停止屏幕流和定时器。

## HTTP / WS 路由（Host）

- `GET /api/omni-fish/v4/status`、`/config`、`/browser-url`
- `POST /api/omni-fish/v4/start`、`/stop`、`/key`、`/voice`、`/system-prompt`、`/open-browser`
- `WS` upgrade：`/api/omni-fish/v4/audio`（浏览器 ↔ Host 的音频/视频/文字通道）

## 已知限制

- semantic-v5 托管端点实测 `session.created` 不回报 `resume.tts_prompt_audio_sha256`（`voiceCheck.reason = unreported`），且文档称 v5 不上传本机参考音频；托管端很可能不支持自定义音色，默认/实际音色靠 `ref_audio_lang` 选 zh / en。`ttsPromptShape: 'raw'` 可切回旧形状排查；v4/自建部署可能才支持参考音频。
- 语音输入不落 user 文本；历史注入有 20 条 / 6000 字符上限。
- 刷新/重启后不会恢复旧 WebSocket 连接，需重新开始通话；上下文靠注入恢复。
- 依赖 DSH 0.2.2+；基于 0.2.2-rc.5 验证。
