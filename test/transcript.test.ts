import { describe, expect, it } from 'vitest';
import {
  buildUserSpeechContext,
  dedupeAmendments,
  dedupeTranscriptList,
  isDuplicateTranscriptEntry,
  mergeAssistantTranscriptChunks,
  normalizeMessage,
  omniStandaloneText,
  taskMatchesMessage,
  toolCallTranscriptText,
} from '../src/lib/transcript.js';

describe('transcript helpers', () => {
  it('normalizes whitespace', () => {
    expect(normalizeMessage('  a\n\t b  ')).toBe('a b');
    expect(normalizeMessage(undefined)).toBe('');
  });

  it('matches tasks and amendments', () => {
    const entry = { task: 'do the thing', amendments: ['add tests', 'ship it'] };
    expect(taskMatchesMessage(entry, 'do the thing')).toBe(true);
    expect(taskMatchesMessage(entry, 'add tests')).toBe(true);
    expect(taskMatchesMessage(entry, 'other')).toBe(false);
    expect(taskMatchesMessage(null, 'x')).toBe(false);
  });

  it('merges consecutive assistant chunks inside the gap', () => {
    const merged = mergeAssistantTranscriptChunks([
      { role: 'assistant', text: 'Hello', ts: 1000 },
      { role: 'assistant', text: ' world', ts: 2500 },
      { role: 'assistant', text: ' later', ts: 7000 },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ role: 'assistant', text: 'Hello world', ts: 2500 });
    expect(merged[1].text).toBe(' later');
  });

  it('does not merge across another role', () => {
    const merged = mergeAssistantTranscriptChunks([
      { role: 'assistant', text: 'a', ts: 1000 },
      { role: 'user', text: 'question', ts: 1500 },
      { role: 'assistant', text: 'b', ts: 2000 },
    ]);
    expect(merged.map((m) => m.text)).toEqual(['a', 'question', 'b']);
  });

  it('formats a tool call transcript entry', () => {
    expect(toolCallTranscriptText('delegate_task', JSON.stringify({ message: 'do it' }))).toBe('delegate_task：do it');
    expect(toolCallTranscriptText('delegate_task', '{bad json')).toBe('delegate_task：{bad json');
    expect(toolCallTranscriptText('', '')).toBe('tool');
  });

  it('dedupes adjacent identical entries in the window', () => {
    const entries = [
      { role: 'agent', text: 'same', ts: 1000 },
      { role: 'agent', text: 'same', ts: 2000 },
      { role: 'agent', text: 'other', ts: 2500 },
    ];
    expect(isDuplicateTranscriptEntry(entries[0], entries[1], 1500)).toBe(true);
    expect(dedupeTranscriptList(entries, 1500).map((m) => m.text)).toEqual(['same', 'other']);
  });

  it('dedupes normalized amendments and removes the base task', () => {
    expect(dedupeAmendments('base task', ['base  task', 'new', 'new', '  '])).toEqual(['new']);
  });

  it('prefixes standalone messages with the omni source marker', () => {
    expect(omniStandaloneText({ id: 'standalone-1' }, 'do it')).toBe('【omni 委派 · 独立执行 standalone-1】\ndo it');
  });
});

describe('buildUserSpeechContext', () => {
  it('formats recent user ASR with a verification note and preserves order', () => {
    const result = buildUserSpeechContext(
      [
        { role: 'user', text: '第一句原话', ts: 100 },
        { role: 'assistant', text: '好的', ts: 150 },
        { role: 'user', text: '第二句原话', ts: 200 },
        { role: 'task', text: '不是用户原话', ts: 250 },
      ],
      { maxItems: 2, maxChars: 100 },
    );

    expect(result.text).toContain('【用户原话（ASR，仅供核对）】');
    expect(result.text).toContain('- 第一句原话');
    expect(result.text).toContain('- 第二句原话');
    expect(result.text).not.toContain('不是用户原话');
    expect(result.text).toContain('以用户原话为准');
    expect(result.selected).toEqual(['第一句原话', '第二句原话']);
    expect(result.throughTs).toBe(200);
  });

  it('honors item and character budgets', () => {
    const result = buildUserSpeechContext(
      [
        { role: 'user', text: 'a'.repeat(8), ts: 1 },
        { role: 'user', text: 'b'.repeat(8), ts: 2 },
        { role: 'user', text: 'c'.repeat(8), ts: 3 },
      ],
      { maxItems: 5, maxChars: 9 },
    );

    expect(result.selected).toEqual(['c'.repeat(8)]);
    expect(result.throughTs).toBe(3);

    const tiny = buildUserSpeechContext([{ role: 'user', text: 'abcdefgh', ts: 1 }], { maxChars: 5 });
    expect(tiny.selected).toHaveLength(1);
    expect(tiny.selected[0]).toHaveLength(5);
    expect(tiny.selected[0].endsWith('…')).toBe(true);
  });

  it('filters out user speech already present in the task/amendments', () => {
    const result = buildUserSpeechContext(
      [
        { role: 'user', text: '明天七点开会', ts: 100 },
        { role: 'user', text: '记得带电脑', ts: 200 },
      ],
      { excludeTexts: ['请帮我设置“明天七点开会”的提醒'] },
    );

    expect(result.selected).toEqual(['记得带电脑']);
    expect(result.throughTs).toBe(200);
  });

  it('includes entries without timestamps on the first delivery', () => {
    const result = buildUserSpeechContext([{ role: 'user', text: '没有时间戳的原话' }]);
    expect(result.selected).toEqual(['没有时间戳的原话']);
    expect(result.throughTs).toBe(0);
  });

  it('only includes ASR newer than the previous delivery watermark', () => {
    const result = buildUserSpeechContext(
      [
        { role: 'user', text: '旧话', ts: 100 },
        { role: 'user', text: '新话', ts: 200 },
      ],
      { afterTs: 100 },
    );

    expect(result.selected).toEqual(['新话']);
    expect(result.throughTs).toBe(200);
  });

  it('adds a pending-ASR note only when transcription is still in flight', () => {
    const withEntries = buildUserSpeechContext([{ role: 'user', text: '已有转写', ts: 1 }], { pending: true });
    expect(withEntries.text).toContain('已有转写');
    expect(withEntries.text).toContain('语音转写仍未到达');

    const onlyPending = buildUserSpeechContext([], { pending: true });
    expect(onlyPending.text).toContain('【用户原话（ASR）尚未到达】');
    expect(onlyPending.text).toContain('可能遗漏细节');

    expect(buildUserSpeechContext([], { pending: false }).text).toBe('');
  });
});
