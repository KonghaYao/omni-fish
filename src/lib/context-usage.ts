/**
 * 实时会话的上下文用量估算与模型 metrics 解析。
 *
 * 优先使用服务端回报的 context_usage / metrics；服务端没报时才使用本地估算。
 * 本地文本估算沿用 CPM-o-Desktop 的口径：中文约 1.6 字/token，其他字符约 4 字符/token。
 * 音频/视频按 1 秒 unit 的保守系数估算（官方默认 20 / 88 tokens）。
 */

export const DEFAULT_CONTEXT_TOKENS = 32768;
export const CONTEXT_COMPACT_RATIO = 0.8;
export const CONTEXT_FORCE_RATIO = 0.92;
export const AUDIO_TOKENS_PER_UNIT = 8 + 12;
export const VIDEO_EXTRA_TOKENS_PER_FRAME = 68;

const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/u;

const object = (value: unknown): Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};

const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

const minPositive = (values: unknown[]): number | undefined => {
  const valid = values.map(positiveInt).filter((v): v is number => v !== undefined);
  return valid.length === 0 ? undefined : Math.min(...valid);
};

/** 中文（含全角标点）字符数与其余非空白字符数。 */
export function countContextChars(text: string): { zh: number; other: number } {
  let zh = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) zh += 1;
    else if (!/\s/.test(ch)) other += 1;
  }
  return { zh, other };
}

/** 文本 token 估算：宁可略高估。 */
export function estimateTextTokens(text: unknown): number {
  if (typeof text !== 'string' || text === '') return 0;
  const { zh, other } = countContextChars(text);
  return Math.ceil(zh / 1.6 + other / 4);
}

/** 读取一帧里服务端回报的当前上下文占用；优先 context_usage.llm_position，其次 metrics。 */
export function reportedContextUsage(source: unknown): number | undefined {
  const raw = object(source);
  const usage = object(raw.context_usage);
  const position = nonNegativeInt(usage.llm_position);
  const cacheLen = positiveInt(usage.llm_cache_len);
  if (position !== undefined && (cacheLen === undefined || position <= cacheLen)) return position;
  const metrics = object(raw.metrics);
  for (const key of ['kv_cache_length', 'context_tokens']) {
    const n = nonNegativeInt(metrics[key]);
    if (n !== undefined) return n;
  }
  return undefined;
}

/** 读取一帧里服务端声明的上下文容量；缺失返回 undefined。 */
export function reportedContextCapacity(source: unknown): number | undefined {
  const raw = object(source);
  const usage = object(raw.context_usage);
  const model = object(raw.model);
  const cache = object(model.llm_static_cache ?? raw.llm_static_cache);
  return minPositive([
    usage.llm_cache_len,
    model.llm_cache_len,
    model.llm_context_limit,
    model.llm_static_cache,
    raw.llm_cache_len,
    raw.llm_context_limit,
    raw.llm_static_cache,
    cache.llm_cache_len,
  ]);
}

/** 估算 session.init 的基础占用：system 文本段 + 工具定义。 */
export function estimateInitTokens(init: unknown): number {
  const root = object(init);
  const system = object(root.system);
  let total = estimateTextTokens(JSON.stringify(system.tools ?? []));
  if (Array.isArray(system.segments)) {
    for (const segment of system.segments) {
      const text = object(segment).text;
      if (typeof text === 'string') total += estimateTextTokens(text);
    }
  }
  return total;
}

/** 把百分比限制在 0–100。 */
export function contextPercent(usedTokens: number, capacityTokens: number): number {
  if (!Number.isFinite(usedTokens) || !Number.isFinite(capacityTokens) || capacityTokens <= 0) return 0;
  return Math.max(0, Math.min(100, (usedTokens / capacityTokens) * 100));
}
