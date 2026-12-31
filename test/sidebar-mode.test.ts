/**
 * 浮动 / 侧边栏模式切换回归测试。
 *
 * client.ts 是浏览器侧脚本，不能直接在 Node 里 import 执行。这里分两类断言：
 *   1. AST 结构断言：验证 slot 注册、条件渲染、按钮可访问性与共享 UI；
 *   2. 纯逻辑求值：把模式 store / 切换控制器从源码中抽出来，在 mock window 上运行，
 *      覆盖默认浮动、持久化、切到侧边栏/切回浮动、重复标签防护与不结束通话。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const clientPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/client.ts');
const source = readFileSync(clientPath, 'utf8');
const sourceFile = ts.createSourceFile(clientPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

type FunctionLikeNode =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration
  | ts.ConstructorDeclaration;

function isFunctionLikeNode(node: ts.Node): node is FunctionLikeNode {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function stringValue(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  const value = unwrapExpression(node);
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text;
  return undefined;
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return undefined;
}

function getPropertyExpression(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && propertyNameText(property.name) === name) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
  }
  return undefined;
}

function getPropsObject(call: ts.CallExpression): ts.ObjectLiteralExpression | undefined {
  const candidate = call.arguments[1];
  if (!candidate) return undefined;
  const node = unwrapExpression(candidate);
  return ts.isObjectLiteralExpression(node) ? node : undefined;
}

function getArgumentObject(call: ts.CallExpression, index: number): ts.ObjectLiteralExpression | undefined {
  const candidate = call.arguments[index];
  if (!candidate) return undefined;
  const node = unwrapExpression(candidate);
  return ts.isObjectLiteralExpression(node) ? node : undefined;
}

function getCalleeName(call: ts.CallExpression): string | undefined {
  const callee = unwrapExpression(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

function isHCall(node: ts.Expression): node is ts.CallExpression {
  const call = unwrapExpression(node);
  return ts.isCallExpression(call) && getCalleeName(call) === 'h';
}

function hCallsIn(node: ts.Node): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  walk(node, (child) => {
    if (ts.isCallExpression(child) && isHCall(child)) calls.push(child);
  });
  return calls;
}

function allCallsIn(node: ts.Node): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  walk(node, (child) => {
    if (ts.isCallExpression(child)) calls.push(child);
  });
  return calls;
}

function collectIdentifiers(node: ts.Node): Set<string> {
  const names = new Set<string>();
  walk(node, (child) => {
    if (ts.isIdentifier(child)) names.add(child.text);
  });
  return names;
}

function collectStrings(node: ts.Node): Set<string> {
  const values = new Set<string>();
  walk(node, (child) => {
    const value = stringValue(child as ts.Expression);
    if (value !== undefined) values.add(value);
  });
  return values;
}

function hCallClassName(call: ts.CallExpression): string {
  const props = getPropsObject(call);
  if (!props) return '';
  const className = getPropertyExpression(props, 'className');
  return className ? [...collectStrings(className)].join(' ') : '';
}

function findVariableDeclaration(name: string): ts.VariableDeclaration | undefined {
  let found: ts.VariableDeclaration | undefined;
  walk(sourceFile, (node) => {
    if (!found && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      found = node;
    }
  });
  return found;
}

const namedFunctions = new Map<string, FunctionLikeNode>();
walk(sourceFile, (node) => {
  if (ts.isFunctionDeclaration(node) && node.name) namedFunctions.set(node.name.text, node);
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    isFunctionLikeNode(unwrapExpression(node.initializer))
  ) {
    namedFunctions.set(node.name.text, unwrapExpression(node.initializer) as FunctionLikeNode);
  }
});

// ---------------------------------------------------------------------------
// 纯逻辑求值：从源码提取模式 store 与控制器（不依赖 React）。
// ---------------------------------------------------------------------------

const MODE_LOGIC_NAMES = [
  'MODE_PREFS_KEY',
  'MODE_FLOATING',
  'MODE_SIDEBAR',
  'SIDEBAR_TAB_KIND',
  'readOmniFishMode',
  'writeOmniFishMode',
  'createOmniFishModeStore',
  'omniFishModeStore',
  'createOmniFishModeController',
];

function extractLogicSource(names: string[]): string {
  const statements: ts.Statement[] = [];
  walk(sourceFile, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text)) {
      statements.push(node);
      return;
    }
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !names.includes(node.name.text)) return;
    const list = node.parent;
    const statement = list.parent;
    if (statement && ts.isVariableStatement(statement)) statements.push(statement);
  });
  return [...new Set(statements)]
    .sort((left, right) => left.getStart(sourceFile) - right.getStart(sourceFile))
    .map((statement) => statement.getText(sourceFile))
    .join('\n');
}

const modeLogicSource = extractLogicSource(MODE_LOGIC_NAMES);
const modeLogicJs = ts.transpileModule(modeLogicSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

function createWindowMock(initialMode?: string): {
  window: { localStorage: { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void } };
  values: Map<string, string>;
} {
  const values = new Map<string, string>();
  if (initialMode !== undefined) values.set('ofish.mode.v1', initialMode);
  return {
    window: {
      localStorage: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
      },
    },
    values,
  };
}

function loadModeLogic(windowMock: unknown) {
  const factory = new Function(
    'window',
    `${modeLogicJs}
return {
  MODE_FLOATING,
  MODE_SIDEBAR,
  SIDEBAR_TAB_KIND,
  readOmniFishMode,
  writeOmniFishMode,
  createOmniFishModeStore,
  createOmniFishModeController,
};`,
  );
  return factory(windowMock) as {
    MODE_FLOATING: string;
    MODE_SIDEBAR: string;
    SIDEBAR_TAB_KIND: string;
    readOmniFishMode: () => string;
    writeOmniFishMode: (mode: string) => void;
    createOmniFishModeStore: () => {
      get: () => string;
      set: (mode: string) => void;
      subscribe: (listener: (mode: string) => void) => () => void;
    };
    createOmniFishModeController: (sidebarRight: any) => {
      enterSidebarMode: (sessionId?: string) => string | null;
      enterFloatingMode: () => void;
      ensureSidebarTab: (sessionId: string) => void;
      handleSidebarTabClosed: (sessionId: string) => void;
    };
  };
}

describe('模式 store：默认浮动与 localStorage 持久化', () => {
  it('没有保存值时默认浮动；非法值也回退浮动', () => {
    const fresh = loadModeLogic(createWindowMock().window);
    expect(fresh.readOmniFishMode()).toBe('floating');

    const invalid = loadModeLogic(createWindowMock('something-else').window);
    expect(invalid.readOmniFishMode()).toBe('floating');
  });

  it('写入 sidebar 后刷新（重新创建 store）仍保持 sidebar；写回 floating 也持久化', () => {
    const { window, values } = createWindowMock();
    const api = loadModeLogic(window);
    expect(values.get('ofish.mode.v1')).toBeUndefined();

    api.writeOmniFishMode('sidebar');
    expect(values.get('ofish.mode.v1')).toBe('sidebar');
    expect(api.readOmniFishMode()).toBe('sidebar');

    // 模拟刷新：重新求值源码，store 读取同一份 localStorage。
    const refreshed = loadModeLogic(window);
    expect(refreshed.readOmniFishMode()).toBe('sidebar');

    refreshed.writeOmniFishMode('floating');
    expect(values.get('ofish.mode.v1')).toBe('floating');
    expect(loadModeLogic(window).readOmniFishMode()).toBe('floating');
  });

  it('store.set 会持久化并通知订阅者；localStorage 不可用时仍可切换', () => {
    const { window, values } = createWindowMock();
    const api = loadModeLogic(window);
    const store = api.createOmniFishModeStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.set('sidebar');
    expect(store.get()).toBe('sidebar');
    expect(values.get('ofish.mode.v1')).toBe('sidebar');
    expect(listener).toHaveBeenCalledWith('sidebar');

    unsubscribe();
    store.set('floating');
    expect(store.get()).toBe('floating');
    expect(listener).toHaveBeenCalledTimes(1);

    const unavailable = loadModeLogic({ localStorage: undefined });
    const fallbackStore = unavailable.createOmniFishModeStore();
    expect(fallbackStore.get()).toBe('floating');
    expect(() => fallbackStore.set('sidebar')).not.toThrow();
    expect(fallbackStore.get()).toBe('sidebar');
  });
});

function createSidebarRightMock(
  options: {
    sessionId?: string;
    noSession?: boolean;
    tabs?: { sessionId: string; tabId: string; kind: string }[];
  } = {},
) {
  const state = {
    sessionId: options.noSession === true ? null : (options.sessionId ?? 's1'),
    tabs: [...(options.tabs ?? [])],
  };
  const openTab = vi.fn((kind: string) => {
    if (state.sessionId !== null)
      state.tabs.push({ sessionId: state.sessionId, tabId: 'tab-' + state.tabs.length, kind });
  });
  const focus = vi.fn();
  const close = vi.fn((tabId: string) => {
    state.tabs = state.tabs.filter((tab) => tab.tabId !== tabId);
  });
  return {
    state,
    openTab,
    focus,
    close,
    sidebarRight: {
      mounted: { getSnapshot: () => state.sessionId ?? undefined },
      openTabs: { getSnapshot: () => [...state.tabs] },
      openTab,
      focus,
      close,
    },
  };
}

describe('模式切换控制器', () => {
  it('切到侧边栏：只打开 omni-fish 标签并写入模式；重复调用不重复建标签', () => {
    const api = loadModeLogic(createWindowMock().window);
    const mock = createSidebarRightMock();
    const controller = api.createOmniFishModeController(mock.sidebarRight);

    expect(controller.enterSidebarMode()).toBeNull();
    expect(mock.openTab).toHaveBeenCalledTimes(1);
    expect(mock.openTab).toHaveBeenCalledWith(api.SIDEBAR_TAB_KIND);
    expect(api.readOmniFishMode()).toBe('sidebar');

    controller.enterSidebarMode();
    expect(mock.openTab).toHaveBeenCalledTimes(1);
  });

  it('已有标签时切到侧边栏只聚焦，不再开新标签', () => {
    const api = loadModeLogic(createWindowMock().window);
    const mock = createSidebarRightMock({
      tabs: [{ sessionId: 's1', tabId: 'existing', kind: api.SIDEBAR_TAB_KIND }],
    });
    const controller = api.createOmniFishModeController(mock.sidebarRight);

    expect(controller.enterSidebarMode('s1')).toBeNull();
    expect(mock.openTab).not.toHaveBeenCalled();
    expect(mock.focus).toHaveBeenCalledWith('existing');
    expect(api.readOmniFishMode()).toBe('sidebar');
  });

  it('没有活动会话时拒绝切换并给出清晰错误，保持浮动模式', () => {
    const api = loadModeLogic(createWindowMock().window);
    const mock = createSidebarRightMock({ noSession: true, tabs: [] });
    const controller = api.createOmniFishModeController(mock.sidebarRight);

    const error = controller.enterSidebarMode();
    expect(error).toContain('没有活动会话');
    expect(mock.openTab).not.toHaveBeenCalled();
    expect(api.readOmniFishMode()).toBe('floating');
  });

  it('切回浮动：关闭当前会话的 omni-fish 标签，不碰其他标签，不结束通话', () => {
    const api = loadModeLogic(createWindowMock('sidebar').window);
    const mock = createSidebarRightMock({
      tabs: [
        { sessionId: 's1', tabId: 'omni-1', kind: api.SIDEBAR_TAB_KIND },
        { sessionId: 's1', tabId: 'browser-1', kind: 'browser' },
        { sessionId: 's2', tabId: 'omni-2', kind: api.SIDEBAR_TAB_KIND },
      ],
    });
    const controller = api.createOmniFishModeController(mock.sidebarRight);

    controller.enterFloatingMode();
    expect(api.readOmniFishMode()).toBe('floating');
    expect(mock.close).toHaveBeenCalledTimes(1);
    expect(mock.close).toHaveBeenCalledWith('omni-1');

    const controllerSource = extractLogicSource(['createOmniFishModeController']);
    expect(controllerSource).not.toContain('/api/omni-fish/v4/stop');
    expect(controllerSource).not.toContain('fetch(');
    expect(controllerSource).not.toContain('endCall');
  });

  it('ensureSidebarTab 仅在侧边栏模式、当前会话且没有标签时打开；关闭最后一个标签会回退浮动', () => {
    const api = loadModeLogic(createWindowMock('sidebar').window);
    const mock = createSidebarRightMock();
    const controller = api.createOmniFishModeController(mock.sidebarRight);

    controller.ensureSidebarTab('s1');
    expect(mock.openTab).toHaveBeenCalledTimes(1);
    controller.ensureSidebarTab('s1');
    expect(mock.openTab).toHaveBeenCalledTimes(1);

    controller.ensureSidebarTab('another-session');
    expect(mock.openTab).toHaveBeenCalledTimes(1);

    const twoTabs = createSidebarRightMock({
      tabs: [
        { sessionId: 's1', tabId: 'a', kind: api.SIDEBAR_TAB_KIND },
        { sessionId: 's1', tabId: 'b', kind: api.SIDEBAR_TAB_KIND },
      ],
    });
    const twoTabController = api.createOmniFishModeController(twoTabs.sidebarRight);
    twoTabController.handleSidebarTabClosed('s1');
    expect(api.readOmniFishMode()).toBe('sidebar');

    const singleTab = createSidebarRightMock({
      tabs: [{ sessionId: 's1', tabId: 'a', kind: api.SIDEBAR_TAB_KIND }],
    });
    const singleTabController = api.createOmniFishModeController(singleTab.sidebarRight);
    singleTabController.handleSidebarTabClosed('s1');
    expect(api.readOmniFishMode()).toBe('floating');
  });
});

// ---------------------------------------------------------------------------
// AST 结构断言。
// ---------------------------------------------------------------------------

describe('切换按钮：顶部栏与侧边栏面板头部', () => {
  it('提供「切换到侧边栏模式 / 切换到浮动模式」两个可访问标签', () => {
    expect(source).toContain("const SIDEBAR_MODE_LABEL = '切换到侧边栏模式';");
    expect(source).toContain("const FLOATING_MODE_LABEL = '切换到浮动模式';");
  });

  it('浮动顶部栏按钮有 type/aria-label/title/onClick', () => {
    const declaration = findVariableDeclaration('modeSwitchButton');
    expect(declaration, '缺少浮窗顶部栏的模式切换按钮').toBeDefined();
    const button = hCallsIn(declaration!.initializer!).find((call) => stringValue(call.arguments[0]) === 'button');
    expect(button, 'modeSwitchButton 应渲染 button').toBeDefined();
    const props = getPropsObject(button!);
    expect(props, '模式按钮应有 props').toBeDefined();
    expect(stringValue(getPropertyExpression(props!, 'type'))).toBe('button');
    expect(getPropertyExpression(props!, 'aria-label')?.getText(sourceFile)).toContain('MODE_LABEL');
    expect(getPropertyExpression(props!, 'title')?.getText(sourceFile)).toContain('MODE_LABEL');
    expect(getPropertyExpression(props!, 'onClick'), '模式按钮应可点击/键盘激活').toBeDefined();
  });

  it('侧边栏面板头部（title 槽）提供「切换到浮动模式」按钮', () => {
    const titleFunction = namedFunctions.get('OmniFishSidebarTitle');
    expect(titleFunction, '缺少 OmniFishSidebarTitle').toBeDefined();
    const button = hCallsIn(titleFunction!).find((call) => stringValue(call.arguments[0]) === 'button');
    expect(button, '侧边栏标题槽应渲染切换按钮').toBeDefined();
    const props = getPropsObject(button!);
    expect(stringValue(getPropertyExpression(props!, 'type'))).toBe('button');
    expect(getPropertyExpression(props!, 'aria-label')?.getText(sourceFile)).toContain('FLOATING_MODE_LABEL');
    expect(getPropertyExpression(props!, 'title')?.getText(sourceFile)).toContain('FLOATING_MODE_LABEL');
    expect(getPropertyExpression(props!, 'onClick')).toBeDefined();
    expect(getPropertyExpression(props!, 'onKeyDown')).toBeDefined();
    expect(stringValue(getPropertyExpression(props!, 'data-ofish-mode-switch'))).toBe('floating');
  });

  it('切换按钮通过 controller 切换模式，而不是调用通话结束', () => {
    const modeSwitch = findVariableDeclaration('modeSwitchButton')!.initializer!.getText(sourceFile);
    expect(modeSwitch).toContain('switchToSidebarMode');
    expect(modeSwitch).toContain('switchToFloatingMode');
    const titleFunction = namedFunctions.get('OmniFishSidebarTitle')!;
    expect(titleFunction.getText(sourceFile)).toContain('enterFloatingMode');
    const controllerSource = extractLogicSource(['createOmniFishModeController']);
    expect(controllerSource).not.toContain('/api/omni-fish/v4/stop');
  });
});

describe('侧边栏模式隐藏浮动 overlay，复用同一套核心能力', () => {
  const host = namedFunctions.get('OmniFishFloating')!;

  it('宿主组件在 sidebar 模式只返回 portal 或 null，不返回浮动根节点', () => {
    const branch = (() => {
      let found: ts.IfStatement | undefined;
      walk(host, (node) => {
        if (
          !found &&
          ts.isIfStatement(node) &&
          node.expression.getText(sourceFile).trim() === 'isSidebar' &&
          node.thenStatement.getText(sourceFile).includes('ReactDOM.createPortal')
        ) {
          found = node;
        }
      });
      return found;
    })();
    expect(branch, 'OmniFishFloating 应有 if (isSidebar) 的 portal 渲染分支').toBeDefined();
    const branchText = branch!.thenStatement.getText(sourceFile);
    expect(branchText).toContain('return null');
    expect(branchText).toContain('ReactDOM.createPortal');
    expect(branchText).not.toContain('ofish-floating');

    const portalCall = allCallsIn(host).find((call) => call.expression.getText(sourceFile) === 'ReactDOM.createPortal');
    expect(portalCall, '应使用 ReactDOM.createPortal 把常驻应用渲染进侧边栏').toBeDefined();
    expect(portalCall!.arguments[0].getText(sourceFile)).toBe('sidebarApp');
    expect(portalCall!.arguments[1].getText(sourceFile)).toBe('sidebarPortalTarget');
  });

  it('侧边栏应用使用 tab 栏与页面容器，不再渲染卡片堆叠', () => {
    const app = findVariableDeclaration('sidebarApp');
    expect(app, '缺少 sidebarApp 声明').toBeDefined();
    const root = hCallsIn(app!.initializer!).find((call) => hCallClassName(call).includes('ofish-sidebar-app'));
    expect(root, 'sidebarApp 应有侧边栏根节点').toBeDefined();
    const identifiers = collectIdentifiers(root!);
    for (const name of ['sidebarHeader', 'sidebarTabBar', 'sidebarPage', 'bottomBar']) {
      expect(identifiers, `侧边栏模式应包含 ${name}`).toContain(name);
    }
    expect(identifiers, '侧边栏模式不应再直接渲染浮动卡片堆叠').not.toContain('cards');
    const text = root!.getText(sourceFile);
    expect(text).not.toContain('ofish-floating');
    expect(text).not.toContain('ofish-float-card');
  });

  it('侧边栏模式强制展开（compact=false），浮动折叠/启动器不会出现在侧边栏', () => {
    const compact = findVariableDeclaration('compact');
    expect(compact, '缺少 compact 兼容层').toBeDefined();
    const initializer = compact!.initializer!.getText(sourceFile);
    expect(initializer).toContain('!isSidebar');
    expect(initializer).toContain('collapsed');
    // 收起态的启动器与任务角标都挂在 compact 条件上，侧边栏模式下不会出现。
    expect(source).toContain("(compact ? ' is-launcher ofish-orb-launcher' : '')");
    expect(source).toContain('compact && runningTasks.length > 0');
  });

  it('侧边栏模式仍包含通话控制、状态、orb、恢复聆听、消息与设置', () => {
    const chatPage = findVariableDeclaration('sidebarChatPage')!.getText(sourceFile);
    expect(chatPage).toContain('userLineBlock');
    expect(chatPage).toContain('chatPane');
    expect(chatPage).toContain('cameraPreview');
    expect(chatPage).toContain('contextMeter');
    const chatPane = findVariableDeclaration('chatPane')!.getText(sourceFile);
    expect(chatPane).toContain('orbArea');
    expect(chatPane).toContain('latestReplyBlock');
    const bottomBar = findVariableDeclaration('bottomBar')!.getText(sourceFile);
    expect(bottomBar).toContain('onMainClick');
    expect(bottomBar).toContain('结束通话');
    expect(source).toContain("soundMuted ? '恢复聆听' : '闭上耳朵'");
    expect(findVariableDeclaration('settingsPane')!.getText(sourceFile)).toContain('CUA');
    expect(findVariableDeclaration('messagesPane')!.getText(sourceFile)).toContain('taskList');
  });
});

describe('sidebar 标签注册与生命周期', () => {
  function callsNamed(name: string): ts.CallExpression[] {
    const calls: ts.CallExpression[] = [];
    walk(sourceFile, (node) => {
      if (ts.isCallExpression(node) && getCalleeName(node) === name) calls.push(node);
    });
    return calls;
  }

  function insideEffect(node: ts.Node): boolean {
    let current: ts.Node | undefined = node.parent;
    while (current) {
      if (
        ts.isCallExpression(current) &&
        ts.isPropertyAccessExpression(current.expression) &&
        current.expression.name.text === 'effect'
      ) {
        return true;
      }
      current = current.parent;
    }
    return false;
  }

  it('sidebarRightTabs 只注册一次，kind/id 固定且不允许重复标签', () => {
    const registrations = callsNamed('register').filter((call) =>
      call.expression.getText(sourceFile).includes('sidebarRightTabs'),
    );
    expect(registrations, '应且仅应注册一个 sidebar tab 类型').toHaveLength(1);
    const call = registrations[0];
    const props = getArgumentObject(call, 0);
    expect(props, 'tab 类型应有配置').toBeDefined();
    expect(getPropertyExpression(props!, 'id')?.getText(sourceFile)).toBe('SIDEBAR_TAB_ID');
    expect(getPropertyExpression(props!, 'kind')?.getText(sourceFile)).toBe('SIDEBAR_TAB_KIND');
    expect(unwrapExpression(getPropertyExpression(props!, 'multiple')!).kind).toBe(ts.SyntaxKind.FalseKeyword);
    expect(stringValue(getPropertyExpression(props!, 'priority'))).toBe('extension');
    expect(getPropertyExpression(props!, 'title'), 'tab 应有标题').toBeDefined();
    const guide = unwrapExpression(getPropertyExpression(props!, 'guide')!);
    expect(ts.isArrayLiteralExpression(guide), 'tab 应注册 guide 入口').toBe(true);
    expect(insideEffect(call), 'tab 类型注册应包在 ctx.effect 内').toBe(true);
  });

  it('body / title 各注册一次，key 与 id 一致，且通过 slots.inject 挂载', () => {
    for (const [slotName, component] of [
      ['sidebar.right.pane.tab', 'OmniFishSidebarBody'],
      ['sidebar.right.pane.tab.title', 'OmniFishSidebarTitle'],
    ] as const) {
      const registrations = callsNamed('register').filter((call) => {
        const props = getArgumentObject(call, 0);
        return props && stringValue(getPropertyExpression(props, 'name')) === slotName;
      });
      expect(registrations, `${slotName} 应只注册一次`).toHaveLength(1);
      const call = registrations[0];
      const props = getArgumentObject(call, 0)!;
      expect(getPropertyExpression(props, 'key')?.getText(sourceFile)).toBe('SIDEBAR_TAB_ID');
      expect(call.arguments[1]?.getText(sourceFile)).toBe(component);
      expect(insideEffect(call), `${slotName} 注册应包在 ctx.effect 内`).toBe(true);
    }
    expect(source).toContain("ctx.slots.inject('sidebar.right.pane.tab'");
    expect(source).toContain("ctx.slots.inject('sidebar.right.pane.tab.title'");
  });

  it('shell.overlay 只注册一次；模式切换不会重新注册 slot', () => {
    const overlays = callsNamed('register').filter((call) => {
      const props = getArgumentObject(call, 0);
      return props && stringValue(getPropertyExpression(props, 'name')) === 'shell.overlay';
    });
    expect(overlays).toHaveLength(1);
    expect(source).toContain("ctx.slots.inject('shell.overlay'");
    expect(source).toContain("'omni-fish.floating'");
  });

  it('模式控制器在 effect 中创建并清理，标签关闭处理器也会注销', () => {
    const call = allCallsIn(sourceFile).find(
      (node) => node.expression.getText(sourceFile) === 'registerCloseHandler.call',
    );
    expect(call, '应通过 sidebarRight.registerCloseHandler 处理标签关闭').toBeDefined();
    expect(insideEffect(call!), 'close handler 应在 effect 中注册').toBe(true);
    expect(source).toContain('if (omniFishModeController === controller) omniFishModeController = null;');
    expect(source).toContain('disposeCloseHandler');
  });
});
