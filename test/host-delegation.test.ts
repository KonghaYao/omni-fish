import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { OMNI_SKILL_MENTION } from '../src/lib/omni-skill.js';

/**
 * host 端 delegate_task 事件流回归测试。
 *
 * 用真实 apply() 装配插件，只替换 MiniCPM-o 客户端（不连网）和 node:fs（不碰仓库里的
 * .omni-* 数据文件）。测试通过 mock 客户端保存的 onEvent 回调注入 tool_call 事件，
 * 再观察主 agent 的 steer/followup、tool_result 回填与 /status transcript。
 */

const fsMock = vi.hoisted(() => ({
  readFileSync: vi.fn(() => {
    throw Object.assign(new Error('ENOENT: mocked test fs'), { code: 'ENOENT' });
  }),
  statSync: vi.fn(() => {
    throw Object.assign(new Error('ENOENT: mocked test fs'), { code: 'ENOENT' });
  }),
  readFile: vi.fn(async () => {
    throw Object.assign(new Error('ENOENT: mocked test fs'), { code: 'ENOENT' });
  }),
  writeFile: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
}));

vi.mock('node:fs', () => ({
  readFileSync: fsMock.readFileSync,
  statSync: fsMock.statSync,
}));

vi.mock('node:fs/promises', () => ({
  readFile: fsMock.readFile,
  writeFile: fsMock.writeFile,
  rename: fsMock.rename,
}));

const clientRegistry = vi.hoisted(() => ({ instances: [] as any[] }));
const missingFile = () => {
  throw Object.assign(new Error('ENOENT: mocked test fs'), { code: 'ENOENT' });
};

vi.mock('../src/lib/minicpm-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/minicpm-client.js')>();

  /** 只实现 apply() 用到的最小客户端表面；记录所有 host 侧调用。 */
  class FakeMiniCpmClient {
    options: any;
    onEvent: (ev: any) => any;
    onSession: (ev: any) => any;
    fcDuplex = false;
    init: any = null;
    ws: any = null;
    closed = false;
    toolResults: Array<{ toolCallId: string; content: string }> = [];
    standalones: string[] = [];

    constructor(options: any = {}) {
      this.options = options;
      this.onEvent = options.onEvent ?? (() => {});
      this.onSession = options.onSession ?? (() => {});
      clientRegistry.instances.push(this);
    }

    async connect(init: any) {
      this.init = init;
      // 与真实客户端在 session.init 时一致：fc_duplex 决定 standalone 等能力。
      this.fcDuplex = init?.fc_duplex === true;
    }

    close() {
      this.closed = true;
    }

    sendToolResult(toolCallId: string, content: string) {
      this.toolResults.push({ toolCallId, content });
    }

    sendStandalone(text: string) {
      this.standalones.push(text);
    }

    send() {}

    appendAudio() {}
  }

  return { ...actual, MiniCpmClient: FakeMiniCpmClient };
});

import { apply } from '../src/index.js';

type RouteRecord = {
  kind?: string;
  path: string;
  handler?: (req: any, res: any) => any;
  resource?: () => Promise<Response>;
};

type MockAgent = {
  id: string;
  ctx: { on: (event: string, handler: (payload: any) => void) => () => void };
  steer: ReturnType<typeof vi.fn>;
  followup: ReturnType<typeof vi.fn>;
  whenIdle: ReturnType<typeof vi.fn>;
  listenerCount: (event: string) => number;
};

const createAgent = (id: string): MockAgent => {
  const handlers = new Map<string, Set<(payload: any) => void>>();
  return {
    id,
    ctx: {
      on(event: string, handler: (payload: any) => void) {
        let set = handlers.get(event);
        if (set === undefined) {
          set = new Set();
          handlers.set(event, set);
        }
        set.add(handler);
        return () => {
          handlers.get(event)?.delete(handler);
        };
      },
    },
    steer: vi.fn(),
    followup: vi.fn(),
    // watchMain / watchTurn 才用，apply 的 delegate 主路径不会 await 它。
    whenIdle: vi.fn(() => new Promise<void>(() => {})),
    listenerCount: (event: string) => handlers.get(event)?.size ?? 0,
  };
};

const createResponse = () => {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: '',
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    end(chunk: string) {
      this.body = chunk;
    },
  };
  return res;
};

type Harness = ReturnType<typeof createHarness>;

const createHarness = () => {
  const routes: RouteRecord[] = [];
  const effects: Array<{ label?: unknown; dispose?: unknown }> = [];
  const listeners: Array<{ event: string; handler?: unknown }> = [];

  // 默认没有主 agent；每个用例按需覆盖这些 mock 实现。
  const agents = {
    get: vi.fn<(id: string) => unknown>(() => undefined),
    list: vi.fn((): unknown[] => []),
    currentInitiator: vi.fn((): unknown => undefined),
  };

  const ctx: any = {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:1',
      register: vi.fn((route: RouteRecord) => {
        routes.push(route);
        return () => {};
      }),
      registerUpgrade: vi.fn(() => () => {}),
    },
    webApp: { getAdvertisedUrl: () => 'http://127.0.0.1:1/' },
    connection: {
      requestRejection: vi.fn(() => undefined),
      authenticatedUrl: vi.fn((url: string) => url),
    },
    credentials: {
      resolve: vi.fn(async () => ({ value: 'test-key' })),
      set: vi.fn(async () => {}),
    },
    agents,
    tools: { register: vi.fn(() => () => {}) },
    get: vi.fn(() => undefined),
    effect: vi.fn((fn: () => unknown, label?: string) => {
      const dispose = fn();
      effects.push({ label, dispose });
      return dispose;
    }),
    on: vi.fn((event: string, handler: () => unknown) => {
      listeners.push({ event, handler });
      return vi.fn();
    }),
  };

  let disposed = false;
  const disposeAll = () => {
    if (disposed) return;
    disposed = true;
    // 模拟 Cordis scope dispose：执行 cleanup effect + dispose 事件。
    for (const { dispose } of effects) {
      if (typeof dispose === 'function') dispose();
    }
    for (const { handler } of listeners) {
      if (typeof handler === 'function') handler();
    }
  };

  return { ctx, agents, routes, effects, listeners, disposeAll };
};

let harness: Harness;

beforeEach(() => {
  fsMock.readFileSync.mockReset();
  fsMock.readFileSync.mockImplementation(missingFile);
  fsMock.statSync.mockClear();
  fsMock.readFile.mockClear();
  fsMock.writeFile.mockClear();
  fsMock.rename.mockClear();
  clientRegistry.instances.length = 0;
  harness = createHarness();
  // 真实 apply() 只读取本地状态文件（已 mock），endpoint 只为通过 start 的 URL 校验。
  apply(harness.ctx, { endpoint: 'wss://example.invalid/realtime' });
});

afterEach(() => {
  // 无论断言是否失败都销毁：停掉 history/fallback/timer 并摘除 agent watcher。
  harness.disposeAll();
  clientRegistry.instances.length = 0;
});

/** 调用 /start 路由建立起会话（activeSessionId / client），全程无网络。 */
const startSession = async (body: Record<string, unknown> = {}) => {
  const route = harness.routes.find((item) => item.path === '/api/omni-fish/v4/start');
  expect(route?.handler).toBeDefined();
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  const res = createResponse();
  await route!.handler!(req, res);
  expect(res.statusCode).toBe(200);
  expect(JSON.parse(res.body)).toEqual({ ok: true });
  const instances = clientRegistry.instances;
  expect(instances.length).toBeGreaterThan(0);
  return instances[instances.length - 1];
};

const statusOf = async () => {
  const route = harness.routes.find((item) => item.path === '/api/omni-fish/v4/status');
  expect(route?.resource).toBeDefined();
  return (await (await route!.resource!()).json()) as {
    connected: boolean;
    transcript: Array<Record<string, any>>;
    tasks: Array<Record<string, any>>;
  };
};

const delegateEvent = (toolCallId: string, message: string) => ({
  type: 'tool_call',
  name: 'delegate_task',
  arguments: JSON.stringify({ message }),
  toolCallId,
});

const emitDelegate = async (client: any, toolCallId: string, message: string) => {
  return client.onEvent(delegateEvent(toolCallId, message));
};

/** 重新装配插件并注入一份历史（用于模拟已有的用户 ASR transcript）。 */
const restartWithHistory = (history: any, memory?: any) => {
  harness.disposeAll();
  (fsMock.readFileSync as any).mockImplementation((path: any) => {
    if (String(path).endsWith('.omni-history.json')) return JSON.stringify(history);
    if (memory !== undefined && String(path).endsWith('.omni-memory.json')) return JSON.stringify(memory);
    return missingFile();
  });
  harness = createHarness();
  apply(harness.ctx, { endpoint: 'wss://example.invalid/realtime' });
};

describe('host delegate_task 事件流', () => {
  it('新会话只注入 system prompt、compact 和衔接提示，不再注入最近原始对话', async () => {
    restartWithHistory(
      {
        version: 1,
        savedAt: 1,
        transcript: [{ role: 'user', text: '这段旧原话不应该注入', ts: 100 }],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      { compact: '这是长期 compact', compactedThrough: 100, updatedAt: 101 },
    );
    const client = await startSession();
    const segments = (client.init?.system?.segments ?? []).map((segment: any) => String(segment.text ?? ''));
    const joined = segments.join('\n');
    expect(joined).toContain('这是长期 compact');
    expect(joined).toContain('【衔接提示】');
    expect(joined).not.toContain('这段旧原话不应该注入');
    expect(joined).not.toContain('以下是本对话此前的记录');
  });

  it('没有会话时，两条完全相同的 delegate_task 只投递一次，重复调用立即 ack', async () => {
    const agent = createAgent('fallback-agent');
    harness.agents.list.mockReturnValue([agent]);
    const client = await startSession();

    await emitDelegate(client, 'call-1', '查一下今天的天气');
    await emitDelegate(client, 'call-2', '查一下今天的天气');

    // 首个调用才真的 steer；第二个重复调用不制造垃圾 steer，直接结束这次 tool call。
    expect(agent.steer).toHaveBeenCalledTimes(1);
    const first = agent.steer.mock.calls[0][0];
    expect(first.content[0].text).toBe(`【omni 委派 · 主任务 main-1】\n${OMNI_SKILL_MENTION}\n查一下今天的天气`);
    expect(first.source).toMatchObject({
      kind: 'omni',
      form: 'notice',
      mode: 'main',
      taskId: 'main-1',
      summary: '主任务 main-1：查一下今天的天气',
    });
    expect(agent.followup).not.toHaveBeenCalled();
    expect(client.toolResults).toHaveLength(1);
    expect(client.toolResults[0].toolCallId).toBe('call-2');
    expect(client.toolResults[0].content).toContain('已在后台处理中');

    const status = await statusOf();
    // 重复消息不算追加，也不再新增 tool/task transcript。
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({
      id: 'main-1',
      kind: 'main',
      task: '查一下今天的天气',
      status: 'running',
      amendments: 0,
      pendingToolCalls: 1,
    });
    expect(status.transcript.filter((row) => row.role === 'tool')).toHaveLength(1);
    expect(status.transcript.filter((row) => row.role === 'task')).toHaveLength(1);
  });

  it('有活动会话时，两条相同 delegate_task 仍按 sessionId 路由，但重复调用不再 steer', async () => {
    const exact = createAgent('session-agent');
    const decoy = createAgent('decoy-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    harness.agents.list.mockReturnValue([decoy]);

    const client = await startSession({ sessionId: 'session-agent' });
    await emitDelegate(client, 'call-1', '查一下今天的天气');
    await emitDelegate(client, 'call-2', '查一下今天的天气');

    expect(harness.agents.get).toHaveBeenCalledWith('session-agent');
    expect(harness.agents.list).not.toHaveBeenCalled();
    expect(exact.steer).toHaveBeenCalledTimes(1);
    expect(decoy.steer).not.toHaveBeenCalled();
    expect(exact.followup).not.toHaveBeenCalled();
    expect(client.toolResults).toEqual([
      expect.objectContaining({ toolCallId: 'call-2', content: expect.stringContaining('已在后台处理中') }),
    ]);

    // 重复投递复用同一个主 agent watcher，不会叠加 turn-stopping 监听。
    expect(exact.listenerCount('agent/turn-stopping')).toBe(1);
    expect(exact.listenerCount('agent/assistant-stream')).toBe(1);
    harness.disposeAll();
    expect(exact.listenerCount('agent/turn-stopping')).toBe(0);
    expect(client.closed).toBe(true);
  });

  it('单次 delegate_task：omni 来源元数据、精确路由与 tool transcript 都正确', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    harness.agents.list.mockReturnValue([]);

    const client = await startSession({ sessionId: 'session-agent' });
    await emitDelegate(client, 'call-1', '检查一下仓库状态');

    expect(harness.agents.get).toHaveBeenCalledWith('session-agent');
    expect(harness.agents.list).not.toHaveBeenCalled();
    expect(exact.steer).toHaveBeenCalledTimes(1);
    const message = exact.steer.mock.calls[0][0];
    expect(message).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: `【omni 委派 · 主任务 main-1】\n${OMNI_SKILL_MENTION}\n检查一下仓库状态` }],
      source: {
        kind: 'omni',
        form: 'notice',
        summary: '主任务 main-1：检查一下仓库状态',
        mode: 'main',
        taskId: 'main-1',
      },
    });
    expect(message.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    const status = await statusOf();
    expect(status.transcript).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          toolName: 'delegate_task',
          text: 'delegate_task：检查一下仓库状态',
        }),
        expect.objectContaining({
          role: 'task',
          taskId: 'main-1',
          kind: 'main',
          text: '检查一下仓库状态',
        }),
      ]),
    );
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({ id: 'main-1', kind: 'main', status: 'running' });
  });

  it('没有主 agent 时：记录 tool transcript、回填失败 tool_result，进程不崩溃', async () => {
    // 默认 agents.get/list/currentInitiator 都取不到 agent。
    const client = await startSession();
    await emitDelegate(client, 'call-missing', '没有主窗口的任务');

    // 失败被 handleDelegateTask 捕获并作为 tool_result 回给 omni，而不是向外抛错。
    expect(client.toolResults).toEqual([
      {
        toolCallId: 'call-missing',
        content: '任务失败：没有可用的主 agent（主窗口会话未开启）',
      },
    ]);

    const status = await statusOf();
    expect(status.transcript).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          toolName: 'delegate_task',
          text: 'delegate_task：没有主窗口的任务',
        }),
        expect.objectContaining({
          role: 'error',
          text: '没有可用的主 agent（主窗口会话未开启）',
        }),
      ]),
    );
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({
      id: 'main-1',
      kind: 'main',
      task: '没有主窗口的任务',
      status: 'error',
      error: '没有可用的主 agent（主窗口会话未开启）',
    });
  });
  it('主任务新建/追加：带上最近用户原话，追加时不重复注入，原始 task/amendments 不被改写', async () => {
    restartWithHistory({
      version: 1,
      savedAt: 1,
      transcript: [
        { role: 'user', text: '明天七点开会', ts: 100 },
        { role: 'assistant', text: '好的', ts: 150 },
        { role: 'user', text: '记得带电脑', ts: 200 },
      ],
      tasks: [],
      taskSeq: 0,
      mainTaskId: null,
    });
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '帮我安排一下');
    const first = exact.steer.mock.calls[0][0].content[0].text;
    expect(first).toContain('帮我安排一下');
    expect(first).toContain('【用户原话（ASR，仅供核对）】');
    expect(first).toContain('- 明天七点开会');
    expect(first).toContain('- 记得带电脑');
    expect(first).toContain('以用户原话为准');

    await emitDelegate(client, 'call-2', '再加一个条件');
    const second = exact.steer.mock.calls[1][0].content[0].text;
    expect(second).toContain('再加一个条件');
    expect(second).not.toContain('【用户原话（ASR，仅供核对）】');
    expect(second).not.toContain('明天七点开会');

    const status = await statusOf();
    expect(status.tasks[0]).toMatchObject({
      id: 'main-1',
      kind: 'main',
      task: '帮我安排一下',
      amendments: 1,
    });
  });

  it('独立执行：subagent 收到用户原话上下文，任务原文保持原样', async () => {
    restartWithHistory({
      version: 1,
      savedAt: 1,
      transcript: [{ role: 'user', text: '会议定在周五下午', ts: 100 }],
      tasks: [],
      taskSeq: 0,
      mainTaskId: null,
    });
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    let promptText = '';
    const subagents = {
      getProvider: (name: string) => (name === 'spawn' ? {} : undefined),
      startActivation: vi.fn(async (options: any) => {
        promptText = options.prompt?.[0]?.text ?? '';
        return {
          childId: 'child-1',
          name: 'child',
          result: Promise.resolve({ output: [{ type: 'text', text: '完成' }] }),
          dispose: vi.fn(),
        };
      }),
    };
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '独立执行：安排会议');
    expect(promptText).toContain('【omni 委派 · 独立执行 task-1】');
    expect(promptText).toContain('独立执行：安排会议');
    expect(promptText).toContain('【用户原话（ASR，仅供核对）】');
    expect(promptText).toContain('- 会议定在周五下午');

    const status = await statusOf();
    expect(status.tasks[0]).toMatchObject({
      id: 'task-1',
      kind: 'standalone',
      task: '独立执行：安排会议',
      status: 'done',
    });
  });
  it('任务正文已经包含用户原话时，不重复附带 ASR 上下文', async () => {
    restartWithHistory({
      version: 1,
      savedAt: 1,
      transcript: [{ role: 'user', text: '明天七点开会', ts: 100 }],
      tasks: [],
      taskSeq: 0,
      mainTaskId: null,
    });
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '提醒我明天七点开会');
    const delivery = exact.steer.mock.calls[0][0].content[0].text;
    expect(delivery).toContain('提醒我明天七点开会');
    expect(delivery).not.toContain('【用户原话（ASR，仅供核对）】');
  });
});

describe('语音触发词配置', () => {
  it('语音触发词配置保留但默认隐藏：软性提示词不会注入 session init', async () => {
    const triggerRoute = harness.routes.find((item) => item.path === '/api/omni-fish/v4/trigger');
    expect(triggerRoute?.handler).toBeDefined();
    const req = Readable.from([Buffer.from(JSON.stringify({ enabled: true, word: '小助手' }))]);
    const res = createResponse();
    await triggerRoute!.handler!(req, res);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, triggerEnabled: true, triggerWord: '小助手' });

    const client = await startSession();
    const promptText = (client.init?.system?.segments ?? []).map((segment: any) => segment.text).join('\n');
    expect(promptText).not.toContain('语音触发词模式');
  });
});
