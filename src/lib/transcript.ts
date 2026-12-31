/** Pure host transcript/task helpers, extracted for unit testing. */
// ---- 委派 / transcript 去重辅助 ----
export const normalizeMessage = (value: any): string =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
export const DEDUPE_TRANSCRIPT_ROLES = new Set(['agent', 'task', 'assistant', 'tool']);
export const ASSISTANT_CHUNK_MERGE_GAP_MS = 3000;

export const taskMatchesMessage = (entry: any, normalized: string): boolean => {
  if (!entry || normalized === '') return false;
  if (normalizeMessage(entry.task) === normalized) return true;
  return Array.isArray(entry.amendments) && entry.amendments.some((a) => normalizeMessage(a) === normalized);
};

export const isDuplicateTranscriptEntry = (prev: any, next: any, windowMs: number): boolean => {
  if (!prev || !next) return false;
  if (prev.role !== next.role || prev.text !== next.text) return false;
  const a = Number(prev.ts);
  const b = Number(next.ts);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return a === b || Math.abs(b - a) < windowMs;
};

// 同一轮 omni 语音会被拆成多个 spoken.delta，相邻 assistant 文本 chunks 在短时间窗口内合并成一条，
// 避免消息详情/对话里出现一行一个片段。不同轮次之间通常间隔数秒以上，不会被误合并。
export const mergeAssistantTranscriptChunks = (list: any[], gapMs = ASSISTANT_CHUNK_MERGE_GAP_MS): any[] => {
  const out: any[] = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const prev = out[out.length - 1];
    const a = Number(prev && prev.ts);
    const b = Number(m.ts);
    if (
      m.role === 'assistant' &&
      prev &&
      prev.role === 'assistant' &&
      typeof prev.text === 'string' &&
      typeof m.text === 'string' &&
      Number.isFinite(a) &&
      Number.isFinite(b) &&
      b >= a &&
      b - a <= gapMs
    ) {
      prev.text += m.text;
      prev.ts = m.ts;
      continue;
    }
    out.push({ ...m });
  }
  return out;
};

export const toolCallTranscriptText = (name: any, rawArguments: any): string => {
  const toolName = typeof name === 'string' && name !== '' ? name : 'tool';
  let argsText = '';
  if (typeof rawArguments === 'string' && rawArguments.trim() !== '') {
    try {
      const parsed = JSON.parse(rawArguments);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        argsText = typeof parsed.message === 'string' ? parsed.message : JSON.stringify(parsed);
      } else {
        argsText = String(parsed);
      }
    } catch {
      argsText = rawArguments;
    }
  }
  const summary = String(argsText).replace(/\s+/g, ' ').trim();
  return summary === '' ? toolName : toolName + '：' + summary;
};

export const dedupeTranscriptList = (list: any[], windowMs: number): any[] => {
  const out: any[] = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const prev = out[out.length - 1];
    if (DEDUPE_TRANSCRIPT_ROLES.has(m.role) && isDuplicateTranscriptEntry(prev, m, windowMs)) continue;
    out.push(m);
  }
  return out;
};

// 独立执行（subagent）路径的委派消息标记：startActivation 的 prompt 与 sendMessage 的 content
// 由 DSH 固定写成 source.kind='user'，这里只能在文本前加可见来源标记（主任务由 bridge 的
// userMessage 设置 source.kind='omni' + 文本标记）。标记只加在发出去的副本上，任务
// 数据/amendments/去重比较仍用原始 message。
export const omniStandaloneText = (entry: any, message: string): string =>
  `【omni 委派 · 独立执行 ${entry.id}】\n${message}`;

export const dedupeAmendments = (task: any, amendments: any[]): any[] => {
  const seen = new Set<any>();
  const base = normalizeMessage(task);
  if (base !== '') seen.add(base);
  const out: any[] = [];
  for (const a of amendments) {
    const normalized = normalizeMessage(a);
    if (normalized === '' || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(a);
  }
  return out;
};

// ---------------------------------------------------------------------------
// 用户原话保真：委派给主 agent / subagent 时附带最近的用户语音转写（ASR）。
// 原始 task / amendments 仍只保存 omni 的 message，不在这里改写；这里只生成送达副本。
// ---------------------------------------------------------------------------

/** 一次委派最多带入多少条最近用户原话（ASR），以及 ASR 正文最多多少字符。 */
export const DELEGATE_USER_SPEECH_MAX_ITEMS = 6;
export const DELEGATE_USER_SPEECH_MAX_CHARS = 1200;
export const USER_SPEECH_CONTEXT_TITLE = '【用户原话（ASR，仅供核对）】';
export const USER_SPEECH_CONTEXT_NOTE =
  '以上为语音识别（ASR）文本，可能有错字；如果与 omni 的任务描述或总结不一致，以用户原话为准。';
export const USER_SPEECH_CONTEXT_PENDING_NOTE =
  '（发送本委派时，用户最新的语音转写仍未到达；如果稍后补充原话，请以补充内容核对关键细节。）';
export const USER_SPEECH_CONTEXT_PENDING_ONLY =
  '【用户原话（ASR）尚未到达】\n发送本委派时，用户最近的语音转写仍未就绪。以下任务由 omni 转述，可能遗漏细节；关键信息请核对用户原话。';

export interface UserSpeechContextOptions {
  /** 只考虑 ts 严格大于该值的用户原话；用于任务追加时避免重复注入已送达内容。默认 -1。 */
  afterTs?: number;
  maxItems?: number;
  maxChars?: number;
  /** 任务正文/历史追加已经包含这些文本时，不再把它们当成“缺失的用户原话”重复带入。 */
  excludeTexts?: readonly unknown[];
  /** 送达时是否还有用户语音转写在进行中。 */
  pending?: boolean;
}

export interface UserSpeechContext {
  text: string;
  /** 本轮考虑过的最新用户原话时间戳；即使因重复/限量未带入，调用方也可据此推进游标。 */
  throughTs: number;
  selected: string[];
}

/**
 * 生成“最近用户原话（ASR）”上下文块。
 *
 * - 只读取 role=user 的 transcript 条目；不修改输入，不改原始 task/amendments；
 * - 取最近 maxItems 条、正文总预算 maxChars 字符（标题/说明是固定开销）；
 * - 已出现在 excludeTexts（任务/追加正文）里的原话不会再次带入；
 * - pending 为 true 时带出“转写尚未到达”的提示，避免主 agent 以为 omni 的描述就是全部。
 */
export const buildUserSpeechContext = (transcript: any, opts: UserSpeechContextOptions = {}): UserSpeechContext => {
  // 未给游标时使用 -1：没有 ts 或 ts=0 的用户原话也能进入第一次交付。
  const afterTs = typeof opts.afterTs === 'number' && Number.isFinite(opts.afterTs) ? opts.afterTs : -1;
  const maxItems =
    Number.isInteger(opts.maxItems) && (opts.maxItems as number) >= 1
      ? (opts.maxItems as number)
      : DELEGATE_USER_SPEECH_MAX_ITEMS;
  const maxChars =
    Number.isFinite(opts.maxChars) && (opts.maxChars as number) >= 0
      ? Math.floor(opts.maxChars as number)
      : DELEGATE_USER_SPEECH_MAX_CHARS;
  const excluded = new Set(
    (opts.excludeTexts ?? []).map((value) => normalizeMessage(value)).filter((value) => value !== ''),
  );

  const candidates: Array<{ text: string; ts: number }> = [];
  for (const entry of Array.isArray(transcript) ? transcript : []) {
    if (!entry || entry.role !== 'user' || typeof entry.text !== 'string') continue;
    const text = normalizeMessage(entry.text);
    if (text === '') continue;
    const ts = typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : 0;
    if (ts <= afterTs) continue;
    candidates.push({ text, ts });
  }
  if (candidates.length === 0) {
    return { text: opts.pending === true ? USER_SPEECH_CONTEXT_PENDING_ONLY : '', throughTs: -1, selected: [] };
  }

  const throughTs = candidates.reduce((max, entry) => Math.max(max, entry.ts), 0);
  const filtered = candidates.filter((entry) => {
    for (const existing of excluded) {
      if (existing.includes(entry.text)) return false;
    }
    return true;
  });

  const selected: string[] = [];
  let used = 0;
  for (let i = filtered.length - 1; i >= 0 && selected.length < maxItems; i--) {
    const text = filtered[i].text;
    const separator = selected.length === 0 ? 0 : 1;
    const remaining = maxChars - used - separator;
    if (remaining <= 0) break;
    if (text.length <= remaining) {
      selected.unshift(text);
      used += text.length + separator;
      continue;
    }
    // 最新一条本身超预算时，保留它的开头；更早的条目不再强行塞入。
    if (selected.length === 0) {
      const clip = text.slice(0, Math.max(0, remaining - 1)).trimEnd();
      if (clip !== '') selected.unshift(clip + '…');
    }
    break;
  }

  if (selected.length === 0) {
    return { text: opts.pending === true ? USER_SPEECH_CONTEXT_PENDING_ONLY : '', throughTs, selected: [] };
  }
  const parts = [USER_SPEECH_CONTEXT_TITLE, ...selected.map((text) => `- ${text}`), USER_SPEECH_CONTEXT_NOTE];
  if (opts.pending === true) parts.push(USER_SPEECH_CONTEXT_PENDING_NOTE);
  return { text: parts.join('\n'), throughTs, selected };
};
