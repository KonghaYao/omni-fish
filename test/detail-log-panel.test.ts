/**
 * 「详情日志」独立面板回归测试（源码/AST 结构断言）。
 *
 * src/client.ts 是浏览器侧脚本，不能在 Node 里直接挂载 React；这里沿用项目现有做法，
 * 对组件结构、按钮、轮询生命周期与卡片独立状态做语义断言。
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

function functionText(name: string): string {
  let found: ts.FunctionDeclaration | undefined;
  walk(sourceFile, (node) => {
    if (!found && ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
  });
  if (!found) throw new Error(`找不到函数 ${name}`);
  return found.getText(sourceFile);
}

function variableText(name: string): string {
  let found: ts.VariableDeclaration | undefined;
  walk(sourceFile, (node) => {
    if (!found && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node;
  });
  if (!found) throw new Error(`找不到变量 ${name}`);
  return found.getText(sourceFile);
}

describe('详情日志独立面板接线', () => {
  it('保留独立的 logsOpen 状态，默认关闭并随浮窗偏好持久化/恢复', () => {
    expect(source).toContain('const [logsOpen, setLogsOpen] = useState(false);');
    expect(source).toContain('if (initialPrefs.logsOpen === true) setLogsOpen(true);');
    expect(source).toMatch(/collapsed,\s*messagesOpen,\s*logsOpen,\s*settingsOpen,/);
    expect(source).toMatch(/\[collapsed, messagesOpen, logsOpen, settingsOpen, position\]/);
    expect(source).toContain("id: 'ofish-card-logs'");
  });

  it('浮窗顶部栏提供「详情日志」按钮；侧边栏通过「详情日志」tab 使用同一个面板', () => {
    const header = variableText('renderHeader');
    expect(header).toContain("'ofish-open-logs'");
    expect(header).toContain("'详情日志'");
    expect(header).toContain("'ofish-card-logs'");
    expect(header).toContain('toggleLogsCard');
    expect(header).toContain('iconLogs(15)');
    expect(source).toContain('const topBar = renderHeader(false);');
    expect(source).toContain('const sidebarHeader = renderHeader(true);');
    expect(variableText('sidebarApp')).toContain('sidebarHeader');
    expect(variableText('sidebarApp')).toContain('sidebarTabBar');
    expect(variableText('sidebarPageBody')).toContain('logsPane');
    expect(source).toContain("label: '详情日志'");
  });

  it('详情日志卡片独立于消息详情与设置，不塞进 messagesPane', () => {
    expect(source).toContain('const logsPane = h(DetailLogsPane);');
    expect(variableText('messagesPane')).not.toContain('DetailLogsPane');
    expect(variableText('logsPane')).toContain('DetailLogsPane');
    expect(source).toContain('const logsCard = logsOpen');
    expect(source).toContain("h('div', { className: 'ofish-float-card-body' }, logsPane)");
    expect(source).toContain('messagesCard, logsCard, settingsCard');
    expect(source).toContain('const cardsVisible = !compact && (messagesOpen || logsOpen || settingsOpen);');
    expect(source).toContain('const cardsStacked =');
    expect(source).toContain('[messagesOpen, logsOpen, settingsOpen].filter(Boolean).length > 1');
    // 浮动卡片仍走同一套窄屏互斥；侧边栏改用页面 tab，不再渲染卡片堆叠。
    expect(source).toContain('setLogsOpen(false);');
    expect(source).toContain('setLogsOpen(next);');
    expect(source).toContain('.ofish-sidebar-app .ofish-sidebar-tabs');
    expect(source).not.toContain('.ofish-sidebar-app .ofish-float-cards');
  });
});

describe('详情日志面板行为契约', () => {
  const pane = functionText('DetailLogsPane');

  it('是独立组件，打开时拉取、增量轮询，关闭卸载后清理 interval', () => {
    expect(pane).toContain("fetch('/api/omni-fish/v4/logs?limit=300')");
    expect(pane).toContain("fetch('/api/omni-fish/v4/logs?' + params.toString())");
    expect(pane).toContain("params.set('since', cursorRef.current)");
    expect(pane).toContain('if (!auto) return undefined;');
    expect(pane).toContain('setInterval(');
    expect(pane).toContain('DETAIL_LOG_POLL_MS');
    expect(pane).toContain('clearInterval(timer)');
    expect(pane).toContain('alive = false');
    // 卡片只在 logsOpen 时渲染，关闭后 DetailLogsPane 随卡片卸载，不再轮询。
    const logsCard = variableText('logsCard');
    expect(logsCard).toContain('logsOpen');
    expect(logsCard).toContain('logsPane');
    expect(source).toContain('const logsPane = h(DetailLogsPane);');
  });

  it('支持类型过滤、自动更新开关、重新加载与清空本地', () => {
    expect(pane).toContain("const [filter, setFilter] = useState('all');");
    expect(pane).toContain('const [auto, setAuto] = useState(true);');
    expect(pane).toContain('entry.kind === filter');
    expect(pane).toContain('按类型过滤详情日志');
    expect(pane).toContain('自动更新');
    expect(pane).toContain('重新加载');
    expect(pane).toContain('清空本地');
    expect(pane).toContain('仅清空本地显示，不动宿主日志');
    expect(source).toContain("value: 'compile'");
    expect(source).toContain("value: 'compact'");
    expect(source).toContain("value: 'message-write'");
    expect(source).toContain("value: 'task'");
    expect(source).toContain("value: 'memory-write'");
    expect(source).toContain("value: 'history-write'");
  });

  it('展示时间线、kind、ref、摘要，点击可展开完整 detail', () => {
    expect(pane).toContain("className: 'ofish-log-time'");
    expect(pane).toContain("className: 'ofish-log-kind'");
    expect(pane).toContain("className: 'ofish-log-title'");
    expect(pane).toContain("className: 'ofish-log-summary'");
    expect(pane).toContain("'aria-expanded': open");
    expect(pane).toContain("'aria-controls': 'ofish-log-detail-' + entry.id");
    expect(pane).toContain("className: 'ofish-log-detail'");
    expect(pane).toContain("detail || '(无详情)'");
    expect(pane).toContain('记录 compile 编译 / compact 记忆整理 / 消息写入 / 任务与落盘');
    expect(source).toContain('.ofish-log-list');
    expect(source).toContain('.ofish-log-detail');
  });
});
