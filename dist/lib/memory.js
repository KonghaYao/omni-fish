/**
 * omni-fish 长时记忆（compact）纯函数。
 *
 * 这份模块不依赖 DSH / 文件系统 / 网络，只处理数据：
 *  - 从 transcript 里挑出「已经变旧」、可以并入长期记忆的条目；
 *  - 拼出整体改写 compact 的 LLM prompt（旧 compact + 新变旧的对话 → 新 compact）；
 *  - 把 compact 与最近的未压缩对话格式化成新会话要注入的 system.segments 文本。
 * host 侧（index.js）只负责 IO、调 subagent 与落盘。
 */
/** transcript 的角色标签（与注入文本一致）。 */
export const TRANSCRIPT_ROLE_LABELS = {
    user: '用户',
    assistant: 'omni',
    task: '用户需求/委派任务',
    agent: '后台结果',
    error: '错误',
};
/** 注入给新会话的长期记忆段标题。 */
export const MEMORY_SEGMENT_TITLE = '长期记忆（此前对话的压缩整理，请把它当作已发生的事实与约定）：';
/** 除长期记忆外，每次新会话仍直接注入的最近对话原文条数/字符上限。 */
export const MEMORY_INJECT_MAX_ITEMS = 20;
export const MEMORY_INJECT_MAX_CHARS = 6000;
export const MEMORY_INJECT_HEADER = '以下是本对话此前的记录（按时间顺序），请据此保持上下文连贯：';
/** 压缩策略：保留最近多少条不压、至少攒多少条才压、两次压缩最小间隔。 */
export const MEMORY_KEEP_RECENT = 16;
export const MEMORY_MIN_BATCH = 8;
export const MEMORY_THROTTLE_MS = 60_000;
export const MEMORY_TIMEOUT_MS = 180_000;
/** 取一条 transcript 的时间戳；缺失/非法按 0（这种条目不会被 compact 游标覆盖）。 */
export const transcriptTs = (entry) => {
    if (entry && typeof entry.ts === 'number' && Number.isFinite(entry.ts))
        return entry.ts;
    return 0;
};
const isUsableEntry = (entry) => entry !== null && typeof entry === 'object' && typeof entry.text === 'string' && entry.text.trim() !== '';
/**
 * 选出本轮要并入长期记忆的「旧条目」。
 *
 * 只看 `ts > compactedThrough` 的未压缩条目，其中最近 `keepRecent` 条保留原文
 * （仍会注入），更早的才进入压缩批次；不足 `minBatch` 条时返回 null（等积累）。
 *
 * @param {readonly object[]} transcript
 * @param {{ compactedThrough?: number, keepRecent?: number, minBatch?: number }} [opts]
 * @returns {{ candidates: object[], nextThrough: number } | null}
 */
export function selectCompactionCandidates(transcript, opts = {}) {
    const compactedThrough = Number.isFinite(opts.compactedThrough) && opts.compactedThrough > 0 ? opts.compactedThrough : 0;
    const keepRecent = Number.isInteger(opts.keepRecent) && opts.keepRecent >= 0 ? opts.keepRecent : MEMORY_KEEP_RECENT;
    const minBatch = Number.isInteger(opts.minBatch) && opts.minBatch >= 1 ? opts.minBatch : MEMORY_MIN_BATCH;
    const pending = (Array.isArray(transcript) ? transcript : []).filter((entry) => isUsableEntry(entry) && transcriptTs(entry) > compactedThrough);
    if (pending.length <= keepRecent)
        return null;
    const candidates = pending.slice(0, pending.length - keepRecent);
    if (candidates.length < minBatch)
        return null;
    let nextThrough = compactedThrough;
    for (const entry of candidates)
        nextThrough = Math.max(nextThrough, transcriptTs(entry));
    return { candidates, nextThrough };
}
/**
 * 把长期记忆格式化成注入文本（空 compact 返回 ''）。
 * @param {string} compact
 * @returns {string}
 */
export function buildMemorySegment(compact) {
    const text = typeof compact === 'string' ? compact.trim() : '';
    if (text === '')
        return '';
    return `${MEMORY_SEGMENT_TITLE}\n${text}`;
}
/**
 * 从 transcript 里取最近的未压缩对话，拼成可注入 session.init 的文本。
 *
 * `useCutoff` 为 false 时保持原来的「最近 N 条 / 字符上限」行为（旧 compact 为空
 * 时的回退）；为 true 时只看 `ts > compactedThrough` 的条目，避免与长期记忆重复。
 *
 * @param {readonly object[]} transcript
 * @param {{
 *   compactedThrough?: number,
 *   useCutoff?: boolean,
 *   maxItems?: number,
 *   maxChars?: number,
 *   roleLabels?: Record<string, string>,
 *   header?: string,
 * }} [opts]
 * @returns {string}
 */
export function formatRecentTranscript(transcript, opts = {}) {
    const compactedThrough = Number.isFinite(opts.compactedThrough) && opts.compactedThrough > 0 ? opts.compactedThrough : 0;
    const useCutoff = opts.useCutoff === true;
    const maxItems = Number.isInteger(opts.maxItems) && opts.maxItems >= 1 ? opts.maxItems : MEMORY_INJECT_MAX_ITEMS;
    const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars >= 1 ? opts.maxChars : MEMORY_INJECT_MAX_CHARS;
    const roleLabels = opts.roleLabels || TRANSCRIPT_ROLE_LABELS;
    const header = typeof opts.header === 'string' ? opts.header : MEMORY_INJECT_HEADER;
    const entries = (Array.isArray(transcript) ? transcript : [])
        .filter(isUsableEntry)
        .filter((entry) => !useCutoff || transcriptTs(entry) > compactedThrough);
    const lines = [];
    let chars = 0;
    for (let i = entries.length - 1; i >= 0 && lines.length < maxItems; i--) {
        const entry = entries[i];
        const label = roleLabels[entry.role] || entry.role || '消息';
        const line = `[${label}] ${String(entry.text).trim()}`;
        if (chars + line.length + 1 > maxChars) {
            if (lines.length === 0) {
                // 单条超长：截断到上限内，保证至少有最近一条上下文
                const clipped = line.slice(0, maxChars);
                lines.unshift(clipped);
            }
            break;
        }
        lines.unshift(line);
        chars += line.length + 1;
    }
    if (lines.length === 0)
        return '';
    return `${header}\n${lines.join('\n')}`;
}
/**
 * 拼出「整体重写」长期记忆的 prompt：给旧 compact + 本轮新增的旧对话，要求输出
 * 完整更新后的 compact（覆盖旧内容），而不是增量。
 *
 * @param {{ previousCompact?: string, entries?: readonly object[], roleLabels?: Record<string, string> }} [input]
 * @returns {string}
 */
export function buildCompactionPrompt(input = {}) {
    const previousCompact = typeof input.previousCompact === 'string' ? input.previousCompact.trim() : '';
    const roleLabels = input.roleLabels || TRANSCRIPT_ROLE_LABELS;
    const entries = (Array.isArray(input.entries) ? input.entries : []).filter(isUsableEntry);
    const lines = entries
        .map((entry) => `[${roleLabels[entry.role] || entry.role || '消息'}] ${String(entry.text).trim()}`)
        .join('\n');
    const parts = [
        '你是 omni-fish 的长期记忆整理器。请把「旧长期记忆」与「本次新增的旧对话」合并，整体重写为一段新的长期记忆。',
        '重要：这是一个纯文本整理任务。禁止调用任何工具（不要 bash、不要 read/grep、不要查看文件或仓库、不要联网），不要调查或验证任何东西；只能依据下面给出的内容，直接输出整理后的正文。',
        '',
    ];
    if (previousCompact !== '') {
        parts.push('【旧长期记忆】', previousCompact, '');
    }
    parts.push('【本次新增的旧对话】', lines, '', '要求：', '1) 输出完整更新后的长期记忆（中文，约 800–1500 字），必须覆盖旧记忆中仍然有效的内容，而不是只写增量；', '2) 保留：用户的身份/称呼/偏好、长期事实、未完成事项、已做的决定与约定、用户给 omni 的长期指示；', '3) 合并重复、去掉一次性的寒暄和流水账；不要编造未发生的内容，无法确定的宁可不写；', '4) 直接输出正文，不要标题、不要前后解释、不要代码块。');
    return parts.join('\n');
}
//# sourceMappingURL=memory.js.map