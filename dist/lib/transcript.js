/** Pure host transcript/task helpers, extracted for unit testing. */
// ---- 委派 / transcript 去重辅助 ----
export const normalizeMessage = (value) => String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
export const DEDUPE_TRANSCRIPT_ROLES = new Set(['agent', 'task', 'assistant', 'tool']);
export const ASSISTANT_CHUNK_MERGE_GAP_MS = 3000;
export const taskMatchesMessage = (entry, normalized) => {
    if (!entry || normalized === '')
        return false;
    if (normalizeMessage(entry.task) === normalized)
        return true;
    return Array.isArray(entry.amendments) && entry.amendments.some((a) => normalizeMessage(a) === normalized);
};
export const isDuplicateTranscriptEntry = (prev, next, windowMs) => {
    if (!prev || !next)
        return false;
    if (prev.role !== next.role || prev.text !== next.text)
        return false;
    const a = Number(prev.ts);
    const b = Number(next.ts);
    if (!Number.isFinite(a) || !Number.isFinite(b))
        return false;
    return a === b || Math.abs(b - a) < windowMs;
};
// 同一轮 omni 语音会被拆成多个 spoken.delta，相邻 assistant 文本 chunks 在短时间窗口内合并成一条，
// 避免消息详情/对话里出现一行一个片段。不同轮次之间通常间隔数秒以上，不会被误合并。
export const mergeAssistantTranscriptChunks = (list, gapMs = ASSISTANT_CHUNK_MERGE_GAP_MS) => {
    const out = [];
    for (const m of list) {
        if (!m || typeof m !== 'object')
            continue;
        const prev = out[out.length - 1];
        const a = Number(prev && prev.ts);
        const b = Number(m.ts);
        if (m.role === 'assistant' &&
            prev &&
            prev.role === 'assistant' &&
            typeof prev.text === 'string' &&
            typeof m.text === 'string' &&
            Number.isFinite(a) &&
            Number.isFinite(b) &&
            b >= a &&
            b - a <= gapMs) {
            prev.text += m.text;
            prev.ts = m.ts;
            continue;
        }
        out.push({ ...m });
    }
    return out;
};
export const toolCallTranscriptText = (name, rawArguments) => {
    const toolName = typeof name === 'string' && name !== '' ? name : 'tool';
    let argsText = '';
    if (typeof rawArguments === 'string' && rawArguments.trim() !== '') {
        try {
            const parsed = JSON.parse(rawArguments);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                argsText = typeof parsed.message === 'string' ? parsed.message : JSON.stringify(parsed);
            }
            else {
                argsText = String(parsed);
            }
        }
        catch {
            argsText = rawArguments;
        }
    }
    const summary = String(argsText).replace(/\s+/g, ' ').trim();
    return summary === '' ? toolName : toolName + '：' + summary;
};
export const dedupeTranscriptList = (list, windowMs) => {
    const out = [];
    for (const m of list) {
        if (!m || typeof m !== 'object')
            continue;
        const prev = out[out.length - 1];
        if (DEDUPE_TRANSCRIPT_ROLES.has(m.role) && isDuplicateTranscriptEntry(prev, m, windowMs))
            continue;
        out.push(m);
    }
    return out;
};
// 独立执行（subagent）路径的委派消息标记：startActivation 的 prompt 与 sendMessage 的 content
// 由 DSH 固定写成 source.kind='user'，这里只能在文本前加可见来源标记（主任务由 bridge 的
// userMessage 设置 source.kind='omni' + 文本标记）。标记只加在发出去的副本上，任务
// 数据/amendments/去重比较仍用原始 message。
export const omniStandaloneText = (entry, message) => `【omni 委派 · 独立执行 ${entry.id}】\n${message}`;
export const dedupeAmendments = (task, amendments) => {
    const seen = new Set();
    const base = normalizeMessage(task);
    if (base !== '')
        seen.add(base);
    const out = [];
    for (const a of amendments) {
        const normalized = normalizeMessage(a);
        if (normalized === '' || seen.has(normalized))
            continue;
        seen.add(normalized);
        out.push(a);
    }
    return out;
};
//# sourceMappingURL=transcript.js.map