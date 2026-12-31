/**
 * 详情日志（详情日志面板的数据层，纯函数 / 无 IO）。
 *
 * 记录的是宿主内部的可观察事件：上下文 compile/inject、长期记忆整理 compact、
 * transcript 消息写入、持久化文件写入、任务状态更新/取消等。日志为有界环形存储，
 * 可选由宿主持久化到 `.omni-detail-logs.json` 供下一次重载读取。
 *
 * 每条记录固定为 `{ id, ts, kind, title, detail, ref? }`；`id` 单调递增，
 * 供面板用 `since` 游标增量拉取，避免每次状态轮询都传输大量日志。
 */

export interface DetailLogEntry {
  id: string;
  ts: number;
  kind: string;
  title: string;
  detail: string;
  ref?: string;
}

export interface DetailLogSaved {
  version?: number;
  savedAt?: number;
  nextSeq?: number;
  logs?: DetailLogEntry[];
}

export interface DetailLogSnapshot {
  version: 1;
  savedAt: number;
  nextSeq: number;
  logs: DetailLogEntry[];
}

export interface DetailLogQuery {
  limit?: number;
  since?: string | number | null;
  kind?: string;
}

export interface DetailLogPage {
  logs: DetailLogEntry[];
  count: number;
  total: number;
  matched: number;
  limit: number;
  since: string | null;
  nextSince: string | null;
  hasMore: boolean;
  kinds: Record<string, number>;
}

export const DETAIL_LOG_MAX_ENTRIES = 1000;
export const DETAIL_LOG_MAX_DETAIL_CHARS = 16000;
export const DETAIL_LOG_MAX_TITLE_CHARS = 240;
export const DETAIL_LOG_DEFAULT_LIMIT = 200;
export const DETAIL_LOG_MAX_LIMIT = 1000;

/** 单类型上限，保证消息写入不会把所有 compile/compact 事件挤出窗口。 */
const KIND_LIMITS: Record<string, number> = {
  'message-write': 550,
  task: 220,
  compile: 180,
  compact: 180,
  'memory-write': 100,
  'history-write': 100,
  session: 120,
};
const DEFAULT_KIND_LIMIT = 200;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Authorization 头 / Bearer token 先于通用 key=value 规则处理。
  [/(Authorization\s*[:=]\s*)([^\r\n]+)/gi, '$1***'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1***'],
  [/\bsk-[A-Za-z0-9_-]{6,}\b/g, 'sk-***'],
  [/\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{10,}\b/g, '***'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, 'AKIA***'],
  [
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|token)["']?\s*[:=]\s*["']?)([^\s"',&;]{4,})/gi,
    '$1***',
  ],
  [/([?&](?:token|key|api_key|apikey|access_token|auth|sig|signature)=)[^&\s]+/gi, '$1***'],
  [/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@'],
];

/** 对可能落进日志的文本做最小必要脱敏；不改变普通中文/英文内容。 */
export function redactSensitiveText(value: unknown): string {
  let text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

const truncate = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const suffix = `\n…[已截断 ${text.length - max} 字]`;
  return text.slice(0, Math.max(0, max - suffix.length)) + suffix;
};

const normalizeKind = (value: unknown): string => {
  const kind = typeof value === 'string' ? value.trim() : '';
  return kind === '' ? 'other' : kind.slice(0, 48);
};

const parseSeq = (id: string): number | undefined => {
  const match = /^l-(\d+)$/.exec(id);
  if (!match) return undefined;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
};

const parseKindFilter = (value: unknown): Set<string> | null => {
  if (typeof value !== 'string') return null;
  const names = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '' && part !== 'all');
  return names.length === 0 ? null : new Set(names);
};

const countsOf = (entries: DetailLogEntry[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const entry of entries) counts[entry.kind] = (counts[entry.kind] || 0) + 1;
  return counts;
};

export interface DetailLogStoreOptions {
  saved?: unknown;
  maxEntries?: number;
  kindLimits?: Record<string, number>;
  now?: () => number;
}

/** 创建有界详情日志存储。会清洗/截断/脱敏读取到的历史记录。 */
export function createDetailLogStore(options: DetailLogStoreOptions = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxEntries =
    Number.isInteger(options.maxEntries) && options.maxEntries && options.maxEntries > 0
      ? Math.min(options.maxEntries, DETAIL_LOG_MAX_ENTRIES)
      : DETAIL_LOG_MAX_ENTRIES;
  const kindLimits = { ...KIND_LIMITS, ...(options.kindLimits || {}) };
  const entries: DetailLogEntry[] = [];
  const seenIds = new Set<string>();
  let seq = 1;

  const sanitizeEntry = (raw: any, fallbackSeq: () => number): DetailLogEntry | null => {
    if (!raw || typeof raw !== 'object') return null;
    const kind = normalizeKind(raw.kind);
    const title = truncate(redactSensitiveText(raw.title), DETAIL_LOG_MAX_TITLE_CHARS);
    const detail = truncate(redactSensitiveText(raw.detail), DETAIL_LOG_MAX_DETAIL_CHARS);
    if (title === '' && detail === '') return null;
    let id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (id === '' || seenIds.has(id)) id = `l-${fallbackSeq()}`;
    const seqOfId = parseSeq(id);
    if (seqOfId !== undefined) seq = Math.max(seq, seqOfId + 1);
    seenIds.add(id);
    const ts = typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : now();
    const entry: DetailLogEntry = { id, ts, kind, title: title || kind, detail };
    if (typeof raw.ref === 'string' && raw.ref.trim() !== '') entry.ref = redactSensitiveText(raw.ref).slice(0, 200);
    return entry;
  };

  const trim = () => {
    // 先按类型裁剪，再按总上限裁剪；总上限始终是硬上限。
    for (;;) {
      const counts: Record<string, number> = {};
      let victim = -1;
      for (let i = 0; i < entries.length; i++) {
        const kind = entries[i].kind;
        counts[kind] = (counts[kind] || 0) + 1;
        if (victim < 0 && counts[kind] > (kindLimits[kind] ?? DEFAULT_KIND_LIMIT)) victim = i;
      }
      if (victim < 0) break;
      entries.splice(victim, 1);
    }
    while (entries.length > maxEntries) entries.shift();
  };

  // 读取历史快照（忽略损坏的条目）。id 冲突/缺失时重新生成，seq 从已有 id 续接。
  const saved = options.saved as any;
  const rawLogs = Array.isArray(saved?.logs) ? saved.logs : Array.isArray(saved) ? saved : [];
  for (const raw of rawLogs) {
    const entry = sanitizeEntry(raw, () => seq++);
    if (entry !== null) entries.push(entry);
  }
  if (saved && typeof saved === 'object' && typeof saved.nextSeq === 'number' && Number.isFinite(saved.nextSeq)) {
    seq = Math.max(seq, Math.floor(saved.nextSeq));
  }
  trim();

  const add = (input: {
    ts?: number;
    kind?: string;
    title?: string;
    detail?: string;
    ref?: string;
  }): DetailLogEntry => {
    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : now();
    const kind = normalizeKind(input.kind);
    const title = truncate(redactSensitiveText(input.title), DETAIL_LOG_MAX_TITLE_CHARS) || kind;
    const detail = truncate(redactSensitiveText(input.detail), DETAIL_LOG_MAX_DETAIL_CHARS);
    const entry: DetailLogEntry = { id: `l-${seq++}`, ts, kind, title, detail };
    if (typeof input.ref === 'string' && input.ref.trim() !== '') entry.ref = input.ref.slice(0, 200);
    entries.push(entry);
    trim();
    return { ...entry };
  };

  const indexAfterSince = (since: string | number | null | undefined): number => {
    if (since === null || since === undefined || since === '') return 0;
    if (typeof since === 'number' && Number.isFinite(since)) {
      const index = entries.findIndex((entry) => entry.ts > since);
      return index < 0 ? entries.length : index;
    }
    const raw = String(since).trim();
    if (raw === '') return 0;
    if (/^\d+$/.test(raw)) {
      const ts = Number(raw);
      const index = entries.findIndex((entry) => entry.ts > ts);
      return index < 0 ? entries.length : index;
    }
    const exact = entries.findIndex((entry) => entry.id === raw);
    if (exact >= 0) return exact + 1;
    const sinceSeq = parseSeq(raw);
    if (sinceSeq !== undefined) {
      const index = entries.findIndex((entry) => (parseSeq(entry.id) ?? 0) > sinceSeq);
      return index < 0 ? entries.length : index;
    }
    return entries.length;
  };

  const list = (query: DetailLogQuery = {}): DetailLogPage => {
    const requestedLimit = Number(query.limit);
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), DETAIL_LOG_MAX_LIMIT)
        : DETAIL_LOG_DEFAULT_LIMIT;
    const kindFilter = parseKindFilter(query.kind);
    const hasSince = query.since !== null && query.since !== undefined && query.since !== '';
    const start = hasSince ? indexAfterSince(query.since) : 0;
    let candidates = hasSince ? entries.slice(start) : entries.slice();
    const matchedBeforeLimit = candidates.length;
    if (kindFilter !== null) candidates = candidates.filter((entry) => kindFilter.has(entry.kind));
    let logs: DetailLogEntry[];
    let hasMore: boolean;
    if (hasSince) {
      // 增量拉取按时间顺序返回，客户端可继续用 nextSince 游标追赶。
      logs = candidates.slice(0, limit);
      hasMore = candidates.length > limit;
    } else {
      logs = candidates.slice(-limit);
      hasMore = candidates.length > limit;
    }
    const copies = logs.map((entry) => ({ ...entry }));
    const last = copies[copies.length - 1];
    const sinceValue = hasSince ? String(query.since) : null;
    return {
      logs: copies,
      count: copies.length,
      total: entries.length,
      matched: matchedBeforeLimit,
      limit,
      since: sinceValue,
      nextSince: last ? last.id : sinceValue,
      hasMore,
      kinds: countsOf(entries),
    };
  };

  return {
    add,
    list,
    snapshot(nowValue?: number): DetailLogSnapshot {
      return {
        version: 1,
        savedAt: typeof nowValue === 'number' && Number.isFinite(nowValue) ? nowValue : now(),
        nextSeq: seq,
        logs: entries.map((entry) => ({ ...entry })),
      };
    },
    size: () => entries.length,
    clear() {
      entries.length = 0;
      seenIds.clear();
    },
  };
}

export type DetailLogStore = ReturnType<typeof createDetailLogStore>;
