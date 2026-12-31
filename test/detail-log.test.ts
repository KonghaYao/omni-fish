import { describe, expect, it } from 'vitest';
import { DETAIL_LOG_MAX_DETAIL_CHARS, createDetailLogStore, redactSensitiveText } from '../src/lib/detail-log.js';

describe('详情日志存储', () => {
  it('每条记录有 id/ts/kind/title/detail/ref，并支持 limit/kind/since', () => {
    let clock = 1000;
    const store = createDetailLogStore({ now: () => ++clock });
    store.add({ kind: 'compile', title: '编译', detail: '编译详情', ref: 'gen-1' });
    store.add({ kind: 'message-write', title: '消息', detail: '消息详情', ref: 'main-1' });
    store.add({ kind: 'compact', title: '整理', detail: '整理详情', ref: 'compact-1' });
    const all = store.list();
    expect(all.logs).toHaveLength(3);
    expect(all.logs[0]).toMatchObject({
      id: 'l-1',
      ts: 1001,
      kind: 'compile',
      title: '编译',
      detail: '编译详情',
      ref: 'gen-1',
    });
    expect(store.list({ limit: 2 }).logs.map((entry) => entry.id)).toEqual(['l-2', 'l-3']);
    expect(store.list({ kind: 'compact' }).logs.map((entry) => entry.id)).toEqual(['l-3']);
    const after = store.list({ since: 'l-1' });
    expect(after.logs.map((entry) => entry.id)).toEqual(['l-2', 'l-3']);
    expect(after.nextSince).toBe('l-3');
    const byTs = store.list({ since: 1001 });
    expect(byTs.logs.map((entry) => entry.id)).toEqual(['l-2', 'l-3']);
    expect(store.list({ since: 'l-3' }).logs).toEqual([]);
  });

  it('历史快照可恢复，并继续使用递增 id', () => {
    const store = createDetailLogStore({ now: () => 1 });
    store.add({ kind: 'compile', title: 'a', detail: 'A' });
    store.add({ kind: 'message-write', title: 'b', detail: 'B' });
    const snapshot = store.snapshot(123);
    const restored = createDetailLogStore({ saved: snapshot, now: () => 2 });
    expect(restored.list().logs.map((entry) => entry.title)).toEqual(['a', 'b']);
    expect(restored.add({ kind: 'task', title: 'c', detail: 'C' }).id).toBe('l-3');
  });

  it('总量有界（默认 1000），单类型配额避免消息写入挤掉 compile/compact', () => {
    const defaultStore = createDetailLogStore({ now: () => 1 });
    for (let i = 0; i < 1050; i++) defaultStore.add({ kind: 'message-write', title: 'm', detail: String(i) });
    for (let i = 0; i < 5; i++) defaultStore.add({ kind: 'compile', title: 'c', detail: String(i) });
    expect(defaultStore.size()).toBeLessThanOrEqual(1000);
    expect(defaultStore.list({ kind: 'compile', limit: 1000 }).logs).toHaveLength(5);
    expect(defaultStore.list({ kind: 'message-write', limit: 1000 }).logs).toHaveLength(550);

    const small = createDetailLogStore({ maxEntries: 5, now: () => 1 });
    for (let i = 0; i < 9; i++) small.add({ kind: 'task', title: 't', detail: String(i) });
    expect(small.size()).toBe(5);
    expect(small.list().logs.map((entry) => entry.detail)).toEqual(['4', '5', '6', '7', '8']);
  });

  it('写入前脱敏 API key / Authorization / Bearer / URL token，保留正常内容', () => {
    const store = createDetailLogStore({ now: () => 1 });
    const entry = store.add({
      kind: 'compile',
      title: 'Authorization: Bearer abcdef1234567890',
      detail: [
        'Authorization: Bearer abcdef1234567890',
        'api_key=sk-live-supersecretvalue',
        'normal prompt text with 中文',
        'https://example.com/?token=secret-token-value&x=1',
      ].join('\n'),
    });
    expect(entry.detail).not.toContain('abcdef1234567890');
    expect(entry.detail).not.toContain('sk-live-supersecretvalue');
    expect(entry.detail).not.toContain('secret-token-value');
    expect(entry.detail).toContain('normal prompt text with 中文');
    expect(entry.detail).toContain('Authorization: ***');
    expect(entry.title).not.toContain('abcdef1234567890');
    expect(redactSensitiveText('Bearer zzzzzzzzzzzz')).toBe('Bearer ***');
  });

  it('超长 detail/title 截断并标注，避免单条记录无界增长', () => {
    const store = createDetailLogStore({ now: () => 1 });
    const entry = store.add({
      kind: 'message-write',
      title: '标题'.repeat(200),
      detail: '长'.repeat(DETAIL_LOG_MAX_DETAIL_CHARS + 500),
    });
    expect(entry.detail.length).toBeLessThanOrEqual(DETAIL_LOG_MAX_DETAIL_CHARS);
    expect(entry.detail).toContain('已截断');
    expect(entry.title.length).toBeLessThanOrEqual(240);
  });

  it('查询结果按类型与游标过滤，不泄漏内部可变对象', () => {
    const store = createDetailLogStore({ now: () => 1 });
    store.add({ kind: 'compile', title: '编译 1', detail: 'a' });
    store.add({ kind: 'task', title: '任务 1', detail: 'b' });
    store.add({ kind: 'compile', title: '编译 2', detail: 'c' });
    const page = store.list({ kind: 'compile' });
    expect(page.logs.map((entry) => entry.title)).toEqual(['编译 1', '编译 2']);
    expect(page.kinds).toMatchObject({ compile: 2, task: 1 });
    page.logs[0].title = '被修改';
    expect(store.list({ kind: 'compile' }).logs[0].title).toBe('编译 1');
  });
});
