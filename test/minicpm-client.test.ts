import { afterEach, describe, expect, it, vi } from 'vitest';
import { MiniCpmClient, float32Base64ToPcm16Base64, pcm16Base64ToFloat32Base64 } from '../src/lib/minicpm-client.js';

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function encodePcm16(samples: number[]): string {
  const buffer = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => buffer.writeInt16LE(sample, index * 2));
  return buffer.toString('base64');
}

function decodePcm16(base64: string): number[] {
  const buffer = Buffer.from(base64, 'base64');
  const samples: number[] = [];
  for (let offset = 0; offset + 2 <= buffer.length; offset += 2) samples.push(buffer.readInt16LE(offset));
  return samples;
}

function encodeFloat32(samples: number[]): string {
  const buffer = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => buffer.writeFloatLE(sample, index * 4));
  return buffer.toString('base64');
}

function decodeFloat32(base64: string): number[] {
  const buffer = Buffer.from(base64, 'base64');
  const samples: number[] = [];
  for (let offset = 0; offset + 4 <= buffer.length; offset += 4) samples.push(buffer.readFloatLE(offset));
  return samples;
}

function makeClient(options: Record<string, any> = {}) {
  const events: any[] = [];
  const sessions: any[] = [];
  const client = new MiniCpmClient({
    onEvent: (event: any) => events.push(event),
    onSession: (event: any) => sessions.push(event),
    ...options,
  });
  return { client, events, sessions };
}

/** Replace the client's send() with a recorder and return the sent frames. */
function captureSend(client: MiniCpmClient): any[] {
  const sent: any[] = [];
  client.send = vi.fn((frame: any) => {
    sent.push(frame);
    return true;
  });
  return sent;
}

/** Give the client a fake open socket so JSON serialization can be observed. */
function attachWs(client: MiniCpmClient) {
  const ws = { readyState: 1, send: vi.fn(), close: vi.fn() };
  client.ws = ws;
  return ws;
}

const unit = (inputId: string) => ({ type: 'input.append', input: { input_id: inputId, audio_base64: '' } });

function makeFakeWsClass() {
  const instances: any[] = [];

  class FakeWebSocketImpl {
    readyState = 0;
    sent: string[] = [];
    listeners = new Map<string, Array<(event: any) => void>>();

    constructor(
      public url: string,
      public protocols?: any,
      public options?: any,
    ) {
      instances.push(this);
    }

    addEventListener(event: string, handler: (event: any) => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(handler);
      this.listeners.set(event, list);
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      this.readyState = 3;
    }

    emit(event: string, payload?: any) {
      for (const handler of this.listeners.get(event) ?? []) handler(payload);
    }
  }

  return { FakeWebSocketImpl, instances };
}

afterEach(() => {
  vi.useRealTimers();
});

/* ------------------------------------------------------------------ */
/* PCM16 <-> float32 base64                                            */
/* ------------------------------------------------------------------ */

describe('PCM16 <-> float32 base64 conversion', () => {
  it('converts PCM16 LE base64 to normalized float32 LE base64', () => {
    const pcm = encodePcm16([0, 32767, -32768, 16384, -16384, 1000]);
    const floats = decodeFloat32(pcm16Base64ToFloat32Base64(pcm));

    expect(floats).toHaveLength(6);
    expect(floats[0]).toBe(0);
    expect(floats[1]).toBeCloseTo(32767 / 32768, 6);
    expect(floats[2]).toBe(-1);
    expect(floats[3]).toBe(0.5);
    expect(floats[4]).toBe(-0.5);
    expect(floats[5]).toBeCloseTo(1000 / 32768, 6);
  });

  it('round trips representable PCM16 samples through float32', () => {
    const samples = [0, 1, -1, 1000, -1000, 16384, -16384, -32768];
    const pcm = encodePcm16(samples);
    const roundTripped = decodePcm16(float32Base64ToPcm16Base64(pcm16Base64ToFloat32Base64(pcm)));

    expect(roundTripped).toEqual(samples);
  });

  it('computes the float32 payload from an odd byte length using whole samples only', () => {
    const odd = Buffer.from([0x34, 0x12, 0xff]);
    const floats = decodeFloat32(pcm16Base64ToFloat32Base64(odd.toString('base64')));

    expect(floats).toHaveLength(1);
    expect(floats[0]).toBeCloseTo(0x1234 / 32768, 6);
  });

  it('clamps float32 samples to PCM16 range and maps non-finite values to zero', () => {
    const floats = encodeFloat32([
      2,
      -2,
      1.5,
      -1.5,
      1,
      -1,
      0.5,
      -0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]);
    const pcm = decodePcm16(float32Base64ToPcm16Base64(floats));

    expect(pcm).toEqual([32767, -32768, 32767, -32768, 32767, -32768, 16384, -16384, 0, 0, 0]);
  });

  it('ignores trailing bytes that do not complete a float32 sample', () => {
    const buffer = Buffer.concat([Buffer.from(encodeFloat32([0.5]), 'base64'), Buffer.from([1, 2])]);
    const pcm = decodePcm16(float32Base64ToPcm16Base64(buffer.toString('base64')));

    expect(pcm).toEqual([16384]);
  });

  it('returns an empty string for empty input in both directions', () => {
    expect(pcm16Base64ToFloat32Base64('')).toBe('');
    expect(float32Base64ToPcm16Base64('')).toBe('');
  });
});

/* ------------------------------------------------------------------ */
/* one-in-flight ACK queue                                             */
/* ------------------------------------------------------------------ */

describe('one-in-flight input queue', () => {
  it('sends the first unit, queues the rest, and releases after unit.started + committed', () => {
    const { client, events } = makeClient();
    client.fcDuplex = true;
    const sent = captureSend(client);

    client.enqueueInput(unit('a'));
    client.enqueueInput(unit('b'));
    client.enqueueInput(unit('c'));

    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a']);
    expect(client.pendingId).toBe('a');
    expect(client.inputQueue).toHaveLength(2);

    client.handle(JSON.stringify({ type: 'response.unit.started', input_id: 'a', unit_index: 0 }));
    expect(client.startedInputIds.get(0)).toBe('a');
    expect(client.pendingStartedIndex).toBe(0);
    expect(events.at(-1)).toEqual({ type: 'unit.started', inputId: 'a', unitIndex: 0 });
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a']);

    client.handle(JSON.stringify({ type: 'response.unit.committed', input_id: 'a', unit_index: 0 }));
    expect(client.acked).toBe(true);
    expect(client.pendingId).toBe('b');
    expect(client.pendingStartedIndex).toBeUndefined();
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a', 'b']);
    expect(events.at(-1).type).toBe('response.unit.committed');
    expect(events.at(-1).frame).toEqual({
      type: 'response.unit.committed',
      input_id: 'a',
      unit_index: 0,
    });

    client.handle(JSON.stringify({ type: 'response.unit.started', input_id: 'b', unit_index: 1 }));
    client.handle(JSON.stringify({ type: 'response.unit.committed', input_id: 'b', unit_index: 1 }));
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a', 'b', 'c']);
    expect(client.pendingId).toBe('c');

    client.handle(JSON.stringify({ type: 'response.unit.started', input_id: 'c', unit_index: 2 }));
    client.handle(JSON.stringify({ type: 'response.unit.committed', input_id: 'c', unit_index: 2 }));
    expect(client.pendingId).toBe('');
    expect(client.inputQueue).toHaveLength(0);
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a', 'b', 'c']);
  });

  it('releases via the unit_index fallback when committed omits input_id', () => {
    const { client } = makeClient();
    client.fcDuplex = true;
    const sent = captureSend(client);

    client.enqueueInput(unit('a'));
    client.enqueueInput(unit('b'));

    client.handle(JSON.stringify({ type: 'response.unit.started', input_id: 'a', unit_index: 7 }));
    client.handle(JSON.stringify({ type: 'response.unit.committed', unit_index: 7 }));

    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a', 'b']);
    expect(client.pendingId).toBe('b');
  });

  it('does not release on a commit for another input or without any ack identity', () => {
    const { client } = makeClient();
    client.fcDuplex = true;
    const sent = captureSend(client);

    client.enqueueInput(unit('a'));
    client.enqueueInput(unit('b'));

    client.handle(JSON.stringify({ type: 'response.unit.committed', input_id: 'someone-else', unit_index: 5 }));
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a']);
    expect(client.pendingId).toBe('a');
    expect(client.acked).toBe(false);

    client.handle(JSON.stringify({ type: 'response.unit.committed' }));
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a']);
    expect(client.pendingId).toBe('a');
    expect(client.acked).toBe(false);
  });

  it('clears the pending id when the acknowledged unit was the last one queued', () => {
    const { client } = makeClient();
    client.fcDuplex = true;
    const sent = captureSend(client);

    client.enqueueInput(unit('only'));
    client.handle(JSON.stringify({ type: 'response.unit.committed', input_id: 'only', unit_index: 0 }));

    expect(sent.map((frame) => frame.input.input_id)).toEqual(['only']);
    expect(client.pendingId).toBe('');
    expect(client.inputQueue).toHaveLength(0);
    expect(client.acked).toBe(true);
  });

  it('sends immediately when flow control is disabled', () => {
    const { client } = makeClient();
    client.fcDuplex = false;
    const sent = captureSend(client);

    client.enqueueInput(unit('a'));

    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a']);
    expect(client.pendingId).toBe('');
    expect(client.inputQueue).toHaveLength(0);
  });

  it('caps the queued units at 30 before any ack and at 2 after an ack', () => {
    const beforeAck = makeClient();
    beforeAck.client.fcDuplex = true;
    beforeAck.client.pendingId = 'held';
    captureSend(beforeAck.client);
    for (let i = 0; i < 35; i++) beforeAck.client.enqueueInput(unit(`q${i}`));
    expect(beforeAck.client.inputQueue.map((frame) => frame.input.input_id)).toEqual(
      Array.from({ length: 30 }, (_, i) => `q${i + 5}`),
    );

    const afterAck = makeClient();
    afterAck.client.fcDuplex = true;
    afterAck.client.acked = true;
    afterAck.client.pendingId = 'held';
    captureSend(afterAck.client);
    for (let i = 0; i < 5; i++) afterAck.client.enqueueInput(unit(`r${i}`));
    expect(afterAck.client.inputQueue.map((frame) => frame.input.input_id)).toEqual(['r3', 'r4']);
  });

  it('releases the pending unit after the 15s ack timeout', () => {
    vi.useFakeTimers();
    const { client } = makeClient();
    client.fcDuplex = true;
    const sent = captureSend(client);

    client.enqueueInput(unit('a'));
    client.enqueueInput(unit('b'));
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a']);

    vi.advanceTimersByTime(14_999);
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a']);

    vi.advanceTimersByTime(1);
    expect(sent.map((frame) => frame.input.input_id)).toEqual(['a', 'b']);
    expect(client.pendingId).toBe('b');
  });
});

/* ------------------------------------------------------------------ */
/* session lifecycle mapping                                           */
/* ------------------------------------------------------------------ */

describe('session lifecycle mapping', () => {
  it('maps session.created, sets created, and flushes the pre-created outbox', () => {
    const { client, sessions } = makeClient();
    const sent = captureSend(client);

    client.appendAudio(encodePcm16([0, 16384]));
    expect(sent).toHaveLength(0);
    expect(client.outbox).toHaveLength(1);

    const createdFrame = {
      type: 'session.created',
      session_id: 'session-42',
      resume: { tts_prompt_audio_sha256: 'abc' },
    };
    client.handle(JSON.stringify(createdFrame));

    expect(client.created).toBe(true);
    expect(sessions).toEqual([
      {
        type: 'created',
        sessionId: 'session-42',
        resume: createdFrame.resume,
        frame: createdFrame,
      },
    ]);
    expect(client.outbox).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('input.append');
    expect(sent[0].input.input_id).toBe('in_1');
    expect(sent[0].input.sample_rate).toBe(16000);
    expect(sent[0].input.audio_base64).toBe(pcm16Base64ToFloat32Base64(encodePcm16([0, 16384])));
  });

  it('maps session queue frames to session queue phases', () => {
    const { client, sessions } = makeClient();
    const frames = [
      { type: 'session.queued' },
      { type: 'session.queue_update', position: 2 },
      { type: 'session.queue_done' },
    ];
    for (const frame of frames) client.handle(JSON.stringify(frame));

    expect(sessions).toEqual([
      { type: 'queue', phase: 'queued', frame: frames[0] },
      { type: 'queue', phase: 'queue_update', frame: frames[1] },
      { type: 'queue', phase: 'queue_done', frame: frames[2] },
    ]);
  });

  it('maps session.closed with reason and diagnostic message', () => {
    const { client, sessions } = makeClient();
    client.handle(
      JSON.stringify({
        type: 'session.closed',
        reason: 'normal',
        diagnostic: { message: 'server shutting down' },
      }),
    );
    client.handle(JSON.stringify({ type: 'session.closed' }));

    expect(sessions).toEqual([
      { type: 'closed', reason: 'normal', message: 'server shutting down' },
      { type: 'closed', reason: undefined, message: undefined },
    ]);
  });

  it('maps error frames from error.message, message, and raw fallback', () => {
    const { client, sessions } = makeClient();
    const raw = { type: 'error', code: 'E-1' };
    client.handle(JSON.stringify({ type: 'error', error: { message: 'nested message' } }));
    client.handle(JSON.stringify({ type: 'error', message: 'top-level message' }));
    client.handle(JSON.stringify(raw));

    expect(sessions).toEqual([
      { type: 'error', message: 'nested message' },
      { type: 'error', message: 'top-level message' },
      { type: 'error', message: JSON.stringify(raw) },
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* outbound frames                                                     */
/* ------------------------------------------------------------------ */

describe('outbound frames', () => {
  it('appendAudio builds an input.append with converted audio and passes opts through', () => {
    const { client } = makeClient();
    client.created = true;
    client.fcDuplex = false;
    const sent = captureSend(client);
    const pcm = encodePcm16([1000, -1000]);

    client.appendAudio(pcm, { force_listen: true, video_frames: [{ at: 1 }] });

    expect(sent).toEqual([
      {
        type: 'input.append',
        input: {
          input_id: 'in_1',
          audio_base64: pcm16Base64ToFloat32Base64(pcm),
          sample_rate: 16000,
          force_listen: true,
          video_frames: [{ at: 1 }],
        },
      },
    ]);

    client.appendAudio(pcm);
    expect(sent[1].input.input_id).toBe('in_2');
  });

  it('sendToolResult sends the tool_call_id/content shape only to an open socket', () => {
    const { client } = makeClient();
    const ws = attachWs(client);
    expect(client.sendToolResult('call-9', 'result body')).toBe(true);

    expect(ws.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ws.send.mock.calls[0][0])).toEqual({
      type: 'input.tool_result',
      tool_call_id: 'call-9',
      content: 'result body',
    });

    client.ws = { readyState: 0, send: vi.fn() };
    expect(client.sendToolResult('call-10', 'ignored')).toBe(false);
    expect(client.ws.send).not.toHaveBeenCalled();

    client.ws = {
      readyState: 1,
      send: vi.fn(() => {
        throw new Error('socket broken');
      }),
    };
    expect(client.sendToolResult('call-11', 'failed')).toBe(false);
  });

  it('sendStandalone only sends on fc_duplex sessions and increments event ids', () => {
    const { client } = makeClient();
    const ws = attachWs(client);

    client.fcDuplex = false;
    expect(client.sendStandalone('hello')).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
    expect(client.standaloneSeq).toBe(0);

    client.fcDuplex = true;
    expect(client.sendStandalone('hello')).toBe(true);
    expect(client.sendStandalone('world')).toBe(true);

    expect(ws.send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([
      { type: 'input.standalone_event', content: 'hello', event_id: 'typed-1' },
      { type: 'input.standalone_event', content: 'world', event_id: 'typed-2' },
    ]);

    client.ws = { readyState: 0, send: vi.fn() };
    expect(client.sendStandalone('not-ready')).toBe(false);
    expect(client.standaloneSeq).toBe(2);
  });

  it('close sends session.close, closes the socket, and is idempotent', () => {
    const { client } = makeClient();
    const ws = attachWs(client);

    client.close();
    expect(JSON.parse(ws.send.mock.calls[0][0])).toEqual({ type: 'session.close' });
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(client.ws).toBeNull();

    expect(() => client.close()).not.toThrow();
    expect(ws.close).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ */
/* response mapping                                                    */
/* ------------------------------------------------------------------ */

describe('response mapping', () => {
  it('maps response.tool_call.done to a tool_call event with string arguments', () => {
    const { client, events } = makeClient();
    client.handle(
      JSON.stringify({
        type: 'response.tool_call.done',
        tool_call_id: 'call-1',
        call: { name: 'delegate_task', arguments: '{"message":"hi"}' },
      }),
    );

    expect(events).toEqual([
      {
        type: 'tool_call',
        toolCallId: 'call-1',
        name: 'delegate_task',
        arguments: '{"message":"hi"}',
      },
    ]);
  });

  it('serializes object arguments and defaults missing call fields', () => {
    const { client, events } = makeClient();
    client.handle(
      JSON.stringify({
        type: 'response.tool_call.done',
        tool_call_id: 'call-2',
        call: { name: 'delegate_task', arguments: { message: 'hi' } },
      }),
    );
    client.handle(JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'call-3' }));

    expect(events).toEqual([
      {
        type: 'tool_call',
        toolCallId: 'call-2',
        name: 'delegate_task',
        arguments: '{"message":"hi"}',
      },
      { type: 'tool_call', toolCallId: 'call-3', name: '', arguments: '{}' },
    ]);
  });

  it('maps response.tool_call.abort to tool_call.aborted', () => {
    const { client, events } = makeClient();
    client.handle(
      JSON.stringify({
        type: 'response.tool_call.abort',
        tool_call_id: 'call-4',
        name: 'delegate_task',
      }),
    );

    expect(events).toEqual([{ type: 'tool_call.aborted', toolCallId: 'call-4', name: 'delegate_task' }]);
  });

  it('maps response.spoken.delta steps to a text event', () => {
    const { client, events } = makeClient();
    client.handle(
      JSON.stringify({
        type: 'response.spoken.delta',
        steps: [
          { kind: 'text', text: '你' },
          { kind: 'audio', text: 'ignored' },
          { kind: 'text', text: '好' },
        ],
      }),
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: 'spoken', text: '你好', audio: undefined });
    expect(events[0].audio).toBeUndefined();
  });

  it('maps response.spoken.delta delta/text fallbacks and drops empty frames', () => {
    const { client, events } = makeClient();
    client.handle(JSON.stringify({ type: 'response.spoken.delta', delta: 'delta text' }));
    client.handle(JSON.stringify({ type: 'response.spoken.delta', text: 'plain text' }));
    client.handle(JSON.stringify({ type: 'response.spoken.delta', steps: [{ kind: 'audio', text: 'x' }] }));
    client.handle(JSON.stringify({ type: 'response.spoken.delta' }));

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: 'spoken', text: 'delta text' });
    expect(events[1]).toMatchObject({ type: 'spoken', text: 'plain text' });
  });

  it('converts response.spoken.delta audio to PCM16 base64', () => {
    const { client, events } = makeClient();
    const audio = encodeFloat32([0.5, -0.5, 2, -2]);

    client.handle(JSON.stringify({ type: 'response.spoken.delta', audio }));

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: 'spoken',
      text: '',
      audio: encodePcm16([16384, -16384, 32767, -32768]),
    });
  });

  it('emits spoken events with both text and audio and with audio alone', () => {
    const { client, events } = makeClient();
    const audio = encodeFloat32([0.5]);

    client.handle(JSON.stringify({ type: 'response.spoken.delta', text: 'hello', audio }));
    client.handle(JSON.stringify({ type: 'response.spoken.delta', audio }));

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: 'spoken', text: 'hello', audio: encodePcm16([16384]) });
    expect(events[1]).toEqual({ type: 'spoken', text: '', audio: encodePcm16([16384]) });
  });

  it('maps response.think.delta text from steps and fallbacks, dropping empty frames', () => {
    const { client, events } = makeClient();
    client.handle(
      JSON.stringify({
        type: 'response.think.delta',
        steps: [{ kind: 'text', text: '思考' }, { kind: 'other' }],
      }),
    );
    client.handle(JSON.stringify({ type: 'response.think.delta', delta: 'delta think' }));
    client.handle(JSON.stringify({ type: 'response.think.delta', text: 'plain think' }));
    client.handle(JSON.stringify({ type: 'response.think.delta' }));

    expect(events).toEqual([
      { type: 'think', text: '思考' },
      { type: 'think', text: 'delta think' },
      { type: 'think', text: 'plain think' },
    ]);
  });

  it('passes through lightweight events and the unchanged frame', () => {
    const { client, events } = makeClient();
    const frames = [
      { type: 'response.unit.done', unit_index: 1 },
      { type: 'response.non_spoken.end', unit_index: 2 },
      { type: 'response.tool_call.begin', tool_call_id: 'c' },
      { type: 'response.tool_call.delta', tool_call_id: 'c', delta: '{' },
      { type: 'response.unknown.future', value: 1 },
      { value: 2 },
    ];
    for (const frame of frames) client.handle(JSON.stringify(frame));

    expect(events).toEqual([
      { type: 'response.unit.done', frame: frames[0] },
      { type: 'response.non_spoken.end', frame: frames[1] },
      { type: 'response.tool_call.begin', frame: frames[2] },
      { type: 'response.tool_call.delta', frame: frames[3] },
      { type: 'response.unknown.future', frame: frames[4] },
      { type: 'unknown', frame: frames[5] },
    ]);
  });

  it('ignores unparsable input and JSON values that are not objects', () => {
    const { client, events, sessions } = makeClient();
    client.handle('{not json');
    client.handle('null');
    client.handle('42');
    client.handle('"text"');

    expect(events).toHaveLength(0);
    expect(sessions).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* connect                                                             */
/* ------------------------------------------------------------------ */

describe('connect', () => {
  it('sends session.init on open, forwards messages, and reports close', async () => {
    const { FakeWebSocketImpl, instances } = makeFakeWsClass();
    const { client, sessions, events } = makeClient({
      WebSocketImpl: FakeWebSocketImpl,
      url: 'ws://example.test/ws',
      headers: { 'X-Token': 'secret' },
    });

    const connected = client.connect({ fc_duplex: true, system_prompt: 'hi' });
    expect(instances).toHaveLength(1);
    const ws = instances[0];
    expect(ws.url).toBe('ws://example.test/ws');
    expect(ws.protocols).toEqual(['map.realtime']);
    expect(ws.options).toEqual({ headers: { 'X-Token': 'secret' } });

    ws.readyState = 1;
    ws.emit('open');
    await connected;

    expect(ws.sent.map((raw: string) => JSON.parse(raw))).toEqual([
      { type: 'session.init', payload: { fc_duplex: true, system_prompt: 'hi' } },
    ]);
    expect(client.fcDuplex).toBe(true);
    expect(sessions).toEqual([{ type: 'open' }]);

    ws.emit('message', { data: JSON.stringify({ type: 'session.created', session_id: 's-1' }) });
    expect(client.created).toBe(true);
    expect(sessions.at(-1)).toMatchObject({ type: 'created', sessionId: 's-1' });

    ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', text: 'hi' }) });
    expect(events.at(-1)).toEqual({ type: 'spoken', text: 'hi', audio: undefined });

    ws.emit('close', { code: 1000, reason: 'bye' });
    expect(client.created).toBe(false);
    expect(sessions.at(-1)).toEqual({ type: 'closed', code: 1000, reason: 'bye' });
  });

  it('does not send session.init when no init payload is given', async () => {
    const { FakeWebSocketImpl, instances } = makeFakeWsClass();
    const { client, sessions } = makeClient({
      WebSocketImpl: FakeWebSocketImpl,
      url: 'ws://example.test/ws',
    });

    const connected = client.connect(undefined);
    const ws = instances[0];
    ws.readyState = 1;
    ws.emit('open');
    await connected;

    expect(ws.sent).toEqual([]);
    expect(client.fcDuplex).toBe(false);
    expect(sessions).toEqual([{ type: 'open' }]);
  });

  it('rejects when the socket emits an error', async () => {
    const { FakeWebSocketImpl, instances } = makeFakeWsClass();
    const { client } = makeClient({
      WebSocketImpl: FakeWebSocketImpl,
      url: 'ws://error.test/ws',
    });

    const connected = client.connect(undefined);
    instances[0].emit('error', new Error('boom'));

    await expect(connected).rejects.toThrow('MiniCPM-o WebSocket 连接失败：ws://error.test/ws');
  });
});
