import { describe, expect, it } from 'vitest';
import {
  MEMORY_TASK_LIST_MAX_CHARS,
  MEMORY_TASK_LIST_TITLE,
  MEMORY_COMPACT_MAX_CHARS,
  MEMORY_INJECT_HEADER,
  MEMORY_INJECT_MAX_CHARS,
  MEMORY_INJECT_MAX_ITEMS,
  MEMORY_KEEP_RECENT,
  MEMORY_MIN_BATCH,
  MEMORY_SEGMENT_TITLE,
  MEMORY_THROTTLE_MS,
  MEMORY_TIMEOUT_MS,
  TRANSCRIPT_ROLE_LABELS,
  buildTaskListSegment,
  buildCompactionPrompt,
  buildMemorySegment,
  isUsableCompact,
  formatRecentTranscript,
  selectCompactionCandidates,
  transcriptTs,
} from '../src/lib/memory.js';

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const entry = (text: string, ts: number, role = 'user') => ({ role, text, ts });

const numbered = (count: number, start = 1, role = 'user') =>
  Array.from({ length: count }, (_, index) => ({
    role,
    text: `message ${index + start}`,
    ts: index + start,
  }));

const timestamps = (result: any) => result.candidates.map((item: any) => item.ts);

/* ------------------------------------------------------------------ */
/* constants / exports                                                 */
/* ------------------------------------------------------------------ */

describe('memory constants', () => {
  it('exposes the documented labels and limits', () => {
    expect(TRANSCRIPT_ROLE_LABELS).toEqual({
      user: '用户',
      assistant: 'omni',
      task: '用户需求/委派任务',
      agent: '后台结果',
      error: '错误',
    });
    expect(MEMORY_SEGMENT_TITLE).toBe('长期记忆（此前对话的压缩整理，请把它当作已发生的事实与约定）：');
    expect(MEMORY_INJECT_HEADER).toBe('以下是本对话此前的记录（按时间顺序），请据此保持上下文连贯：');
    expect(MEMORY_INJECT_MAX_ITEMS).toBe(20);
    expect(MEMORY_INJECT_MAX_CHARS).toBe(6000);
    expect(MEMORY_KEEP_RECENT).toBe(16);
    expect(MEMORY_MIN_BATCH).toBe(8);
    expect(MEMORY_THROTTLE_MS).toBe(60_000);
    expect(MEMORY_TIMEOUT_MS).toBe(180_000);
  });
});

/* ------------------------------------------------------------------ */
/* transcriptTs                                                        */
/* ------------------------------------------------------------------ */

describe('transcriptTs', () => {
  it('returns finite numeric timestamps and falls back to 0 otherwise', () => {
    const cases: Array<[any, number]> = [
      [{ ts: 123.45 }, 123.45],
      [{ ts: 0 }, 0],
      [{ ts: -10 }, -10],
      [{ ts: Number.NaN }, 0],
      [{ ts: Number.POSITIVE_INFINITY }, 0],
      [{ ts: '123' }, 0],
      [{ ts: null }, 0],
      [{}, 0],
      [null, 0],
      [undefined, 0],
      ['not an entry', 0],
    ];

    for (const [value, expected] of cases) {
      expect(transcriptTs(value)).toBe(expected);
    }
  });
});

/* ------------------------------------------------------------------ */
/* selectCompactionCandidates                                          */
/* ------------------------------------------------------------------ */

describe('selectCompactionCandidates', () => {
  it('returns the oldest entries beyond keepRecent once minBatch is reached', () => {
    const result = selectCompactionCandidates(numbered(24));

    expect(result).not.toBeNull();
    expect(timestamps(result)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(result.nextThrough).toBe(8);
  });

  it('waits until there are enough old entries to form a batch', () => {
    expect(selectCompactionCandidates(numbered(23))).toBeNull(); // 7 candidates < 8
    expect(selectCompactionCandidates(numbered(16))).toBeNull(); // pending == keepRecent
    expect(selectCompactionCandidates(numbered(24))).not.toBeNull();
  });

  it('only considers entries after compactedThrough', () => {
    expect(selectCompactionCandidates(numbered(24), { compactedThrough: 5 })).toBeNull();

    const result = selectCompactionCandidates(numbered(32), { compactedThrough: 8 });
    expect(timestamps(result)).toEqual([9, 10, 11, 12, 13, 14, 15, 16]);
    expect(result.nextThrough).toBe(16);
  });

  it('honors custom keepRecent and minBatch values', () => {
    const transcript = numbered(10);

    const result = selectCompactionCandidates(transcript, { keepRecent: 2, minBatch: 3 });
    expect(timestamps(result)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(result.nextThrough).toBe(8);

    expect(selectCompactionCandidates(transcript, { keepRecent: 2, minBatch: 9 })).toBeNull();

    const everything = selectCompactionCandidates(transcript, { keepRecent: 0, minBatch: 1 });
    expect(everything.candidates).toHaveLength(10);
    expect(everything.nextThrough).toBe(10);
  });

  it('uses the highest timestamp in the batch for nextThrough', () => {
    const transcript = [entry('late', 100), entry('early', 1), entry('middle', 50)];

    const result = selectCompactionCandidates(transcript, { keepRecent: 0, minBatch: 1 });

    expect(result.candidates.map((item: any) => item.text)).toEqual(['late', 'early', 'middle']);
    expect(result.nextThrough).toBe(100);
  });

  it('skips entries with missing, zero, or negative timestamps', () => {
    const transcript = [
      { role: 'user', text: 'no timestamp' },
      { role: 'user', text: 'zero timestamp', ts: 0 },
      { role: 'user', text: 'negative timestamp', ts: -5 },
      entry('usable', 1),
    ];

    const result = selectCompactionCandidates(transcript, { keepRecent: 0, minBatch: 1 });

    expect(result.candidates.map((item: any) => item.text)).toEqual(['usable']);
    expect(result.nextThrough).toBe(1);
  });

  it('filters unusable entries before counting the batch', () => {
    const transcript = [
      { role: 'user', text: '', ts: 1 },
      entry('a', 2),
      null,
      entry('b', 3),
      { role: 'assistant', ts: 4 },
      entry('c', 5),
    ];

    const result = selectCompactionCandidates(transcript, { keepRecent: 1, minBatch: 2 });

    expect(result.candidates.map((item: any) => item.text)).toEqual(['a', 'b']);
    expect(result.nextThrough).toBe(3);
  });

  it('ignores invalid options and non-array transcripts', () => {
    expect(selectCompactionCandidates(undefined)).toBeNull();
    expect(selectCompactionCandidates('nope')).toBeNull();
    expect(selectCompactionCandidates({})).toBeNull();

    const defaults = selectCompactionCandidates(numbered(24), {
      keepRecent: -1,
      minBatch: 0,
      compactedThrough: Number.NaN,
    });
    expect(timestamps(defaults)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const fractional = selectCompactionCandidates(numbered(24), { keepRecent: 1.5, minBatch: 2.5 });
    expect(timestamps(fractional)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const negativeCutoff = selectCompactionCandidates(numbered(24), { compactedThrough: -5 });
    expect(timestamps(negativeCutoff)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

/* ------------------------------------------------------------------ */
/* buildMemorySegment                                                  */
/* ------------------------------------------------------------------ */

describe('buildMemorySegment', () => {
  it('wraps trimmed compact text with the memory title', () => {
    expect(buildMemorySegment('  remember X  ')).toBe(`${MEMORY_SEGMENT_TITLE}\nremember X`);
    expect(buildMemorySegment('line1\nline2')).toBe(`${MEMORY_SEGMENT_TITLE}\nline1\nline2`);
  });

  it('returns an empty string for empty, blank, or non-string compact text', () => {
    expect(buildMemorySegment('')).toBe('');
    expect(buildMemorySegment('   \n\t ')).toBe('');
    expect(buildMemorySegment(undefined)).toBe('');
    expect(buildMemorySegment(null)).toBe('');
    expect(buildMemorySegment(42)).toBe('');
    expect(buildMemorySegment({ text: 'not a string' })).toBe('');
  });
});

/* ------------------------------------------------------------------ */
/* formatRecentTranscript                                              */
/* ------------------------------------------------------------------ */

describe('formatRecentTranscript', () => {
  it('formats entries in chronological order with role labels and the default header', () => {
    const transcript = [
      entry('你好', 1),
      entry('hello', 2, 'assistant'),
      entry('task text', 3, 'task'),
      entry('agent text', 4, 'agent'),
      entry('oops', 5, 'error'),
    ];

    expect(formatRecentTranscript(transcript)).toBe(
      `${MEMORY_INJECT_HEADER}\n[用户] 你好\n[omni] hello\n[用户需求/委派任务] task text\n[后台结果] agent text\n[错误] oops`,
    );
  });

  it('falls back to the raw role, the message label, and custom roleLabels', () => {
    expect(
      formatRecentTranscript([
        { role: 'system', text: 's', ts: 1 },
        { text: 'none', ts: 2 },
      ]),
    ).toBe(`${MEMORY_INJECT_HEADER}\n[system] s\n[消息] none`);

    expect(formatRecentTranscript([entry('u', 1), entry('a', 2, 'assistant')], { roleLabels: { user: 'U' } })).toBe(
      `${MEMORY_INJECT_HEADER}\n[U] u\n[assistant] a`,
    );
  });

  it('trims entry text', () => {
    expect(formatRecentTranscript([entry('  hello  ', 1)])).toBe(`${MEMORY_INJECT_HEADER}\n[用户] hello`);
  });

  it('keeps only the last maxItems entries', () => {
    const transcript = [entry('one', 1), entry('two', 2), entry('three', 3)];

    expect(formatRecentTranscript(transcript, { maxItems: 2 })).toBe(
      `${MEMORY_INJECT_HEADER}\n[用户] two\n[用户] three`,
    );
  });

  it('defaults to at most 20 entries', () => {
    const transcript = Array.from({ length: 25 }, (_, index) => entry(`msg-${index}`, index + 1));
    const lines = formatRecentTranscript(transcript).split('\n');

    expect(lines[0]).toBe(MEMORY_INJECT_HEADER);
    expect(lines).toHaveLength(1 + MEMORY_INJECT_MAX_ITEMS);
    expect(lines[1]).toBe('[用户] msg-5');
    expect(lines[20]).toBe('[用户] msg-24');
  });

  it('stops adding entries at the maxChars budget', () => {
    const transcript = [entry('AAAAA', 1), entry('BBBBB', 2), entry('CCCCC', 3)];

    // A line is "[用户] CCCCC" (10 chars) and costs 11 with its newline.
    expect(formatRecentTranscript(transcript, { maxChars: 15 })).toBe(`${MEMORY_INJECT_HEADER}\n[用户] CCCCC`);
    expect(formatRecentTranscript(transcript, { maxChars: 22 })).toBe(
      `${MEMORY_INJECT_HEADER}\n[用户] BBBBB\n[用户] CCCCC`,
    );
  });

  it('clips a single overlong line to maxChars so the newest context is kept', () => {
    const long = 'X'.repeat(50);
    const lines = formatRecentTranscript([entry(long, 1)], { maxChars: 12 }).split('\n');

    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(`[用户] ${'X'.repeat(7)}`);
    expect(lines[1]).toHaveLength(12);
  });

  it('excludes entries at or before compactedThrough only when useCutoff is true', () => {
    const transcript = [entry('old-user', 1), entry('old-omni', 2, 'assistant'), entry('new', 3)];

    expect(formatRecentTranscript(transcript, { compactedThrough: 2, useCutoff: true })).toBe(
      `${MEMORY_INJECT_HEADER}\n[用户] new`,
    );

    expect(formatRecentTranscript(transcript, { compactedThrough: 2, useCutoff: false })).toBe(
      `${MEMORY_INJECT_HEADER}\n[用户] old-user\n[omni] old-omni\n[用户] new`,
    );

    expect(formatRecentTranscript(transcript, { compactedThrough: 2 })).toBe(
      `${MEMORY_INJECT_HEADER}\n[用户] old-user\n[omni] old-omni\n[用户] new`,
    );
  });

  it('drops entries without a usable timestamp when useCutoff is true', () => {
    const transcript = [entry('old', 1), { role: 'user', text: 'no timestamp' }];

    expect(formatRecentTranscript(transcript, { compactedThrough: 1, useCutoff: true })).toBe('');
  });

  it('skips unusable entries', () => {
    const transcript = [null, { role: 'user', text: '   ', ts: 1 }, entry('ok', 2), { role: 'user', ts: 3 }];

    expect(formatRecentTranscript(transcript)).toBe(`${MEMORY_INJECT_HEADER}\n[用户] ok`);
  });

  it('returns an empty string for empty, invalid, or wholly unusable transcripts', () => {
    expect(formatRecentTranscript([])).toBe('');
    expect(formatRecentTranscript(undefined)).toBe('');
    expect(formatRecentTranscript('nope')).toBe('');
    expect(formatRecentTranscript([{ role: 'user', text: '  ' }])).toBe('');
  });

  it('supports custom headers, including an empty string', () => {
    expect(formatRecentTranscript([entry('hi', 1)], { header: 'HEAD' })).toBe('HEAD\n[用户] hi');
    expect(formatRecentTranscript([entry('hi', 1)], { header: '' })).toBe('\n[用户] hi');
    expect(formatRecentTranscript([entry('hi', 1)], { header: 123 })).toBe(`${MEMORY_INJECT_HEADER}\n[用户] hi`);
  });

  it('falls back to defaults for invalid maxItems, maxChars, and useCutoff values', () => {
    const transcript = [entry('one', 1), entry('two', 2), entry('three', 3)];
    const expected = `${MEMORY_INJECT_HEADER}\n[用户] one\n[用户] two\n[用户] three`;

    expect(formatRecentTranscript(transcript, { maxItems: 0 })).toBe(expected);
    expect(formatRecentTranscript(transcript, { maxItems: 1.5 })).toBe(expected);
    expect(formatRecentTranscript(transcript, { maxChars: 0 })).toBe(expected);
    expect(formatRecentTranscript(transcript, { maxChars: Number.NaN })).toBe(expected);
    expect(formatRecentTranscript(transcript, { useCutoff: 'yes' })).toBe(expected);
  });
});

/* ------------------------------------------------------------------ */
/* buildCompactionPrompt                                               */
/* ------------------------------------------------------------------ */

describe('buildCompactionPrompt', () => {
  it('includes the old compact, the new entries, and the rewrite requirements', () => {
    const prompt = buildCompactionPrompt({
      previousCompact: '  旧记忆内容  ',
      entries: [
        { role: 'user', text: ' 用户问题 ', ts: 1 },
        { role: 'agent', text: '结果', ts: 2 },
        { role: 'user', text: '   ', ts: 3 },
        null,
      ],
    });

    expect(prompt.startsWith('你是 omni-fish 的长期记忆整理器。')).toBe(true);
    expect(prompt).toContain('禁止调用任何工具');
    expect(prompt).toContain(
      '【旧长期记忆】\n旧记忆内容\n\n【本次新增的旧对话】\n[用户] 用户问题\n[后台结果] 结果\n\n要求：',
    );
    expect(prompt).toContain('目标 600–1200 字');
    expect(prompt).toContain('【用户档案】');
    expect(prompt).toContain('【长期偏好与约定】');
    expect(prompt).not.toContain('【进行中的用户任务】');
    expect(prompt).toContain('不要把助手/后台的技术实现');
    expect(prompt).toContain('没有用户原话时');
    expect(prompt).toContain('delegate_task 任务清单由宿主程序另行注入');
    expect(prompt.endsWith('7) 直接输出正文，不要额外标题、前后解释或代码块。')).toBe(true);
  });

  it('omits the old-memory section when previousCompact is empty or blank', () => {
    const prompt = buildCompactionPrompt({ entries: [{ role: 'user', text: 'hi', ts: 1 }] });

    expect(prompt).not.toContain('【旧长期记忆】');
    expect(prompt).toContain('【本次新增的旧对话】\n[用户] hi\n\n要求：');

    expect(buildCompactionPrompt({ previousCompact: ' \n\t ' })).not.toContain('【旧长期记忆】');
  });

  it('labels every default role and the missing-role fallback', () => {
    const roles = [
      ['user', 'u'],
      ['assistant', 'a'],
      ['task', 't'],
      ['agent', 'g'],
      ['error', 'e'],
      ['system', 's'],
      [undefined, 'n'],
    ];
    const entries = roles.map(([role, text], index) => ({ role, text, ts: index + 1 }));

    expect(buildCompactionPrompt({ entries })).toContain(
      '[用户] u\n[omni] a\n[用户需求/委派任务] t\n[后台结果] g\n[错误] e\n[system] s\n[消息] n',
    );
  });

  it('honors custom roleLabels', () => {
    const prompt = buildCompactionPrompt({
      entries: [
        { role: 'task', text: 'do', ts: 1 },
        { role: 'assistant', text: 'done', ts: 2 },
      ],
      roleLabels: { task: '任务' },
    });

    expect(prompt).toContain('[任务] do\n[assistant] done');
  });

  it('filters unusable entries', () => {
    const prompt = buildCompactionPrompt({
      entries: [
        { role: 'user', text: '   ', ts: 1 },
        null,
        { role: 'user', text: 'kept', ts: 2 },
        { role: 'user', ts: 3 },
      ],
    });

    expect(prompt.match(/\[用户\]/g)).toHaveLength(1);
    expect(prompt).toContain('[用户] kept');
  });

  it('defaults to empty input and ignores non-array entries or non-string compact', () => {
    const defaults = buildCompactionPrompt();
    expect(defaults).toContain('【本次新增的旧对话】');
    expect(defaults).not.toContain('undefined');

    const invalid = buildCompactionPrompt({ previousCompact: 42, entries: 'nope' });
    expect(invalid).not.toContain('【旧长期记忆】');
    expect(invalid).toContain('【本次新增的旧对话】');
    expect(invalid).not.toContain('undefined');
  });
});

describe('long-term task context', () => {
  it('injects running tasks first, then recent terminal tasks, with bounds', () => {
    const segment = buildTaskListSegment(
      [
        { id: 'done-1', task: 'finished', status: 'done' },
        { id: 'err-1', task: 'failed', status: 'error' },
        {
          id: 'main-1',
          task: 'build the long task',
          amendments: ['keep this constraint', 'and this'],
          status: 'running',
        },
        { id: 'main-2', task: 'second task', status: 'done' },
        { id: 'main-3', task: 'third task', status: 'done' },
        { id: 'main-4', task: 'fourth task', status: 'done' },
      ],
      { maxItems: 3 },
    );
    expect(segment.startsWith(`${MEMORY_TASK_LIST_TITLE}\n`)).toBe(true);
    expect(segment).toContain('build the long task');
    expect(segment).toContain('追加：keep this constraint');
    expect(segment).toContain('main-3');
    expect(segment).toContain('main-4');
    expect(segment).toContain('running');
    expect(segment).not.toContain('finished');
    expect(segment).not.toContain('failed');
    expect(segment.length).toBeLessThanOrEqual(MEMORY_TASK_LIST_TITLE.length + 1 + MEMORY_TASK_LIST_MAX_CHARS);
    expect(buildTaskListSegment([])).toBe('');
    expect(buildTaskListSegment([{ task: 'no status' }])).toContain('unknown');
  });
  it('coalesces same-millisecond records at the compaction boundary', () => {
    const transcript = numbered(24).map((item, index) => ({
      ...item,
      ts: index === 8 ? 8 : index < 8 ? index + 1 : index + 1,
    }));
    // Place an identical timestamp just across the keepRecent/candidate boundary.
    transcript[8].ts = 8;
    const result = selectCompactionCandidates(transcript);
    expect(result).not.toBeNull();
    expect(result.candidates.map((item: any) => item.ts)).toContain(8);
    expect(result.candidates).toHaveLength(9);
    expect(result.nextThrough).toBe(8);
  });

  it('rejects compaction output that exceeds the bounded compact size', () => {
    expect(MEMORY_COMPACT_MAX_CHARS).toBe(2000);
    expect(isUsableCompact('ok')).toBe(true);
    expect(isUsableCompact('   ')).toBe(false);
    expect(isUsableCompact('x'.repeat(MEMORY_COMPACT_MAX_CHARS))).toBe(true);
    expect(isUsableCompact('x'.repeat(MEMORY_COMPACT_MAX_CHARS + 1))).toBe(false);
  });
});
