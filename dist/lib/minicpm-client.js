/**
 * MiniCpmClient —— MiniCPM-o 5.5 `semantic-v5` 实时协议最小客户端。
 *
 * 协议借用 CPM-o-Desktop 的 `o5-adapter/wire-dialect.ts`（commit b34d39e），只保留
 * omni-fish 需要的帧：session.init / input.append / input.tool_result / input.standalone_event，
 * 下行收 session.* / response.unit.* / response.tool_call.* / response.spoken.delta / think / error。
 *
 * 纯 Node（global WebSocket，Node ≥ 21），无原生依赖。
 */
const INPUT_SAMPLE_RATE = 16000;
/** 载入 ws 模块（WebSocket + WebSocketServer）：先试本地解析，再回退 DSH 安装目录里的 ws。 */
export async function loadWsModule() {
    try {
        return await import('ws');
    }
    catch {
        /* 继续回退 */
    }
    const { createRequire } = await import('node:module');
    const { join } = await import('node:path');
    const anchor = join(process.env.DSH_INSTALL_DIR ?? process.cwd(), 'package.json');
    return createRequire(anchor)('ws');
}
/** 载入 WebSocket 实现（缺失时回退 global WebSocket）。 */
export async function loadWs() {
    try {
        const mod = await loadWsModule();
        return mod.WebSocket ?? mod.default ?? mod;
    }
    catch {
        /* 继续回退 */
    }
    if (typeof globalThis.WebSocket === 'function')
        return globalThis.WebSocket;
    throw new Error('omni-fish: 找不到 WebSocket 实现（请在插件依赖里安装 ws）');
}
/** PCM16 LE base64 → float32 LE base64（semantic-v5 上行音频格式）。 */
export function pcm16Base64ToFloat32Base64(pcm16Base64) {
    const pcm = Buffer.from(pcm16Base64, 'base64');
    const n = Math.floor(pcm.length / 2);
    const f32 = new Float32Array(n);
    for (let i = 0; i < n; i++)
        f32[i] = pcm.readInt16LE(i * 2) / 32768;
    return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64');
}
/** float32 LE base64 → PCM16 LE base64（下行语音；browser 按 PCM16 播放）。 */
export function float32Base64ToPcm16Base64(f32Base64) {
    const buf = Buffer.from(f32Base64, 'base64');
    const n = Math.floor(buf.length / 4);
    const out = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
        let v = buf.readFloatLE(i * 4);
        if (!Number.isFinite(v))
            v = 0;
        v = Math.max(-1, Math.min(1, v));
        out.writeInt16LE(Math.round(v < 0 ? v * 32768 : v * 32767), i * 2);
    }
    return out.toString('base64');
}
/** 从 spoken.delta / think.delta 的 steps 数组或 delta/text 字段取文本。 */
function extractText(frame) {
    if (Array.isArray(frame.steps)) {
        return frame.steps
            .filter((s) => s && s.kind === 'text')
            .map((s) => String(s.text ?? ''))
            .join('');
    }
    if (typeof frame.delta === 'string')
        return frame.delta;
    if (typeof frame.text === 'string')
        return frame.text;
    return '';
}
export class MiniCpmClient {
    url;
    headers;
    protocols;
    onEvent;
    onSession;
    onOutbound;
    WebSocketImpl;
    ws;
    created;
    inputId;
    standaloneSeq;
    fcDuplex;
    outbox;
    inputQueue;
    pendingId;
    pendingStartedIndex;
    startedInputIds;
    acked;
    ackTimer;
    constructor({ url, headers, protocols, onEvent, onSession, onOutbound, WebSocketImpl } = {}) {
        this.url = url;
        this.headers = headers ?? {};
        this.protocols = protocols ?? ['map.realtime'];
        this.onEvent = onEvent ?? (() => { });
        this.onSession = onSession ?? (() => { });
        this.onOutbound = onOutbound ?? (() => { });
        this.WebSocketImpl = WebSocketImpl ?? null;
        this.ws = null;
        this.created = false;
        this.inputId = 0;
        this.standaloneSeq = 0;
        this.fcDuplex = false;
        this.outbox = [];
        this.inputQueue = [];
        this.pendingId = '';
        this.pendingStartedIndex = undefined;
        this.startedInputIds = new Map();
        this.acked = false;
        this.ackTimer = null;
    }
    /** one-in-flight 流控：等 response.unit.committed 才发下一个 unit。 */
    enqueueInput(frame) {
        if (!this.fcDuplex) {
            this.send(frame);
            return;
        }
        if (this.pendingId === '') {
            this.sendPending(frame);
            return;
        }
        this.inputQueue.push(frame);
        const max = this.acked ? 2 : 30;
        while (this.inputQueue.length > max)
            this.inputQueue.shift();
    }
    sendPending(frame) {
        this.pendingId = frame.input?.input_id ?? '';
        this.pendingStartedIndex = undefined;
        this.send(frame);
        if (this.ackTimer !== null)
            clearTimeout(this.ackTimer);
        this.ackTimer = setTimeout(() => {
            this.ackTimer = null;
            this.releasePending();
        }, 15000);
        if (typeof this.ackTimer.unref === 'function')
            this.ackTimer.unref();
    }
    releasePending() {
        if (this.ackTimer !== null) {
            clearTimeout(this.ackTimer);
            this.ackTimer = null;
        }
        this.pendingId = '';
        this.pendingStartedIndex = undefined;
        const next = this.inputQueue.shift();
        if (next !== undefined)
            this.sendPending(next);
    }
    async connect(init) {
        const Impl = this.WebSocketImpl ?? (await loadWs());
        return new Promise((resolve, reject) => {
            // ws 包支持 (url, protocols, { headers })；global WebSocket 不支持 headers，回退为两参。
            let ws;
            try {
                ws = new Impl(this.url, this.protocols, { headers: this.headers });
            }
            catch {
                ws = new Impl(this.url);
            }
            this.ws = ws;
            const on = (event, fn) => {
                if (typeof ws.addEventListener === 'function')
                    ws.addEventListener(event, fn);
                else
                    ws.on(event, fn);
            };
            on('open', () => {
                if (init !== undefined && init !== null) {
                    this.fcDuplex = init.fc_duplex === true;
                    this.send({ type: 'session.init', payload: init });
                }
                this.onSession({ type: 'open' });
                resolve(undefined);
            });
            on('error', () => {
                reject(new Error(`MiniCPM-o WebSocket 连接失败：${this.url}`));
            });
            on('message', (ev) => this.handle(ev?.data ?? ev));
            on('close', (ev) => {
                this.created = false;
                this.onSession({ type: 'closed', code: ev?.code, reason: ev?.reason });
            });
        });
    }
    /** 返回是否真的写入了已打开的 WebSocket；发送未确认时调用方不能当作已送达。 */
    send(obj) {
        if (this.ws === null || this.ws.readyState !== 1)
            return false;
        try {
            this.ws.send(JSON.stringify(obj));
        }
        catch {
            return false;
        }
        try {
            this.onOutbound(obj);
        }
        catch {
            /* 用量估算失败不影响音频/工具帧 */
        }
        return true;
    }
    /** input.append：PCM16 16kHz base64 音频块（可选 force_listen / video_frames 透传）。 */
    appendAudio(pcm16Base64, opts = {}) {
        const frame = {
            type: 'input.append',
            input: {
                input_id: `in_${++this.inputId}`,
                audio_base64: pcm16Base64ToFloat32Base64(pcm16Base64),
                sample_rate: INPUT_SAMPLE_RATE,
                ...opts,
            },
        };
        if (!this.created) {
            this.outbox.push(frame);
            return;
        }
        this.enqueueInput(frame);
    }
    /** 回填工具结果（delegate_task 的 DSH 结果）。content 直接是字符串；仅真正发出时返回 true。 */
    sendToolResult(toolCallId, content) {
        return this.send({ type: 'input.tool_result', tool_call_id: toolCallId, content });
    }
    /** 键入文字直达模型（仅 fc_duplex=true 会话）；仅真正发出时返回 true。 */
    sendStandalone(text) {
        if (!this.fcDuplex)
            return false;
        const seq = this.standaloneSeq + 1;
        if (!this.send({ type: 'input.standalone_event', content: text, event_id: `typed-${seq}` }))
            return false;
        this.standaloneSeq = seq;
        return true;
    }
    close() {
        if (this.ws !== null) {
            try {
                this.send({ type: 'session.close' });
            }
            catch {
                /* 忽略 */
            }
            this.ws.close();
            this.ws = null;
        }
    }
    handle(data) {
        let frame;
        try {
            frame = JSON.parse(typeof data === 'string' ? data : String(data));
        }
        catch {
            return;
        }
        if (frame === null || typeof frame !== 'object')
            return;
        // metrics / context_usage 可能附着在任意下行帧上；单独透传，供宿主更新上下文占用。
        if (frame.metrics !== undefined || frame.context_usage !== undefined) {
            this.onEvent({
                type: 'context.usage',
                metrics: frame.metrics,
                context_usage: frame.context_usage,
                frameType: frame.type,
                unit_index: frame.unit_index,
            });
        }
        switch (frame.type) {
            case 'session.created':
                this.created = true;
                this.onSession({
                    type: 'created',
                    sessionId: frame.session_id,
                    // v4/v5 回执：resume.tts_prompt_audio_sha256 / system_audio_sha256，用于核对参考音频是否被采用。
                    resume: frame.resume,
                    frame,
                });
                for (const pending of this.outbox.splice(0))
                    this.enqueueInput(pending);
                break;
            case 'session.queued':
            case 'session.queue_update':
            case 'session.queue_done':
                this.onSession({ type: 'queue', phase: frame.type.slice('session.'.length), frame });
                break;
            case 'session.closed':
                this.onSession({ type: 'closed', reason: frame.reason, message: frame.diagnostic?.message });
                break;
            case 'error':
                this.onSession({
                    type: 'error',
                    message: frame.error?.message ?? frame.message ?? JSON.stringify(frame),
                });
                break;
            case 'response.unit.started': {
                if (typeof frame.input_id === 'string' && frame.input_id !== '') {
                    this.startedInputIds.set(frame.unit_index, frame.input_id);
                    if (frame.input_id === this.pendingId)
                        this.pendingStartedIndex = frame.unit_index;
                }
                this.onEvent({ type: 'unit.started', inputId: frame.input_id, unitIndex: frame.unit_index });
                break;
            }
            case 'response.unit.committed': {
                const ackId = typeof frame.input_id === 'string' && frame.input_id !== ''
                    ? frame.input_id
                    : this.startedInputIds.get(frame.unit_index);
                if (this.pendingId !== '' &&
                    (ackId === this.pendingId ||
                        (this.pendingStartedIndex !== undefined && frame.unit_index === this.pendingStartedIndex))) {
                    this.acked = true;
                    this.releasePending();
                }
                this.onEvent({ type: 'response.unit.committed', frame });
                break;
            }
            case 'response.tool_call.done': {
                const call = frame.call ?? {};
                this.onEvent({
                    type: 'tool_call',
                    toolCallId: frame.tool_call_id,
                    name: String(call.name ?? ''),
                    arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
                });
                break;
            }
            case 'response.tool_call.abort':
                this.onEvent({ type: 'tool_call.aborted', toolCallId: frame.tool_call_id, name: frame.name });
                break;
            case 'response.spoken.delta': {
                const text = extractText(frame);
                const audio = typeof frame.audio === 'string' ? float32Base64ToPcm16Base64(frame.audio) : undefined;
                if (text !== '' || audio !== undefined)
                    this.onEvent({ type: 'spoken', text, audio });
                break;
            }
            case 'response.think.delta': {
                const text = extractText(frame);
                if (text !== '')
                    this.onEvent({ type: 'think', text });
                break;
            }
            case 'response.unit.done':
            case 'response.non_spoken.end':
            case 'response.tool_call.begin':
            case 'response.tool_call.delta':
                // 最小客户端不消费这些（ACK / 参数流 / 结束标记），透传轻量事件即可
                this.onEvent({ type: frame.type, frame });
                break;
            default:
                this.onEvent({ type: frame.type ?? 'unknown', frame });
        }
    }
}
//# sourceMappingURL=minicpm-client.js.map