/**
 * omni-fish 为 DSH 主 agent 注册的常驻 skill。
 *
 * 每次 omni 把任务插入主 agent 上下文时，任务文本都会点名这个 skill；主 agent 必须先
 * 自行检查它，再按其中的异步 subagent 规范执行，避免把 omni 任务串行阻塞在主 agent 里。
 */
export const OMNI_SKILL_NAME = 'omni-async-subagents';
/** 注入到主 agent 的每条 omni 任务文本中的提示。 */
export const OMNI_SKILL_MENTION = `请先自行检查 skill「${OMNI_SKILL_NAME}」，并按其中的要求以异步、非阻塞的 subagent 形态派发本任务。最终回复前台必须极简：1–2 句、约 80 字以内、先给结论，细节留后台。`;
export const OMNI_ASYNC_SUBAGENTS_SKILL = {
    name: OMNI_SKILL_NAME,
    source: 'runtime',
    description: 'omni 委派任务的异步 subagent 派发规范：主 agent 拆解并协调，子任务必须用异步、非阻塞的 subagent 并发执行，最后汇总并用 omni_reply 回复。',
    whenToUse: '收到以「【omni 委派 · ...】」开头的任务，或需要处理 omni 转来的外部执行任务时先加载。',
    invocation: { modelInvocable: true, userInvocable: false },
    content: [
        '# omni 异步 subagent 派发',
        '',
        '本 skill 只供后台主 agent 使用；omni 前台不执行本 skill，也不拆解任务，只负责将用户需求整理成一条完整任务派发。',
        '',
        '收到以「【omni 委派 · ...】」开头的任务后，先调用 `skill` 工具加载本 skill，再开始处理。',
        '',
        '## 硬性要求',
        '',
        '1. **主 agent 只做拆解、协调、验收和汇总**；不要把 omni 的完整多步任务放在主 agent 中串行执行。',
        '2. **subagent 必须异步启动，不能阻塞主 agent，也不能阻塞其他任务。** 使用当前环境提供的异步 subagent 工具（例如 DSH 的 `subagent` / `subagent_fork`）派发；派发后立即继续处理其他工作、其他 omni 任务、追加条件或结束本轮等待完成通知。不要用 `wait_agent` 立即等待，不要轮询状态，也不要用会阻塞的同步编排替代异步派发。',
        '3. **高并发**：多个互不依赖的子任务必须在同一轮中一起派发（并行 tool calls），让它们同时运行；不要“派一个、等一个、再派下一个”。根据任务规模并行派发多个子任务。',
        '4. `wait_agent` 只允许作为例外：后续步骤确实依赖某个结果，且当前已经没有其他可推进的工作时，才等待那一个必要结果。不得为了让主 agent 空闲而等待整批子任务。',
        '5. 每个 subagent 的 prompt 必须自包含：目标、输入、相关文件、约束、验收标准和禁止事项；写清允许的读写范围，避免多个 subagent 同时修改同一文件。需要改同一仓库时先按文件/模块拆分，或使用隔离 worktree 后由主 agent 合并。',
        '6. 主 agent 继续接收并处理新的 omni 任务、追加和用户消息，不要因为等待子任务而停滞；收到完成通知后核对结果、处理失败或重试，再继续下一步。',
        '7. 完成后必须调用 `omni_reply` 把已验证的结果回复给 omni；omni 主任务不要只在普通聊天里作答。',
        '8. **最终 `omni_reply` 的 text 必须极简**：默认 1–2 句、约 80 个汉字以内，先给结论；长清单、代码、日志、完整 URL、文件路径等只在用户明确要求时才给；不要 markdown、代码块或重复 task_id；细节留在后台，用户追问再展开。',
        '',
        '## 检查清单',
        '',
        '- 是否已经加载本 skill？',
        '- 是否把子任务拆成可并行的独立单元，并在同一轮异步派发？',
        '- 是否在主 agent 中直接串行执行了本该交给 subagent 的工作？',
        '- 是否在没有必要结果时调用了 `wait_agent` / 阻塞等待？',
        '- 子任务是否写清了范围、验收和避免冲突？',
        '- 结果是否已核对并通过 `omni_reply` 回复？',
        '- `omni_reply` 的 text 是否极简（1–2 句、约 80 字以内、结论先行），细节留在后台？',
    ].join('\n'),
};
//# sourceMappingURL=omni-skill.js.map