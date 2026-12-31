/**
 * 侧边栏模式页面 tab 回归测试（源码 / AST 结构断言）。
 *
 * src/client.ts 是浏览器侧脚本，不能在 Node 里直接挂载 React；沿用项目现有做法，
 * 对 tab 语义、页面映射、单页挂载与日志轮询生命周期做语义断言。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const clientPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/client.ts');
const source = readFileSync(clientPath, 'utf8');
const sourceFile = ts.createSourceFile(clientPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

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

function hCallClassName(call: ts.CallExpression): string {
  const props = getPropsObject(call);
  if (!props) return '';
  const className = getPropertyExpression(props, 'className');
  if (!className) return '';
  const values: string[] = [];
  walk(className, (node) => {
    const value = stringValue(node as ts.Expression);
    if (value !== undefined) values.push(value);
  });
  return values.join(' ');
}

function collectIdentifiers(node: ts.Node): Set<string> {
  const names = new Set<string>();
  walk(node, (child) => {
    if (ts.isIdentifier(child)) names.add(child.text);
  });
  return names;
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

function variableText(name: string): string {
  const declaration = findVariableDeclaration(name);
  if (!declaration) throw new Error(`找不到变量 ${name}`);
  return declaration.getText(sourceFile);
}

function variableDeclarationText(name: string): string {
  const declaration = findVariableDeclaration(name);
  if (!declaration) throw new Error(`找不到变量 ${name}`);
  const statement = declaration.parent.parent;
  return statement.getText(sourceFile);
}

function expressionIdentifierName(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  const value = unwrapExpression(node);
  return ts.isIdentifier(value) ? value.text : undefined;
}

function extractConditionalBranches(expression: ts.Expression): {
  condition: string;
  whenTrue: ts.Expression;
  whenFalse: ts.Expression;
}[] {
  const branches: { condition: string; whenTrue: ts.Expression; whenFalse: ts.Expression }[] = [];
  let current: ts.Expression = unwrapExpression(expression);
  while (ts.isConditionalExpression(current)) {
    branches.push({
      condition: current.condition.getText(sourceFile),
      whenTrue: unwrapExpression(current.whenTrue),
      whenFalse: unwrapExpression(current.whenFalse),
    });
    current = unwrapExpression(current.whenFalse);
  }
  return branches;
}

describe('侧边栏 tab 定义与可访问性', () => {
  it('四个页面 tab（对话/消息/详情日志/设置）与默认对话页', () => {
    const tabsDeclaration = variableDeclarationText('SIDEBAR_TABS');
    const tabs = new Function(`${tabsDeclaration}; return SIDEBAR_TABS;`)() as { id: string; label: string }[];
    expect(tabs.map((tab) => tab.id)).toEqual(['chat', 'messages', 'logs', 'settings']);
    expect(tabs.map((tab) => tab.label)).toEqual(['对话', '消息', '详情日志', '设置']);
    expect(source).toContain("const DEFAULT_SIDEBAR_TAB = 'chat';");
    expect(source).toContain('const [sidebarTab, setSidebarTab] = useState(DEFAULT_SIDEBAR_TAB);');
  });

  it('tab 栏使用 tablist/tab 语义、aria-selected、aria-controls 与 roving tabindex', () => {
    const tabBar = variableText('sidebarTabBar');
    expect(tabBar).toContain("className: 'ofish-sidebar-tabs'");
    expect(tabBar).toContain("role: 'tablist'");
    expect(tabBar).toContain("'aria-label': 'omni-fish 侧边栏页面'");
    expect(tabBar).toContain("role: 'tab'");
    expect(tabBar).toContain("'aria-selected': selected");
    expect(tabBar).toContain("'aria-controls': SIDEBAR_TAB_PANEL_ID");
    expect(tabBar).toContain('tabIndex: selected ? 0 : -1');
    expect(tabBar).toContain('title: tab.label');
    expect(tabBar).toContain('onClick: () => setSidebarTab(tab.id)');
    expect(tabBar).toContain('onKeyDown: (event) => onSidebarTabKeyDown(event, index)');
    // 同一个 tabpanel 由当前 tab 标记 aria-labelledby，切换时只改引用。
    const page = variableText('sidebarPage');
    expect(page).toContain("role: 'tabpanel'");
    expect(page).toContain('id: SIDEBAR_TAB_PANEL_ID');
    expect(page).toContain("'aria-labelledby': 'ofish-sidebar-tab-' + sidebarTab");
  });

  it('键盘左右/Home/End 可切换并聚焦 tab', () => {
    const keyHandler = variableText('onSidebarTabKeyDown');
    expect(keyHandler).toContain('nextSidebarTabIndex(index, event.key, SIDEBAR_TABS.length)');
    expect(keyHandler).toContain('event.preventDefault()');
    expect(keyHandler).toContain('setSidebarTab(nextTab.id)');
    expect(keyHandler).toContain('element.focus()');

    const helperText = variableText('nextSidebarTabIndex');
    const next = new Function(`const ${helperText}; return nextSidebarTabIndex;`)() as (
      index: number,
      key: string,
      count: number,
    ) => number;
    expect(next(0, 'ArrowRight', 4)).toBe(1);
    expect(next(3, 'ArrowRight', 4)).toBe(0);
    expect(next(0, 'ArrowLeft', 4)).toBe(3);
    expect(next(2, 'Home', 4)).toBe(0);
    expect(next(1, 'End', 4)).toBe(3);
    expect(next(1, 'Enter', 4)).toBe(-1);
    expect(next(1, 'ArrowRight', 0)).toBe(-1);
  });

  it('窄侧栏下 tab 栏可横向滚动且 tab 不被压缩', () => {
    expect(source).toContain('.ofish-sidebar-app .ofish-sidebar-tabs');
    expect(source).toMatch(/\.ofish-sidebar-app \.ofish-sidebar-tabs \{[^}]*overflow-x: auto;/);
    expect(source).toMatch(/\.ofish-sidebar-app \.ofish-sidebar-tab \{[^}]*flex: 0 0 auto;/);
    expect(source).toMatch(/\.ofish-sidebar-app \.ofish-sidebar-tab \{[^}]*white-space: nowrap;/);
  });
});

describe('一次只挂载一个页面，底部通话栏常驻', () => {
  it('sidebarPageBody 是单个条件表达式，按当前 tab 选择页面', () => {
    const declaration = findVariableDeclaration('sidebarPageBody');
    expect(declaration, '缺少 sidebarPageBody').toBeDefined();
    const initializer = declaration!.initializer;
    expect(initializer, 'sidebarPageBody 应有初始值').toBeDefined();
    const branches = extractConditionalBranches(initializer!);
    expect(branches.map((branch) => branch.condition)).toEqual([
      "sidebarTab === 'messages'",
      "sidebarTab === 'logs'",
      "sidebarTab === 'settings'",
    ]);
    expect(expressionIdentifierName(branches[0].whenTrue)).toBe('messagesPane');
    expect(expressionIdentifierName(branches[1].whenTrue)).toBe('logsPane');
    expect(expressionIdentifierName(branches[2].whenTrue)).toBe('settingsPane');
    expect(expressionIdentifierName(branches[2].whenFalse)).toBe('sidebarChatPage');
    // 没有把所有页面同时包进数组/列表的写法；默认分支是对话页。
    expect(initializer!.getText(sourceFile)).not.toContain('[');
  });

  it('sidebarApp 复用底部通话栏与标题栏，页面区只引用一个 tabpanel', () => {
    const app = variableText('sidebarApp');
    const root = hCallsIn(findVariableDeclaration('sidebarApp')!.initializer!).find((call) =>
      hCallClassName(call).includes('ofish-sidebar-app'),
    );
    expect(root, 'sidebarApp 应有侧边栏根节点').toBeDefined();
    const identifiers = collectIdentifiers(root!);
    for (const name of ['sidebarHeader', 'sidebarTabBar', 'sidebarPage', 'bottomBar']) {
      expect(identifiers, `侧边栏应包含 ${name}`).toContain(name);
    }
    expect(identifiers, 'sidebarApp 不应再渲染浮动卡片堆叠').not.toContain('cards');
    expect(app).not.toContain('ofish-float-card');
    // 底部栏处于页面容器之外，切换 tab 不会卸载它。
    const shell = hCallsIn(root!).find((call) => hCallClassName(call).includes('ofish-sidebar-shell'));
    expect(shell, 'sidebarApp 应有 ofish-sidebar-shell').toBeDefined();
    const shellIdentifiers = collectIdentifiers(shell!);
    expect(shellIdentifiers).toContain('bottomBar');
    expect(shellIdentifiers).toContain('sidebarTabBar');
    expect(shellIdentifiers).toContain('sidebarPage');
  });

  it('对话页包含核心主界面；消息/设置页复用现有 pane', () => {
    const chatPage = variableText('sidebarChatPage');
    for (const name of ['userLineBlock', 'chatPane', 'cameraPreview', 'contextMeter']) {
      expect(chatPage, `对话页应包含 ${name}`).toContain(name);
    }
    const chatPane = variableText('chatPane');
    expect(chatPane).toContain('orbArea');
    expect(chatPane).toContain('latestReplyBlock');
    // 任务数角标：侧边栏模式放在对话页状态旁，浮动模式仍保持在顶部栏。
    expect(source).toContain('isSidebar ? runningTaskBadge : null');
    expect(source).toContain('sidebarHeader ? null : runningTaskBadge');
    expect(variableText('messagesPane')).toContain('taskList');
    expect(variableText('messagesPane')).toContain('rows.length > 0');
    expect(variableText('settingsPane')).toContain('CUA');
  });

  it('侧边栏标题栏保留模式切换按钮，卡片按钮只留给浮动模式', () => {
    expect(source).toContain('const sidebarHeader = renderHeader(true);');
    const header = variableText('renderHeader');
    expect(header).toContain('modeSwitchButton(!sidebarHeader)');
    expect(header).toContain("'ofish-open-messages'");
    expect(header).toContain("'ofish-open-logs'");
    expect(header).toContain("'ofish-open-settings'");
    expect(header).toMatch(/sidebarHeader\s*\?\s*null\s*:\s*cardButton\(/);
    expect(source).toContain('const topBar = renderHeader(false);');
  });

  it('对话页未激活时消息列表不滚动；日志页使用 logsPane', () => {
    expect(source).toContain("const visible = isSidebar ? sidebarTab === 'messages' : messagesOpen;");
    expect(source).toContain('const logsPane = h(DetailLogsPane);');
    expect(variableText('sidebarPageBody')).not.toContain('DetailLogsPane');
  });
});

describe('详情日志仅在「详情日志」tab 挂载，切走即卸载', () => {
  it('logsPane 只在 sidebarTab === logs 分支进入侧边栏页面树', () => {
    const branches = extractConditionalBranches(findVariableDeclaration('sidebarPageBody')!.initializer!);
    const logsBranch = branches.find((branch) => branch.condition === "sidebarTab === 'logs'");
    expect(logsBranch, '应有 sidebarTab === logs 分支').toBeDefined();
    expect(expressionIdentifierName(logsBranch!.whenTrue)).toBe('logsPane');
    // 侧边栏页面树只通过 sidebarPageBody 选择 logsPane；其他分支不含它。
    for (const branch of branches) {
      if (branch.condition === "sidebarTab === 'logs'") continue;
      expect(branch.whenTrue.getText(sourceFile)).not.toContain('logsPane');
    }
  });

  it('浮动模式仍使用独立详情日志卡片，侧边栏模式不渲染卡片', () => {
    expect(source).toContain('const logsCard = logsOpen');
    expect(source).toContain("h('div', { className: 'ofish-float-card-body' }, logsPane)");
    expect(variableText('sidebarApp')).not.toContain('logsCard');
    expect(variableText('messagesPane')).not.toContain('DetailLogsPane');
    expect(variableText('messagesPane')).not.toContain('logsPane');
  });

  it('DetailLogsPane 卸载清理 interval 并停止接口请求', () => {
    const pane = (() => {
      let found: ts.FunctionDeclaration | undefined;
      walk(sourceFile, (node) => {
        if (!found && ts.isFunctionDeclaration(node) && node.name?.text === 'DetailLogsPane') found = node;
      });
      return found!.getText(sourceFile);
    })();
    expect(pane).toContain('clearInterval(timer)');
    expect(pane).toContain('alive = false');
    expect(pane).toContain('return () => {');
    expect(pane).toContain('if (!auto) return undefined;');
  });
});

describe('浮动模式不受侧边栏 tab 影响', () => {
  it('浮动分支仍渲染顶部栏、上下文、底部栏、相机预览与卡片', () => {
    const floatingRoot = (() => {
      let found: ts.CallExpression | undefined;
      walk(sourceFile, (node) => {
        if (!found && ts.isCallExpression(node) && isHCall(node) && hCallClassName(node).includes('ofish-window')) {
          found = node;
        }
      });
      return found;
    })();
    expect(floatingRoot, '应保留浮动窗口根节点').toBeDefined();
    const identifiers = collectIdentifiers(floatingRoot!);
    for (const name of ['topBar', 'chatPane', 'contextMeter', 'bottomBar', 'cameraPreview', 'cards']) {
      expect(identifiers, `浮动模式应保留 ${name}`).toContain(name);
    }
    expect(source).toContain(
      "h('div', { className: 'ofish-float-cards', ref: cardsRef }, messagesCard, logsCard, settingsCard)",
    );
  });

  it('侧边栏 tab 切换不调用通话开始/结束接口', () => {
    const scope = [
      variableText('sidebarTabBar'),
      variableText('sidebarPageBody'),
      variableText('onSidebarTabKeyDown'),
      variableText('sidebarApp'),
    ].join('\n');
    expect(scope).not.toContain('/api/omni-fish/v4/start');
    expect(scope).not.toContain('/api/omni-fish/v4/stop');
    expect(scope).not.toContain('fetch(');
    expect(scope).not.toContain('onMainClick');
  });

  it('已连接时点击 orb 在侧边栏切到消息页，浮动模式仍打开消息卡片', () => {
    const openDetails = variableText('openDetailsFromOrb');
    expect(openDetails).toContain('isSidebar');
    expect(openDetails).toContain("setSidebarTab('messages')");
    expect(openDetails).toContain('setMessagesOpen(true)');
  });
});
