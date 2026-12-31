/**
 * 可选：把 omni-fish 已经收到的用户麦克风音频转成文字。
 *
 * 浏览器音频 WebSocket 上行的是 16 kHz / 单声道 / PCM16。这里用一个小型能量 VAD 把连续流
 * 切成一句（300ms 预卷、640ms 静音收尾），包成 canonical WAV 交给 DSH 的 `speechToText`
 * 服务。服务不存在（未启用 experimental voice-input bundle）、provider 未就绪或语言不支持
 * 时全部静默失败，不影响音频上行 / 通话主流程，也不缓存任何音频。
 */
const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;
const FRAME_MS = 20;
const FRAME_BYTES = (SAMPLE_RATE * FRAME_MS * BYTES_PER_SAMPLE) / 1000;
/** 句子开头保留的预卷长度，避免吞掉轻声起音。 */
const PREROLL_BYTES = (SAMPLE_RATE * BYTES_PER_SAMPLE * 300) / 1000;
/** 单句上限：SenseVoice 自己还会做 VAD / 30s 分段，20s 已足够且远低于 provider 限制。 */
const MAX_UTTERANCE_BYTES = SAMPLE_RATE * BYTES_PER_SAMPLE * 20;
const ONSET_FRAMES = 3;
const END_SILENCE_FRAMES = 32;
const MIN_SPEECH_FRAMES = 10;
const MIN_SPEECH_BYTES = MIN_SPEECH_FRAMES * FRAME_BYTES;
const MIN_THRESHOLD = 0.006;
const TRANSCRIBE_TIMEOUT_MS = 90_000;
/** 与 SenseVoice provider 的 maxPending 同量级：本地模型忙不过来时丢最旧的等待句，避免队列无限增长。 */
const MAX_PENDING_TRANSCRIPTIONS = 4;
/** 一帧 20ms PCM16 的均方根幅值（归一化到 0..1）。 */
const frameRms = (frame) => {
    let sum = 0;
    const samples = Math.floor(frame.length / BYTES_PER_SAMPLE);
    if (samples === 0)
        return 0;
    for (let i = 0; i < samples * BYTES_PER_SAMPLE; i += BYTES_PER_SAMPLE) {
        const value = frame.readInt16LE(i) / 32768;
        sum += value * value;
    }
    return Math.sqrt(sum / samples);
};
/**
 * 把裸 PCM16 包成 DSH speechToText 期望的 canonical WAV（16kHz / 单声道 / 16bit / 44 字节头）。
 * `validateWave` 会校验 RIFF、fmt、data 长度与偶数采样，所以尾部多出的半采样直接丢弃。
 */
export const buildCanonicalWav = (pcm) => {
    const data = pcm.length % BYTES_PER_SAMPLE === 0 ? pcm : pcm.subarray(0, pcm.length - 1);
    const wav = Buffer.alloc(44 + data.length);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(36 + data.length, 4);
    wav.write('WAVE', 8, 'ascii');
    wav.write('fmt ', 12, 'ascii');
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(SAMPLE_RATE, 24);
    wav.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
    wav.writeUInt16LE(BYTES_PER_SAMPLE, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36, 'ascii');
    wav.writeUInt32LE(data.length, 40);
    data.copy(wav, 44);
    return wav;
};
/**
 * 单路音频流的能量端点检测：把持续 PCM16 切成一句一句，并在句子结束时回调 WAV。
 * 只做保守的门限判断，真正的语音分段仍由 provider 内部的 Silero VAD 完成。
 */
export class PcmUtteranceSegmenter {
    carry = Buffer.alloc(0);
    idleFrames = [];
    idleBytes = 0;
    consecutiveSpeech = 0;
    active = false;
    activeFrames = [];
    activeBytes = 0;
    speechBytes = 0;
    silenceFrames = 0;
    noiseFloor = 0.005;
    /** 喂入任意长度的 PCM16；完整句子通过 emit 返回 canonical WAV。 */
    push(pcm, emit) {
        if (pcm.length === 0)
            return;
        this.carry = this.carry.length === 0 ? pcm : Buffer.concat([this.carry, pcm]);
        let offset = 0;
        while (this.carry.length - offset >= FRAME_BYTES) {
            this.processFrame(this.carry.subarray(offset, offset + FRAME_BYTES), emit);
            offset += FRAME_BYTES;
        }
        this.carry = offset === 0 ? this.carry : this.carry.subarray(offset);
    }
    /** 丢弃当前流上的全部缓冲（例如换会话 / 插件卸载）。 */
    reset() {
        this.carry = Buffer.alloc(0);
        this.idleFrames = [];
        this.idleBytes = 0;
        this.consecutiveSpeech = 0;
        this.active = false;
        this.activeFrames = [];
        this.activeBytes = 0;
        this.speechBytes = 0;
        this.silenceFrames = 0;
        this.noiseFloor = 0.005;
    }
    processFrame(frame, emit) {
        const rms = frameRms(frame);
        const speech = rms > Math.max(MIN_THRESHOLD, this.noiseFloor * 2.5);
        if (!this.active) {
            this.idleFrames.push(Buffer.from(frame));
            this.idleBytes += FRAME_BYTES;
            while (this.idleBytes > PREROLL_BYTES) {
                const dropped = this.idleFrames.shift();
                if (dropped === undefined)
                    break;
                this.idleBytes -= dropped.length;
            }
            if (speech) {
                this.consecutiveSpeech += 1;
            }
            else {
                this.consecutiveSpeech = 0;
                this.updateNoiseFloor(rms);
            }
            if (this.consecutiveSpeech >= ONSET_FRAMES) {
                this.active = true;
                this.activeFrames = this.idleFrames;
                this.activeBytes = this.idleBytes;
                this.speechBytes = Math.min(this.idleBytes, this.consecutiveSpeech * FRAME_BYTES);
                this.silenceFrames = 0;
                this.idleFrames = [];
                this.idleBytes = 0;
                this.consecutiveSpeech = 0;
            }
            return;
        }
        this.activeFrames.push(Buffer.from(frame));
        this.activeBytes += FRAME_BYTES;
        if (speech) {
            this.speechBytes += FRAME_BYTES;
            this.silenceFrames = 0;
        }
        else {
            this.silenceFrames += 1;
        }
        if (this.silenceFrames >= END_SILENCE_FRAMES) {
            this.finishActive(emit);
            return;
        }
        if (this.activeBytes >= MAX_UTTERANCE_BYTES) {
            this.finishActive(emit);
            if (speech) {
                // 还在说话就被长度上限切断：下一帧立刻继续收集，不等新的起音。
                this.active = true;
                this.silenceFrames = 0;
            }
        }
    }
    finishActive(emit) {
        if (this.speechBytes >= MIN_SPEECH_BYTES) {
            emit(buildCanonicalWav(Buffer.concat(this.activeFrames, this.activeBytes)));
        }
        this.active = false;
        this.activeFrames = [];
        this.activeBytes = 0;
        this.speechBytes = 0;
        this.silenceFrames = 0;
    }
    updateNoiseFloor(rms) {
        const target = Math.min(rms, 0.05);
        this.noiseFloor = Math.max(0.001, Math.min(0.05, this.noiseFloor * 0.98 + target * 0.02));
    }
}
/**
 * 创建可选用户语音转写器。所有 DSH 调用都走 `getService()` 的惰性查找与 try/catch，
 * 没有 provider 时就是一个只做检查、不分配缓冲的空实现。
 */
export function createUserSpeechTranscriber(options) {
    let segmenters = new WeakMap();
    const controllers = new Set();
    let disposed = false;
    let warned = false;
    let pendingJobs = 0;
    let queue = Promise.resolve();
    const warn = (message, error) => {
        if (warned)
            return;
        warned = true;
        options.warn?.(message, error);
    };
    const transcribe = async (wav) => {
        if (disposed)
            return;
        const service = options.getService();
        if (service === undefined)
            return;
        const controller = new AbortController();
        controllers.add(controller);
        const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
        if (typeof timer.unref === 'function')
            timer.unref();
        try {
            // 不传 language：沿用用户在 DSH 语音输入里选好的语言 / provider。
            const spec = service.resolve({ audio: wav });
            const transcript = await service.transcribe(spec, controller.signal);
            const raw = transcript !== null && transcript !== undefined && typeof transcript.text === 'string' ? transcript.text : '';
            const text = raw.replace(/\s+/g, ' ').trim();
            if (text !== '' && !disposed) {
                warned = false;
                options.onText(text);
            }
        }
        catch (error) {
            if (!disposed) {
                warn('用户语音转写不可用（DSH speechToText 提供方未就绪；若使用本地 SenseVoice，请先在 DSH 语音输入里完成一次模型准备）', error);
            }
        }
        finally {
            clearTimeout(timer);
            controllers.delete(controller);
        }
    };
    // 单队列按句子顺序转写，保证追加到 transcript 的顺序与用户说话顺序一致。
    const enqueue = (wav) => {
        if (pendingJobs >= MAX_PENDING_TRANSCRIPTIONS)
            return;
        pendingJobs += 1;
        queue = queue
            .then(() => transcribe(wav))
            .catch(() => {
            /* 单句失败不能影响后续句子与通话 */
        })
            .finally(() => {
            pendingJobs -= 1;
        });
    };
    return {
        push(owner, pcm) {
            if (disposed || pcm.length === 0)
                return;
            if (options.getService() === undefined) {
                // 没有可选服务：不缓存音频，避免在未启用 voice-input 的 profile 里占用内存。
                segmenters.delete(owner);
                return;
            }
            let segmenter = segmenters.get(owner);
            if (segmenter === undefined) {
                segmenter = new PcmUtteranceSegmenter();
                segmenters.set(owner, segmenter);
            }
            segmenter.push(pcm, enqueue);
        },
        drop(owner) {
            segmenters.delete(owner);
        },
        reset() {
            segmenters = new WeakMap();
        },
        pendingCount() {
            return pendingJobs;
        },
        dispose() {
            if (disposed)
                return;
            disposed = true;
            segmenters = new WeakMap();
            for (const controller of controllers) {
                try {
                    controller.abort();
                }
                catch {
                    /* 忽略 */
                }
            }
            controllers.clear();
        },
    };
}
//# sourceMappingURL=user-speech.js.map