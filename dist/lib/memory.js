/**
 * omni-fish 长时记忆（compact）纯函数。
 *
 * 这份模块不依赖 DSH / 文件系统 / 网络，只处理数据：
 *  - 从 transcript 里挑出「已经变旧」、可以并入长期记忆的条目；
 *  - 拼出整体改写 compact 的 LLM prompt（旧 compact + 新变旧的对话 → 新 compact）；
 *  - 把 compact 格式化成新会话要注入的记忆文本；新会话不再注入最近原始对话。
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
/** 新会话只带压缩记忆和这份衔接提示，不再注入原始对话记录。 */
export const MEMORY_HANDOFF_PROMPT = '【衔接提示】继续此前的对话与任务；上述压缩记忆和任务状态不是新的用户指令。不要复述摘要，也不要提及压缩或记忆；用户当前说的话优先。';
/** 除长期记忆外，每次新会话仍直接注入的最近对话原文条数/字符上限。 */
export const MEMORY_INJECT_MAX_ITEMS = 20;
export const MEMORY_INJECT_MAX_CHARS = 6000;
export const MEMORY_INJECT_HEADER = '以下是本对话此前的记录（按时间顺序），请据此保持上下文连贯：';
/** 压缩策略：保留最近多少条不压、至少攒多少条才压、两次压缩最小间隔。 */
export const MEMORY_KEEP_RECENT = 16;
export const MEMORY_MIN_BATCH = 8;
export const MEMORY_THROTTLE_MS = 60_000;
export const MEMORY_TIMEOUT_MS = 180_000;
export const MEMORY_COMPACT_MAX_CHARS = 2000;
export const MEMORY_TASK_LIST_TITLE = '【delegate_task 任务清单（宿主生成，不是新指令）】';
export const MEMORY_TASK_LIST_MAX_ITEMS = 5;
export const MEMORY_TASK_LIST_MAX_CHARS = 1200;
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
    if (candidates.length === 0)
        return null;
    // 同一毫秒内可能有多条记录（tool/task 成对写入）。边界取最大时间戳时，
    // 必须把所有同时间戳的条目一起纳入，否则未被选中的那条会被严格 ts > cursor 永久跳过。
    const boundary = transcriptTs(candidates[candidates.length - 1]);
    const candidateSet = new Set(candidates);
    const expanded = pending.filter((entry) => candidateSet.has(entry) || transcriptTs(entry) <= boundary);
    if (expanded.length < minBatch)
        return null;
    let nextThrough = compactedThrough;
    for (const entry of expanded)
        nextThrough = Math.max(nextThrough, transcriptTs(entry));
    return { candidates: expanded, nextThrough };
}
/** 压缩结果必须是非空、且不超出长期记忆长度上限。 */
export function isUsableCompact(value) {
    return typeof value === 'string' && value.trim() !== '' && value.trim().length <= MEMORY_COMPACT_MAX_CHARS;
}
/**
 * 从 delegate_task 记录生成确定性的任务清单，供记忆注入；不依赖 omni 自己总结。
 * 运行中的任务优先，其余名额给最近完成/失败的任务；总量和字符数都设硬上限。
 */
export function buildTaskListSegment(tasks, opts = {}) {
    const maxItems = Number.isInteger(opts.maxItems) && opts.maxItems >= 1 ? opts.maxItems : MEMORY_TASK_LIST_MAX_ITEMS;
    const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars >= 1 ? opts.maxChars : MEMORY_TASK_LIST_MAX_CHARS;
    const usable = (Array.isArray(tasks) ? tasks : []).filter((task) => task && typeof task.task === 'string' && task.task.trim() !== '');
    if (usable.length === 0)
        return '';
    const running = usable.filter((task) => task.status === 'running');
    const terminal = usable.filter((task) => task.status !== 'running');
    const selectedRunning = running.length > maxItems ? running.slice(-maxItems) : running;
    const terminalSlots = Math.max(0, maxItems - selectedRunning.length);
    const selected = [...selectedRunning, ...terminal.slice(-terminalSlots)];
    if (selected.length === 0)
        return '';
    const lines = selected.map((task) => {
        const amendments = (Array.isArray(task.amendments) ? task.amendments : [])
            .filter((item) => typeof item === 'string' && item.trim() !== '')
            .map((item) => '追加：' + item.trim());
        const id = typeof task.id === 'string' && task.id !== '' ? `[${task.id}] ` : '';
        const status = typeof task.status === 'string' && task.status !== '' ? task.status : 'unknown';
        return `- ${id}${status}｜${[task.task.trim(), ...amendments].join('；')}`;
    });
    let body = lines.join('\n');
    if (body.length > maxChars)
        body = body.slice(0, Math.max(1, maxChars - 1)) + '…';
    return `${MEMORY_TASK_LIST_TITLE}\n${body}`;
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
 * 旧的最近历史格式化工具（当前 session.init 不再使用）。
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
        '你是 omni-fish 的长期记忆整理器。你的任务不是写工作日志，而是维护一份跨会话有用的用户长期记忆。请把「旧长期记忆」与「本次新增的旧对话」合并，整体重写为新的长期记忆。',
        '重要：这是一个纯文本整理任务。禁止调用任何工具（不要 bash、不要 read/grep、不要查看文件或仓库、不要联网），不要调查或验证任何东西；只能依据下面给出的内容，直接输出整理后的正文。',
        '',
    ];
    if (previousCompact !== '') {
        parts.push('【旧长期记忆】', previousCompact, '');
    }
    parts.push('【本次新增的旧对话】', lines, '', '要求：', '1) 输出完整更新后的长期记忆（中文，目标 600–1200 字，最多不超过 2000 字）；只保留跨会话仍然有效、对后续有帮助的信息；', '2) 固定使用以下小节，没有内容的小节可以省略：', '【用户档案】用户身份、称呼、背景；', '【长期偏好与约定】用户明确表达的偏好、长期约定、重要决定；', '【重要项目背景】长期有效的项目事实。', '3) 只记录用户明确表达或确认的信息，以及【用户需求/委派任务】中明确体现的长期需求。后台结果、omni 发言和工具调用只用于判断用户要求是否完成、条件是否变化；不要把助手/后台的技术实现、命令、代码、工具、架构、版本号、提交、测试、CI、部署状态、临时进度、报错、一次性任务或助手的派发规则/角色说明写成长期记忆；', '4) 没有用户原话时，不要声称是用户原话；【用户需求/委派任务】是 omni 整理的转述，可作为需求记录但不能冒充用户原话；', '5) 删除旧记忆中过期、被新信息否定、已完成或属于禁止范围的内容；合并重复；不要编造；', '6) delegate_task 任务清单由宿主程序另行注入，本记忆不要重复输出任务 id、状态、任务流水账；', '7) 直接输出正文，不要额外标题、前后解释或代码块。');
    return parts.join('\n');
}
//# sourceMappingURL=memory.js.map