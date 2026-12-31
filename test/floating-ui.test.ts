/**
 * 浮动窗口重构回归测试（静态源码 / AST 断言）。
 *
 * src/client.ts 是浏览器侧脚本，通过 `window.__ModuleLoader__` 注册并依赖 React 运行时，
 * 不能在 Node / Vitest 里直接 import 执行。因此这里不挂载 React，只用 TypeScript 编译器 API
 * 解析源码，对以下契约做语义断言：
 *
 *   - 插件通过 DSH 的 `shell.overlay` slot 注册浮动窗口，不再注册 sidebar 的 tab/body/title；
 *   - 存在浮动组件、orb 启动器与折叠（collapsed）状态；
 *   - 摄像头 / 屏幕共享控件在浮动层的 orb 控件区，而不再留在旧的底部通话栏；
 *   - 消息详情与设置是两张独立卡片；已有用户默认关闭，首次进入自动展开并打开设置；
 *     且不再作为顶层 tab 渲染；
 *   - 视频 / 屏幕共享状态默认关闭；
 *   - 设置卡片保留「服务连接（合并 API Key）→ 系统提示词 → 麦克风与摄像头权限 → 声音」的顺序。
 *
 * 覆盖边界（重要）：
 *   这些是**源码结构**断言，不是渲染 / 交互测试。它们能证明控件和状态写在预期的结构里，
 *   但不能证明点击后状态真的切换、浮窗真的能拖动、`shell.overlay` 实际渲染位置正确。
 *   样式（CSS 字符串）也无法验证。逐项行为仍需要浏览器端手工验证；若实现把内容抽到
 *   运行时动态生成的组件或外部模块，AST 断言可能识别不到。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const clientPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/client.ts');
const sourceFile = ts.createSourceFile(
  clientPath,
  readFileSync(clientPath, 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);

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

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function getPropertyExpression(object: ts.ObjectLiteralExpression, propertyName: string): ts.Expression | undefined {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && propertyNameText(property.name) === propertyName) {
      return property.initializer;
    }
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === propertyName) {
      return property.name;
    }
  }
  return undefined;
}

function stringLiteralText(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

// ---------------------------------------------------------------------------
// 基本解析工具：h(...) 调用、函数、变量、状态。
// ---------------------------------------------------------------------------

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

function getPropsObject(call: ts.CallExpression): ts.ObjectLiteralExpression | undefined {
  const candidate = call.arguments[1];
  if (!candidate) return undefined;
  const node = unwrapExpression(candidate);
  return ts.isObjectLiteralExpression(node) ? node : undefined;
}

function hCallClassName(call: ts.CallExpression): string {
  const props = getPropsObject(call);
  if (!props) return '';
  const expression = getPropertyExpression(props, 'className');
  if (!expression) return '';
  const strings = collectStrings(expression);
  return [...strings].join(' ');
}

function collectStrings(node: ts.Node): Set<string> {
  const strings = new Set<string>();
  walk(node, (child) => {
    const text = stringLiteralText(child);
    if (text !== undefined) strings.add(text);
  });
  return strings;
}

function collectIdentifiers(node: ts.Node): Set<string> {
  const identifiers = new Set<string>();
  walk(node, (child) => {
    if (ts.isIdentifier(child)) identifiers.add(child.text);
  });
  return identifiers;
}

// 文件名级别的 const/let 初始化表达式解析，供 slot 配置、标题等间接引用使用。
const initializers = new Map<string, ts.Expression>();
walk(sourceFile, (node) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    if (!initializers.has(node.name.text)) initializers.set(node.name.text, node.initializer);
  }
});

function resolveObjectLiteral(
  expr: ts.Expression | undefined,
  seen: Set<string> = new Set(),
): ts.ObjectLiteralExpression | undefined {
  if (!expr) return undefined;
  const node = unwrapExpression(expr);
  if (ts.isObjectLiteralExpression(node)) return node;
  if (ts.isIdentifier(node) && !seen.has(node.text)) {
    const initializer = initializers.get(node.text);
    if (!initializer) return undefined;
    const next = new Set(seen);
    next.add(node.text);
    return resolveObjectLiteral(initializer, next);
  }
  return undefined;
}

function stringValue(expr: ts.Expression | undefined, seen: Set<string> = new Set()): string | undefined {
  if (!expr) return undefined;
  const node = unwrapExpression(expr);
  const literal = stringLiteralText(node);
  if (literal !== undefined) return literal;
  if (ts.isIdentifier(node) && !seen.has(node.text)) {
    const initializer = initializers.get(node.text);
    if (!initializer) return undefined;
    const next = new Set(seen);
    next.add(node.text);
    return stringValue(initializer, next);
  }
  return undefined;
}

function getCallArgumentsStrings(call: ts.CallExpression): string[] {
  const strings: string[] = [];
  for (const argument of call.arguments) {
    const node = unwrapExpression(argument);
    const literal = stringLiteralText(node);
    if (literal !== undefined) strings.push(literal);
  }
  return strings;
}

function findCallsNamed(name: string): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  walk(sourceFile, (node) => {
    if (ts.isCallExpression(node) && getCalleeName(node) === name) calls.push(node);
  });
  return calls;
}

function findVariableDeclaration(name: string): ts.VariableDeclaration | undefined {
  let found: ts.VariableDeclaration | undefined;
  walk(sourceFile, (node) => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      found = node;
    }
  });
  return found;
}

// 组件函数：function Foo()，以及 const Foo = (...) => ... / function (...)。
const namedFunctions = new Map<string, FunctionLikeNode>();
walk(sourceFile, (node) => {
  if (ts.isFunctionDeclaration(node) && node.name) {
    namedFunctions.set(node.name.text, node);
    return;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    const initializer = unwrapExpression(node.initializer);
    if (isFunctionLikeNode(initializer)) namedFunctions.set(node.name.text, initializer);
  }
});

// ---------------------------------------------------------------------------
// 状态：const [name, setName] = useState(initial)。
// ---------------------------------------------------------------------------

type StateInfo = {
  name: string;
  initializer: ts.Expression | undefined;
  declaration: ts.VariableDeclaration;
};

function collectStates(): StateInfo[] {
  const states: StateInfo[] = [];
  walk(sourceFile, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isArrayBindingPattern(node.name) || !node.initializer) return;
    const initializer = unwrapExpression(node.initializer);
    if (!ts.isCallExpression(initializer) || getCalleeName(initializer) !== 'useState') return;
    const first = node.name.elements[0];
    if (!first || !ts.isBindingElement(first) || !ts.isIdentifier(first.name)) return;
    states.push({
      name: first.name.text,
      initializer: initializer.arguments[0],
      declaration: node,
    });
  });
  return states;
}

const states = collectStates();

function stateByName(name: string): StateInfo | undefined {
  return states.find((state) => state.name === name);
}

function isFalseLiteral(expr: ts.Expression | undefined): boolean {
  if (!expr) return false;
  return unwrapExpression(expr).kind === ts.SyntaxKind.FalseKeyword;
}

/** closed 默认值可以是 false / null / undefined / 空字符串。 */
function isClosedInitializer(expr: ts.Expression | undefined): boolean {
  if (!expr) return true;
  const node = unwrapExpression(expr);
  if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isIdentifier(node) && node.text === 'undefined') return true;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text === '';
  return false;
}

// ---------------------------------------------------------------------------
// slot 注册：查找 ctx.slots.register({ name: ... }, Component)。
// ---------------------------------------------------------------------------

type SlotRegistration = {
  slotName: string | undefined;
  component: ts.Expression | undefined;
  call: ts.CallExpression;
};

function findSlotRegistrations(): SlotRegistration[] {
  const registrations: SlotRegistration[] = [];
  walk(sourceFile, (node) => {
    if (!ts.isCallExpression(node) || getCalleeName(node) !== 'register') return;
    const options = resolveObjectLiteral(node.arguments[0]);
    if (!options) return;
    const name = stringValue(getPropertyExpression(options, 'name'));
    registrations.push({
      slotName: name,
      component: node.arguments[1],
      call: node,
    });
  });
  return registrations;
}

const slotRegistrations = findSlotRegistrations();

type OverlayComponent = {
  name: string;
  node: FunctionLikeNode;
  registration: SlotRegistration;
};

function findOverlayComponent(): OverlayComponent | undefined {
  const registration = slotRegistrations.find((entry) => entry.slotName === 'shell.overlay');
  if (registration && registration.component) {
    const component = unwrapExpression(registration.component);
    if (ts.isIdentifier(component)) {
      const node = namedFunctions.get(component.text);
      if (node) return { name: component.text, node, registration };
    }
    if (isFunctionLikeNode(component)) {
      return { name: '<inline>', node: component, registration };
    }
  }

  // 注册方式若被重构，仍尝试用命名约定定位浮动组件，便于其它断言给出更有意义的失败信息。
  for (const [name, node] of namedFunctions) {
    if (/float|overlay|launcher/i.test(name)) return { name, node, registration: registration! };
  }
  return undefined;
}

function requireOverlayComponent(): OverlayComponent {
  const component = findOverlayComponent();
  if (!component) {
    throw new Error('src/client.ts 里找不到通过 shell.overlay 注册的浮动组件（或命名匹配的浮动组件）');
  }
  return component;
}

// ---------------------------------------------------------------------------
// 函数调用图：从浮动组件可达的子组件 / 辅助函数，用于判断某段 UI 是否在浮动层里。
// ---------------------------------------------------------------------------

function referencedFunctionNodes(node: ts.Node): FunctionLikeNode[] {
  const referenced: FunctionLikeNode[] = [];
  walk(node, (child) => {
    if (!ts.isCallExpression(child)) return;
    const callee = unwrapExpression(child.expression);

    if (ts.isIdentifier(callee)) {
      if (callee.text === 'h') {
        const first = child.arguments[0];
        if (!first) return;
        const component = unwrapExpression(first);
        if (ts.isIdentifier(component)) {
          const target = namedFunctions.get(component.text);
          if (target) referenced.push(target);
        }
        return;
      }
      const target = namedFunctions.get(callee.text);
      if (target) referenced.push(target);
    }
  });
  return referenced;
}

function reachableFunctions(root: FunctionLikeNode): FunctionLikeNode[] {
  const reachable: FunctionLikeNode[] = [];
  const seen = new Set<ts.Node>();
  const queue: FunctionLikeNode[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    reachable.push(current);
    queue.push(...referencedFunctionNodes(current));
  }
  return reachable;
}

function reachableStrings(functions: FunctionLikeNode[]): Set<string> {
  const strings = new Set<string>();
  for (const fn of functions) {
    for (const value of collectStrings(fn)) strings.add(value);
  }
  return strings;
}

function hCallsIn(nodes: ts.Node[]): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  for (const node of nodes) {
    walk(node, (child) => {
      if (ts.isCallExpression(child) && isHCall(child)) calls.push(child);
    });
  }
  return calls;
}

function callExpressionsIn(nodes: ts.Node[]): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  for (const node of nodes) {
    walk(node, (child) => {
      if (ts.isCallExpression(child)) calls.push(child);
    });
  }
  return calls;
}

function containsFloatCardClass(node: ts.Node): boolean {
  return hCallsIn([node]).some((call) => /ofish-float-card/.test(hCallClassName(call)));
}

/** 取得 h(Component, ...) 的组件函数，或普通函数调用指向的函数。 */
function targetFunctionOfCall(call: ts.CallExpression): FunctionLikeNode | undefined {
  if (getCalleeName(call) === 'h') {
    const first = call.arguments[0];
    if (!first) return undefined;
    const component = unwrapExpression(first);
    return ts.isIdentifier(component) ? namedFunctions.get(component.text) : undefined;
  }
  const callee = unwrapExpression(call.expression);
  return ts.isIdentifier(callee) ? namedFunctions.get(callee.text) : undefined;
}

// ---------------------------------------------------------------------------
// 旧 sidebar tab 引用检测。
// ---------------------------------------------------------------------------

const FORBIDDEN_LEGACY_NAMES = ['sidebarRightTabs', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'];

function findForbiddenLegacyReferences(): string[] {
  const hits: string[] = [];
  walk(sourceFile, (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      for (const name of FORBIDDEN_LEGACY_NAMES) {
        if (node.text.includes(name)) hits.push(`string "${node.text}"`);
      }
      return;
    }
    if (ts.isIdentifier(node)) {
      if (FORBIDDEN_LEGACY_NAMES.includes(node.text)) hits.push(`identifier ${node.text}`);
      return;
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (FORBIDDEN_LEGACY_NAMES.some((name) => node.name.text === name)) {
        hits.push(`property access .${node.name.text}`);
      }
    }
  });
  return hits;
}

// ---------------------------------------------------------------------------
// 设置卡片契约的轻量 AST 读取（详细顺序断言见 test/settings-layout.test.ts）。
// ---------------------------------------------------------------------------

function sectionCallsIn(node: ts.Node): ts.CallExpression[] {
  const sections: ts.CallExpression[] = [];
  walk(node, (child) => {
    if (!ts.isCallExpression(child) || !isHCall(child)) return;
    const first = child.arguments[0];
    if (!first) return;
    const firstNode = unwrapExpression(first);
    if (ts.isIdentifier(firstNode) && firstNode.text === 'Section') sections.push(child);
  });
  return sections;
}

function getSectionTitle(call: ts.CallExpression): string | undefined {
  const props = getPropsObject(call);
  if (!props) return undefined;
  return stringValue(getPropertyExpression(props, 'title'));
}

function sectionHasEndpointField(section: ts.Node): boolean {
  let found = false;
  walk(section, (node) => {
    if (found) return;
    const text = stringLiteralText(node);
    if (text !== undefined && /实时端点|endpoint/i.test(text)) {
      found = true;
      return;
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'endpoint') {
      if (/\bconfig\b/.test(node.expression.getText(sourceFile))) found = true;
    }
  });
  return found;
}

function isApiKeyInput(node: ts.Expression): boolean {
  if (!isHCall(node)) return false;
  const first = node.arguments[0];
  if (!first || stringLiteralText(unwrapExpression(first)) !== 'input') return false;

  const props = getPropsObject(node);
  if (!props) return false;
  if (stringValue(getPropertyExpression(props, 'type')) === 'password') return true;

  const placeholder = getPropertyExpression(props, 'placeholder');
  if (placeholder && /api\s*key/i.test(placeholder.getText(sourceFile))) return true;

  const value = getPropertyExpression(props, 'value');
  return value !== undefined && /\bkeyValue\b/.test(value.getText(sourceFile));
}

function sectionHasApiKeyInput(section: ts.Node): boolean {
  let found = false;
  walk(section, (node) => {
    if (found) return;
    if (ts.isCallExpression(node) && isApiKeyInput(node)) found = true;
  });
  return found;
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

describe('浮动窗口注册（shell.overlay）', () => {
  it('插件通过 shell.overlay slot 注册浮动组件', () => {
    const overlayRegistrations = slotRegistrations.filter((entry) => entry.slotName === 'shell.overlay');
    expect(
      overlayRegistrations.length,
      '必须通过 ctx.slots.register({ name: "shell.overlay", ... }) 注册浮动窗口',
    ).toBeGreaterThan(0);

    const overlayInjects = findCallsNamed('inject').filter(
      (call) => stringValue(call.arguments[0]) === 'shell.overlay',
    );
    expect(
      overlayInjects.length,
      '应使用 ctx.slots.inject("shell.overlay", ...) 声明挂载点（DSH 的全局浮层 slot）',
    ).toBeGreaterThan(0);

    const overlay = requireOverlayComponent();
    expect(overlay.name).toMatch(/Float|Overlay|Launcher/i);
  });

  it('不再注册旧 sidebar 的 tab / body / title slot，也不再引用 sidebarRightTabs', () => {
    expect(findForbiddenLegacyReferences(), '源码中不应再残留 sidebarRightTabs / sidebar.right.pane.tab*').toEqual([]);

    const legacySlots = slotRegistrations.filter(
      (entry) => entry.slotName !== undefined && /sidebar|sidebarRightTabs/i.test(entry.slotName),
    );
    expect(legacySlots.map((entry) => entry.slotName)).toEqual([]);
  });

  it('插件 inject 列表包含 slots，且不再声明 sidebarRightTabs', () => {
    const injectArrays: ts.ArrayLiteralExpression[] = [];
    walk(sourceFile, (node) => {
      if (!ts.isPropertyAssignment(node) || propertyNameText(node.name) !== 'inject') return;
      const initializer = unwrapExpression(node.initializer);
      if (ts.isArrayLiteralExpression(initializer)) injectArrays.push(initializer);
    });

    expect(injectArrays.length, '找不到插件的 inject 数组').toBeGreaterThan(0);
    const injectStrings = injectArrays.flatMap((array) =>
      array.elements.flatMap((element) => {
        const literal = stringLiteralText(unwrapExpression(element));
        return literal === undefined ? [] : [literal];
      }),
    );

    expect(injectStrings).toContain('slots');
    expect(injectStrings).not.toContain('sidebarRightTabs');
    expect(injectStrings.some((name) => /sidebar\.right\.pane\.tab/.test(name))).toBe(false);
  });
});

describe('浮动窗口与启动器/最小化状态', () => {
  it('shell.overlay 注册的组件渲染 orb 与折叠启动器', () => {
    const floating = requireOverlayComponent();
    const functions = reachableFunctions(floating.node);
    const strings = reachableStrings(functions);

    expect(
      [...strings].some((value) => /ofish-orb-launcher/.test(value)),
      '浮动层应包含 orb 启动器（ofish-orb-launcher）',
    ).toBe(true);
    expect(
      [...strings].some((value) => /ofish-(float-)?orb/.test(value)),
      '浮动层应渲染 orb（ofish-orb / ofish-float-orb）',
    ).toBe(true);
  });

  it('存在 collapsed 折叠状态', () => {
    const collapsed = stateByName('collapsed');
    expect(collapsed, '缺少 collapsed / setCollapsed 状态，无法在启动器与浮窗间切换').toBeDefined();

    const floating = requireOverlayComponent();
    expect(
      collectIdentifiers(floating.node).has('collapsed'),
      '浮动组件应读取 collapsed 状态决定显示启动器还是窗口',
    ).toBe(true);
  });
});

describe('摄像头与屏幕共享控件位于浮动层', () => {
  const cameraLabel = /(打开|关闭)摄像头|^摄像头$/;
  const screenLabel = /(开始|停止)屏幕共享|^屏幕共享$/;

  it('两个控件都在浮动层的 orb 控件区渲染', () => {
    const floating = requireOverlayComponent();
    const functions = reachableFunctions(floating.node);
    const strings = reachableStrings(functions);

    expect(
      [...strings].some((value) => /ofish-orb-control/.test(value)),
      '浮动层应包含 ofish-orb-controls 控件区',
    ).toBe(true);
    expect(
      [...strings].some((value) => cameraLabel.test(value)),
      '浮动层应包含摄像头开关（打开摄像头 / 关闭摄像头）',
    ).toBe(true);
    expect(
      [...strings].some((value) => screenLabel.test(value)),
      '浮动层应包含屏幕共享开关（开始屏幕共享 / 停止屏幕共享）',
    ).toBe(true);
  });

  it('旧的底部通话栏不再包含摄像头 / 屏幕共享控件', () => {
    const bottomBars = hCallsIn([sourceFile]).filter((call) => /(^|\s)ofish-bottom(\s|$)/.test(hCallClassName(call)));
    const bottomStrings = new Set<string>();
    for (const bar of bottomBars) {
      for (const value of collectStrings(bar)) bottomStrings.add(value);
    }

    expect(
      [...bottomStrings].some((value) => cameraLabel.test(value)),
      '摄像头控件不应继续留在 ofish-bottom 底部栏',
    ).toBe(false);
    expect(
      [...bottomStrings].some((value) => screenLabel.test(value)),
      '屏幕共享控件不应继续留在 ofish-bottom 底部栏',
    ).toBe(false);
  });
});

describe('摄像头前摄/后摄选择', () => {
  it('cameraFacing 默认 user，并在 user / environment 间切换', () => {
    const facing = stateByName('cameraFacing');
    expect(facing, '缺少 cameraFacing 状态').toBeDefined();
    expect(stringLiteralText(unwrapExpression(facing!.initializer!))).toBe('user');
    expect(sourceFile.text).toMatch(/const next = previous === 'user' \? 'environment' : 'user';/);
  });

  it('用 facingMode ideal 请求摄像头，并枚举 videoinput 判断单摄像头', () => {
    expect(sourceFile.text).toMatch(/facingMode: \{ ideal: facing \}/);
    expect(sourceFile.text).toContain('navigator.mediaDevices.enumerateDevices()');
    expect(sourceFile.text).toMatch(/device\.kind === 'videoinput'/);
    expect(sourceFile.text).toMatch(/cameraDeviceCount === 1/);
  });

  it('浮动层显示当前前摄/后摄选择，单摄像头时禁用并提示', () => {
    const floating = requireOverlayComponent();
    const strings = reachableStrings(reachableFunctions(floating.node));
    expect([...strings]).toContain('前摄');
    expect([...strings]).toContain('后摄');
    expect([...strings].some((value) => /只有一个摄像头/.test(value))).toBe(true);
    expect(sourceFile.text).toMatch(/const facingDisabled = singleCamera \|\| cameraSwitching;/);
    expect(sourceFile.text).toMatch(/disabled: facingDisabled/);
  });

  it('切换前先停掉旧摄像头流/定时器，失败时回退原朝向', () => {
    const fn = namedFunctions.get('switchCameraFacing');
    expect(fn, '缺少 switchCameraFacing 实现').toBeDefined();
    const text = sourceFile.text.slice(fn!.getStart(), fn!.getEnd());
    expect(text).toMatch(/if \(camRef\.current\) stopCamera\(\);/);
    expect(text).toMatch(/const result = await startCamera\(\);/);
    expect(text).toMatch(/cameraFacingRef\.current = previous;/);
    expect(text).toContain('已恢复为');
  });

  it('只有前摄预览镜像，后摄与上行帧不镜像', () => {
    expect(sourceFile.text).toMatch(/\.ofish-cam-video\.is-mirrored \{ transform: scaleX\(-1\); \}/);
    expect(sourceFile.text).toMatch(
      /className: 'ofish-cam-video' \+ \(cameraFacing === 'user' \? ' is-mirrored' : ''\)/,
    );
    const startFn = namedFunctions.get('startCamera');
    expect(startFn, '缺少 startCamera 实现').toBeDefined();
    const text = sourceFile.text.slice(startFn!.getStart(), startFn!.getEnd());
    expect(text).not.toContain('scaleX');
  });
});

describe('消息详情与设置的默认态（首次进入自动显示设置）', () => {
  it('messagesOpen 默认 false；无 localStorage 偏好时直接展开并打开 settingsOpen', () => {
    const messages = stateByName('messagesOpen');
    expect(messages, '缺少 messagesOpen 状态').toBeDefined();
    expect(isClosedInitializer(messages!.initializer), 'messagesOpen 的初始值必须是 false').toBe(true);

    const settings = stateByName('settingsOpen');
    expect(settings, '缺少 settingsOpen 状态').toBeDefined();
    expect(sourceFile.text, '需要检测 localStorage 中的 FLOAT_PREFS_KEY 来判断首次进入').toMatch(
      /function hasStoredFloatingPrefs\(\)/,
    );
    expect(sourceFile.text, '首次进入时应把 settingsOpen 初始化为真').toMatch(/useState\(firstRun\)/);
    expect(sourceFile.text, '首次进入时应展开浮窗').toMatch(
      /useState\(firstRun \? false : initialPrefs\.collapsed !== false\)/,
    );
    expect(sourceFile.text, '已有用户仍需恢复原有的卡片默认关闭/设置开关').toMatch(
      /initialPrefs\.settingsOpen === true/,
    );
  });

  it('两个卡片有各自的浮层卡片 surface（ofish-float-card），并引用各自的 pane', () => {
    const floating = requireOverlayComponent();
    const functions = reachableFunctions(floating.node);
    const allHcalls = hCallsIn(functions);

    const directCardCalls = allHcalls.filter((call) => /ofish-float-card/.test(hCallClassName(call)));
    const cardFunctions = functions.filter((fn) => containsFloatCardClass(fn));

    expect(directCardCalls.length + cardFunctions.length, '浮动层应渲染 ofish-float-card 卡片').toBeGreaterThan(0);

    // 卡片可能直接内联为 h('section', { className: 'ofish-float-card' }, ...)，
    // 也可能抽成辅助函数 / 组件并在调用处传入标题与 pane。这里同时收集：
    //   1. 带 ofish-float-card 的 h 调用；
    //   2. 自身包含 ofish-float-card 的函数；
    //   3. 调用上述函数的调用点（标题、pane 往往在调用点传入）。
    const candidates: ts.Node[] = [...directCardCalls, ...cardFunctions];
    for (const call of callExpressionsIn(functions)) {
      const target = targetFunctionOfCall(call);
      if (target && containsFloatCardClass(target)) candidates.push(call);
    }
    const uniqueCandidates = [...new Set(candidates)];

    const cardFor = (title: string, paneName: string) =>
      uniqueCandidates.find((node) => collectStrings(node).has(title) && collectIdentifiers(node).has(paneName));

    const messagesCard = cardFor('消息详情', 'messagesPane');
    const settingsCard = cardFor('设置', 'settingsPane');

    expect(messagesCard, '找不到包含标题「消息详情」并渲染 messagesPane 的浮动卡片').toBeDefined();
    expect(settingsCard, '找不到包含标题「设置」并渲染 settingsPane 的浮动卡片').toBeDefined();
    expect(messagesCard, '消息详情与设置应是两张不同的卡片').not.toBe(settingsCard);

    // 两张 pane 仍然存在且各自是独立的 h(...) 根节点。
    for (const paneName of ['messagesPane', 'settingsPane']) {
      const declaration = findVariableDeclaration(paneName);
      expect(declaration, `缺少 ${paneName} 声明`).toBeDefined();
      expect(
        declaration!.initializer && isHCall(declaration!.initializer),
        `${paneName} 应是独立的 h(...) 渲染树`,
      ).toBe(true);
    }
  });

  it('消息详情 / 设置不再作为顶层 tab 注册或渲染', () => {
    const cardLabels = new Set(['消息详情', '设置']);

    const tabBtnWithCards = findCallsNamed('tabBtn').filter((call) =>
      getCallArgumentsStrings(call).some((value) => cardLabels.has(value)),
    );
    expect(
      tabBtnWithCards.map((call) => getCallArgumentsStrings(call)),
      '不应再通过 tabBtn(...) 渲染消息详情 / 设置 tab',
    ).toEqual([]);

    const roleTabWithCards = hCallsIn([sourceFile]).filter((call) => {
      const props = getPropsObject(call);
      if (!props) return false;
      if (stringValue(getPropertyExpression(props, 'role')) !== 'tab') return false;
      const strings = collectStrings(call);
      return [...cardLabels].some((label) => strings.has(label));
    });
    expect(roleTabWithCards.length, '消息详情 / 设置不应带有 role="tab" 的 tab 控件').toBe(0);

    const legacyTabLists = hCallsIn([sourceFile]).filter((call) => /(^|\s)ofish-tabs(\s|$)/.test(hCallClassName(call)));
    expect(legacyTabLists.length, '旧的 ofish-tabs 顶部 tab 容器不应再渲染').toBe(0);
  });
});

describe('上下文用量位于玻璃球通话主页面', () => {
  const overlay = requireOverlayComponent();
  const functions = reachableFunctions(overlay.node);
  const hCalls = hCallsIn(functions);

  it('不再渲染在消息详情卡片或 messagesPane 中', () => {
    const messagesPane = findVariableDeclaration('messagesPane');
    expect(messagesPane, '缺少 messagesPane 声明').toBeDefined();
    expect(collectIdentifiers(messagesPane!), '上下文用量不应继续作为 messagesPane 的渲染内容').not.toContain(
      'contextMeter',
    );

    const messagesCard = hCalls.find(
      (call) => hCallClassName(call) === 'ofish-float-card' && collectStrings(call).has('消息详情'),
    );
    expect(messagesCard, '找不到消息详情浮动卡片').toBeDefined();
    expect(collectIdentifiers(messagesCard!), '消息详情卡片不应引用上下文用量').not.toContain('contextMeter');
  });

  it('在展开态渲染于 chatPane 与 bottomBar 之间（结束通话按钮上方）', () => {
    const shell = hCalls.find((call) => hCallClassName(call) === 'ofish-window-shell');
    expect(shell, '找不到 .ofish-window-shell 主页面').toBeDefined();

    const children = shell!.arguments.slice(2);
    const childIndexOf = (identifier: string) => children.findIndex((arg) => collectIdentifiers(arg).has(identifier));

    const chatIndex = childIndexOf('chatPane');
    const contextIndex = childIndexOf('contextMeter');
    const bottomIndex = childIndexOf('bottomBar');

    expect(chatIndex, '主页面应渲染 chatPane').toBeGreaterThanOrEqual(0);
    expect(contextIndex, '主页面应渲染 contextMeter').toBeGreaterThanOrEqual(0);
    expect(bottomIndex, '主页面应渲染 bottomBar').toBeGreaterThanOrEqual(0);
    expect(contextIndex, '上下文用量应位于 chatPane 之后').toBeGreaterThan(chatIndex);
    expect(contextIndex, '上下文用量应位于 bottomBar（结束通话按钮）之前').toBeLessThan(bottomIndex);

    // 收起态不渲染，避免在小浮窗里撑开空间。
    expect(children[contextIndex].getText(sourceFile), '上下文用量只能在展开态渲染').toMatch(
      /!\s*collapsed\s*\?\s*contextMeter\s*:\s*null/,
    );
  });

  it('保留百分比、80% 标记线、token 信息、来源与整理中状态，并适配主窗口宽度', () => {
    const contextMeter = findVariableDeclaration('contextMeter');
    expect(contextMeter, '缺少 contextMeter 声明').toBeDefined();
    const meterText = contextMeter!.getText(sourceFile);

    expect(meterText).toContain('ofish-context-percent');
    expect(meterText).toContain('80% 自动整理');
    expect(meterText).toContain('formatContextTokens');
    expect(meterText).toContain('contextSourceLabel');
    expect(meterText).toContain('正在整理上下文…');
    expect(meterText).toContain('ofish-context--main');
    expect(sourceFile.text).toContain('.ofish-context--main {');
  });
});

describe('浮窗重开不重置已有状态', () => {
  it('挂载时复用最近一次 /status 快照，轮询更新时同步写入快照', () => {
    expect(sourceFile.text).toMatch(/let lastStatusSnapshot: any = null;/);
    expect(sourceFile.text).toMatch(/useState\(\s*\(\)\s*=>\s*lastStatusSnapshot \?\?/);
    expect(sourceFile.text).toMatch(/lastStatusSnapshot = s;\s*setStatus\(s\);/);
    expect(sourceFile.text).toMatch(/useState\(lastStatusSnapshot !== null\)/);
  });
});

describe('默认音视频状态', () => {
  it('video 与 screenOn 默认都是 false', () => {
    for (const name of ['video', 'screenOn']) {
      const state = stateByName(name);
      expect(state, `缺少 ${name} 状态`).toBeDefined();
      expect(isFalseLiteral(state!.initializer), `${name} 的默认值必须是 false`).toBe(true);
    }
  });
});

describe('设置卡片契约保持', () => {
  it('settingsPane 是五张 Section 卡片：服务连接 → 系统提示词 → CUA · 桌面操作 → 麦克风与摄像头权限 → 声音', () => {
    const settingsDeclaration = findVariableDeclaration('settingsPane');
    expect(settingsDeclaration, '找不到 settingsPane 声明').toBeDefined();

    const sections = sectionCallsIn(settingsDeclaration!);
    const titles = sections.map(getSectionTitle);

    expect(titles, '设置页应保留 5 张 Section 卡片').toHaveLength(5);
    expect(titles[0]).toContain('服务连接');
    expect(titles.slice(1)).toEqual(['系统提示词', 'CUA · 桌面操作', '麦克风与摄像头权限', '声音']);
    expect(
      titles.filter((title, index) => index > 0 && /api\s*key/i.test(title ?? '')),
      'API Key 必须合并进服务连接卡片，而不是独立卡片',
    ).toEqual([]);
  });

  it('服务连接卡片同时包含 endpoint 与 API Key 输入框，其它卡片不再包含', () => {
    const settingsDeclaration = findVariableDeclaration('settingsPane');
    const sections = settingsDeclaration ? sectionCallsIn(settingsDeclaration) : [];
    expect(sections.length).toBeGreaterThan(0);

    expect(sectionHasEndpointField(sections[0]), '第一张卡片（服务连接）应包含 endpoint').toBe(true);
    expect(sectionHasApiKeyInput(sections[0]), '第一张卡片（服务连接）应包含 API Key 输入框').toBe(true);

    for (const section of sections.slice(1)) {
      expect(sectionHasEndpointField(section), `卡片「${getSectionTitle(section)}」不应包含 endpoint`).toBe(false);
      expect(sectionHasApiKeyInput(section), `卡片「${getSectionTitle(section)}」不应包含 API Key 输入框`).toBe(false);
    }
  });
});
