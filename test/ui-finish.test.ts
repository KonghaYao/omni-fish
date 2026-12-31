/**
 * Pending floating-UI fixes（静态源码 / 内联 CSS 断言）。
 *
 * 覆盖四类回归需求：
 *   1. 右上角展开角标默认隐藏，只在 orb 的 hover / focus 时出现；
 *   2. 最新用户 / 任务文本作为浮窗外的一行字幕显示，4 秒后自动消失；
 *   3. 浮窗位置与尺寸针对 overlay frame 做裁剪 / 夹紧防御；
 *   4. orb 通过 AnalyserNode 读取实时音量 / 频率并驱动缩放。
 *
 * src/client.ts 是浏览器脚本，不能直接在 Node / Vitest 里执行；这里只解析源码与
 * `CSS` 模板里的规则，不挂载 React、不运行 WebAudio。因此这些断言能证明“结构与接线
 * 存在”，不能证明真实浏览器中的视觉结果、z-index 层级、焦点转移或音量采样精度。
 * 实现若把逻辑抽到外部模块、使用动态生成的 class 名，或换用非 AnalyserNode 的音频
 * 方案，断言可能需要随实现调整。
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
const sourceText = sourceFile.text;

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

function stringLiteralText(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function collectIdentifiers(node: ts.Node): Set<string> {
  const identifiers = new Set<string>();
  walk(node, (child) => {
    if (ts.isIdentifier(child)) identifiers.add(child.text);
  });
  return identifiers;
}

function collectStrings(node: ts.Node): Set<string> {
  const strings = new Set<string>();
  walk(node, (child) => {
    const text = stringLiteralText(child);
    if (text !== undefined) strings.add(text);
  });
  return strings;
}

// ---------------------------------------------------------------------------
// 内联 CSS：抽取 `const CSS = \`...\`` 的规则。
// ---------------------------------------------------------------------------

function readInlineCss(): string {
  let css: string | undefined;
  walk(sourceFile, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.name.text !== 'CSS') return;
    const initializer = node.initializer ? unwrapExpression(node.initializer) : undefined;
    if (initializer && ts.isNoSubstitutionTemplateLiteral(initializer)) css = initializer.text;
  });
  if (css === undefined) throw new Error('src/client.ts 里找不到 CSS 模板字符串');
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

type CssRule = { selector: string; declarations: string };

const CSS_RULES: CssRule[] = (() => {
  const css = readInlineCss();
  const rules: CssRule[] = [];
  const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = rulePattern.exec(css)) !== null) {
    rules.push({ selector: match[1].trim(), declarations: match[2] });
  }
  return rules;
})();

function cssRulesForClass(className: string): CssRule[] {
  return CSS_RULES.filter((rule) => rule.selector.includes('.' + className));
}

const HIDDEN_DECLARATION =
  /opacity\s*:\s*(?:0|0?\.0+)\b|visibility\s*:\s*hidden\b|display\s*:\s*none\b|transform\s*:\s*scale\(\s*(?:0|0?\.0+)\s*\)/i;
const SHOWN_DECLARATION =
  /opacity\s*:\s*(?:1|1\.0+|0?\.\d+)\b|visibility\s*:\s*visible\b|display\s*:\s*(?!none\b)[a-z-]+|transform\s*:\s*(?:none|scale\(\s*(?:1|1\.0+|0?\.\d+)\s*\))/i;

// ---------------------------------------------------------------------------
// h(...) 调用与 class 名读取。
// ---------------------------------------------------------------------------

function getCalleeName(call: ts.CallExpression): string | undefined {
  const callee = unwrapExpression(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

function isHCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && getCalleeName(node) === 'h';
}

function getPropsObject(call: ts.CallExpression): ts.ObjectLiteralExpression | undefined {
  const candidate = call.arguments[1];
  if (!candidate) return undefined;
  const node = unwrapExpression(candidate);
  return ts.isObjectLiteralExpression(node) ? node : undefined;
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

function hCallClassName(call: ts.CallExpression): string {
  const props = getPropsObject(call);
  if (!props) return '';
  const expression = getPropertyExpression(props, 'className');
  if (!expression) return '';
  return [...collectStrings(expression)].join(' ');
}

function hCallsIn(node: ts.Node): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  walk(node, (child) => {
    if (isHCall(child)) calls.push(child);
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

// ---------------------------------------------------------------------------
// 1. 右上角展开角标：默认隐藏，hover / focus 才显示。
// ---------------------------------------------------------------------------

describe('右上角展开角标（仅 hover / focus 显示）', () => {
  const badgeRules = cssRulesForClass('ofish-launcher-badge');

  it('ofish-launcher-badge 的 CSS 默认隐藏', () => {
    expect(badgeRules.length, '找不到 .ofish-launcher-badge 的 CSS 规则').toBeGreaterThan(0);
    const hidingRules = badgeRules.filter((rule) => HIDDEN_DECLARATION.test(rule.declarations));
    expect(
      hidingRules.map((rule) => rule.selector),
      '角标默认应不可见（opacity: 0 / visibility: hidden / display: none 之一）',
    ).not.toEqual([]);
  });

  it('hover 与 focus 选择器各自把角标揭示出来', () => {
    const hoverRules = badgeRules.filter(
      (rule) => /:hover\b/.test(rule.selector) && SHOWN_DECLARATION.test(rule.declarations),
    );
    const focusRules = badgeRules.filter(
      (rule) => /:focus(?:-visible|-within)?\b/.test(rule.selector) && SHOWN_DECLARATION.test(rule.declarations),
    );

    expect(
      hoverRules.map((rule) => rule.selector),
      '应有 hover 规则（例如 .ofish-orb-wrap:hover .ofish-launcher-badge）把角标显示出来',
    ).not.toEqual([]);
    expect(
      focusRules.map((rule) => rule.selector),
      '应有 focus / focus-visible / focus-within 规则把角标显示出来',
    ).not.toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. 收起态用户 / 任务文本：role 选择器 + orb 下方可见的 caption。
// ---------------------------------------------------------------------------

type RoleSelection = { node: ts.Node; roles: Set<string> };

function isRoleAccess(node: ts.Expression): boolean {
  const expression = unwrapExpression(node);
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text === 'role';
  if (ts.isElementAccessExpression(expression)) {
    const argument = expression.argumentExpression;
    return !!argument && stringLiteralText(unwrapExpression(argument)) === 'role';
  }
  return ts.isIdentifier(expression) && expression.text === 'role';
}

function roleLiterals(node: ts.Node, skipNestedFunctions: boolean): Set<string> {
  const roles = new Set<string>();
  const visit = (current: ts.Node): void => {
    if (skipNestedFunctions && current !== node && isFunctionLikeNode(current)) return;
    if (ts.isBinaryExpression(current)) {
      for (const [left, right] of [
        [current.left, current.right],
        [current.right, current.left],
      ] as const) {
        if (!isRoleAccess(left)) continue;
        const role = stringLiteralText(unwrapExpression(right));
        if (role !== undefined) roles.add(role);
      }
    }
    if (ts.isCallExpression(current)) {
      const callee = unwrapExpression(current.expression);
      if (ts.isPropertyAccessExpression(callee) && ['includes', 'has', 'indexOf'].includes(callee.name.text)) {
        if (current.arguments.some((argument) => isRoleAccess(argument))) {
          for (const argument of current.arguments) {
            const target = unwrapExpression(argument);
            if (ts.isArrayLiteralExpression(target)) {
              for (const element of target.elements) {
                const role = stringLiteralText(unwrapExpression(element));
                if (role !== undefined) roles.add(role);
              }
            }
          }
        }
      }
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return roles;
}

function directIdentifiers(node: ts.Node): Set<string> {
  const identifiers = new Set<string>();
  const visit = (current: ts.Node): void => {
    if (current !== node && isFunctionLikeNode(current)) return;
    if (ts.isIdentifier(current)) identifiers.add(current.text);
    ts.forEachChild(current, visit);
  };
  visit(node);
  return identifiers;
}

const TRANSCRIPT_SELECTION_METHODS = new Set([
  'find',
  'findLast',
  'filter',
  'some',
  'every',
  'reduce',
  'reduceRight',
  'map',
  'flatMap',
  'at',
  'slice',
  'reverse',
  'toReversed',
  'sort',
  'toSorted',
  'forEach',
]);

function isIIFECall(call: ts.CallExpression): boolean {
  const callee = unwrapExpression(call.expression);
  return ts.isArrowFunction(callee) || ts.isFunctionExpression(callee);
}

function findTranscriptRoleSelectors(): RoleSelection[] {
  const selections: RoleSelection[] = [];
  const pushSelection = (node: ts.Node, roles: Set<string>): void => {
    if (roles.size > 0) selections.push({ node, roles });
  };

  walk(sourceFile, (node) => {
    // 形式一：(() => { ... transcript ... role ... })() 或命名 helper。
    if (isFunctionLikeNode(node) && directIdentifiers(node).has('transcript')) {
      pushSelection(node, roleLiterals(node, true));
    }
    // 形式二：transcript.findLast((m) => m.role === 'user') —— role 比较在回调里，
    // 回调本身不直接引用 transcript，因此检查承载它的调用表达式。
    // 只认 IIFE 与数组选择方法，避免把 window.__ModuleLoader__.load({...}) 这种
    // 包住整个文件的祖先调用误判成选择器。
    if (ts.isCallExpression(node) && collectIdentifiers(node).has('transcript')) {
      const callee = unwrapExpression(node.expression);
      const isSelectionCall =
        isIIFECall(node) ||
        (ts.isPropertyAccessExpression(callee) && TRANSCRIPT_SELECTION_METHODS.has(callee.name.text));
      if (isSelectionCall) pushSelection(node, roleLiterals(node, false));
    }
  });
  return selections;
}

describe('收起态用户 / 任务文本提示', () => {
  it('transcript 的最新消息选择器接受 user / task 角色', () => {
    const selectors = findTranscriptRoleSelectors();
    const acceptedRoles = new Set([...selectors].flatMap((selection) => [...selection.roles]));
    expect(
      acceptedRoles.has('user') || acceptedRoles.has('task'),
      `应新增 user / task 的最新文本选择逻辑；当前 transcript 选择器只识别 ${[...acceptedRoles].join(', ') || '（无）'}`,
    ).toBe(true);
  });

  it('最新用户 / 任务文本作为浮窗外的一行字幕显示，并 4 秒后自动消失', () => {
    const lineCalls = hCallsIn(sourceFile).filter((call) => /(^|\s)ofish-user-line(\s|$)/.test(hCallClassName(call)));
    expect(lineCalls, '应渲染 ofish-user-line 字幕').toHaveLength(1);

    let ancestor: ts.Node | undefined = lineCalls[0].parent;
    let insideWindow = false;
    while (ancestor) {
      if (isHCall(ancestor) && /(^|\s)ofish-window(\s|$)/.test(hCallClassName(ancestor))) {
        insideWindow = true;
        break;
      }
      ancestor = ancestor.parent;
    }
    expect(insideWindow, '用户字幕不能渲染在 ofish-window 内，应作为浮窗外的一行覆盖层').toBe(false);
    expect(sourceText).toContain('const USER_LINE_MS = 4000;');
    expect(sourceText).toMatch(/setTimeout\(\(\) => setUserLine\(null\), USER_LINE_MS\)/);
    expect(sourceText).toMatch(/\.ofish-user-line-text\s*\{[^}]*white-space:\s*nowrap/s);
    expect(sourceText).toMatch(/\.ofish-user-line-text\s*\{[^}]*text-overflow:\s*ellipsis/s);
  });
});

// ---------------------------------------------------------------------------
// 3. 浮窗裁剪 / 夹紧：位置 clamp + frame 变化的防御。
// ---------------------------------------------------------------------------

function findResizeObserverScopes(): FunctionLikeNode[] {
  const scopes = new Set<FunctionLikeNode>();
  const visit = (node: ts.Node, currentFunction: FunctionLikeNode | undefined): void => {
    const nextFunction = isFunctionLikeNode(node) ? node : currentFunction;
    if (ts.isNewExpression(node)) {
      const callee = unwrapExpression(node.expression);
      if (ts.isIdentifier(callee) && callee.text === 'ResizeObserver' && nextFunction) {
        scopes.add(nextFunction);
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextFunction));
  };
  visit(sourceFile, undefined);
  return [...scopes];
}

function cssHasFrameRelativeMaxSize(): boolean {
  return CSS_RULES.some(
    (rule) =>
      /\.ofish-(?:window|window-shell|float-card)\b/.test(rule.selector) &&
      /max-(?:width|height)\s*:\s*[^;]*(?:%|var\(--ofish)/i.test(rule.declarations),
  );
}

describe('浮窗裁剪 / 夹紧防御', () => {
  it('保留根据 overlay frame 与窗口矩形夹紧 right / bottom 的逻辑', () => {
    const clampFunctions: FunctionLikeNode[] = [];
    walk(sourceFile, (node) => {
      if (!isFunctionLikeNode(node)) return;
      const ids = directIdentifiers(node);
      if (!ids.has('windowRef') || !ids.has('setPosition') || !ids.has('getBoundingClientRect')) return;
      const text = node.getText(sourceFile);
      if ((/Math\.min/.test(text) && /Math\.max/.test(text)) || ids.has('clamp')) clampFunctions.push(node);
    });
    expect(
      clampFunctions.length,
      '应有函数把 position 的 right / bottom 夹紧在 overlay frame（rootRect）与 window rect 之内',
    ).toBeGreaterThan(0);
  });

  it('frame 尺寸变化有 ResizeObserver / visualViewport / frame 相对 CSS 上限等防御', () => {
    const frameObserverFunctions = findResizeObserverScopes().filter((fn) => {
      const ids = directIdentifiers(fn);
      return (
        ids.has('rootRef') ||
        ids.has('windowRef') ||
        ids.has('frameRef') ||
        ids.has('overlayRef') ||
        ids.has('floatingRef')
      );
    });
    const observesFrame = frameObserverFunctions.length > 0;
    const viewportListener = collectIdentifiers(sourceFile).has('visualViewport');
    const frameCss = cssHasFrameRelativeMaxSize();

    expect(
      observesFrame || viewportListener || frameCss,
      '需求要求浮窗在 overlay frame 变小时也不被裁剪：应对 frame / window 使用 ResizeObserver、监听 visualViewport，或让窗口最大尺寸相对 frame（百分比 / --ofish-frame 变量）；当前三者都没有',
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. orb 随实时音频音量 / 频率缩放。
// ---------------------------------------------------------------------------

const AUDIO_SEGMENTS = [
  'audio',
  'sound',
  'voice',
  'level',
  'volume',
  'amp',
  'amplitude',
  'energy',
  'dyn',
  'db',
  'rms',
  'loudness',
  'pulse',
  'beat',
  'frequency',
  'frequencies',
  'freq',
  'bass',
  'treble',
  'spectrum',
  'analyser',
  'analyzer',
];

const VOLUME_SEGMENTS = [
  'level',
  'volume',
  'amp',
  'amplitude',
  'energy',
  'rms',
  'loudness',
  'pulse',
  'beat',
  'dyn',
  'db',
];

function identifierSegments(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter((segment) => segment !== '')
    .map((segment) => segment.toLowerCase());
}

function hasAudioSegment(name: string, keywords: string[]): boolean {
  return identifierSegments(name).some((segment) => keywords.some((keyword) => segment.startsWith(keyword)));
}

function findOrbRenderCall(): ts.CallExpression | undefined {
  const calls = hCallsIn(sourceFile);
  return (
    calls.find((call) => /(^|\s)ofish-orb-wrap(\s|$)/.test(hCallClassName(call))) ??
    calls.find((call) => /(^|\s)ofish-orb(\s|$)/.test(hCallClassName(call)))
  );
}

function isAudioCssVariable(name: string): boolean {
  return name.startsWith('--') && hasAudioSegment(name.slice(2), AUDIO_SEGMENTS);
}

/** CSS 的 .ofish-orb / .ofish-orb-wrap 通过 scale(var(--ofish-*audio*)) 放大。 */
function orbScaleUsesAudioCssVariable(): boolean {
  return CSS_RULES.some((rule) => {
    if (!/\.ofish-orb(?:-wrap)?\b/.test(rule.selector)) return false;
    if (!/transform\s*:[^;]*scale\(/i.test(rule.declarations)) return false;
    const variables = [...rule.declarations.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map((match) => match[1]);
    return variables.some(isAudioCssVariable);
  });
}

/** JS 通过 setProperty / style 把音频电平写入 CSS 变量（不作为 prop 直接传进 orb 时）。 */
function jsWritesAudioCssVariable(): boolean {
  let writes = false;
  walk(sourceFile, (node) => {
    if (!ts.isCallExpression(node) || getCalleeName(node) !== 'setProperty') return;
    const nameArgument = node.arguments[0];
    if (!nameArgument) return;
    const name = stringLiteralText(unwrapExpression(nameArgument));
    if (name !== undefined && isAudioCssVariable(name)) writes = true;
  });
  return writes;
}

describe('orb 实时音频分析（AnalyserNode / 音量 / 频率）', () => {
  it('创建 AnalyserNode（createAnalyser / new AnalyserNode）', () => {
    const identifiers = collectIdentifiers(sourceFile);
    const createsAnalyser =
      identifiers.has('createAnalyser') || identifiers.has('AnalyserNode') || /\bnew\s+AnalyserNode\b/.test(sourceText);
    expect(createsAnalyser, '应有 AudioContext.createAnalyser() 或 new AnalyserNode() 的接线').toBe(true);
  });

  it('读取频域数据并派生音量（frequency / time-domain / level）', () => {
    const identifiers = collectIdentifiers(sourceFile);
    const readsFrequency =
      identifiers.has('getByteFrequencyData') ||
      identifiers.has('getFloatFrequencyData') ||
      identifiers.has('frequencyBinCount');
    const readsVolume =
      identifiers.has('getByteTimeDomainData') ||
      identifiers.has('getFloatTimeDomainData') ||
      [...identifiers].some((name) => hasAudioSegment(name, VOLUME_SEGMENTS));

    expect(
      readsFrequency,
      'AnalyserNode 应读取频域数据（getByteFrequencyData / getFloatFrequencyData / frequencyBinCount）',
    ).toBe(true);
    expect(readsVolume, '应由时域采样或 level / volume / rms 等派生实时音量').toBe(true);
  });

  it('orb 渲染路径消费音频电平 / 频率结果并驱动 scale', () => {
    const orb = findOrbRenderCall();
    expect(orb, '找不到 ofish-orb-wrap / ofish-orb 的渲染调用').toBeDefined();

    const identifiers = [...collectIdentifiers(orb!)];
    const strings = [...collectStrings(orb!)];
    const audioIdentifiers = identifiers.filter((name) => hasAudioSegment(name, AUDIO_SEGMENTS));
    const audioCssVars = strings.filter((value) => isAudioCssVariable(value));
    const inlineAudioWiring = [...audioIdentifiers, ...audioCssVars].length > 0;
    const cssVarAudioWiring = orbScaleUsesAudioCssVariable() && jsWritesAudioCssVariable();

    expect(
      inlineAudioWiring || cssVarAudioWiring,
      'orb 应通过 props / style 直接引用音频电平，或让 CSS 的 orb scale 使用由分析逻辑写入的音频 CSS 变量（如 --ofish-audio-scale）',
    ).toBe(true);
    expect(
      orbScaleUsesAudioCssVariable() ||
        identifiers.some((name) => /scale/i.test(name)) ||
        strings.some((value) => /scale\(/i.test(value)),
      'orb 的渲染路径应包含 scale（CSS 变量或内联 transform）',
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. 手动关闭 omni 语音输出与聆听（「闭上耳朵」）：控制、播放 master gain、麦克风与徽标恢复。
// ---------------------------------------------------------------------------

describe('手动关闭 omni 语音输出与聆听（闭上耳朵）', () => {
  const soundControlText = findVariableDeclaration('soundControl')?.initializer?.getText(sourceFile) ?? '';
  const muteBadgeCalls = hCallsIn(sourceFile).filter((call) => hCallClassName(call) === 'ofish-mute-badge');

  it('提供可恢复的「闭上耳朵 / 恢复聆听」控制，并放在圆球旁控件区', () => {
    const text = sourceFile.text;
    expect(text, '应有手动静音状态').toContain('const [soundMuted, setSoundMuted] = useState(false);');
    expect(text, '应有同步给播放链路的 ref').toContain('const soundMutedRef = useRef(false);');
    expect(text, '应有静音切换处理').toContain('const toggleSoundMuted = ');
    expect(soundControlText, '应有圆球旁的声音控制').toContain('iconSpeaker(16)');
    expect(soundControlText, '未静音显示「闭上耳朵」').toContain("soundMuted ? '恢复聆听' : '闭上耳朵'");
    expect(soundControlText, '静音按钮应暴露切换状态').toContain("'aria-pressed': soundMuted");
    expect(soundControlText, '静音按钮应有可访问名称').toContain("'aria-label': soundMuted");
    expect(soundControlText, '静音按钮应有 title 提示').toContain('title: soundMuted');
    expect(soundControlText, '提示同时关闭语音输出与麦克风聆听').toContain('关闭 omni 语音输出并停止麦克风聆听');
    expect(soundControlText, 'title 说明会同时关闭麦克风聆听').toContain('同时关闭 omni 语音输出与麦克风聆听');
    expect(soundControlText, '恢复时说明重新开启麦克风聆听').toContain('重新开启 omni 语音输出与麦克风聆听');
    expect(soundControlText, '点击后切换静音状态').toContain('onClick: toggleSoundMuted');

    const controlsCall = hCallsIn(sourceFile).find((call) =>
      /(^|\s)ofish-orb-controls(\s|$)/.test(hCallClassName(call)),
    );
    expect(controlsCall, '找不到 ofish-orb-controls').toBeDefined();
    expect(collectIdentifiers(controlsCall!), '声音控制应挂在圆球旁控件区').toContain('soundControl');
  });

  it('播放链路恢复 source → master gain → analyser → destination，静音时 gain=0', () => {
    const playText = findVariableDeclaration('playPcm16')?.initializer?.getText(sourceFile) ?? '';
    expect(playText, '播放节点应创建 master gain').toContain('const gain = p.ctx.createGain();');
    expect(playText, '静音时 master gain 置 0，未静音置 1').toContain(
      'gain.gain.value = soundMutedRef.current ? 0 : 1;',
    );
    expect(playText, 'gain 后接 AnalyserNode').toContain('if (p.analyser) gain.connect(p.analyser);');
    expect(playText, 'analyser 后接 destination').toContain('analyser.connect(p.ctx.destination);');
    expect(playText, 'source 接入 master gain').toContain('if (p.gain) src.connect(p.gain);');

    const toggleText = findVariableDeclaration('toggleSoundMuted')?.initializer?.getText(sourceFile) ?? '';
    expect(toggleText, '切换静音时同步 master gain').toContain('p.gain.gain.value = next ? 0 : 1;');
    expect(toggleText, '手动静音不结束播放计时').not.toContain('stopPlayback');
  });

  it('静音会停止麦克风并通知后台，解除后仅在通话连接时恢复采集', () => {
    const toggleText = findVariableDeclaration('toggleSoundMuted')?.initializer?.getText(sourceFile) ?? '';
    expect(toggleText, '闭上耳朵时停止麦克风采集').toContain('if (next) stopMic();');
    expect(toggleText, '静音状态通知后台').toContain('sendAudioMute(next);');
    expect(toggleText, '仅在通话仍连接时解除静音后重新采集').toContain(
      'if (!next && status.connected) void startMic();',
    );
    expect(toggleText, '静音不关闭摄像头/屏幕共享').not.toContain('stopCamera');
    expect(toggleText).not.toContain('stopScreen');
    expect(toggleText, '静音不关闭音频 WebSocket').not.toContain('close()');

    const sendMuteText = findVariableDeclaration('sendAudioMute')?.initializer?.getText(sourceFile) ?? '';
    expect(sendMuteText, '通过现有音频 WebSocket 发送 mute 控制').toContain(
      "ws.send(JSON.stringify({ type: 'mute', muted }))",
    );
    expect(sendMuteText, '通道未打开时不发送').toContain('ws.readyState !== 1');
    expect(sourceFile.text, '音频通道打开时补发尚未送达的静音状态').toMatch(
      /ws\.onopen = \(\) => \{[\s\S]*?if \(soundMutedRef\.current\) sendAudioMute\(true\);/,
    );
  });

  it('getUserMedia 授权期间进入静音时立刻停止轨道并返回，不残留采集', () => {
    const startMicText = findVariableDeclaration('startMic')?.initializer?.getText(sourceFile) ?? '';
    expect(startMicText, '静音时不再启动采集').toContain('if (soundMutedRef.current) return;');
    expect(startMicText, 'getUserMedia 有代次标记').toContain('const gen = micGenRef.current + 1;');

    const grantedAt = startMicText.indexOf('const stream = await navigator.mediaDevices.getUserMedia');
    const mutedCheckAt = startMicText.indexOf('if (gen !== micGenRef.current || soundMutedRef.current)', grantedAt);
    const stopTracksAt = startMicText.indexOf('stream.getTracks().forEach((track) => track.stop());', mutedCheckAt);
    const audioContextAt = startMicText.indexOf('const AC =', stopTracksAt);
    expect(grantedAt, '应等待 getUserMedia 授权').toBeGreaterThan(-1);
    expect(mutedCheckAt, '授权完成后检查是否已静音/失效').toBeGreaterThan(grantedAt);
    expect(stopTracksAt, '已静音时停止轨道').toBeGreaterThan(mutedCheckAt);
    expect(audioContextAt, '停止轨道发生在创建 AudioContext 之前').toBeGreaterThan(stopTracksAt);
    expect(startMicText.slice(stopTracksAt, audioContextAt), '停止轨道后立即返回').toMatch(/return;/);

    const stopMicText = findVariableDeclaration('stopMic')?.initializer?.getText(sourceFile) ?? '';
    expect(stopMicText, '停止麦克风时作废进行中的授权').toContain('micGenRef.current += 1;');
  });

  it('静音时在圆球左上角显示红叉 + 声音提示徽标，且不抢占 orb 交互', () => {
    expect(muteBadgeCalls, '应渲染一个 ofish-mute-badge').toHaveLength(1);
    const badge = muteBadgeCalls[0];
    const props = getPropsObject(badge);
    expect(props, '静音徽标应有 props').toBeDefined();
    expect(getPropertyExpression(props!, 'type')?.getText(sourceFile)).toBe("'button'");

    const onClick = getPropertyExpression(props!, 'onClick');
    expect(onClick?.getText(sourceFile), '点击徽标应恢复语音输出').toContain('toggleSoundMuted');
    expect(onClick?.getText(sourceFile), '点击徽标不应触发 orb 的点击').toContain('stopPropagation');
    expect(getPropertyExpression(props!, 'onPointerDown'), '徽标不应抢占 orb 的拖动').toBeDefined();
    expect(getPropertyExpression(props!, 'onKeyDown'), '徽标应阻止键盘事件冒泡到 orb').toBeDefined();

    for (const name of ['title', 'aria-label']) {
      const value = getPropertyExpression(props!, name);
      expect(value, `静音徽标应有 ${name}`).toBeDefined();
      const text = value!.getText(sourceFile);
      expect(text, `${name} 应提示 omni 语音已关闭并可恢复`).toContain('已关闭');
      expect(text, `${name} 应说明麦克风聆听也已停止`).toContain('麦克风');
      expect(text, `${name} 应提示可点击恢复聆听`).toContain('恢复聆听');
    }

    const gate = badge.parent;
    if (!gate || !ts.isConditionalExpression(gate)) {
      throw new Error('静音徽标应由 soundMuted 条件渲染');
    }
    expect(gate.condition.getText(sourceFile).trim()).toBe('soundMuted');
    expect(unwrapExpression(gate.whenFalse).kind).toBe(ts.SyntaxKind.NullKeyword);

    const badgeText = badge.getText(sourceFile);
    expect(badgeText, '徽标包含声音图标').toContain('ofish-mute-badge-speaker');
    expect(badgeText, '徽标包含红色叉').toContain('ofish-mute-badge-x');
    expect(badgeText, '声音图标使用 iconSpeaker').toContain('iconSpeaker(14)');
    expect(badgeText, '红叉使用 iconClose').toContain('iconClose(9)');
  });

  it('静音徽标 CSS 位于左上角，收起态与后台任务数量角标错开且不覆盖展开按钮', () => {
    const mainRule = CSS_RULES.find((rule) => rule.selector === '.ofish-mute-badge');
    expect(mainRule, '找不到 .ofish-mute-badge 的 CSS 规则').toBeDefined();
    const declarations = mainRule!.declarations;
    expect(declarations).toMatch(/position:\s*absolute/);
    expect(declarations).toMatch(/top:\s*2px/);
    expect(declarations).toMatch(/left:\s*2px/);
    expect(declarations).toMatch(/z-index:\s*6/);
    expect(declarations).not.toMatch(/(?:^|[;\s])right\s*:/);

    const shiftRule = CSS_RULES.find(
      (rule) => rule.selector.includes('.ofish-launcher-task-badge') && rule.selector.includes('.ofish-mute-badge'),
    );
    expect(shiftRule, '应有规则在后台任务角标存在时错开静音徽标').toBeDefined();
    expect(shiftRule!.declarations, '静音徽标应下移到任务角标下方').toMatch(/top:\s*(?:2[4-9]|[3-9]\d)px/);

    const focusRule = cssRulesForClass('ofish-mute-badge').find((rule) => /:focus-visible/.test(rule.selector));
    expect(focusRule, '静音徽标应有键盘焦点样式').toBeDefined();
    expect(focusRule!.declarations).toMatch(/outline\s*:/);
  });

  it('结束通话与组件卸载时恢复未静音', () => {
    const resetText = findVariableDeclaration('resetSoundMuted')?.initializer?.getText(sourceFile) ?? '';
    expect(resetText, '复位时清空 ref').toContain('soundMutedRef.current = false;');
    expect(resetText, '复位时清空 state').toContain('setSoundMuted(false);');
    expect(resetText, '复位时恢复 master gain').toContain('p.gain.gain.value = 1;');

    const text = sourceFile.text;
    expect(text, '断开连接时应恢复未静音').toMatch(/if \(!status\.connected\) \{[\s\S]*?resetSoundMuted\(\);/);
    expect(text, '组件卸载时应恢复未静音').toMatch(
      /\/\/ 卸载清理[\s\S]*?resetSoundMuted\(\);[\s\S]*?stopPlayback\(\);/,
    );
  });
});

// ---------------------------------------------------------------------------
// 6. 弹窗卡片不改变浮窗位置。
// ---------------------------------------------------------------------------

describe('卡片弹窗不改变浮窗位置', () => {
  it('does not shift the window when cards open; cards adapt to the available side', () => {
    const text = sourceFile.text;
    expect(text, '不应再按卡片数横向移动窗口').not.toContain('defaultCardShift');
    expect(text, '卡片应选择左侧或右侧').toContain('cardsSide');
    expect(text, '卡片布局不应使用基于卡片宽度的窗口 left 偏移').not.toMatch(
      /left:\s*`calc\(50% \+ \$\{defaultCardShift/,
    );
    expect(text, '两个卡片同时打开时应纵向堆叠而不是推挤窗口').toContain("cardsSide === 'right'");
    expect(text, '卡片容器应支持左右翻转').toContain('.ofish-floating.is-cards-right .ofish-float-cards');
    expect(text, '两个卡片上下堆叠').toContain('.ofish-floating.is-cards-stacked .ofish-float-cards');
    expect(text, '打开卡片不应再为卡片预留窗口位置').not.toContain('cardReserve');
  });
});

// ---------------------------------------------------------------------------
// 7. 收起/展开各自恢复该状态上次保存的窗口位置。
// ---------------------------------------------------------------------------

describe('收起/展开各自恢复上次位置', () => {
  it('stores separate collapsed and expanded positions and restores the matching one on toggle', () => {
    const text = sourceFile.text;
    expect(text).toContain('const setCollapsedKeepingOrb');
    expect(text).toContain('collapsedPositionRef');
    expect(text).toContain('expandedPositionRef');
    expect(text).toMatch(/setPosition\(collapsedPositionRef\.current\)/);
    expect(text).toMatch(/setPosition\(expandedPositionRef\.current\)/);
    expect(text).toContain('setCollapsed(true)');
    expect(text).toContain('setCollapsed(false)');
    expect(text).toContain('setCollapsedKeepingOrb(true)');
    expect(text).toContain('setCollapsedKeepingOrb(false)');
    expect(text).toMatch(
      /if \(collapsed\) collapsedPositionRef\.current = position;[\s\S]*else expandedPositionRef\.current = position;/,
    );
  });
});

// ---------------------------------------------------------------------------
// 8. 已连接时点击 orb 进入消息详情，而不是结束通话。
// ---------------------------------------------------------------------------

describe('已连接时 orb 点击语义', () => {
  it('opens message details on orb click when connected; ending the call stays on the main CTA', () => {
    const text = sourceFile.text;
    expect(text).toContain('const openDetailsFromOrb');
    expect(text).toMatch(/if \(status\.connected\) \{[\s\S]*?openDetailsFromOrb\(\);/);
    expect(text).toContain('setMessagesOpen(true)');
    expect(text).toContain("? '查看消息详情'");
    expect(text).toContain("? '点击进入消息详情'");
    expect(text).toContain('onClick: onMainClick');
  });
});

describe('圆球右下角不再有额外关闭 X', () => {
  it('does not render the orb close badge or the removed bottom close badge', () => {
    const text = sourceFile.text;
    expect(text).not.toContain('ofish-orb-close');
    expect(text).not.toContain('ofish-bottom-close');
    expect(text).not.toContain("title: '关闭浮窗（不结束通话）'");
  });
});

// ---------------------------------------------------------------------------
// 10. 消息详情：紧凑任务列表与 transcript 时间线重构。
// ---------------------------------------------------------------------------

describe('消息详情 UI 重构', () => {
  it('uses a compact collapsible task list and flat transcript timeline', () => {
    const text = sourceFile.text;
    expect(text).toContain('后台任务');
    expect(text).toContain('.ofish-tasks-head');
    expect(text).toContain('.ofish-task-body');
    expect(text).toContain('const [tasksExpanded, setTasksExpanded] = useState(false);');
    expect(text).toContain('shownFinished');
    expect(text).toContain('展开全部');
    expect(text).toContain('formatTaskDuration');
  });

  it('已取消任务有独立的 UI 状态标签与样式', () => {
    const text = sourceFile.text;
    expect(text).toContain("const canceled = t && t.status === 'canceled';");
    expect(text).toContain("canceled ? '已取消'");
    expect(text).toContain("' is-canceled'");
    expect(text).toContain('.ofish-task.is-canceled .ofish-task-state');
  });
});

// ---------------------------------------------------------------------------
// 11. 收起态左上角：正在运行的后台任务数量角标。
// ---------------------------------------------------------------------------

function evaluateRunningTasks(status: unknown): unknown[] {
  const names = ['tasks', 'orderedTasks', 'runningTasks'];
  const declarations = names.map((name) => {
    const initializer = findVariableDeclaration(name)?.initializer;
    if (!initializer) throw new Error(`找不到 ${name} 的初始化表达式`);
    return `const ${name} = ${initializer.getText(sourceFile)};`;
  });
  const evaluate = new Function('status', `${declarations.join('\n')}\nreturn runningTasks;`);
  return evaluate(status) as unknown[];
}

describe('收起态左上角后台任务数量角标', () => {
  const badgeCalls = hCallsIn(sourceFile).filter((call) =>
    /(^|\s)ofish-launcher-task-badge(\s|$)/.test(hCallClassName(call)),
  );
  const badgeRules = cssRulesForClass('ofish-launcher-task-badge');

  it('只在收起态（floating 的 compact）且存在正在运行的任务时渲染', () => {
    expect(badgeCalls, '应渲染一个 ofish-launcher-task-badge').toHaveLength(1);
    const badge = badgeCalls[0];

    let parent: ts.Node | undefined = badge.parent;
    let insideOrbWrap = false;
    while (parent) {
      if (isHCall(parent) && /(^|\s)ofish-orb-wrap(\s|$)/.test(hCallClassName(parent))) {
        insideOrbWrap = true;
        break;
      }
      parent = parent.parent;
    }
    expect(insideOrbWrap, '角标应作为 ofish-orb-wrap 的子节点渲染').toBe(true);

    const gate = badge.parent;
    if (!gate || !ts.isConditionalExpression(gate)) {
      throw new Error('后台任务角标应使用 compact && runningTasks.length > 0 ? ... : null 条件渲染');
    }
    const condition = gate.condition.getText(sourceFile);
    const visible = (compact: boolean, runningTasks: unknown[]) =>
      Boolean(new Function('compact', 'runningTasks', `return (${condition});`)(compact, runningTasks));

    expect(visible(false, [{ status: 'running' }]), '展开态不显示后台任务角标').toBe(false);
    expect(visible(true, []), '0 个后台任务不显示角标').toBe(false);
    expect(visible(true, [{ status: 'running' }]), '1 个后台任务显示角标').toBe(true);
    expect(visible(true, [{ status: 'running' }, { status: 'running' }]), '多个后台任务显示角标').toBe(true);
    expect(unwrapExpression(gate.whenFalse).kind, '0 个任务时应渲染 null').toBe(ts.SyntaxKind.NullKeyword);

    const props = getPropsObject(badge);
    expect(props, '角标应有 props').toBeDefined();
    const role = getPropertyExpression(props!, 'role');
    expect(role && stringLiteralText(unwrapExpression(role))).toBe('status');
    for (const name of ['aria-label', 'title']) {
      const value = getPropertyExpression(props!, name);
      expect(value, `角标应设置 ${name}`).toBeDefined();
      expect(value!.getText(sourceFile), `${name} 应包含 runningTasks.length`).toContain('runningTasks.length');
    }
  });

  it('显示数量与 status.tasks 中 running 任务数一致', () => {
    expect(badgeCalls).toHaveLength(1);
    const countExpression = badgeCalls[0].arguments[2];
    if (!countExpression) throw new Error('后台任务角标缺少数量子节点');
    const countFor = (runningTasks: unknown[]) =>
      new Function('runningTasks', `return (${countExpression.getText(sourceFile)});`)(runningTasks) as number;

    expect(countFor([])).toBe(0);
    expect(countFor([{ status: 'running' }])).toBe(1);
    expect(countFor([{ status: 'running' }, { status: 'running' }])).toBe(2);

    expect(countFor(evaluateRunningTasks({ tasks: [] }))).toBe(0);
    expect(countFor(evaluateRunningTasks({ tasks: [{ status: 'done' }, { status: 'error' }] }))).toBe(0);
    expect(countFor(evaluateRunningTasks({ tasks: [{ status: 'running' }, { status: 'done' }] }))).toBe(1);
    expect(
      countFor(
        evaluateRunningTasks({
          tasks: [{ status: 'running' }, { status: 'done' }, { status: 'running' }],
        }),
      ),
    ).toBe(2);
  });

  it('CSS 位于左上角、层级低于展开按钮且不拦截 orb 交互', () => {
    expect(badgeRules.length, '找不到 .ofish-launcher-task-badge 的 CSS 规则').toBeGreaterThan(0);
    const declarations = badgeRules.map((rule) => rule.declarations).join('\n');
    expect(declarations).toMatch(/position:\s*absolute/);
    expect(declarations).toMatch(/top:\s*2px/);
    expect(declarations).toMatch(/left:\s*2px/);
    expect(declarations).not.toMatch(/(?:^|[;\s])right\s*:/);
    expect(declarations).toMatch(/z-index:\s*4/);
    expect(declarations).toMatch(/pointer-events:\s*none/);

    const expandDeclarations = cssRulesForClass('ofish-launcher-badge')
      .map((rule) => rule.declarations)
      .join('\n');
    expect(expandDeclarations, '右上角展开按钮应继续固定在右侧').toMatch(/right:\s*2px/);
  });
});
