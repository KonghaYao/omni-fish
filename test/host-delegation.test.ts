import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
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
  existsSync: vi.fn(() => false),
  readFile: vi.fn(async () => {
    throw Object.assign(new Error('ENOENT: mocked test fs'), { code: 'ENOENT' });
  }),
  writeFile: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
}));

vi.mock('node:fs', () => ({
  readFileSync: fsMock.readFileSync,
  statSync: fsMock.statSync,
  existsSync: fsMock.existsSync,
}));

vi.mock('node:fs/promises', () => ({
  readFile: fsMock.readFile,
  writeFile: fsMock.writeFile,
  rename: fsMock.rename,
}));

const clientRegistry = vi.hoisted(() => ({ instances: [] as any[] }));
const wsUpgradeRegistry = vi.hoisted(() => ({ socket: null as any }));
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
    audioAppends: Array<{ audio: string; opts: any }> = [];
    failToolResults = false;
    failStandalone = false;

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
      if (this.failToolResults) return false;
      this.toolResults.push({ toolCallId, content });
      return true;
    }

    sendStandalone(text: string) {
      if (this.failStandalone) return false;
      this.standalones.push(text);
      return true;
    }

    send() {}

    appendAudio(audio: string, opts: any = {}) {
      this.audioAppends.push({ audio, opts });
    }
  }

  /** 音频 WebSocket 升级只接到测试提供的假 socket，不创建真实服务器。 */
  const loadWsModule = async () => ({
    WebSocketServer: class {
      handleUpgrade(_req: any, _socket: any, _head: any, callback: (socket: any) => void) {
        callback(wsUpgradeRegistry.socket);
      }
      close() {}
    },
  });

  return { ...actual, MiniCpmClient: FakeMiniCpmClient, loadWsModule };
});

import { apply } from '../src/index.js';

type RouteRecord = {
  kind?: string;
  path: string;
  handler?: (req: any, res: any) => any;
  resource?: () => Promise<Response>;
};

type UpgradeRecord = {
  path: string;
  handler: (req: any, socket: any, head: any) => void;
};

type MockAgent = {
  id: string;
  status: 'idle' | 'running';
  ctx: { on: (event: string, handler: (payload: any) => void) => () => void };
  steer: ReturnType<typeof vi.fn>;
  followup: ReturnType<typeof vi.fn>;
  whenIdle: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  inbox: {
    nextStep: any[];
    nextTurn: any[];
    remove: ReturnType<typeof vi.fn>;
  };
  listenerCount: (event: string) => number;
  emit: (event: string, payload?: any) => void;
};

const createAgent = (id: string): MockAgent => {
  const handlers = new Map<string, Set<(payload: any) => void>>();
  const inbox = {
    nextStep: [] as any[],
    nextTurn: [] as any[],
    remove: vi.fn((messageId: string) => {
      for (const list of [inbox.nextStep, inbox.nextTurn]) {
        const index = list.findIndex((message) => message?.id === messageId);
        if (index >= 0) {
          list.splice(index, 1);
          return true;
        }
      }
      return false;
    }),
  };
  return {
    id,
    status: 'running',
    cancel: vi.fn(),
    inbox,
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
    emit: (event: string, payload?: any) => {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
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
  const upgrades: UpgradeRecord[] = [];
  const tools: Array<{ name: string; execute: (args: Record<string, unknown>) => any }> = [];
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
      registerUpgrade: vi.fn((route: UpgradeRecord) => {
        upgrades.push(route);
        return () => {};
      }),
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
    tools: {
      register: vi.fn((tool: { name: string; execute: (args: Record<string, unknown>) => any }) => {
        tools.push(tool);
        return () => {};
      }),
    },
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

  return { ctx, agents, routes, upgrades, tools, effects, listeners, disposeAll };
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
  wsUpgradeRegistry.socket = null;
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

const logsOf = async (kind = 'task') => {
  const route = harness.routes.find((item) => item.path === '/api/omni-fish/v4/logs');
  expect(route?.handler).toBeDefined();
  const req = {
    method: 'GET',
    url: `/api/omni-fish/v4/logs?kind=${encodeURIComponent(kind)}`,
  };
  const res = createResponse();
  await route!.handler!(req as any, res);
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body) as { logs: Array<{ kind: string; title: string; detail: string }> };
};

class FakeAudioSocket extends EventEmitter {
  readyState = 1;
  sent: any[] = [];

  send(data: any) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

/** 通过插件注册的 upgrade 路由打开假音频 WebSocket（loadWsModule 已替换为假服务器）。 */
const openAudioSocket = async () => {
  const route = harness.upgrades.find((item) => item.path === '/api/omni-fish/v4/audio');
  expect(route?.handler).toBeDefined();
  const socket = new FakeAudioSocket();
  wsUpgradeRegistry.socket = socket;
  route!.handler({}, {}, Buffer.alloc(0));
  await vi.waitFor(() => {
    expect(socket.listenerCount('message')).toBe(1);
  });
  return socket;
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

const callOmniReply = async (args: Record<string, unknown>) => {
  const tool = harness.tools.find((candidate) => candidate.name === 'omni_reply');
  expect(tool).toBeDefined();
  return await tool!.execute(args);
};

/** 触发一次主 agent 的 assistant 文本与 turn-stopping（watchMain 依赖这两个事件）。 */
const finishTurn = (agent: MockAgent, text: string) => {
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', text } });
  agent.emit('agent/assistant-stream', { agent, frame: { type: 'end' } });
  agent.emit('agent/turn-stopping', { agent, turn: 1 });
};

/** 重新装配插件并注入一份历史（用于模拟已有的用户 ASR transcript）。 */
const restartWithHistory = (history: any, memory?: any, config: Record<string, unknown> = {}) => {
  harness.disposeAll();
  (fsMock.readFileSync as any).mockImplementation((path: any) => {
    if (String(path).endsWith('.omni-history.json')) return JSON.stringify(history);
    if (memory !== undefined && String(path).endsWith('.omni-memory.json')) return JSON.stringify(memory);
    return missingFile();
  });
  harness = createHarness();
  apply(harness.ctx, { endpoint: 'wss://example.invalid/realtime', ...config });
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

  it('重复调用没有当前会话有效 pending 时重新 steer，不返回假成功 ack，也不会给同一调用重复结果', async () => {
    const agent = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? agent : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '查一下今天的天气');
    // 新会话让 call-1 失效，但任务仍 running。
    client.onSession({ type: 'created', frame: {} });
    await emitDelegate(client, 'call-2', '查一下今天的天气');

    // 没有有效 pending 时真正重新 steer，而不是只登记 pending 后挂起或假成功。
    expect(agent.steer).toHaveBeenCalledTimes(2);
    expect(client.toolResults).toHaveLength(0);
    const rearmed = await statusOf();
    expect(rearmed.tasks[0]).toMatchObject({ status: 'running', pendingToolCalls: 1, awaitingReply: true });

    // 现在才有了当前会话的有效 pending：下一条重复调用才能收到一次「处理中」ack。
    await emitDelegate(client, 'call-3', '查一下今天的天气');
    expect(agent.steer).toHaveBeenCalledTimes(2);
    expect(client.toolResults).toEqual([
      expect.objectContaining({ toolCallId: 'call-3', content: expect.stringContaining('已在后台处理中') }),
    ]);

    // 最终结果只回给真正挂起等待的 call-2；call-3 已经 ack，不能再次收到结果。
    const reply = await callOmniReply({ text: '今天晴' });
    expect(reply).toMatchObject({ ok: true, delivered: true, via: 'tool_result', tool_calls: 1 });
    expect(client.toolResults).toEqual([
      expect.objectContaining({ toolCallId: 'call-3', content: expect.stringContaining('已在后台处理中') }),
      expect.objectContaining({ toolCallId: 'call-2', content: expect.stringContaining('今天晴') }),
    ]);
    const finalStatus = await statusOf();
    expect(finalStatus.tasks[0]).toMatchObject({ status: 'done', pendingToolCalls: 0, awaitingReply: false });
  });

  it('session.created 清掉旧 tool_call_id 后，turn-stopping 仍会提醒并通过兜底把结果送到 omni', async () => {
    vi.useFakeTimers();
    try {
      const agent = createAgent('session-agent');
      harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? agent : undefined));
      const client = await startSession({ sessionId: 'session-agent', tools: true });

      await emitDelegate(client, 'call-1', '检查日志');
      client.onSession({ type: 'created', frame: {} });
      const cleared = await statusOf();
      expect(cleared.tasks[0]).toMatchObject({ status: 'running', pendingToolCalls: 0, awaitingReply: true });

      finishTurn(agent, '日志已检查完');
      expect(agent.steer).toHaveBeenCalledTimes(2);
      expect(agent.steer.mock.calls[1][0].content[0].text).toContain('omni 正在等待回复');

      finishTurn(agent, '日志已检查完');
      expect(agent.steer).toHaveBeenCalledTimes(3);
      finishTurn(agent, '日志已检查完');
      await vi.advanceTimersByTimeAsync(8000);

      expect(client.standalones).toHaveLength(1);
      expect(client.standalones[0]).toContain('日志已检查完');
      const finalStatus = await statusOf();
      expect(finalStatus.tasks[0]).toMatchObject({ status: 'done', pendingToolCalls: 0, awaitingReply: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('主任务失败时，同一任务所有仍有效的 pending 调用都收到失败结果', async () => {
    const agent = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? agent : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '任务一');
    await emitDelegate(client, 'call-2', '任务二');
    agent.steer.mockImplementationOnce(() => {
      throw new Error('steer 失败');
    });
    await emitDelegate(client, 'call-3', '任务三');

    expect(client.toolResults).toHaveLength(3);
    expect(client.toolResults.map((result) => result.toolCallId).sort()).toEqual(['call-1', 'call-2', 'call-3']);
    for (const result of client.toolResults) {
      expect(result.content).toContain('任务失败：steer 失败');
    }
    const status = await statusOf();
    expect(status.tasks[0]).toMatchObject({ status: 'error', pendingToolCalls: 0, awaitingReply: false });
    expect(status.tasks[0].error).toContain('steer 失败');
  });

  it('结果发送未被确认时不标 done/不清 pending，退回 outbox 后再补发，delivered 语义为 false', async () => {
    const agent = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? agent : undefined));
    const client = await startSession({ sessionId: 'session-agent', tools: true });
    client.onSession({ type: 'created', frame: {} });

    await emitDelegate(client, 'call-1', '检查日志');
    client.failToolResults = true;
    const reply = await callOmniReply({ text: '日志正常' });

    expect(reply).toMatchObject({ ok: true, queued: true, delivered: false });
    expect(client.toolResults).toHaveLength(0);
    const pending = await statusOf();
    expect(pending.tasks[0]).toMatchObject({ status: 'running', pendingToolCalls: 1, awaitingReply: true });
    expect(pending.tasks[0].result).toBe('');
    expect(pending.transcript.some((row) => row.role === 'agent' && row.text === '日志正常')).toBe(false);

    // outbox 的 300ms 重试在同一个 tools 会话里用 standalone 补发，确认后才收尾。
    await vi.waitFor(() => expect(client.standalones).toHaveLength(1), { timeout: 2000 });
    expect(client.standalones[0]).toContain('日志正常');
    const delivered = await statusOf();
    expect(delivered.tasks[0]).toMatchObject({ status: 'done', pendingToolCalls: 0, awaitingReply: false });
    expect(delivered.transcript.some((row) => row.role === 'agent' && row.text === '日志正常')).toBe(true);
  });
});

describe('host 取消已派发任务', () => {
  it('取消运行中的主任务（最近任务）：不追加、不 steer，标记 canceled 并回执挂起调用', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '检查一下屏幕');
    const dispatched = exact.steer.mock.calls[0][0];
    // 模拟这条委派消息仍在 inbox 等待被主 agent 消费。
    exact.inbox.nextStep.push(dispatched);
    await emitDelegate(client, 'call-cancel', '取消刚才的任务');
    await vi.waitFor(() => expect(client.toolResults).toHaveLength(2));

    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({
      id: 'main-1',
      kind: 'main',
      status: 'canceled',
      amendments: 0,
      pendingToolCalls: 0,
      cancelRequest: '取消刚才的任务',
    });
    expect(exact.steer).toHaveBeenCalledTimes(1);
    expect(exact.steer.mock.calls[0][0].content[0].text).toContain('检查一下屏幕');
    expect(exact.steer.mock.calls[0][0].content[0].text).not.toContain('取消');
    expect(exact.cancel).toHaveBeenCalledTimes(1);
    expect(exact.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true });
    expect(exact.inbox.nextStep).toEqual([]);
    expect(exact.inbox.remove).toHaveBeenCalledWith(dispatched.id);
    expect(client.toolResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolCallId: 'call-1', content: expect.stringContaining('已取消') }),
        expect.objectContaining({ toolCallId: 'call-cancel', content: expect.stringContaining('已取消任务 main-1') }),
      ]),
    );
    expect(status.transcript.filter((row) => row.role === 'task')).toHaveLength(1);
    expect(status.transcript.filter((row) => row.role === 'tool')).toHaveLength(2);
  });

  it('按 id 取消且重复取消幂等：取消 API 只调用一次', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '整理会议纪要');
    await emitDelegate(client, 'call-cancel-1', '取消 main-1');
    await vi.waitFor(() => expect(client.toolResults).toHaveLength(2));
    await emitDelegate(client, 'call-cancel-2', '取消 main-1');
    await vi.waitFor(() => expect(client.toolResults).toHaveLength(3));

    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({ id: 'main-1', status: 'canceled', amendments: 0 });
    expect(exact.cancel).toHaveBeenCalledTimes(1);
    expect(exact.steer).toHaveBeenCalledTimes(1);
    expect(client.toolResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolCallId: 'call-cancel-1', content: expect.stringContaining('已取消任务 main-1') }),
        expect.objectContaining({ toolCallId: 'call-cancel-2', content: expect.stringContaining('已经取消') }),
      ]),
    );
  });

  it('取消运行中的独立任务（按描述）：abort/dispose，挂起调用收到取消结果，迟到结果不覆盖', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    let releaseResult: (value: any) => void = () => {};
    let signal: AbortSignal | undefined;
    const dispose = vi.fn(async () => {});
    const subagents = {
      getProvider: (name: string) => (name === 'spawn' ? {} : undefined),
      startActivation: vi.fn(async (options: any) => {
        signal = options.signal;
        return {
          childId: 'child-1',
          name: 'child',
          result: new Promise((resolve) => {
            releaseResult = resolve;
          }),
          dispose,
        };
      }),
    };
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '独立执行：安排会议');
    await vi.waitFor(() => expect(subagents.startActivation).toHaveBeenCalledTimes(1));
    await emitDelegate(client, 'call-cancel', '取消正在安排会议的任务');
    await vi.waitFor(() => expect(client.toolResults).toHaveLength(2));

    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({ id: 'task-1', kind: 'standalone', status: 'canceled' });
    expect(status.tasks[0].amendments).toBe(0);
    expect(signal?.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(subagents.startActivation).toHaveBeenCalledTimes(1);
    expect(client.toolResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolCallId: 'call-1', content: expect.stringContaining('已取消') }),
        expect.objectContaining({ toolCallId: 'call-cancel', content: expect.stringContaining('已取消任务 task-1') }),
      ]),
    );

    // 子 agent 迟到的结果不能把 canceled 覆盖回 done，也不能追加一条结果回执。
    releaseResult({ output: [{ type: 'text', text: '迟到结果' }], stopReason: 'completed' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = await statusOf();
    expect(after.tasks[0].status).toBe('canceled');
    expect(client.toolResults).toHaveLength(2);
  });

  it('多个运行任务时取消「当前任务」要求澄清，不误取消也不创建新任务', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const result = new Promise(() => {});
    const dispose = vi.fn(async () => {});
    let seq = 0;
    const subagents = {
      getProvider: (name: string) => (name === 'spawn' ? {} : undefined),
      startActivation: vi.fn(async () => {
        seq += 1;
        return { childId: `child-${seq}`, name: `child-${seq}`, result, dispose };
      }),
    };
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '独立执行：安排会议');
    await emitDelegate(client, 'call-2', '独立执行：整理纪要');
    await vi.waitFor(async () => {
      expect((await statusOf()).tasks).toHaveLength(2);
    });
    await emitDelegate(client, 'call-cancel', '停止当前任务');
    await vi.waitFor(() => expect(client.toolResults).toHaveLength(1));

    const status = await statusOf();
    expect(status.tasks.map((task) => task.status)).toEqual(['running', 'running']);
    expect(client.toolResults[0].content).toContain('无法确定要取消哪个任务');
    expect(dispose).not.toHaveBeenCalled();
    expect(subagents.startActivation).toHaveBeenCalledTimes(2);
  });

  it('无目标任务不创建任务；已结束任务取消返回已结束', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-none', '取消刚才的任务');
    await vi.waitFor(() => expect(client.toolResults).toHaveLength(1));
    expect(client.toolResults[0].content).toContain('没有已派发的任务');
    expect((await statusOf()).tasks).toHaveLength(0);
    expect(exact.steer).not.toHaveBeenCalled();

    const subagents = {
      getProvider: (name: string) => (name === 'spawn' ? {} : undefined),
      startActivation: vi.fn(async () => ({
        childId: 'child-1',
        name: 'child',
        result: Promise.resolve({ output: [{ type: 'text', text: '完成' }], stopReason: 'completed' }),
        dispose: vi.fn(async () => {}),
      })),
    };
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    await emitDelegate(client, 'call-1', '独立执行：安排会议');
    await vi.waitFor(async () => {
      expect((await statusOf()).tasks[0]?.status).toBe('done');
    });
    await emitDelegate(client, 'call-done', '取消刚才的任务');
    await vi.waitFor(() => expect(client.toolResults).toHaveLength(3));
    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0].status).toBe('done');
    expect(client.toolResults[2].content).toContain('已结束');
    expect(subagents.startActivation).toHaveBeenCalledTimes(1);
  });

  it('「取消会议」「取消订阅」不误判为本地任务取消，仍按普通任务/追加处理', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '取消会议');
    expect(exact.steer).toHaveBeenCalledTimes(1);
    expect(exact.steer.mock.calls[0][0].content[0].text).toContain('取消会议');
    await emitDelegate(client, 'call-2', '取消订阅');
    expect(exact.steer).toHaveBeenCalledTimes(2);
    expect(exact.steer.mock.calls[1][0].content[0].text).toContain('取消订阅');

    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({ id: 'main-1', status: 'running', amendments: 1 });
    expect(exact.cancel).not.toHaveBeenCalled();
  });
});

describe('音频 WebSocket 的 mute 控制（闭上耳朵）', () => {
  const AUDIO_UNIT_BYTES = 16000 * 2;

  it('收到静音控制后清空未满 1 秒 buffer，忽略静音期间二进制音频，解除后恢复', async () => {
    const client = await startSession();
    const socket = await openAudioSocket();

    // 先攒半秒音频，再静音：这半秒必须被清掉。
    socket.emit('message', Buffer.alloc(AUDIO_UNIT_BYTES / 2, 1), true);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'mute', muted: true })), false);
    // 静音期间即使收满 1 秒也不应发给 MiniCPM。
    socket.emit('message', Buffer.alloc(AUDIO_UNIT_BYTES, 1), true);
    expect(client.audioAppends).toHaveLength(0);

    socket.emit('message', Buffer.from(JSON.stringify({ type: 'mute', muted: false })), false);
    // 恢复后的半秒不能与静音前的半秒拼成一个 unit。
    socket.emit('message', Buffer.alloc(AUDIO_UNIT_BYTES / 2, 1), true);
    expect(client.audioAppends).toHaveLength(0);
    socket.emit('message', Buffer.alloc(AUDIO_UNIT_BYTES / 2, 1), true);
    expect(client.audioAppends).toHaveLength(1);
  });

  it('静音不关闭音频通道：视频帧仍被记录，TTS 下行照常发送，解除后音频带上最新视频帧', async () => {
    const client = await startSession({ video: true });
    const socket = await openAudioSocket();

    socket.emit('message', Buffer.from(JSON.stringify({ type: 'mute', muted: true })), false);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'video', data: 'frame-while-muted' })), false);

    const spoken = Buffer.alloc(2400, 7);
    await client.onEvent({ type: 'spoken', text: '静音期间播报', audio: spoken.toString('base64') });
    expect(socket.sent.some((data) => Buffer.isBuffer(data) && data.equals(spoken))).toBe(true);
    expect(client.audioAppends).toHaveLength(0);

    socket.emit('message', Buffer.from(JSON.stringify({ type: 'mute', muted: false })), false);
    socket.emit('message', Buffer.alloc(AUDIO_UNIT_BYTES, 1), true);
    expect(client.audioAppends).toHaveLength(1);
    expect(client.audioAppends[0].opts.video_frames).toEqual(['frame-while-muted']);
    // 静音期间和恢复后连接都没被关闭。
    expect(socket.readyState).toBe(1);
  });
});

describe('后台专用 agent（网络搜索 / computer use）', () => {
  const emptyHistory = () => ({
    version: 1,
    savedAt: 1,
    transcript: [],
    tasks: [],
    taskSeq: 0,
    mainTaskId: null,
  });
  const emitDelegateWithArgs = (client: any, toolCallId: string, args: Record<string, unknown>) =>
    client.onEvent({
      type: 'tool_call',
      name: 'delegate_task',
      arguments: JSON.stringify(args),
      toolCallId,
    });
  const createSubagents = (overrides: Record<string, unknown> = {}): any => ({
    getProvider: (name: string) => (name === 'spawn' ? {} : undefined),
    startActivation: vi.fn(async () => ({
      childId: 'child-1',
      name: 'child-1',
      result: Promise.resolve({ output: [{ type: 'text', text: '完成' }], stopReason: 'completed' }),
      dispose: vi.fn(async () => {}),
    })),
    sendMessage: vi.fn(async () => 'msg-1'),
    interrupt: vi.fn(),
    ...overrides,
  });

  it('点名网络搜索 agent：spawn 独立激活，任务/状态/日志/历史都带 specialist', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const subagents = createSubagents();
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '用网络搜索 agent 查一下今天的新闻');
    await vi.waitFor(async () => {
      expect((await statusOf()).tasks[0]?.status).toBe('done');
    });

    expect(subagents.startActivation).toHaveBeenCalledTimes(1);
    const request = subagents.startActivation.mock.calls[0][0];
    expect(request.provider).toBe('spawn');
    expect(request.label).toBe('omni-web-search-task-1');
    expect(request.prompt[0].text).toContain('网络搜索后台 agent');
    expect(request.prompt[0].text).toContain('用网络搜索 agent 查一下今天的新闻');
    expect(request.prompt[0].text).toContain('【omni 委派 · 独立后台 agent（网络搜索）task-1】');

    const status = await statusOf();
    expect(status.tasks[0]).toMatchObject({
      id: 'task-1',
      kind: 'standalone',
      specialist: 'web',
      status: 'done',
    });
    expect(client.toolResults[0].content).toContain('完成');
    const logs = await logsOf('task');
    expect(logs.logs.some((entry) => entry.detail.includes('专用 agent: 网络搜索（web-search）'))).toBe(true);

    await vi.waitFor(
      () => {
        const call = (fsMock.writeFile.mock.calls as any[]).find(([path]) =>
          String(path).includes('.omni-history.json'),
        );
        expect(call).toBeDefined();
        expect(String((call as any)[1])).toContain('"specialist": "web"');
      },
      { timeout: 2000 },
    );
  });

  it('CUA 关闭时点名 computer use agent：明确失败，不启动激活也不改走主任务', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const subagents = createSubagents();
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '用 computer use agent 打开 Finder');
    await vi.waitFor(() => {
      expect(client.toolResults).toHaveLength(1);
    });

    expect(subagents.startActivation).not.toHaveBeenCalled();
    expect(exact.steer).not.toHaveBeenCalled();
    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({
      id: 'task-1',
      kind: 'standalone',
      specialist: 'cua',
      status: 'error',
    });
    expect(status.tasks[0].error).toContain('CUA 电脑操作未开启');
    expect(client.toolResults[0].content).toContain('CUA 电脑操作未开启');
  });

  it('CUA 开启时点名 computer use agent：spawn 激活并使用独立后台角色提示词', async () => {
    restartWithHistory(emptyHistory(), undefined, { cua: true });
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const subagents = createSubagents();
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '用 computer use agent 打开 Finder 查看窗口');
    await vi.waitFor(async () => {
      expect((await statusOf()).tasks[0]?.status).toBe('done');
    });

    const request = subagents.startActivation.mock.calls[0][0];
    expect(request.provider).toBe('spawn');
    expect(request.label).toBe('omni-computer-use-task-1');
    expect(request.prompt[0].text).toContain('computer use 后台 agent');
    expect(request.prompt[0].text).toContain('只操作 host 机器的桌面');
    expect(request.prompt[0].text).toContain('command="skills"');
    expect(request.prompt[0].text).toContain('不要假设摄像头画面就是 host 桌面');
    expect(request.prompt[0].text).not.toContain('用 delegate_task 交给后台');
    const status = await statusOf();
    expect(status.tasks[0]).toMatchObject({ id: 'task-1', specialist: 'cua', status: 'done' });
  });

  it('取消指令先于路由：点名网络搜索 agent 的取消请求取消原任务，不新建任务', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    let signal: AbortSignal | undefined;
    const dispose = vi.fn(async () => {});
    const interrupt = vi.fn();
    const subagents = createSubagents({
      interrupt,
      startActivation: vi.fn(async (options: any) => {
        signal = options.signal;
        return { childId: 'child-web', name: 'child-web', result: new Promise(() => {}), dispose };
      }),
    });
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '用网络搜索 agent 查一下明天的天气');
    await vi.waitFor(() => expect(subagents.startActivation).toHaveBeenCalledTimes(1));
    await emitDelegate(client, 'call-cancel', '取消网络搜索 agent');
    await vi.waitFor(() => expect(client.toolResults.length).toBeGreaterThanOrEqual(2));

    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({
      id: 'task-1',
      kind: 'standalone',
      specialist: 'web',
      status: 'canceled',
    });
    expect(signal?.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledWith('child-web', { kind: 'user' });
    expect(subagents.startActivation).toHaveBeenCalledTimes(1);
    expect(client.toolResults.some((item) => item.content.includes('已取消任务 task-1'))).toBe(true);
  });

  it('task_id 追加沿用原专用任务与子 agent，不因 message 点名其他 agent 而重新路由', async () => {
    const exact = createAgent('session-agent');
    const child = createAgent('child-web');
    child.whenIdle = vi.fn(async () => {});
    harness.agents.get.mockImplementation((id: string) =>
      id === 'session-agent' ? exact : id === 'child-web' ? child : undefined,
    );
    const subagents = createSubagents({
      startActivation: vi.fn(async () => ({
        childId: 'child-web',
        name: 'child-web',
        result: Promise.resolve({ output: [{ type: 'text', text: '第一轮结果' }] }),
        dispose: vi.fn(async () => {}),
      })),
    });
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '用网络搜索 agent 查一下资料');
    await vi.waitFor(async () => {
      expect((await statusOf()).tasks[0]?.status).toBe('done');
    });
    await emitDelegateWithArgs(client, 'call-2', {
      task_id: 'task-1',
      message: '继续查，顺便让 computer use agent 看一下这个页面是否可作为来源',
    });
    await vi.waitFor(() => expect(subagents.sendMessage).toHaveBeenCalledTimes(1));

    expect(subagents.startActivation).toHaveBeenCalledTimes(1);
    expect(subagents.sendMessage.mock.calls[0][1]).toBe('child-web');
    expect(subagents.sendMessage.mock.calls[0][2][0].text).toContain('网络搜索后台 agent');
    expect(subagents.sendMessage.mock.calls[0][2][0].text).toContain('computer use agent');
    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({ id: 'task-1', specialist: 'web' });
  });

  it('独立任务错误/超时：清理 controller/activation 并打断子 agent，结果回失败', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    let signal: AbortSignal | undefined;
    const dispose = vi.fn(async () => {});
    const interrupt = vi.fn();
    const subagents = createSubagents({
      interrupt,
      startActivation: vi.fn(async (options: any) => {
        signal = options.signal;
        return {
          childId: 'child-web',
          name: 'child-web',
          result: Promise.reject(new Error('子 agent 超时')),
          dispose,
        };
      }),
    });
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '用网络搜索 agent 查一下资料');
    await vi.waitFor(() => {
      expect(client.toolResults).toHaveLength(1);
    });

    expect(signal?.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledWith('child-web', { kind: 'user' });
    const status = await statusOf();
    expect(status.tasks[0]).toMatchObject({ specialist: 'web', status: 'error' });
    expect(status.tasks[0].error).toContain('子 agent 超时');
    const logs = await logsOf('task');
    expect(logs.logs.some((entry) => entry.title.includes('运行时清理'))).toBe(true);
  });

  it('8 个并发名额已满时启动失败给出明确错误', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const limitError: any = new Error(
      'subagent limit reached (active child limit: 8); wait for an existing child to finish',
    );
    limitError.code = 'ACTIVATION_LIMIT_REACHED';
    const subagents = createSubagents({
      startActivation: vi.fn(async () => {
        throw limitError;
      }),
    });
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '用网络搜索 agent 查一下资料');
    await vi.waitFor(() => {
      expect(client.toolResults).toHaveLength(1);
    });
    expect(client.toolResults[0].content).toContain('并发已达上限');
    expect(client.toolResults[0].content).toContain('默认 8 个');
  });

  it('同时点名两个专用 agent 的混合任务不误投，按普通主任务派发', async () => {
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    const subagents = createSubagents();
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });

    await emitDelegate(client, 'call-1', '先让网络搜索 agent 查资料，再让 computer use agent 去填表');
    await vi.waitFor(() => expect(exact.steer).toHaveBeenCalledTimes(1));

    expect(subagents.startActivation).not.toHaveBeenCalled();
    const status = await statusOf();
    expect(status.tasks).toHaveLength(1);
    expect(status.tasks[0]).toMatchObject({ id: 'main-1', kind: 'main', specialist: null });
    const logs = await logsOf('task');
    expect(logs.logs.some((entry) => entry.title.includes('同时点名多个'))).toBe(true);
  });

  it('关闭 CUA 开关会取消运行中的 computer use 独立任务并记录日志', async () => {
    restartWithHistory(emptyHistory(), undefined, { cua: true });
    const exact = createAgent('session-agent');
    harness.agents.get.mockImplementation((id: string) => (id === 'session-agent' ? exact : undefined));
    let signal: AbortSignal | undefined;
    const dispose = vi.fn(async () => {});
    const interrupt = vi.fn();
    const subagents = createSubagents({
      interrupt,
      startActivation: vi.fn(async (options: any) => {
        signal = options.signal;
        return { childId: 'child-cua', name: 'child-cua', result: new Promise(() => {}), dispose };
      }),
    });
    harness.ctx.get.mockImplementation((name: string) => (name === 'subagents' ? subagents : undefined));
    const client = await startSession({ sessionId: 'session-agent' });
    await emitDelegate(client, 'call-1', '用 computer use agent 打开 Finder');
    await vi.waitFor(() => expect(subagents.startActivation).toHaveBeenCalledTimes(1));

    const route = harness.routes.find((item) => item.path === '/api/omni-fish/v4/cua');
    expect(route?.handler).toBeDefined();
    const req = Readable.from([Buffer.from(JSON.stringify({ enabled: false }))]);
    const res = createResponse();
    await route!.handler!(req, res);
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, cua: false });

    const status = await statusOf();
    expect(status.tasks[0]).toMatchObject({ specialist: 'cua', status: 'canceled' });
    expect(signal?.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(interrupt).toHaveBeenCalledWith('child-cua', { kind: 'user' });
    const logs = await logsOf('task');
    expect(logs.logs.some((entry) => entry.title.includes('CUA 关闭：已取消'))).toBe(true);
  });

  it('历史任务恢复保留合法的 specialist，非法值归一到 null', async () => {
    restartWithHistory({
      version: 1,
      savedAt: 1,
      transcript: [],
      tasks: [
        { id: 'task-1', kind: 'standalone', specialist: 'web', task: '查资料', status: 'done' },
        { id: 'task-2', kind: 'standalone', specialist: 'unknown', task: '旧任务', status: 'error' },
      ],
      taskSeq: 2,
      mainTaskId: null,
    });
    const status = await statusOf();
    expect(status.tasks[0].specialist).toBe('web');
    expect(status.tasks[1].specialist).toBeNull();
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
