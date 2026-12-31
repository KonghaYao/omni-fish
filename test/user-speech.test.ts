import { describe, expect, it, vi } from 'vitest';
import { buildCanonicalWav, PcmUtteranceSegmenter, createUserSpeechTranscriber } from '../src/lib/user-speech.js';

const pcm = (ms: number, amplitude = 0): Buffer => {
  const samples = Math.round((16000 * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(Math.round(amplitude * 32767), i * 2);
  return buf;
};

const readWavDataLength = (wav: Buffer) => wav.readUInt32LE(40);

describe('buildCanonicalWav', () => {
  it('writes the 16k mono PCM16 WAV header and trims an odd trailing byte', () => {
    const data = Buffer.from([1, 2, 3]);
    const wav = buildCanonicalWav(data);
    expect(wav.length).toBe(44 + 2);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.toString('ascii', 12, 16)).toBe('fmt ');
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(readWavDataLength(wav)).toBe(2);
    expect(wav.subarray(44)).toEqual(Buffer.from([1, 2]));
  });
});

describe('PcmUtteranceSegmenter', () => {
  it('emits one WAV for a segment of speech followed by silence', () => {
    const seg = new PcmUtteranceSegmenter();
    const wavs: Buffer[] = [];
    seg.push(pcm(1200, 0.2), (wav) => wavs.push(wav));
    seg.push(pcm(900), (wav) => wavs.push(wav));
    expect(wavs).toHaveLength(1);
    expect(wavs[0].length).toBeGreaterThan(44);
    expect(readWavDataLength(wavs[0])).toBe(wavs[0].length - 44);
  });

  it('does not emit for quiet audio', () => {
    const seg = new PcmUtteranceSegmenter();
    const wavs: Buffer[] = [];
    seg.push(pcm(1500, 0.001), (wav) => wavs.push(wav));
    expect(wavs).toHaveLength(0);
  });

  it('drops buffered audio on reset', () => {
    const seg = new PcmUtteranceSegmenter();
    const wavs: Buffer[] = [];
    seg.push(pcm(500, 0.2), (wav) => wavs.push(wav));
    seg.reset();
    seg.push(pcm(900), (wav) => wavs.push(wav));
    expect(wavs).toHaveLength(0);
  });
});

describe('createUserSpeechTranscriber', () => {
  it('transcribes an emitted utterance and reports the text', async () => {
    const texts: string[] = [];
    const owner = {};
    const transcriber = createUserSpeechTranscriber({
      getService: () => ({
        resolve: () => ({}),
        transcribe: async () => ({ text: '你好 世界' }),
      }),
      onText: (text) => texts.push(text),
    });
    transcriber.push(owner, pcm(1200, 0.2));
    transcriber.push(owner, pcm(900));
    await vi.waitFor(() => expect(texts).toEqual(['你好 世界']));
    transcriber.dispose();
  });

  it('does not buffer or warn when speechToText is unavailable', () => {
    const warn = vi.fn();
    const onText = vi.fn();
    const transcriber = createUserSpeechTranscriber({
      getService: () => undefined,
      onText,
      warn,
    });
    transcriber.push({}, pcm(1200, 0.2));
    transcriber.push({}, pcm(900));
    expect(onText).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    transcriber.dispose();
  });

  it('reports pending transcription jobs while the provider is busy', async () => {
    let release: ((value: { text: string }) => void) | undefined;
    const texts: string[] = [];
    const owner = {};
    const transcriber = createUserSpeechTranscriber({
      getService: () => ({
        resolve: () => ({}),
        transcribe: () =>
          new Promise<{ text: string }>((resolve) => {
            release = resolve;
          }),
      }),
      onText: (text) => texts.push(text),
    });

    transcriber.push(owner, pcm(1200, 0.2));
    transcriber.push(owner, pcm(900));
    await vi.waitFor(() => expect(transcriber.pendingCount()).toBe(1));
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    release?.({ text: '转写完成' });
    await vi.waitFor(() => expect(transcriber.pendingCount()).toBe(0));
    expect(texts).toEqual(['转写完成']);
    transcriber.dispose();
  });

  it('warns only once when the provider fails repeatedly', async () => {
    const warn = vi.fn();
    const owner = {};
    const transcriber = createUserSpeechTranscriber({
      getService: () => ({
        resolve: () => ({}),
        transcribe: async () => {
          throw new Error('provider not ready');
        },
      }),
      onText: vi.fn(),
      warn,
    });
    transcriber.push(owner, pcm(1200, 0.2));
    transcriber.push(owner, pcm(900));
    transcriber.push(owner, pcm(1200, 0.2));
    transcriber.push(owner, pcm(900));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    transcriber.dispose();
  });
});
