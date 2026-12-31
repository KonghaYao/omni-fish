import { describe, expect, it, vi } from 'vitest';
import { createDshBridge } from '../src/lib/dsh-bridge.js';
import { OMNI_SKILL_MENTION } from '../src/lib/omni-skill.js';

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

type Handler = (payload: any) => void;

function makeAgent(overrides: any = {}) {
  const handlers = new Map<string, Set<Handler>>();

  const agent: any = {
    id: 'agent-main',
    ctx: {
      on(event: string, handler: Handler) {
        let set = handlers.get(event);
        if (!set) {
          set = new Set();
          handlers.set(event, set);
        }
        set.add(handler);
        return () => {
          handlers.get(event)?.delete(handler);
        };
      },
    },
    followup: vi.fn(),
    steer: vi.fn(),
    whenIdle: vi.fn(() => new Promise<void>(() => {})),
    ...overrides,
  };

  agent.emit = (event: string, payload: any) => {
    for (const handler of handlers.get(event) ?? []) handler(payload);
  };
  agent.listenerCount = (event: string) => handlers.get(event)?.size ?? 0;

  return agent;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function bridgeFor(agent: any) {
  return createDshBridge({
    agents: {
      get: vi.fn(() => undefined),
      list: vi.fn(() => [agent]),
      currentInitiator: vi.fn(() => undefined),
    },
  });
}

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Emit an assistant-stream frame from the given agent. */
const emitFrame = (agent: any, frame: any) => {
  agent.emit('agent/assistant-stream', { agent, frame });
};

const emitChunk = (agent: any, text?: string) => {
  emitFrame(agent, { type: 'chunk', chunk: { type: 'text-delta', text } });
};

/* ------------------------------------------------------------------ */
/* pickMainAgent                                                       */
/* ------------------------------------------------------------------ */

describe('pickMainAgent', () => {
  it('prefers the exact session id over the list', () => {
    const exact = { id: 'exact' };
    const first = { id: 'first' };
    const get = vi.fn(() => exact);
    const bridge = createDshBridge({
      agents: {
        get,
        list: vi.fn(() => [first]),
        currentInitiator: vi.fn(() => ({ id: 'initiator' })),
      },
    });

    expect(bridge.pickMainAgent('session-1')).toBe(exact);
    expect(get).toHaveBeenCalledWith('session-1');
  });

  it('falls back to the first listed agent when the exact id is missing', () => {
    const first = { id: 'first' };
    const second = { id: 'second' };
    const get = vi.fn(() => undefined);
    const bridge = createDshBridge({
      agents: {
        get,
        list: vi.fn(() => [first, second]),
        currentInitiator: vi.fn(() => ({ id: 'initiator' })),
      },
    });

    expect(bridge.pickMainAgent('session-missing')).toBe(first);
    expect(get).toHaveBeenCalledWith('session-missing');
  });

  it('falls back to the current initiator when the list is empty', () => {
    const initiator = { id: 'initiator' };
    const bridge = createDshBridge({
      agents: {
        get: vi.fn(() => undefined),
        list: vi.fn(() => []),
        currentInitiator: vi.fn(() => initiator),
      },
    });

    expect(bridge.pickMainAgent('session-1')).toBe(initiator);
  });

  it('does not query get for an empty or non-string session id', () => {
    const first = { id: 'first' };
    const get = vi.fn(() => ({ id: 'never-used' }));
    const bridge = createDshBridge({
      agents: {
        get,
        list: vi.fn(() => [first]),
        currentInitiator: vi.fn(() => undefined),
      },
    });

    expect(bridge.pickMainAgent()).toBe(first);
    expect(bridge.pickMainAgent('')).toBe(first);
    expect(bridge.pickMainAgent(42 as any)).toBe(first);
    expect(get).not.toHaveBeenCalled();
  });

  it('returns undefined when no agent source is available', () => {
    expect(createDshBridge({}).pickMainAgent('session-1')).toBeUndefined();
    expect(createDshBridge({ agents: { list: () => [] } }).pickMainAgent()).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* steerNow / message shape                                            */
/* ------------------------------------------------------------------ */

describe('steerNow message shape', () => {
  it('steers with an omni notice source, summary, and visible prefix', () => {
    const agent = makeAgent();
    const bridge = bridgeFor(agent);

    bridge.steerNow(agent, 'summarize the repo', { taskId: 'main-3', mode: 'main' });

    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(agent.followup).not.toHaveBeenCalled();
    const message = agent.steer.mock.calls[0][0];
    expect(message).toEqual({
      id: expect.stringMatching(ID_PATTERN),
      role: 'user',
      content: [{ type: 'text', text: `【omni 委派 · 主任务 main-3】\n${OMNI_SKILL_MENTION}\nsummarize the repo` }],
      source: {
        kind: 'omni',
        form: 'notice',
        summary: '主任务 main-3：summarize the repo',
        mode: 'main',
        taskId: 'main-3',
      },
    });
  });

  it('labels standalone tasks and omits taskId when absent', () => {
    const agent = makeAgent();
    const bridge = bridgeFor(agent);

    bridge.steerNow(agent, 'run alone', { taskId: 'task-9', mode: 'standalone' });
    bridge.steerNow(agent, 'plain task');

    const standalone = agent.steer.mock.calls[0][0];
    expect(standalone.content[0].text).toBe('【omni 委派 · 独立执行 task-9】\nrun alone');
    expect(standalone.source).toMatchObject({
      kind: 'omni',
      form: 'notice',
      summary: '独立执行 task-9：run alone',
      mode: 'standalone',
      taskId: 'task-9',
    });

    const plain = agent.steer.mock.calls[1][0];
    expect(plain.content[0].text).toBe(`【omni 委派 · 主任务】\n${OMNI_SKILL_MENTION}\nplain task`);
    expect(plain.source).toMatchObject({
      kind: 'omni',
      form: 'notice',
      summary: '主任务：plain task',
      mode: 'main',
    });
    expect(plain.source).not.toHaveProperty('taskId');
    expect(plain.id).not.toBe(standalone.id);
    expect(plain.id).toMatch(ID_PATTERN);
  });

  it('normalizes whitespace in the summary but keeps the visible text intact', () => {
    const agent = makeAgent();
    const bridge = bridgeFor(agent);

    bridge.steerNow(agent, 'hello\n\n  world\t!', { taskId: 'main-4' });

    const message = agent.steer.mock.calls[0][0];
    expect(message.content[0].text).toBe(`【omni 委派 · 主任务 main-4】\n${OMNI_SKILL_MENTION}\nhello\n\n  world\t!`);
    expect(message.source.summary).toBe('主任务 main-4：hello world !');
  });

  it('bounds the summary at 120 characters with an ellipsis', () => {
    const agent = makeAgent();
    const bridge = bridgeFor(agent);

    const longText = 'a'.repeat(400);
    bridge.steerNow(agent, longText, { taskId: 'main-1' });
    const longMessage = agent.steer.mock.calls[0][0];
    const full = `主任务 main-1：${longText}`;
    expect(longMessage.source.summary).toBe(`${full.slice(0, 119)}…`);
    expect(longMessage.source.summary).toHaveLength(120);

    // 120 characters exactly -> no truncation, one more -> truncation.
    const exact = 'b'.repeat(116);
    bridge.steerNow(agent, exact);
    expect(agent.steer.mock.calls[1][0].source.summary).toBe(`主任务：${exact}`);
    expect(agent.steer.mock.calls[1][0].source.summary).toHaveLength(120);

    const oneOver = 'c'.repeat(117);
    bridge.steerNow(agent, oneOver);
    expect(agent.steer.mock.calls[2][0].source.summary).toBe(`主任务：${oneOver.slice(0, 115)}…`);
  });

  it('falls back to followup when the agent has no steer()', () => {
    const agent = makeAgent({ steer: undefined });
    const bridge = bridgeFor(agent);

    bridge.steerNow(agent, 'fallback task', { taskId: 'main-7' });

    expect(agent.followup).toHaveBeenCalledTimes(1);
    const message = agent.followup.mock.calls[0][0];
    expect(message.content[0].text).toBe(`【omni 委派 · 主任务 main-7】\n${OMNI_SKILL_MENTION}\nfallback task`);
    expect(message.source).toMatchObject({ kind: 'omni', form: 'notice', taskId: 'main-7' });
  });

  it('rejects a missing agent', () => {
    const bridge = createDshBridge({ agents: { list: () => [] } });

    expect(() => bridge.steerNow(undefined, 'task')).toThrow('没有可用的 DSH agent');
    expect(() => bridge.steerNow(null, 'task')).toThrow('没有可用的 DSH agent');
  });
});

/* ------------------------------------------------------------------ */
/* run / steer                                                         */
/* ------------------------------------------------------------------ */

describe('run', () => {
  it('collects assistant attempts and resolves with the last non-empty one', async () => {
    const idle = deferred<void>();
    const agent = makeAgent({ whenIdle: vi.fn(() => idle.promise) });
    const other = { id: 'other-agent' };
    const progress: any[] = [];
    const bridge = bridgeFor(agent);

    const pending = bridge.run('summarize the repo', {
      taskId: 'main-5',
      onProgress: (value: any) => progress.push(value),
    });

    expect(agent.followup).toHaveBeenCalledTimes(1);
    expect(agent.whenIdle).toHaveBeenCalledTimes(1);
    const message = agent.followup.mock.calls[0][0];
    expect(message.content[0].text).toBe(`【omni 委派 · 主任务 main-5】\n${OMNI_SKILL_MENTION}\nsummarize the repo`);
    expect(message.source).toMatchObject({
      kind: 'omni',
      form: 'notice',
      summary: '主任务 main-5：summarize the repo',
      mode: 'main',
      taskId: 'main-5',
    });

    // Frames from another agent must be ignored entirely.
    agent.emit('agent/assistant-stream', { agent: other, frame: { type: 'start', step: 9, turn: 9 } });
    agent.emit('agent/assistant-stream', {
      agent: other,
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'FOREIGN' } },
    });

    emitFrame(agent, { type: 'start', step: 1, turn: 3 });
    emitChunk(agent, 'draft');
    emitFrame(agent, { type: 'end' });
    emitFrame(agent, { type: 'start', step: 2, turn: 3 });
    emitFrame(agent, { type: 'chunk', text: 'final ' });
    emitFrame(agent, { type: 'chunk', delta: 'answer' });
    emitFrame(agent, { type: 'chunk', content: '!' });
    emitFrame(agent, { type: 'end' });

    idle.resolve();
    await expect(pending).resolves.toEqual({ content: 'final answer!' });
    expect(progress).toEqual([
      { step: 1, turn: 3, text: '' },
      { text: 'draft' },
      { step: 2, turn: 3, text: '' },
      { text: 'final ' },
      { text: 'final answer' },
      { text: 'final answer!' },
    ]);
    expect(agent.listenerCount('agent/assistant-stream')).toBe(0);
  });

  it('returns the placeholder when the turn contains only whitespace', async () => {
    const idle = deferred<void>();
    const agent = makeAgent({ whenIdle: vi.fn(() => idle.promise) });

    const pending = bridgeFor(agent).run('quiet task');
    emitFrame(agent, { type: 'start', step: 1, turn: 1 });
    emitChunk(agent, '   ');
    emitFrame(agent, { type: 'end' });

    idle.resolve();
    await expect(pending).resolves.toEqual({ content: '(DSH agent 未返回文本)' });
  });

  it('rejects when no agent is available', async () => {
    const bridge = createDshBridge({ agents: { list: () => [] } });

    await expect(bridge.run('task')).rejects.toThrow('没有可用的 DSH agent');
    await expect(bridge.steer('task')).rejects.toThrow('没有可用的 DSH agent');
  });

  it('rejects when whenIdle rejects or throws', async () => {
    const rejecting = makeAgent({ whenIdle: vi.fn(() => Promise.reject(new Error('idle failed'))) });
    await expect(bridgeFor(rejecting).run('task')).rejects.toThrow('idle failed');

    const throwing = makeAgent({
      whenIdle: vi.fn(() => {
        throw new Error('idle threw');
      }),
    });
    await expect(bridgeFor(throwing).run('task')).rejects.toThrow('idle threw');
  });

  it('settles with the current text when the signal aborts mid-stream', async () => {
    const idle = deferred<void>();
    const agent = makeAgent({ whenIdle: vi.fn(() => idle.promise) });
    const controller = new AbortController();

    const pending = bridgeFor(agent).run('long task', { signal: controller.signal });
    emitFrame(agent, { type: 'start', step: 1, turn: 1 });
    emitFrame(agent, { type: 'chunk', text: 'partial' });
    controller.abort();

    await expect(pending).resolves.toEqual({ content: 'partial' });
  });

  it('finishes immediately when the signal is already aborted', async () => {
    const idle = deferred<void>();
    const agent = makeAgent({ whenIdle: vi.fn(() => idle.promise) });
    const controller = new AbortController();
    controller.abort();

    const pending = bridgeFor(agent).run('task', { signal: controller.signal });
    await expect(pending).resolves.toEqual({ content: '(DSH agent 未返回文本)' });
  });
});

describe('steer', () => {
  it('steers the main agent and returns its text', async () => {
    const idle = deferred<void>();
    const agent = makeAgent({ whenIdle: vi.fn(() => idle.promise) });

    const pending = bridgeFor(agent).steer('follow up', { taskId: 'main-2' });

    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(agent.followup).not.toHaveBeenCalled();
    const message = agent.steer.mock.calls[0][0];
    expect(message.content[0].text).toBe(`【omni 委派 · 主任务 main-2】\n${OMNI_SKILL_MENTION}\nfollow up`);
    expect(message.source).toMatchObject({ kind: 'omni', form: 'notice', taskId: 'main-2' });

    emitChunk(agent, 'steered result');
    idle.resolve();
    await expect(pending).resolves.toEqual({ content: 'steered result' });
  });

  it('falls back to followup for an agent without steer()', async () => {
    const idle = deferred<void>();
    const agent = makeAgent({ steer: undefined, whenIdle: vi.fn(() => idle.promise) });

    const pending = bridgeFor(agent).steer('fallback task');
    expect(agent.followup).toHaveBeenCalledTimes(1);
    const message = agent.followup.mock.calls[0][0];
    expect(message.content[0].text).toBe(`【omni 委派 · 主任务】\n${OMNI_SKILL_MENTION}\nfallback task`);

    emitChunk(agent, 'ok');
    idle.resolve();
    await expect(pending).resolves.toEqual({ content: 'ok' });
  });
});

/* ------------------------------------------------------------------ */
/* watchMain                                                           */
/* ------------------------------------------------------------------ */

describe('watchMain', () => {
  it('reports the last assistant attempt on turn-stopping and resets state', () => {
    const agent = makeAgent();
    const progress: any[] = [];
    const results: any[] = [];
    const watcher = bridgeFor(agent).watchMain(agent, {
      onProgress: (value: any) => progress.push(value),
      onResult: (text: string, meta: any) => results.push([text, meta]),
    });

    expect(agent.listenerCount('agent/assistant-stream')).toBe(1);
    expect(agent.listenerCount('agent/turn-stopping')).toBe(1);

    // Turn 1: two assistant streams, the last one wins.
    emitFrame(agent, { type: 'start', step: 1, turn: 1 });
    emitChunk(agent, 'hello');
    emitFrame(agent, { type: 'end' });
    emitFrame(agent, { type: 'start', step: 2, turn: 1 });
    emitFrame(agent, { type: 'chunk', delta: 'final' });
    emitFrame(agent, { type: 'end' });
    agent.emit('agent/turn-stopping', { agent, turn: 1 });

    expect(results).toEqual([['final', { turn: 1, agentId: 'agent-main' }]]);
    expect(progress).toEqual([
      { step: 1, turn: 1, text: '' },
      { text: 'hello' },
      { step: 2, turn: 1, text: '' },
      { text: 'final' },
    ]);

    // Turn 2: only the in-progress stream, still reported and state cleared.
    emitFrame(agent, { type: 'start', step: 3, turn: 2 });
    emitChunk(agent, 'next');
    agent.emit('agent/turn-stopping', { agent, turn: 2 });
    expect(results[1]).toEqual(['next', { turn: 2, agentId: 'agent-main' }]);

    // Turn 3: state from turn 2 must not leak into an empty turn.
    agent.emit('agent/turn-stopping', { agent, turn: 3 });
    expect(results).toHaveLength(2);
    expect(watcher).toHaveProperty('dispose');
  });

  it('ignores foreign agents, missing frames, and turns without text', () => {
    const agent = makeAgent();
    const other = { id: 'other' };
    const onProgress = vi.fn();
    const onResult = vi.fn();
    bridgeFor(agent).watchMain(agent, { onProgress, onResult });

    agent.emit('agent/assistant-stream', { agent: other, frame: { type: 'chunk', text: 'ignored' } });
    agent.emit('agent/turn-stopping', { agent: other, turn: 1 });
    agent.emit('agent/assistant-stream', { agent, frame: null });
    agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', text: '' } });
    agent.emit('agent/assistant-stream', { agent, frame: { type: 'end' } });
    agent.emit('agent/turn-stopping', { agent, turn: 1 });

    expect(onProgress).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();
  });

  it('stops handling events after dispose and tolerates repeated dispose', () => {
    const agent = makeAgent();
    const onProgress = vi.fn();
    const onResult = vi.fn();
    const watcher = bridgeFor(agent).watchMain(agent, { onProgress, onResult });

    watcher.dispose();
    expect(agent.listenerCount('agent/assistant-stream')).toBe(0);
    expect(agent.listenerCount('agent/turn-stopping')).toBe(0);

    emitFrame(agent, { type: 'start', step: 1, turn: 1 });
    emitChunk(agent, 'after dispose');
    agent.emit('agent/turn-stopping', { agent, turn: 1 });

    expect(onProgress).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();
    expect(() => watcher.dispose()).not.toThrow();
  });

  it('swallows exceptions thrown by onProgress and onResult', () => {
    const agent = makeAgent();
    const onProgress = vi.fn(() => {
      throw new Error('progress boom');
    });
    const onResult = vi.fn(() => {
      throw new Error('result boom');
    });
    bridgeFor(agent).watchMain(agent, { onProgress, onResult });

    expect(() => emitFrame(agent, { type: 'start', step: 1, turn: 9 })).not.toThrow();
    expect(() => emitFrame(agent, { type: 'chunk', text: 'x' })).not.toThrow();
    expect(() => agent.emit('agent/turn-stopping', { agent, turn: 9 })).not.toThrow();

    expect(onProgress).toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledWith('x', { turn: 9, agentId: 'agent-main' });
  });
});

/* ------------------------------------------------------------------ */
/* watchTurn                                                           */
/* ------------------------------------------------------------------ */

describe('watchTurn', () => {
  it('resolves with the collected text and disposes its listener', async () => {
    const idle = deferred<void>();
    const agent = makeAgent({ whenIdle: vi.fn(() => idle.promise) });
    const bridge = bridgeFor(agent);

    const watcher = bridge.watchTurn(agent, { onProgress: () => {} });
    expect(agent.listenerCount('agent/assistant-stream')).toBe(1);

    emitFrame(agent, { type: 'start', step: 1, turn: 1 });
    emitChunk(agent, 'abc');
    watcher.watchIdle();
    idle.resolve();

    await expect(watcher.done).resolves.toBe('abc');
    expect(agent.listenerCount('agent/assistant-stream')).toBe(0);
  });

  it('can be cancelled before it is used', () => {
    const agent = makeAgent();
    const bridge = bridgeFor(agent);

    const watcher = bridge.watchTurn(agent);
    expect(agent.listenerCount('agent/assistant-stream')).toBe(1);

    watcher.cancel();
    expect(agent.listenerCount('agent/assistant-stream')).toBe(0);
    expect(() => watcher.cancel()).not.toThrow();
  });
});
