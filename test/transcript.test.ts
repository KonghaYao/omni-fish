import { describe, expect, it } from 'vitest';
import {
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
