import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * apply() 在加载时只读本地 .omni-* 文件（读不到就用默认值），但测试不碰真实数据：
 * 这里把 node:fs / node:fs/promises 全部替换成 ENOENT / no-op，确保不会读取或写出仓库里的
 * .omni-prefs.json / .omni-history.json / .omni-memory.json / .omni-outbox.json。
 */
const fsMock = vi.hoisted(() => ({
  existsSync: vi.fn(() => false),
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
  existsSync: fsMock.existsSync,
  readFileSync: fsMock.readFileSync,
  statSync: fsMock.statSync,
}));

vi.mock('node:fs/promises', () => ({
  readFile: fsMock.readFile,
  writeFile: fsMock.writeFile,
  rename: fsMock.rename,
}));

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { apply, PLUGIN_ROOT } from '../src/index.js';

const EXPECTED_ROUTES = [
  '/api/omni-fish/v4/status',
  '/api/omni-fish/v4/config',
  '/api/omni-fish/v4/start',
  '/api/omni-fish/v4/stop',
  '/api/omni-fish/v4/logs',
  '/api/omni-fish/v4/compact',
  '/api/omni-fish/v4/key',
  '/api/omni-fish/v4/voice',
  '/api/omni-fish/v4/system-prompt',
  '/api/omni-fish/v4/cua',
  '/api/omni-fish/v4/trigger',
  '/api/omni-fish/v4/browser-url',
  '/api/omni-fish/v4/open-browser',
];

const EXPECTED_UPGRADES = ['/api/omni-fish/v4/audio'];

type RouteRecord = {
  kind?: string;
  path: string;
  handler?: unknown;
  resource?: () => Promise<Response>;
};

type ToolRecord = {
  name: string;
  description: string;
  parameters: {
    type: string;
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: boolean;
  };
  execute: (args: Record<string, unknown>) => unknown | Promise<unknown>;
};

type EffectRecord = { label?: unknown; dispose?: unknown };
type ListenerRecord = { event: string; handler?: unknown; dispose?: unknown };

/** 最小化的 Cordis 插件 ctx：只包含 apply() 实际会访问到的服务。 */
type MockCtx = {
  webServer: {
    getOrigin: () => string;
    register: (route: RouteRecord) => () => void;
    registerUpgrade: (route: RouteRecord) => () => void;
  };
  webApp: { getAdvertisedUrl: () => string };
  connection: {
    requestRejection: (req: unknown) => unknown;
    authenticatedUrl: (url: string) => string;
  };
  credentials: {
    resolve: (ref: string) => Promise<unknown>;
    set: (ref: string, value: string) => Promise<void>;
  };
  agents: {
    get: (id: string) => unknown;
    list: () => unknown[];
    currentInitiator: () => unknown;
  };
  tools: { register: (tool: ToolRecord) => () => void };
  get: (name: string) => unknown;
  effect: (fn: () => unknown, label?: string) => unknown;
  on: (event: string, handler: () => unknown) => unknown;
};

type Harness = ReturnType<typeof createHarness>;

const createHarness = () => {
  const routes: RouteRecord[] = [];
  const upgrades: RouteRecord[] = [];
  const tools: ToolRecord[] = [];
  const effects: EffectRecord[] = [];
  const listeners: ListenerRecord[] = [];
  const disposedRoutes: string[] = [];
  const disposedUpgrades: string[] = [];
  const disposedTools: string[] = [];
  const skills: any[] = [];
  const disposedSkills: string[] = [];

  const ctx: MockCtx = {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:1',
      register: vi.fn((route: RouteRecord) => {
        routes.push(route);
        return () => {
          disposedRoutes.push(route.path);
        };
      }),
      registerUpgrade: vi.fn((route: RouteRecord) => {
        upgrades.push(route);
        return () => {
          disposedUpgrades.push(route.path);
        };
      }),
    },
    webApp: { getAdvertisedUrl: () => 'http://127.0.0.1:1/' },
    connection: {
      requestRejection: vi.fn(() => undefined),
      authenticatedUrl: vi.fn((url: string) => url),
    },
    credentials: {
      resolve: vi.fn(async () => undefined),
      set: vi.fn(async () => {}),
    },
    agents: {
      get: vi.fn(() => undefined),
      list: vi.fn(() => []),
      currentInitiator: vi.fn(() => undefined),
    },
    tools: {
      register: vi.fn((tool: ToolRecord) => {
        tools.push(tool);
        return () => {
          disposedTools.push(tool.name);
        };
      }),
    },
    get: vi.fn((name?: string) => {
      if (name !== 'skills') return undefined;
      return {
        register: vi.fn((skill: any) => {
          skills.push(skill);
          return () => {
            disposedSkills.push(skill.name);
          };
        }),
      };
    }),
    // Cordis effect：立即执行回调，并把回调返回的函数留作销毁时调用。
    effect: vi.fn((fn: () => unknown, label?: string) => {
      const dispose = fn();
      effects.push({ label, dispose });
      return dispose;
    }),
    on: vi.fn((event: string, handler: () => unknown) => {
      const dispose = vi.fn();
      listeners.push({ event, handler, dispose });
      return dispose;
    }),
  };

  let disposed = false;
  const disposeAll = () => {
    if (disposed) return;
    disposed = true;
    // 模拟 Cordis scope dispose：每个 effect 的销毁函数执行一次，同时触发 dispose 事件。
    for (const { dispose } of effects) {
      if (typeof dispose === 'function') dispose();
    }
    for (const { handler } of listeners) {
      if (typeof handler === 'function') handler();
    }
  };

  return {
    ctx,
    routes,
    upgrades,
    tools,
    effects,
    listeners,
    disposedRoutes,
    disposedUpgrades,
    disposedTools,
    skills,
    disposedSkills,
    disposeAll,
  };
};

let harness: Harness;

beforeEach(() => {
  fsMock.readFileSync.mockClear();
  fsMock.statSync.mockClear();
  fsMock.readFile.mockClear();
  fsMock.writeFile.mockClear();
  fsMock.rename.mockClear();
  harness = createHarness();
});

afterEach(() => {
  // 无论断言是否失败都销毁：清掉 cleanup 里可能存在的 timer / watcher 注册。
  harness.disposeAll();
});

describe('apply() 插件装配', () => {
  it('为 omni 注册异步 subagent skill，并挂到插件生命周期', () => {
    apply(harness.ctx);
    expect(harness.skills).toHaveLength(1);
    const skill = harness.skills[0];
    expect(skill.name).toBe('omni-async-subagents');
    expect(skill.content).toContain('subagent 必须异步启动');
    expect(skill.content).toContain('不能阻塞');
    expect(skill.content).toContain('高并发');
    expect(skill.invocation).toEqual({ modelInvocable: true, userInvocable: false });
    expect(harness.effects.some((e) => e.label === 'omni-fish: skill omni-async-subagents')).toBe(true);
  });

  it('注册 omni_reply 工具（text 必填 + 可选 task_id），并由 effect 管理生命周期', () => {
    apply(harness.ctx);
    // 证明 apply 读 .omni-* 走的是 mock fs（不会读取仓库里的真实数据）。
    expect(fsMock.readFileSync).toHaveBeenCalled();
    expect(harness.ctx.tools.register).toHaveBeenCalledTimes(2);
    expect(harness.tools).toHaveLength(2);

    const tool = harness.tools.find((candidate) => candidate.name === 'omni_reply')!;
    expect(tool.name).toBe('omni_reply');
    expect(typeof tool.execute).toBe('function');
    expect(tool.parameters.type).toBe('object');
    expect(Object.keys(tool.parameters.properties).sort()).toEqual(['task_id', 'text']);
    expect(tool.parameters.required).toEqual(['text']);
    expect(tool.parameters.additionalProperties).toBe(false);
    expect(tool.description).toContain('delegate_task');
    expect(tool.description).toContain('约 80 字以内');
    expect(tool.description).toContain('结论先行');
    expect(tool.description).toContain('长详情');
    const textProperty = tool.parameters.properties.text as { description?: string };
    expect(textProperty.description).toContain('极简');
    expect(textProperty.description).toContain('用户追问再展开');
    // 工具注册走 ctx.effect，销毁时才卸载。
    expect(harness.effects.some((e) => e.label === 'omni-fish: tool omni_reply')).toBe(true);
    const cuaTool = harness.tools.find((candidate) => candidate.name === 'agent_desktop');
    expect(cuaTool, 'CUA 工具应由 CUA 开关按 step 条件启用').toBeDefined();
    expect(cuaTool!.parameters.properties).toHaveProperty('command');
    expect(cuaTool!.parameters.properties).toHaveProperty('args');
  });

  it('omni_reply 的 execute 在无任务时返回可解释的错误，不落盘', async () => {
    apply(harness.ctx);
    const tool = harness.tools.find((candidate) => candidate.name === 'omni_reply')!;

    expect(await tool.execute({ text: '' })).toMatchObject({ ok: false });
    expect(await tool.execute({ text: '结果' })).toMatchObject({ ok: false });
    expect(fsMock.writeFile).not.toHaveBeenCalled();
    expect(fsMock.rename).not.toHaveBeenCalled();
  });

  it('注册 v4 的全部精确路由（/api/omni-fish/v4/*）', () => {
    apply(harness.ctx);
    const paths = harness.routes.map((route) => route.path).sort();
    expect(paths).toEqual([...EXPECTED_ROUTES].sort());
    for (const route of harness.routes) {
      expect(route.kind).toBe('exact');
      expect(route.path.startsWith('/api/omni-fish/v4/')).toBe(true);
      // 每个路由都有 handler 或 resource 之一。
      expect(typeof route.handler === 'function' || typeof route.resource === 'function').toBe(true);
    }
    // 没有重复注册。
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('注册 v4 音频 WebSocket upgrade 路由', () => {
    apply(harness.ctx);
    expect(harness.upgrades.map((route) => route.path)).toEqual(EXPECTED_UPGRADES);
    expect(harness.upgrades[0].path).toBe('/api/omni-fish/v4/audio');
    expect(typeof harness.upgrades[0].handler).toBe('function');
  });

  it('/status 与 /config 的 resource 在空环境下可直接返回 JSON', async () => {
    apply(harness.ctx);
    const byPath = new Map<string, RouteRecord>(harness.routes.map((route) => [route.path, route]));

    const statusRes = await byPath.get('/api/omni-fish/v4/status')!.resource!();
    expect(statusRes.headers.get('content-type')).toContain('application/json');
    const status = (await statusRes.json()) as {
      status: string;
      connected: boolean;
      endpoint: boolean;
      transcript: unknown[];
      tasks: unknown[];
      outbox: { pending: number };
      memory: { compacted: boolean; compacting: boolean };
    };
    expect(status.status).toBe('idle');
    expect(status.connected).toBe(false);
    expect(status.endpoint).toBe(false);
    expect(status.transcript).toEqual([]);
    expect(status.tasks).toEqual([]);
    expect(status.outbox).toMatchObject({ pending: 0 });
    expect(status.memory).toMatchObject({ compacted: false, compacting: false });

    const configRes = await byPath.get('/api/omni-fish/v4/config')!.resource!();
    const config = (await configRes.json()) as {
      endpoint: string;
      refAudioLang: string;
      video: boolean;
      tools: boolean;
      hasKey: boolean;
      cua: boolean;
      cuaAvailable: boolean;
      triggerEnabled: boolean;
      triggerWord: string;
      keyRef: string;
      voiceOptions: Array<{ value: string }>;
    };
    expect(config).toMatchObject({
      endpoint: '',
      refAudioLang: 'zh',
      video: false,
      tools: true,
      hasKey: false,
      cua: false,
      cuaAvailable: false,
      triggerEnabled: false,
      triggerWord: 'omni',
      keyRef: 'MINICPM_O_API_KEY',
    });
    expect(config.voiceOptions.map((option) => option.value)).toEqual(['zh', 'en']);
    // 读取 resource 不会触发落盘。
    expect(fsMock.writeFile).not.toHaveBeenCalled();
  });

  it('dispose 后释放所有路由注册、工具注册，并停止副作用', () => {
    apply(harness.ctx);
    expect(harness.disposedRoutes).toEqual([]);
    expect(harness.disposedTools).toEqual([]);

    harness.disposeAll();

    expect([...harness.disposedRoutes].sort()).toEqual([...EXPECTED_ROUTES].sort());
    expect([...harness.disposedUpgrades]).toEqual(EXPECTED_UPGRADES);
    expect(harness.disposedTools).toEqual(['omni_reply', 'agent_desktop']);
    // cleanup 幂等：直接再次调用 cleanup 不会重复卸载路由。
    const cleanup = harness.effects.find((e) => e.label === 'omni-fish: cleanup')!.dispose as () => void;
    cleanup();
    expect([...harness.disposedRoutes].sort()).toEqual([...EXPECTED_ROUTES].sort());
    expect(harness.disposedUpgrades).toEqual(EXPECTED_UPGRADES);
    // 整个 apply + dispose 过程未写出任何 .omni-* 文件。
    expect(fsMock.writeFile).not.toHaveBeenCalled();
    expect(fsMock.rename).not.toHaveBeenCalled();
  });
});

it('keeps omni state under the package root rather than dist', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  expect(PLUGIN_ROOT).toBe(repoRoot);
  expect(PLUGIN_ROOT.endsWith('/dist')).toBe(false);
});
