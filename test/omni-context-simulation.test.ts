import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  MEMORY_COMPACT_MAX_CHARS,
  MEMORY_HANDOFF_PROMPT,
  MEMORY_INJECT_HEADER,
  MEMORY_SEGMENT_TITLE,
  MEMORY_TASK_LIST_MAX_CHARS,
  MEMORY_TASK_LIST_MAX_ITEMS,
  MEMORY_TASK_LIST_TITLE,
  MEMORY_TIMEOUT_MS,
  buildCompactionPrompt,
  buildMemorySegment,
  buildTaskListSegment,
  formatRecentTranscript,
  isUsableCompact,
  selectCompactionCandidates,
} from '../src/lib/memory.js';
import {
  CONTEXT_COMPACT_RATIO,
  DEFAULT_CONTEXT_TOKENS,
  contextPercent,
  estimateInitTokens,
} from '../src/lib/context-usage.js';

/**
 * Omni 上下文的纯虚拟模拟测试。
 *
 * 全程只使用本地内存：MiniCPM 客户端、node:fs、node:fs/promises 都会被替换，
 * 不会连接真实服务、不会发起通话，也不会读写仓库里的 .omni-* 文件。
 */

const fsMock = vi.hoisted(() => {
  const files = new Map<string, string>();
  const missing = (): Error => Object.assign(new Error('ENOENT: mocked test fs'), { code: 'ENOENT' });
  const read = (path: unknown): string => {
    const key = String(path);
    if (files.has(key)) return files.get(key)!;
    throw missing();
  };
  return {
    files,
    missing,
    readFileSync: vi.fn((path: unknown) => read(path)),
    statSync: vi.fn(() => {
      throw missing();
    }),
    existsSync: vi.fn(() => false),
    readFile: vi.fn(async (path: unknown) => read(path)),
    writeFile: vi.fn(async (path: unknown, body: unknown) => {
      files.set(String(path), String(body));
    }),
    rename: vi.fn(async (from: unknown, to: unknown) => {
      const fromKey = String(from);
      const toKey = String(to);
      if (!files.has(fromKey)) throw missing();
      files.set(toKey, files.get(fromKey)!);
      files.delete(fromKey);
    }),
  };
});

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

vi.mock('../src/lib/minicpm-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/minicpm-client.js')>();

  /** 只实现 apply() 用到的最小客户端表面，不建立任何 WebSocket。 */
  class FakeMiniCpmClient {
    options: any;
    onEvent: (ev: any) => any;
    onSession: (ev: any) => any;
    onOutbound: (frame: any) => any;
    fcDuplex = false;
    init: any = null;
    ws: any = null;
    closed = false;
    toolResults: Array<{ toolCallId: string; content: string }> = [];
    standalones: string[] = [];
    failToolResults = false;
    failStandalone = false;

    constructor(options: any = {}) {
      this.options = options;
      this.onEvent = options.onEvent ?? (() => {});
      this.onSession = options.onSession ?? (() => {});
      this.onOutbound = options.onOutbound ?? (() => {});
      clientRegistry.instances.push(this);
    }

    async connect(init: any) {
      this.init = init;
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

    appendAudio() {}
  }

  return { ...actual, MiniCpmClient: FakeMiniCpmClient };
});

import { apply, PLUGIN_ROOT } from '../src/index.js';

const PREFS_PATH = join(PLUGIN_ROOT, '.omni-prefs.json');
const HISTORY_PATH = join(PLUGIN_ROOT, '.omni-history.json');
const MEMORY_PATH = join(PLUGIN_ROOT, '.omni-memory.json');
const OUTBOX_PATH = join(PLUGIN_ROOT, '.omni-outbox.json');
const LOGS_PATH = join(PLUGIN_ROOT, '.omni-detail-logs.json');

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

type Harness = ReturnType<typeof createHarness>;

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

const createHarness = () => {
  const routes: RouteRecord[] = [];
  const effects: Array<{ label?: unknown; dispose?: unknown }> = [];
  const listeners: Array<{ event: string; handler?: unknown }> = [];

  const agents = {
    get: vi.fn<(id: string) => unknown>(() => undefined),
    list: vi.fn((): unknown[] => []),
    currentInitiator: vi.fn((): unknown => undefined),
  };

  const subagents = {
    getProvider: vi.fn((name: string) => (name === 'spawn' ? {} : undefined)),
    startActivation: vi.fn(async (_options: any): Promise<any> => {
      void _options;
      throw new Error('unexpected subagent activation in test');
    }),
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
    get: vi.fn((name: string) => (name === 'subagents' ? subagents : undefined)),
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

  return { ctx, agents, subagents, routes, effects, listeners, disposeAll };
};

let harness: Harness | null = null;

const requireHarness = (): Harness => {
  if (harness === null) throw new Error('测试插件尚未装配');
  return harness;
};

const writeSeed = (path: string, value: unknown) => {
  if (value !== undefined) fsMock.files.set(path, JSON.stringify(value));
};

type BootFiles = {
  prefs?: unknown;
  history?: unknown;
  memory?: unknown;
  outbox?: unknown;
  logs?: unknown;
};

/**
 * 重新装配插件。只把传入的快照写进 fs mock 的内存 Map；
 * 插件读取 .omni-history.json / .omni-memory.json 时命中的是这份快照。
 */
const boot = (files: BootFiles = {}): Harness => {
  if (harness !== null) {
    harness.disposeAll();
    harness = null;
  }
  fsMock.files.clear();
  writeSeed(PREFS_PATH, files.prefs);
  writeSeed(HISTORY_PATH, files.history);
  writeSeed(MEMORY_PATH, files.memory);
  writeSeed(OUTBOX_PATH, files.outbox);
  writeSeed(LOGS_PATH, files.logs);
  fsMock.readFileSync.mockClear();
  fsMock.statSync.mockClear();
  fsMock.existsSync.mockClear();
  fsMock.readFile.mockClear();
  fsMock.writeFile.mockClear();
  fsMock.rename.mockClear();
  clientRegistry.instances.length = 0;

  // endpoint 只为通过 start 的 URL 校验，不会真的连接。
  const next = createHarness();
  harness = next;
  apply(next.ctx, { endpoint: 'wss://example.invalid/realtime' });
  return next;
};

const installMainAgent = (id = 'session-agent'): MockAgent => {
  const agent = createAgent(id);
  requireHarness().agents.get.mockImplementation((requested: string) => (requested === id ? agent : undefined));
  requireHarness().agents.list.mockReturnValue([agent]);
  return agent;
};

const configureCompaction = (text: string): any[] => {
  const activations: any[] = [];
  requireHarness().subagents.startActivation.mockImplementation(async () => {
    const activation = {
      childId: 'compact-child',
      name: 'compact-subagent',
      result: Promise.resolve({ output: [{ type: 'text', text }] }),
      dispose: vi.fn(async () => {}),
    };
    activations.push(activation);
    return activation;
  });
  return activations;
};

const invokeRoute = async (path: string, body: Record<string, unknown> = {}) => {
  const route = requireHarness().routes.find((item) => item.path === path);
  expect(route?.handler).toBeDefined();
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  const res = createResponse();
  await route!.handler!(req, res);
  return {
    status: res.statusCode,
    body: res.body === '' ? null : JSON.parse(res.body),
    res,
  };
};

/** 读取详情日志 API（handler 路由），可按 query 验证 limit/since/kind。 */
const logsOf = async (query = '') => {
  const route = requireHarness().routes.find((item) => item.path === '/api/omni-fish/v4/logs');
  expect(route?.handler, '缺少 /api/omni-fish/v4/logs 路由').toBeDefined();
  const res = createResponse();
  await route!.handler!({ method: 'GET', url: '/api/omni-fish/v4/logs' + query }, res);
  return JSON.parse(res.body) as {
    logs: Array<{ id: string; ts: number; kind: string; title: string; detail: string; ref?: string }>;
    count: number;
    total: number;
    nextSince: string | null;
    hasMore: boolean;
    kinds: Record<string, number>;
  };
};

/** 调用 /start 路由建立起虚拟会话，全程无网络。 */
const startSession = async (body: Record<string, unknown> = {}) => {
  const result = await invokeRoute('/api/omni-fish/v4/start', body);
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ ok: true });
  const instances = clientRegistry.instances;
  expect(instances.length).toBeGreaterThan(0);
  return instances[instances.length - 1];
};

const statusOf = async () => {
  const route = requireHarness().routes.find((item) => item.path === '/api/omni-fish/v4/status');
  expect(route?.resource).toBeDefined();
  return (await (await route!.resource!()).json()) as {
    connected: boolean;
    transcript: Array<Record<string, any>>;
    tasks: Array<Record<string, any>>;
    context: {
      percent: number;
      compacting: boolean;
      rotating: boolean;
      source: 'local' | 'server';
      usedTokens: number;
      capacityTokens: number;
    };
    memory: {
      compacted: boolean;
      compactChars: number;
      compactedThrough: number;
      compactions: number;
      compacting: boolean;
    };
  };
};

const initSegments = (client: any): string[] => {
  const segments = client?.init?.system?.segments;
  return Array.isArray(segments) ? segments.map((segment: any) => String(segment?.text ?? '')) : [];
};

const delegateEvent = (toolCallId: string, message: string) => ({
  type: 'tool_call',
  name: 'delegate_task',
  arguments: JSON.stringify({ message }),
  toolCallId,
});

const emitDelegate = async (client: any, toolCallId: string, message: string) =>
  client.onEvent(delegateEvent(toolCallId, message));

const extractTaskListBody = (handoffSegment: string): string => {
  const title = `${MEMORY_TASK_LIST_TITLE}\n`;
  const start = handoffSegment.indexOf(title);
  if (start < 0) return '';
  const rest = handoffSegment.slice(start + title.length);
  const end = rest.indexOf(`\n\n${MEMORY_HANDOFF_PROMPT}`);
  return end < 0 ? rest : rest.slice(0, end);
};

const taskListLines = (body: string): number => body.split('\n').filter((line) => line.trim() !== '').length;

/** 在 fake timers 下用微任务轮询，避免依赖真实时间。 */
const waitUntil = async (predicate: () => boolean | Promise<boolean>, label: string) => {
  for (let i = 0; i < 2000; i++) {
    if (await predicate()) return;
    await Promise.resolve();
  }
  throw new Error(`等待超时：${label}`);
};

beforeEach(() => {
  vi.useRealTimers();
  if (harness !== null) {
    harness.disposeAll();
    harness = null;
  }
  fsMock.files.clear();
  fsMock.readFileSync.mockClear();
  fsMock.statSync.mockClear();
  fsMock.existsSync.mockClear();
  fsMock.readFile.mockClear();
  fsMock.writeFile.mockClear();
  fsMock.rename.mockClear();
  clientRegistry.instances.length = 0;
});

afterEach(() => {
  harness?.disposeAll();
  harness = null;
  clientRegistry.instances.length = 0;
  vi.useRealTimers();
});

describe('长期记忆纯函数边界', () => {
  it('compact 上限 2000 字，空值不受理', () => {
    expect(MEMORY_COMPACT_MAX_CHARS).toBe(2000);
    expect(isUsableCompact('记'.repeat(MEMORY_COMPACT_MAX_CHARS))).toBe(true);
    expect(isUsableCompact('记'.repeat(MEMORY_COMPACT_MAX_CHARS + 1))).toBe(false);
    expect(isUsableCompact('   \n\t')).toBe(false);
    expect(isUsableCompact('')).toBe(false);
    expect(isUsableCompact(undefined)).toBe(false);
    expect(isUsableCompact({ compact: 'x' })).toBe(false);
  });

  it('任务清单最多 5 条 / 1200 字，运行中优先，空输入返回空串', () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      id: `task-${index + 1}`,
      task: `任务 ${index + 1}`,
      status: 'done',
    }));
    const limited = buildTaskListSegment(many);
    expect(limited.startsWith(MEMORY_TASK_LIST_TITLE)).toBe(true);
    expect(taskListLines(extractTaskListBody(limited))).toBe(MEMORY_TASK_LIST_MAX_ITEMS);

    const withRunning = buildTaskListSegment([
      { id: 'done-1', task: '已完成一', status: 'done' },
      { id: 'done-2', task: '已完成二', status: 'done' },
      { id: 'done-3', task: '已完成三', status: 'done' },
      { id: 'done-4', task: '已完成四', status: 'done' },
      { id: 'done-5', task: '已完成五', status: 'done' },
      { id: 'run-1', task: '仍在运行', status: 'running' },
    ]);
    const withRunningBody = extractTaskListBody(withRunning);
    expect(withRunningBody).toContain('run-1');
    expect(withRunningBody).toContain('仍在运行');
    expect(withRunningBody).not.toContain('done-1');
    expect(taskListLines(withRunningBody)).toBe(MEMORY_TASK_LIST_MAX_ITEMS);

    const long = buildTaskListSegment([
      { id: 'long-1', task: '长'.repeat(MEMORY_TASK_LIST_MAX_CHARS + 300), status: 'done' },
    ]);
    const longBody = extractTaskListBody(long);
    expect(longBody.length).toBe(MEMORY_TASK_LIST_MAX_CHARS);
    expect(longBody.endsWith('…')).toBe(true);

    expect(buildTaskListSegment([])).toBe('');
    expect(buildTaskListSegment(null)).toBe('');
    expect(buildTaskListSegment([{ id: 'blank', task: '   ', status: 'done' }])).toBe('');
  });

  it('注入文本与压缩提示在空输入下保持确定', () => {
    expect(buildMemorySegment('')).toBe('');
    expect(buildMemorySegment('   ')).toBe('');
    expect(buildMemorySegment(undefined)).toBe('');
    expect(buildMemorySegment('  记忆正文  ')).toBe(`${MEMORY_SEGMENT_TITLE}\n记忆正文`);
    expect(formatRecentTranscript([])).toBe('');
    expect(formatRecentTranscript(null)).toBe('');
    const prompt = buildCompactionPrompt({ previousCompact: '', entries: [] });
    expect(prompt).toContain('长期记忆整理器');
    expect(prompt).toContain('最多不超过 2000 字');
  });

  it('压缩候选：不足 minBatch 不触发，边界按条目时间升序推进且不吞掉同毫秒条目', () => {
    const entries = Array.from({ length: 24 }, (_, index) => ({
      role: 'user',
      text: `第 ${index + 1} 条`,
      ts: index + 1,
    }));
    expect(selectCompactionCandidates([], {})).toBeNull();
    expect(selectCompactionCandidates(null, {})).toBeNull();
    expect(selectCompactionCandidates(entries.slice(0, 16), {})).toBeNull();
    expect(selectCompactionCandidates(entries.slice(0, 23), {})).toBeNull();

    const selected = selectCompactionCandidates(entries, {});
    expect(selected?.candidates.map((entry: any) => entry.ts)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(selected?.nextThrough).toBe(8);

    const sameMs = Array.from({ length: 24 }, (_, index) => ({
      role: 'user',
      text: `同毫秒 ${index + 1}`,
      ts: index < 10 ? 100 : 100 + index,
    }));
    const grouped = selectCompactionCandidates(sameMs, {});
    expect(grouped?.candidates).toHaveLength(10);
    expect(grouped?.nextThrough).toBe(100);
  });

  it('80% 阈值与百分比格式在边界输入下安全', () => {
    expect(CONTEXT_COMPACT_RATIO).toBe(0.8);
    expect(contextPercent(DEFAULT_CONTEXT_TOKENS * 0.8, DEFAULT_CONTEXT_TOKENS)).toBeCloseTo(80);
    expect(contextPercent(0, 0)).toBe(0);
    expect(contextPercent(Number.NaN, DEFAULT_CONTEXT_TOKENS)).toBe(0);
  });
});

describe('虚拟 Omni 会话与长时模拟', () => {
  it('新会话只注入 system prompt（含设备标签）、compact 和衔接提示，不泄漏原始对话', async () => {
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '机密旧用户原话-不应进入新上下文', ts: 100 },
          { role: 'assistant', text: '机密旧助手回复-不应进入新上下文', ts: 200 },
        ],
        tasks: [
          {
            id: 'task-7',
            kind: 'standalone',
            task: '整理发布清单',
            amendments: [],
            status: 'done',
            startedAt: 1,
            finishedAt: 2,
          },
          {
            id: 'task-8',
            kind: 'standalone',
            task: '检查日志',
            amendments: [],
            status: 'error',
            startedAt: 3,
            finishedAt: 4,
          },
        ],
        taskSeq: 8,
        mainTaskId: null,
      },
      memory: { compact: '长期记忆：用户叫阿海，偏好中文。', compactedThrough: 5000, updatedAt: 5001 },
    });

    const client = await startSession({
      sessionId: 'session-context',
      clientDevice: { kind: 'mobile', os: 'iOS', browser: 'Safari' },
    });
    const segments = initSegments(client);

    expect(segments).toHaveLength(3);
    expect(segments[0]).toContain('你是 omni-fish');
    expect(segments[0]).toContain('【用户端】手机/平板 / iOS / Safari（可能≠host）');
    expect(segments[0]).not.toContain(MEMORY_SEGMENT_TITLE);
    expect(segments[0]).not.toContain(MEMORY_TASK_LIST_TITLE);

    expect(segments[1].startsWith(MEMORY_SEGMENT_TITLE)).toBe(true);
    expect(segments[1]).toContain('长期记忆：用户叫阿海，偏好中文。');
    expect(segments[1]).not.toContain(MEMORY_TASK_LIST_TITLE);

    expect(segments[2]).toContain(MEMORY_TASK_LIST_TITLE);
    expect(segments[2]).toContain('整理发布清单');
    expect(segments[2]).toContain('检查日志');
    expect(segments[2]).toContain(MEMORY_HANDOFF_PROMPT);
    expect(segments[2]).not.toContain(MEMORY_SEGMENT_TITLE);

    const allText = segments.join('\n');
    expect(allText).not.toContain(MEMORY_INJECT_HEADER);
    expect(allText).not.toContain('机密旧用户原话-不应进入新上下文');
    expect(allText).not.toContain('机密旧助手回复-不应进入新上下文');
    expect(allText).not.toContain('[用户]');
    expect(allText).not.toContain('[omni]');
  });

  it('没有 compact 与任务时，新会话只剩 system prompt 一段', async () => {
    boot();
    const client = await startSession({ clientDevice: { kind: 'desktop', os: 'macOS', browser: 'Chrome' } });
    const segments = initSegments(client);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toContain('【用户端】桌面 / macOS / Chrome（可能≠host）');
    expect(segments[0]).not.toContain(MEMORY_HANDOFF_PROMPT);
  });

  it('重复 delegate_task 只在当前会话有有效 pending 时 ack；session.created 清掉旧调用后重新 steer，不静默挂起', async () => {
    boot();
    const agent = installMainAgent('session-dup');
    const client = await startSession({ sessionId: 'session-dup' });

    await emitDelegate(client, 'call-1', '查一下今天的仓库状态');
    const first = await statusOf();
    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(first.tasks).toHaveLength(1);
    expect(first.tasks[0].pendingToolCalls).toBe(1);
    expect(first.transcript.filter((row) => row.role === 'tool')).toHaveLength(1);
    expect(first.transcript.filter((row) => row.role === 'task')).toHaveLength(1);

    await emitDelegate(client, 'call-2', '查一下今天的仓库状态');
    await emitDelegate(client, 'call-3', '查一下今天的仓库状态');
    const repeated = await statusOf();
    expect(agent.steer).toHaveBeenCalledTimes(1);
    expect(repeated.tasks).toHaveLength(1);
    expect(repeated.tasks[0].pendingToolCalls).toBe(1);
    expect(repeated.transcript.filter((row) => row.role === 'tool')).toHaveLength(1);
    expect(repeated.transcript.filter((row) => row.role === 'task')).toHaveLength(1);
    expect(client.toolResults).toHaveLength(2);
    expect(client.toolResults).toEqual([
      expect.objectContaining({ toolCallId: 'call-2', content: expect.stringContaining('已在后台处理中') }),
      expect.objectContaining({ toolCallId: 'call-3', content: expect.stringContaining('已在后台处理中') }),
    ]);

    // session.created 让旧 tool call id 失效；新会话不再继承旧 pending。
    client.onSession({ type: 'created', frame: {} });
    const cleared = await statusOf();
    expect(cleared.tasks[0].pendingToolCalls).toBe(0);
    expect(cleared.tasks[0].awaitingReply).toBe(true);

    // 新会话里再次收到同一个任务时，没有当前会话的有效 pending：
    // 必须真正重新 steer 并登记新的等待调用，不能只登记 pending 就宣称处理中。
    await emitDelegate(client, 'call-4', '查一下今天的仓库状态');
    const rearmed = await statusOf();
    expect(rearmed.tasks[0].pendingToolCalls).toBe(1);
    expect(agent.steer).toHaveBeenCalledTimes(2);
    expect(rearmed.transcript.filter((row) => row.role === 'tool')).toHaveLength(1);
    expect(rearmed.transcript.filter((row) => row.role === 'task')).toHaveLength(1);
    expect(client.toolResults).toHaveLength(2);

    client.onSession({ type: 'created', frame: {} });
    const clearedAgain = await statusOf();
    expect(clearedAgain.tasks[0].pendingToolCalls).toBe(0);
    expect(clearedAgain.tasks[0].awaitingReply).toBe(true);
  });

  it('30 个周期长时模拟：原始历史不累积进上下文，任务清单受限，pending 不增长且随新会话清空', async () => {
    const rawSeed = '跨会话原始用户机密-不得注入';
    const seedTasks = Array.from({ length: 12 }, (_, index) => ({
      id: `task-${index + 1}`,
      kind: 'standalone',
      task: `历史长任务 ${index + 1}：${'记'.repeat(200)}`,
      amendments: [],
      status: 'done',
      startedAt: index + 1,
      finishedAt: index + 2,
    }));
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [{ role: 'user', text: rawSeed, ts: 10 }],
        tasks: seedTasks,
        taskSeq: 12,
        mainTaskId: null,
      },
      memory: { compact: '长期记忆：用户偏好简短回答。', compactedThrough: 0, updatedAt: 1 },
    });

    const agent = installMainAgent('sim-agent');
    const duplicateMessage = '持续任务：检查服务健康';
    const spokenMarkers: string[] = [];

    for (let cycle = 1; cycle <= 30; cycle++) {
      const client = await startSession({
        sessionId: 'sim-agent',
        clientDevice: { kind: 'desktop', os: 'macOS', browser: 'Chrome' },
      });
      client.onSession({ type: 'created', frame: {} });

      const segments = initSegments(client);
      expect(segments).toHaveLength(3);
      const allText = segments.join('\n');
      expect(segments[0]).toContain('【用户端】桌面 / macOS / Chrome（可能≠host）');
      expect(segments[1]).toContain('长期记忆：用户偏好简短回答。');
      expect(segments[2]).toContain(MEMORY_HANDOFF_PROMPT);
      expect(allText).not.toContain(rawSeed);
      expect(allText).not.toContain(MEMORY_INJECT_HEADER);
      expect(allText).not.toContain('[用户]');
      expect(allText).not.toContain('[omni]');
      for (const marker of spokenMarkers) expect(allText).not.toContain(marker);

      const taskBody = extractTaskListBody(segments[2]);
      expect(taskBody.length).toBeLessThanOrEqual(MEMORY_TASK_LIST_MAX_CHARS);
      expect(taskListLines(taskBody)).toBeLessThanOrEqual(MEMORY_TASK_LIST_MAX_ITEMS);

      // 每轮新连接都会清掉上一轮遗留的 pending，但保留 awaitingReply 欠回复标志。
      const afterSession = await statusOf();
      for (const task of afterSession.tasks) {
        expect(task.pendingToolCalls).toBe(0);
        if (task.status === 'running') expect(task.awaitingReply).toBe(true);
      }

      const marker = `原始对话第${cycle}轮-不得进入下一会话`;
      spokenMarkers.push(marker);
      await client.onEvent({ type: 'spoken', text: marker });

      await emitDelegate(client, `sim-${cycle}-a`, duplicateMessage);
      await emitDelegate(client, `sim-${cycle}-b`, duplicateMessage);
      await emitDelegate(client, `sim-${cycle}-c`, duplicateMessage);

      const afterDelegates = await statusOf();
      const mainTask = afterDelegates.tasks.find((task) => task.task === duplicateMessage);
      expect(mainTask).toBeDefined();
      expect(mainTask?.pendingToolCalls).toBe(1);
      expect(afterDelegates.transcript.filter((row) => row.role === 'tool')).toHaveLength(1);
      expect(afterDelegates.transcript.filter((row) => row.role === 'task')).toHaveLength(1);
      expect(client.toolResults).toHaveLength(2);
      expect(client.toolResults.every((result) => result.content.includes('已在后台处理中'))).toBe(true);
      // 每轮首条重复调用都因没有有效 pending 而重新 steer；后两条才因已有有效 pending 被 ack。
    }

    // 每个周期首条 delegate 都需要重新 steer；后续两条重复调用由当前会话 pending 直接 ack。
    expect(agent.steer).toHaveBeenCalledTimes(30);
    expect(spokenMarkers).toHaveLength(30);

    // 最后一轮原始对话已经写进 transcript，但新会话的上下文里仍然看不到它。
    const finalClient = await startSession({ sessionId: 'sim-agent' });
    finalClient.onSession({ type: 'created', frame: {} });
    const finalSegments = initSegments(finalClient);
    const finalAllText = finalSegments.join('\n');
    expect(finalAllText).not.toContain(rawSeed);
    for (const marker of spokenMarkers) expect(finalAllText).not.toContain(marker);
    expect(finalSegments[2]).toContain(duplicateMessage);

    const finalTaskBody = extractTaskListBody(finalSegments[2]);
    expect(finalTaskBody.length).toBeLessThanOrEqual(MEMORY_TASK_LIST_MAX_CHARS);
    expect(taskListLines(finalTaskBody)).toBeLessThanOrEqual(MEMORY_TASK_LIST_MAX_ITEMS);

    const finalStatus = await statusOf();
    const transcriptText = finalStatus.transcript.map((row) => String(row.text ?? '')).join('\n');
    for (const marker of spokenMarkers) expect(transcriptText).toContain(marker);
    expect(finalStatus.tasks.find((task) => task.task === duplicateMessage)?.pendingToolCalls).toBe(0);
  });

  it('上下文达到 80% 时后台 compact，成功后清理边界前 transcript 并用 compact 重建会话', async () => {
    vi.useFakeTimers();
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '边界内旧原话A', ts: 100 },
          { role: 'assistant', text: '边界内旧原话B', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '旧记忆-应被覆盖', compactedThrough: 50, updatedAt: 51 },
    });

    const agent = installMainAgent('session-80');
    const activations = configureCompaction('新记忆：用户长期偏好中文。');
    const client = await startSession({ sessionId: 'session-80' });
    client.onSession({ type: 'created', frame: {} });

    await client.onEvent({
      type: 'context.usage',
      context_usage: { llm_position: 30000, llm_cache_len: 32768 },
    });
    const triggered = await statusOf();
    expect(triggered.context.percent).toBeGreaterThanOrEqual(CONTEXT_COMPACT_RATIO * 100);
    expect(triggered.memory.compacting).toBe(false);

    await vi.advanceTimersByTimeAsync(1500);
    await waitUntil(async () => {
      const status = await statusOf();
      return (
        clientRegistry.instances.length === 2 && status.memory.compacting === false && status.context.rotating === false
      );
    }, '80% compact 后的上下文重建');

    const status = await statusOf();
    expect(status.memory.compactions).toBe(1);
    expect(status.memory.compacting).toBe(false);
    expect(status.memory.compactedThrough).toBe(200);
    expect(status.transcript).toEqual([]);
    expect(status.context.percent).toBeLessThan(CONTEXT_COMPACT_RATIO * 100);
    expect(client.closed).toBe(true);

    const rotated = clientRegistry.instances[1];
    const segments = initSegments(rotated);
    expect(segments).toHaveLength(3);
    expect(segments[1]).toContain('新记忆：用户长期偏好中文。');
    expect(segments[1]).not.toContain('旧记忆-应被覆盖');
    expect(segments[2]).toContain(MEMORY_HANDOFF_PROMPT);
    const allText = segments.join('\n');
    expect(allText).not.toContain('边界内旧原话A');
    expect(allText).not.toContain('边界内旧原话B');

    const activation = activations[0];
    expect(activation).toBeDefined();
    expect(activation.dispose).toHaveBeenCalledTimes(1);
    expect(requireHarness().subagents.startActivation).toHaveBeenCalledTimes(1);
    const request = requireHarness().subagents.startActivation.mock.calls[0][0];
    expect(request.label).toBe('omni-memory-compact');
    expect(request.provider).toBe('spawn');
    expect(request.parent).toBe(agent);
    const prompt = request.prompt[0].text;
    expect(prompt).toContain('旧记忆-应被覆盖');
    expect(prompt).toContain('边界内旧原话A');
    expect(prompt).toContain('边界内旧原话B');
    expect(prompt).toContain('2000');

    const stored = JSON.parse(fsMock.files.get(MEMORY_PATH)!);
    expect(stored).toMatchObject({
      compact: '新记忆：用户长期偏好中文。',
      compactedThrough: 200,
    });
  });

  it('会话结束（/stop）后台补写 compact，但不清理 transcript；下一次会话可用该记忆', async () => {
    vi.useFakeTimers();
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '会话结束前原话', ts: 100 },
          { role: 'assistant', text: '另一句收尾', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '', compactedThrough: 0, updatedAt: 0 },
    });

    installMainAgent('session-end');
    configureCompaction('会话结束时形成的长期记忆。');
    const client = await startSession({ sessionId: 'session-end' });

    const stopped = await invokeRoute('/api/omni-fish/v4/stop');
    expect(stopped.status).toBe(200);
    expect(stopped.body).toEqual({ ok: true });
    expect(client.closed).toBe(true);

    await vi.advanceTimersByTimeAsync(1500);
    await waitUntil(async () => {
      const status = await statusOf();
      return status.memory.compactions === 1 && status.memory.compacting === false;
    }, '会话结束 compact');

    const status = await statusOf();
    expect(status.memory.compactedThrough).toBe(200);
    expect(status.memory.compacted).toBe(true);
    expect(status.transcript.map((row) => row.text)).toEqual(['会话结束前原话', '另一句收尾']);

    const nextClient = await startSession({ sessionId: 'session-end' });
    const nextSegments = initSegments(nextClient);
    expect(nextSegments).toHaveLength(3);
    expect(nextSegments[1]).toContain('会话结束时形成的长期记忆。');
    const nextText = nextSegments.join('\n');
    expect(nextText).toContain(MEMORY_HANDOFF_PROMPT);
    expect(nextText).not.toContain('会话结束前原话');
    expect(nextText).not.toContain('另一句收尾');
  });

  it('连接关闭（session closed）同样后台补写 compact，但不清理 transcript', async () => {
    vi.useFakeTimers();
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '连接关闭前原话', ts: 100 },
          { role: 'assistant', text: '连接关闭前回复', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '', compactedThrough: 0, updatedAt: 0 },
    });

    installMainAgent('session-closed');
    configureCompaction('连接关闭时补写的记忆。');
    const client = await startSession({ sessionId: 'session-closed' });
    client.onSession({ type: 'closed', reason: 'virtual close' });

    await vi.advanceTimersByTimeAsync(1500);
    await waitUntil(async () => {
      const status = await statusOf();
      return status.memory.compactions === 1 && status.memory.compacting === false;
    }, '连接关闭 compact');

    const status = await statusOf();
    expect(status.memory.compactedThrough).toBe(200);
    expect(status.memory.compacted).toBe(true);
    expect(status.transcript.map((row) => row.text)).toEqual(['连接关闭前原话', '连接关闭前回复']);
  });

  it('compact 结果超过 2000 字时保留旧记忆、原游标与 transcript，不丢弃旧 MiniCPM 会话', async () => {
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '失败压缩前的原话', ts: 100 },
          { role: 'assistant', text: '失败压缩前的回复', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '旧长期记忆', compactedThrough: 50, updatedAt: 51 },
    });

    installMainAgent('session-overlong');
    configureCompaction('超'.repeat(MEMORY_COMPACT_MAX_CHARS + 1));
    const client = await startSession({ sessionId: 'session-overlong' });

    const result = await invokeRoute('/api/omni-fish/v4/compact', { force: true });
    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(false);
    expect(result.body.error).toContain(`上限 ${MEMORY_COMPACT_MAX_CHARS}`);
    expect(result.body.compact).toBe('旧长期记忆');
    expect(result.body.compactedThrough).toBe(50);

    const status = await statusOf();
    expect(status.memory.compactions).toBe(0);
    expect(status.memory.compacting).toBe(false);
    expect(status.memory.compactedThrough).toBe(50);
    expect(status.transcript.map((row) => row.text)).toEqual(['失败压缩前的原话', '失败压缩前的回复']);
    expect(client.closed).toBe(false);

    const stored = JSON.parse(fsMock.files.get(MEMORY_PATH)!);
    expect(stored).toMatchObject({ compact: '旧长期记忆', compactedThrough: 50 });
  });

  it('停止后立即开始新通话：先收尾上一通 compact，新 init 带上记忆，本地基线不再只算 system', async () => {
    vi.useFakeTimers();
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '刚结束会话的重要原话', ts: 100 },
          { role: 'assistant', text: '刚结束会话的回复', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '', compactedThrough: 0, updatedAt: 0 },
    });

    installMainAgent('session-fast-restart');
    configureCompaction('刚结束会话生成的长期记忆。');
    const first = await startSession({ sessionId: 'session-fast-restart' });

    await invokeRoute('/api/omni-fish/v4/stop');
    // 不等 1.5 秒，立即重开新通话；结束补写不能被 start 取消。
    const next = await startSession({ sessionId: 'session-fast-restart' });

    const status = await statusOf();
    expect(status.memory.compactions).toBe(1);
    const nextSegments = initSegments(next);
    expect(nextSegments[1]).toContain('刚结束会话生成的长期记忆。');
    expect(nextSegments.join('\n')).not.toContain('刚结束会话的重要原话');
    // 服务器 metrics 尚未到来时，本地基线基于完整 init（含 compact），不是较小的 system-only 值。
    expect(status.context.source).toBe('local');
    expect(status.context.usedTokens).toBe(estimateInitTokens(next.init));
    expect(status.context.usedTokens).toBeGreaterThan(0);
    expect(first.closed).toBe(true);
  });

  it('80% 压缩在途时结束并立即重开：旧会话压缩不旋转/清理新会话，只写记忆', async () => {
    vi.useFakeTimers();
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '80% 前的原话', ts: 100 },
          { role: 'assistant', text: '80% 前的回复', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '旧记忆', compactedThrough: 50, updatedAt: 51 },
    });

    installMainAgent('session-race');
    let release: ((value: any) => void) | null = null;
    requireHarness().subagents.startActivation.mockImplementation(async () => ({
      childId: 'compact-child',
      name: 'compact-subagent',
      result: new Promise((resolve) => {
        release = resolve;
      }),
      dispose: vi.fn(async () => {}),
    }));

    const first = await startSession({ sessionId: 'session-race' });
    first.onSession({ type: 'created', frame: {} });
    await first.onEvent({
      type: 'context.usage',
      context_usage: { llm_position: 30000, llm_cache_len: 32768 },
    });
    await vi.advanceTimersByTimeAsync(1500);
    await waitUntil(() => release !== null, '80% 压缩启动');

    await invokeRoute('/api/omni-fish/v4/stop');
    const startPromise = invokeRoute('/api/omni-fish/v4/start', { sessionId: 'session-race' });
    await Promise.resolve();
    release!({ output: [{ type: 'text', text: '在途压缩产生的新记忆。' }] });
    const started = await startPromise;
    expect(started.status).toBe(200);
    await waitUntil(async () => (await statusOf()).memory.compacting === false, '压缩链收尾');

    const status = await statusOf();
    const next = clientRegistry.instances[clientRegistry.instances.length - 1];
    expect(status.memory.compactions).toBe(1);
    expect(initSegments(next)[1]).toContain('在途压缩产生的新记忆。');
    // 旧会话压缩完成后没有额外旋转出新连接；新通话只建立一个连接。
    expect(clientRegistry.instances).toHaveLength(2);
    expect(status.context.rotating).toBe(false);
  });

  it('状态轮询/重开面板不重置已上报的上下文读数，结束通话后也保留上次值', async () => {
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '面板重开前的原话', ts: 100 },
          { role: 'assistant', text: '面板重开前的回复', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '', compactedThrough: 0, updatedAt: 0 },
    });

    installMainAgent('session-panel');
    const client = await startSession({ sessionId: 'session-panel' });
    await client.onEvent({
      type: 'context.usage',
      context_usage: { llm_position: 25000, llm_cache_len: 32768 },
    });

    const before = await statusOf();
    expect(before.context.source).toBe('server');
    const reopened = await statusOf();
    expect(reopened.context.percent).toBe(before.context.percent);
    expect(reopened.context.usedTokens).toBe(before.context.usedTokens);

    await invokeRoute('/api/omni-fish/v4/stop');
    const afterStop = await statusOf();
    expect(afterStop.context.percent).toBe(before.context.percent);
    expect(afterStop.context.usedTokens).toBe(before.context.usedTokens);
  });

  it('详情日志记录 compile 与 message-write，并按 kind/since/limit 提供独立 API', async () => {
    boot({
      prefs: {
        systemPrompt:
          '详情日志测试开头 Authorization: Bearer top-secret-token-1234567890 sk-live-supersecretvalue ' +
          '填充'.repeat(200) +
          '系统提示尾部标记不应进入日志',
        cua: true,
      },
      memory: { compact: '旧长期记忆-用于编译日志', compactedThrough: 50, updatedAt: 51 },
    });
    installMainAgent('detail-log-agent');
    const client = await startSession({
      sessionId: 'detail-log-agent',
      clientDevice: { kind: 'mobile', os: 'iOS', browser: 'Safari' },
    });
    let page = await logsOf('?limit=500');
    const compile = page.logs.find((entry) => entry.kind === 'compile' && entry.title.includes('上下文编译'));
    expect(compile, '缺少 compile 详情日志').toBeDefined();
    expect(compile!.ts).toBeGreaterThan(0);
    expect(compile!.detail).toContain('长期记忆 compact');
    expect(compile!.detail).toContain('旧长期记忆-用于编译日志');
    expect(compile!.detail).toContain('CUA 桌面操作提示: 已注入');
    expect(compile!.detail).toContain('用户端设备标签: 【用户端】手机/平板 / iOS / Safari');
    expect(compile!.detail).toContain('长期记忆 compact 版本');
    expect(compile!.detail).toContain('compactedThrough=50');
    expect(compile!.detail).not.toContain('top-secret-token');
    expect(compile!.detail).not.toContain('sk-live-supersecretvalue');
    expect(compile!.detail).not.toContain('Authorization: Bearer');
    expect(compile!.detail).not.toContain('系统提示尾部标记');
    expect(page.logs.map((entry) => entry.detail).join('\n')).not.toContain('test-key');

    await client.onEvent({ type: 'spoken', text: '详情日志助手回复' });
    page = await logsOf('?kind=message-write');
    const assistantWrite = page.logs.find(
      (entry) => entry.title.includes('assistant 消息写入') && entry.detail.includes('详情日志助手回复'),
    );
    expect(assistantWrite, '缺少 assistant message-write 日志').toBeDefined();
    expect(assistantWrite!.detail).toContain('角色: assistant');
    expect(assistantWrite!.detail).toContain('消息写入时间:');
    const status = await statusOf();
    const assistantEntry = status.transcript.find((entry) => entry.text === '详情日志助手回复');
    expect(assistantWrite!.detail).toContain(`消息自身 ts: ${assistantEntry?.ts}`);

    await emitDelegate(client, 'log-call', '检查详情日志写入');
    const afterDelegate = await logsOf('?kind=message-write');
    const taskWrite = afterDelegate.logs.find(
      (entry) => entry.title.includes('task 消息写入') && entry.detail.includes('检查详情日志写入'),
    );
    expect(taskWrite).toBeDefined();
    expect(taskWrite!.detail).toContain('角色: task');
    expect(taskWrite!.detail).toContain('taskId: main-1');

    const cursorPage = await logsOf('?limit=20');
    const cursor = cursorPage.logs[cursorPage.logs.length - 1].id;
    await client.onEvent({ type: 'spoken', text: '详情日志增量消息' });
    const delta = await logsOf('?limit=20&since=' + encodeURIComponent(cursor));
    expect(delta.logs.some((entry) => entry.detail.includes('详情日志增量消息'))).toBe(true);
    expect(delta.logs.every((entry) => entry.id !== cursor)).toBe(true);

    const onlyCompile = await logsOf('?kind=compile');
    expect(onlyCompile.logs.length).toBeGreaterThan(0);
    expect(onlyCompile.logs.every((entry) => entry.kind === 'compile')).toBe(true);
    const limited = await logsOf('?limit=2');
    expect(limited.logs).toHaveLength(2);
  });

  it('详情日志记录记忆整理触发/成功、旧新 compact 与 transcript 范围，并记录长期记忆落盘', async () => {
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '整理日志用的旧用户原话', ts: 100 },
          { role: 'assistant', text: '整理日志用的旧回复', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '旧记忆内容', compactedThrough: 50, updatedAt: 51 },
    });
    installMainAgent('detail-log-compact');
    configureCompaction('新记忆内容：用户偏好中文。');
    await startSession({ sessionId: 'detail-log-compact' });

    const result = await invokeRoute('/api/omni-fish/v4/compact', { force: true });
    expect(result.body.ok).toBe(true);
    expect(result.body.compacted).toBe(true);

    const page = await logsOf('?kind=compact');
    const trigger = page.logs.find((entry) => entry.title === '记忆整理触发');
    expect(trigger).toBeDefined();
    expect(trigger!.detail).toContain('trigger=manual');
    expect(trigger!.detail).toContain('force=true; allPending=true; contextRotation=false');
    const success = page.logs.find((entry) => entry.title === '记忆整理成功');
    expect(success, '缺少记忆整理成功日志').toBeDefined();
    expect(success!.detail).toContain('结果: success');
    expect(success!.detail).toContain('触发原因: 手动接口 /compact 触发');
    expect(success!.detail).toContain('选中的 transcript 条目: 2');
    expect(success!.detail).toContain('transcript 时间范围: 100 .. 200');
    expect(success!.detail).toContain('旧 compact 完整内容:\n旧记忆内容');
    expect(success!.detail).toContain('新 compact 完整内容:\n新记忆内容：用户偏好中文。');
    expect(success!.detail).toContain('耗时:');
    expect(success!.ref).toBe(trigger!.ref);
    expect(page.logs.some((entry) => entry.title.includes('记忆整理超时'))).toBe(false);

    const all = await logsOf();
    const memoryWrite = all.logs.find((entry) => entry.kind === 'memory-write' && entry.title.includes('长期记忆落盘'));
    expect(memoryWrite, '缺少记忆落盘日志').toBeDefined();
    expect(memoryWrite!.detail).toContain('路径: .omni-memory.json');
    expect(memoryWrite!.detail).toContain('触发: manual');
  });

  it('记忆整理超时只记录 timeout，不记录成功也不覆盖旧记忆', async () => {
    vi.useFakeTimers();
    boot({
      history: {
        version: 1,
        savedAt: 1,
        transcript: [
          { role: 'user', text: '超时前旧原话', ts: 100 },
          { role: 'assistant', text: '超时前旧回复', ts: 200 },
        ],
        tasks: [],
        taskSeq: 0,
        mainTaskId: null,
      },
      memory: { compact: '超时前旧记忆', compactedThrough: 50, updatedAt: 51 },
    });
    installMainAgent('detail-log-timeout');
    requireHarness().subagents.startActivation.mockImplementation(async () => ({
      childId: 'compact-child',
      name: 'compact-subagent',
      result: new Promise(() => {}),
      dispose: vi.fn(async () => {}),
    }));
    await startSession({ sessionId: 'detail-log-timeout' });
    const pending = invokeRoute('/api/omni-fish/v4/compact', { force: true });
    await vi.advanceTimersByTimeAsync(MEMORY_TIMEOUT_MS + 2000);
    const result = await pending;
    expect(result.body.ok).toBe(false);
    expect(result.body.error).toContain('超时');

    const page = await logsOf('?kind=compact');
    const timeout = page.logs.find((entry) => entry.title.includes('记忆整理超时'));
    expect(timeout, '缺少记忆整理超时日志').toBeDefined();
    expect(timeout!.detail).toContain('结果: timeout');
    expect(timeout!.detail).toContain('新 compact: 未写入');
    expect(timeout!.detail).toContain('超时前旧记忆');
    expect(page.logs.some((entry) => entry.title === '记忆整理成功')).toBe(false);
    expect(page.logs.some((entry) => entry.title.includes('记忆整理失败'))).toBe(false);

    const status = await statusOf();
    expect(status.memory.compactions).toBe(0);
    expect(status.memory.compactChars).toBe('超时前旧记忆'.length);
  });

  it('详情日志持久化后可在重新装配时读回，新日志延续 id 序号', async () => {
    boot({
      logs: {
        version: 1,
        savedAt: 1,
        nextSeq: 4,
        logs: [
          { id: 'l-1', ts: 11, kind: 'compile', title: '旧编译日志', detail: '旧编译详情' },
          { id: 'l-2', ts: 22, kind: 'message-write', title: '旧消息日志', detail: '旧消息详情' },
        ],
      },
    });
    const before = await logsOf('?limit=10');
    expect(before.logs.map((entry) => entry.id)).toEqual(['l-1', 'l-2']);
    expect(before.logs[0].title).toBe('旧编译日志');
    installMainAgent('detail-log-persist');
    await startSession({ sessionId: 'detail-log-persist' });
    const after = await logsOf('?since=l-2&limit=10');
    expect(after.logs.length).toBeGreaterThan(0);
    expect(after.logs[0].id).toBe('l-4');
    expect(after.logs.every((entry) => entry.id !== 'l-1' && entry.id !== 'l-2')).toBe(true);
  });
});
