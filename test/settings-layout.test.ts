/**
 * 设置页布局回归测试。
 *
 * client.ts 是浏览器侧脚本（通过 `window.__ModuleLoader__` 注册，依赖 React 运行时），
 * 不能直接在 Node / Vitest 里 import 执行。这里不运行 React，只用 TypeScript 编译器 API
 * 解析 settingsPane 的子节点树，从语义上校验设置页卡片的顺序与合并关系：
 *
 *   服务连接（合并 endpoint + API Key） → 系统提示词 → CUA → 语音触发词 → 麦克风与摄像头权限 → 声音 → 脚注
 *
 * 断言都基于 AST（h 调用、Section 调用、props、input 节点），不依赖源码的空白/换行/引号风格。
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

// ---------------------------------------------------------------------------
// 变量解析：设置卡片可能先存进局部变量（再带进 settingsPane），这里按词法作用域
// 从内向外查找同名的 const/let 初始化表达式，并展开数组 / 展开运算符。
// ---------------------------------------------------------------------------

const declarationsByScope = new WeakMap<ts.Node, Map<string, ts.Expression>>();

function getDeclarationsInScope(scope: ts.Node): Map<string, ts.Expression> {
  const cached = declarationsByScope.get(scope);
  if (cached) return cached;

  const declarations = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    // 不进入嵌套函数，避免内部同名局部变量污染外层解析。
    if (node !== scope && isFunctionLikeNode(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      declarations.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collect);
  };
  collect(scope);

  declarationsByScope.set(scope, declarations);
  return declarations;
}

/** 从 from 所在位置向外逐层函数作用域查找 name 的初始化表达式。 */
function resolveIdentifierInitializer(name: string, from: ts.Node): ts.Expression | undefined {
  let current: ts.Node | undefined = from;
  while (current) {
    if (isFunctionLikeNode(current)) {
      const found = getDeclarationsInScope(current).get(name);
      if (found) return found;
    }
    current = current.parent;
  }
  return getDeclarationsInScope(sourceFile).get(name);
}

/** 展开设置容器顶层的普通表达式：数组字面量与 `...spread` 都摊平成同层子节点。 */
function expandTopLevelChild(expr: ts.Expression, seen: Set<string> = new Set()): ts.Expression[] {
  if (ts.isSpreadElement(expr)) return expandTopLevelChild(expr.expression, seen);

  const node = unwrapExpression(expr);
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((element) => expandTopLevelChild(element, seen));
  }
  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) return [node];
    const initializer = resolveIdentifierInitializer(node.text, node);
    if (!initializer) return [node];
    const next = new Set(seen);
    next.add(node.text);
    return expandTopLevelChild(initializer, next);
  }
  return [node];
}

// ---------------------------------------------------------------------------
// h(...) / Section(...) 的小工具
// ---------------------------------------------------------------------------

function getCalleeName(call: ts.CallExpression): string | undefined {
  const callee = unwrapExpression(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

function unwrapCall(node: ts.Expression): ts.CallExpression | undefined {
  const resolved = unwrapExpression(node);
  return ts.isCallExpression(resolved) ? resolved : undefined;
}

function isHCall(node: ts.Expression): node is ts.CallExpression {
  const call = unwrapCall(node);
  return call !== undefined && getCalleeName(call) === 'h';
}

function hCallTag(call: ts.CallExpression): string | undefined {
  const first = call.arguments[0];
  if (!first) return undefined;
  const node = unwrapExpression(first);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function getPropsObject(call: ts.CallExpression): ts.ObjectLiteralExpression | undefined {
  const candidate = call.arguments[1];
  if (!candidate) return undefined;
  const node = unwrapExpression(candidate);
  return ts.isObjectLiteralExpression(node) ? node : undefined;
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

function stringValue(expr: ts.Expression | undefined, seen: Set<string> = new Set()): string | undefined {
  if (!expr) return undefined;
  const node = unwrapExpression(expr);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) return undefined;
    const initializer = resolveIdentifierInitializer(node.text, node);
    if (!initializer) return undefined;
    const next = new Set(seen);
    next.add(node.text);
    return stringValue(initializer, next);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 语义判定：Section 卡片、endpoint 字段、API Key 输入框、脚注
// ---------------------------------------------------------------------------

/** 设置页里的卡片目前统一写成 h(Section, { title, ... }, ...children)。 */
function isSectionCall(node: ts.Expression): node is ts.CallExpression {
  if (!isHCall(node)) return false;
  const section = node.arguments[0] && unwrapExpression(node.arguments[0]);
  return section !== undefined && ts.isIdentifier(section) && section.text === 'Section';
}

function getSectionTitle(call: ts.CallExpression): string | undefined {
  const props = getPropsObject(call);
  if (!props) return undefined;
  return stringValue(getPropertyExpression(props, 'title'));
}

/**
 * 卡片正文里是否包含 endpoint 字段。除读取 input 的 `value: config.endpoint` 外，
 * 也接受可见标签文案（实时端点 / endpoint），这样重排或换控件都能识别。
 */
function sectionHasEndpointField(section: ts.Node): boolean {
  let found = false;
  walk(section, (node) => {
    if (found) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (/实时端点|endpoint/i.test(node.text)) found = true;
      return;
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'endpoint') {
      if (/\bconfig\b/.test(node.expression.getText(sourceFile))) found = true;
    }
  });
  return found;
}

/** API Key 输入框：密码 input，或 placeholder/value 指向 API Key 的 input。 */
function isApiKeyInput(node: ts.Expression): boolean {
  if (!isHCall(node)) return false;
  if (hCallTag(node) !== 'input') return false;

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

/** 脚注：ofish-footnote 容器，或那句“不写入配置文件”的说明文案。 */
function isFootnote(node: ts.Expression): boolean {
  let found = false;
  walk(node, (child) => {
    if (found) return;
    if (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) {
      if (child.text.includes('不写入配置文件')) found = true;
    }
    if (ts.isPropertyAssignment(child) && ts.isIdentifier(child.name) && child.name.text === 'className') {
      if (/ofish-footnote/.test(child.initializer.getText(sourceFile))) found = true;
    }
  });
  return found;
}

// ---------------------------------------------------------------------------
// 定位 settingsPane
// ---------------------------------------------------------------------------

function findSettingsPaneDeclaration(): ts.VariableDeclaration | undefined {
  let found: ts.VariableDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'settingsPane') {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

const settingsPaneDeclaration = findSettingsPaneDeclaration();
const settingsPaneInitializer = settingsPaneDeclaration?.initializer;
const settingsPaneRoot = settingsPaneInitializer && unwrapCall(settingsPaneInitializer);
if (!settingsPaneRoot || !isHCall(settingsPaneRoot)) {
  throw new Error('src/client.ts 里找不到 settingsPane 的 h(...) 初始化表达式');
}

// h('div', props, ...children)：props 存在则从第 2 个参数起是子节点，否则从第 1 个起。
const rootArguments = settingsPaneRoot.arguments;
const rootPropsIndex =
  rootArguments.length > 1 && ts.isObjectLiteralExpression(unwrapExpression(rootArguments[1])) ? 1 : 0;
const topLevelChildren = rootArguments.slice(rootPropsIndex + 1).flatMap((argument) => expandTopLevelChild(argument));

type SectionCard = {
  node: ts.CallExpression;
  title: string | undefined;
  /** 在 settingsPane 顶层的子节点序号。 */
  childIndex: number;
};

const sectionCards: SectionCard[] = topLevelChildren.flatMap((node, childIndex) => {
  if (!isSectionCall(node)) return [];
  return [{ node, title: getSectionTitle(node), childIndex }];
});

describe('settings tab layout', () => {
  it('存在 6 张顶层卡片，且顺序为 服务连接 → 系统提示词 → CUA · 桌面操作 → 语音触发词 → 麦克风与摄像头权限 → 声音', () => {
    expect(sectionCards.map((card) => card.title)).toHaveLength(6);

    const titles = sectionCards.map((card) => card.title ?? '');
    // 合并后的卡片仍以「服务连接」命名（允许带后缀，如“服务连接与 API Key”）。
    expect(titles[0]).toContain('服务连接');
    expect(titles.slice(1)).toEqual(['系统提示词', 'CUA · 桌面操作', '语音触发词', '麦克风与摄像头权限', '声音']);

    // 服务连接之后不允许再出现单独的 API Key 顶层卡片。
    expect(
      titles.filter((title, index) => index > 0 && /api\s*key/i.test(title)),
      'API Key 必须是服务连接卡片的一部分，而不是独立顶层卡片',
    ).toEqual([]);
  });

  it('endpoint 字段与 API Key 输入框合并在同一张服务连接卡片里，且所有卡片中只出现一次', () => {
    const cardsWithEndpoint = sectionCards.filter((card) => sectionHasEndpointField(card.node));
    const cardsWithApiKey = sectionCards.filter((card) => sectionHasApiKeyInput(card.node));

    expect(cardsWithEndpoint.map((card) => card.title)).toHaveLength(1);
    expect(cardsWithApiKey.map((card) => card.title)).toHaveLength(1);

    // 唯一同时含 endpoint 和 API Key 输入框的卡片，就是第一张「服务连接」。
    const mergedCards = sectionCards.filter(
      (card) => sectionHasEndpointField(card.node) && sectionHasApiKeyInput(card.node),
    );
    expect(mergedCards).toHaveLength(1);
    expect(mergedCards[0]).toBe(sectionCards[0]);
    expect(mergedCards[0].title).toContain('服务连接');

    // 其余卡片不应再携带 API Key 输入框或 endpoint 字段。
    for (const card of sectionCards.slice(1)) {
      expect(sectionHasApiKeyInput(card.node), `卡片「${card.title}」不应包含 API Key 输入框`).toBe(false);
      expect(sectionHasEndpointField(card.node), `卡片「${card.title}」不应包含 endpoint 字段`).toBe(false);
    }
  });

  it('声音是最后一张卡片，紧挨在脚注之前，脚注位于设置页末尾', () => {
    const footnoteIndexes = topLevelChildren.flatMap((node, index) =>
      isFootnote(node) && !isSectionCall(node) ? [index] : [],
    );
    expect(footnoteIndexes, '设置页应恰好有一个顶层脚注').toHaveLength(1);

    const footnoteIndex = footnoteIndexes[0];
    expect(footnoteIndex, '脚注应是 settingsPane 的最后一个顶层子节点').toBe(topLevelChildren.length - 1);

    const childrenBeforeFootnote = topLevelChildren.slice(0, footnoteIndex);
    expect(
      childrenBeforeFootnote.every((node) => isSectionCall(node)),
      '脚注之前只应存在设置卡片，不应再有其他顶层块',
    ).toBe(true);

    const voiceCard = sectionCards.find((card) => card.title === '声音');
    expect(voiceCard, '找不到「声音」卡片').toBeDefined();
    expect(sectionCards[sectionCards.length - 1]).toBe(voiceCard);
    expect(voiceCard!.childIndex, '「声音」必须紧邻脚注之前').toBe(footnoteIndex - 1);
  });
});
