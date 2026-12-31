/**
 * DshAgentBridge —— 把「慢 agent」任务交给 DSH 主窗口 agent（进程内）。
 *
 * 主任务（默认）：agent.steer(message) 插话进主 agent 当前会话执行；若主 agent 正在忙，
 * 插话会在最近的 step 边界被消费；空闲时启动新回合。
 * 独立任务：由 host 通过 ctx.subagents.startActivation 调起主 agent 的 subagent 执行。
 *
 * 一次回合里可能有多次 assistant 流（先说话再调工具，最后再说话）：这里把每个
 * attempt 的文本攒起来，等 agent 回到空闲（whenIdle）后取最后一个非空 attempt 作为结论。
 * UserMessage 需要稳定 id（followup / steer 会用 message.id 去重/定位）。
 */
import { randomUUID } from 'node:crypto';
import { OMNI_SKILL_MENTION } from './omni-skill.js';
export function createDshBridge(ctx) {
    const pickMainAgent = (sessionId) => {
        const agents = ctx.agents;
        if (typeof sessionId === 'string' && sessionId !== '') {
            const exact = agents?.get?.(sessionId);
            if (exact !== undefined)
                return exact;
        }
        const list = agents?.list?.() ?? [];
        if (list.length > 0)
            return list[0];
        return agents?.currentInitiator?.() ?? undefined;
    };
    const textOf = (frame) => {
        if (frame === undefined || frame === null)
            return '';
        const chunk = frame.chunk;
        if (chunk !== null && typeof chunk === 'object' && chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            return chunk.text;
        }
        if (typeof frame.text === 'string')
            return frame.text;
        if (typeof frame.delta === 'string')
            return frame.delta;
        if (typeof frame.content === 'string')
            return frame.content;
        return '';
    };
    const finalTextOf = (attempts, current) => {
        for (let i = attempts.length - 1; i >= 0; i--) {
            const text = String(attempts[i] ?? '').trim();
            if (text !== '')
                return text;
        }
        return String(current ?? '').trim();
    };
    /**
     * omni 委派给主 agent 的 user-role 消息。
     *
     * DSH 聊天里 `source.kind === 'user'` 的 user 消息是普通用户气泡；换成其他 producer
     * kind（MessageSourceMap 是 merge-extensible 的）后，Chat 会按 ContextInjectionRow
     * 渲染，producer 标签取 kind，从而和用户本人手打的消息区分开。这里同时：
     * - 文本前缀 `【omni 委派 · 主任务 main-N】`：即使展开/纯文本里也能一眼认出；
     * - `form: 'notice'` + `summary`：折叠行就能看到任务摘要（不需要展开才有内容）；
     * - `taskId` / `mode` 放进 source，调用方任务数据和去重比较仍使用原始 message。
     *
     * 注意：不要改这里的文本去参与去重；去重比较的是 host 侧保存的原始 message。
     */
    const OMNI_SOURCE_KIND = 'omni';
    const OMNI_SUMMARY_MAX = 120;
    const boundSummary = (text) => text.length <= OMNI_SUMMARY_MAX ? text : `${text.slice(0, OMNI_SUMMARY_MAX - 1)}…`;
    const delegationLabel = (mode) => (mode === 'standalone' ? '独立执行' : '主任务');
    const userMessage = (text, { taskId, mode = 'main' } = {}) => {
        const who = taskId ? `${delegationLabel(mode)} ${taskId}` : delegationLabel(mode);
        const instruction = mode === 'standalone' ? '' : `${OMNI_SKILL_MENTION}\n`;
        const visible = `【omni 委派 · ${who}】\n${instruction}${text}`;
        const source = {
            kind: OMNI_SOURCE_KIND,
            form: 'notice',
            summary: boundSummary(`${who}：${String(text).replace(/\s+/g, ' ')}`),
            mode,
            ...(taskId ? { taskId } : {}),
        };
        return { id: randomUUID(), role: 'user', content: [{ type: 'text', text: visible }], source };
    };
    /**
     * 监听某个 agent 的一次回合：收集 assistant 流文本，watchIdle() 后以 whenIdle 结算。
     * 调用方先触发发送，再 watchIdle()，最后 await done。
     */
    const watch = (agent, { signal, onProgress } = {}) => {
        const attempts = [];
        let current = '';
        let settled = false;
        let resolveFn;
        let rejectFn;
        const done = new Promise((resolve, reject) => {
            resolveFn = resolve;
            rejectFn = reject;
        });
        let dispose = null;
        const finalText = () => {
            for (let i = attempts.length - 1; i >= 0; i--) {
                const text = attempts[i].trim();
                if (text !== '')
                    return text;
            }
            return current.trim();
        };
        const cleanup = () => {
            if (typeof dispose === 'function')
                dispose();
            dispose = null;
            signal?.removeEventListener?.('abort', onAbort);
        };
        const finish = (text) => {
            if (!settled) {
                settled = true;
                cleanup();
                resolveFn(text);
            }
        };
        const fail = (error) => {
            if (!settled) {
                settled = true;
                cleanup();
                rejectFn(error);
            }
        };
        const onAbort = () => finish(finalText());
        try {
            dispose = agent.ctx.on('agent/assistant-stream', (payload) => {
                if (payload.agent !== agent)
                    return;
                const frame = payload.frame;
                if (frame === undefined || frame === null)
                    return;
                if (frame.type === 'start') {
                    current = '';
                    if (typeof onProgress === 'function')
                        onProgress({ step: frame.step, turn: frame.turn, text: '' });
                    return;
                }
                if (frame.type === 'chunk') {
                    const text = textOf(frame);
                    if (text !== '') {
                        current += text;
                        if (typeof onProgress === 'function')
                            onProgress({ text: current });
                    }
                    return;
                }
                if (frame.type === 'end') {
                    if (current.trim() !== '')
                        attempts.push(current);
                    current = '';
                }
            });
        }
        catch {
            dispose = null;
        }
        if (signal !== undefined) {
            if (signal.aborted) {
                finish(finalText());
            }
            else
                signal.addEventListener('abort', onAbort, { once: true });
        }
        const watchIdle = () => {
            try {
                agent.whenIdle().then(() => finish(finalText()), fail);
            }
            catch (error) {
                fail(error);
            }
        };
        return {
            done,
            watchIdle,
            // 取消 watcher 时同时结算 done，避免调用方（standalone 追加等待）永久挂起。
            cancel: () => {
                cleanup();
                finish(finalText());
            },
        };
    };
    return {
        pickMainAgent,
        /** followup：排队一个新回合并唤醒主 agent。 */
        async run(task, { signal, sessionId, onProgress, taskId, mode } = {}) {
            const agent = pickMainAgent(sessionId);
            if (agent === undefined)
                throw new Error('omni-fish: 没有可用的 DSH agent（主窗口会话未开启）');
            const w = watch(agent, { signal, onProgress });
            agent.followup(userMessage(task, { taskId, mode }));
            w.watchIdle();
            const text = await w.done;
            return { content: text === '' ? '(DSH agent 未返回文本)' : text };
        },
        /** steer：把需求插话进主 agent 的执行（忙时在最近 step 边界消费，闲时启动新回合）。 */
        async steer(task, { signal, sessionId, onProgress, taskId, mode } = {}) {
            const agent = pickMainAgent(sessionId);
            if (agent === undefined)
                throw new Error('omni-fish: 没有可用的 DSH agent（主窗口会话未开启）');
            const w = watch(agent, { signal, onProgress });
            if (typeof agent.steer === 'function')
                agent.steer(userMessage(task, { taskId, mode }));
            else
                agent.followup(userMessage(task, { taskId, mode }));
            w.watchIdle();
            const text = await w.done;
            return { content: text === '' ? '(DSH agent 未返回文本)' : text };
        },
        /**
         * 立刻把消息插话进主 agent（不等结果）；主 agent 忙时在最近 step 边界消费，闲时启动新回合。
         * meta.taskId / meta.mode 用于给委派消息打 omni 来源标记（见 userMessage）。
         */
        steerNow(agent, task, meta = {}) {
            if (agent === undefined || agent === null)
                throw new Error('omni-fish: 没有可用的 DSH agent（主窗口会话未开启）');
            if (typeof agent.steer === 'function')
                agent.steer(userMessage(task, meta));
            else
                agent.followup(userMessage(task, meta));
        },
        /**
         * 取消主任务（omni main-N）。DSH 的取消是 agent 粒度的：
         * - 先从 inbox 摘掉 source.taskId 等于该任务的消息，避免取消后又被消费/再次唤醒；
         * - 再用 agent.cancel(..., { keepInbox: true }) 中止当前回合，保留用户其它排队消息。
         * 当前回合若是同一主 agent 上的其它工作也会被一并中止，这是 DSH 没有按消息粒度中断 API 的限制。
         */
        cancelTask(agent, taskId) {
            let removed = 0;
            let canceled = false;
            let supported = false;
            if (agent === undefined || agent === null)
                return { canceled, removed, supported };
            try {
                const inbox = agent.inbox;
                for (const list of [inbox?.nextStep, inbox?.nextTurn]) {
                    if (!Array.isArray(list))
                        continue;
                    for (const message of [...list]) {
                        if (!message || message.source?.taskId !== taskId)
                            continue;
                        try {
                            if (inbox.remove(message.id))
                                removed += 1;
                        }
                        catch {
                            /* 忽略单条摘除失败 */
                        }
                    }
                }
            }
            catch {
                /* 忽略 inbox 异常 */
            }
            try {
                if (typeof agent.cancel === 'function') {
                    supported = true;
                    if (agent.status === 'running') {
                        agent.cancel({ kind: 'user' }, { keepInbox: true });
                        canceled = true;
                    }
                }
            }
            catch {
                /* 忽略取消失败，任务状态仍由 host 标记为 canceled */
            }
            return { canceled, removed, supported };
        },
        /**
         * 持续监听主 agent 的 assistant 流与「回合即将结束」事件（agent/turn-stopping）。
         * 每次 turn-stopping 把本回合最后一段 assistant 文本交给 onResult；不会等待 whenIdle，
         * 因而不受「主 agent 被连续 steer 拖住、永远不 idle」的影响。
         */
        watchMain(agent, { onProgress, onResult } = {}) {
            const attempts = [];
            let current = '';
            let disposed = false;
            const disposers = [];
            const cleanup = () => {
                if (disposed)
                    return;
                disposed = true;
                for (const dispose of disposers) {
                    try {
                        if (typeof dispose === 'function')
                            dispose();
                    }
                    catch {
                        /* 忽略 */
                    }
                }
                disposers.length = 0;
            };
            try {
                const offStream = agent.ctx.on('agent/assistant-stream', (payload) => {
                    if (disposed || !payload || payload.agent !== agent)
                        return;
                    const frame = payload.frame;
                    if (!frame)
                        return;
                    if (frame.type === 'start') {
                        current = '';
                        if (typeof onProgress === 'function') {
                            try {
                                onProgress({ step: frame.step, turn: frame.turn, text: '' });
                            }
                            catch {
                                /* 忽略 */
                            }
                        }
                        return;
                    }
                    if (frame.type === 'chunk') {
                        const text = textOf(frame);
                        if (text !== '') {
                            current += text;
                            if (typeof onProgress === 'function') {
                                try {
                                    onProgress({ text: current });
                                }
                                catch {
                                    /* 忽略 */
                                }
                            }
                        }
                        return;
                    }
                    if (frame.type === 'end') {
                        if (current.trim() !== '')
                            attempts.push(current);
                        current = '';
                    }
                });
                if (typeof offStream === 'function')
                    disposers.push(offStream);
            }
            catch {
                /* 忽略 */
            }
            try {
                const offStop = agent.ctx.on('agent/turn-stopping', (payload) => {
                    if (disposed || !payload || payload.agent !== agent)
                        return;
                    const text = finalTextOf(attempts, current);
                    attempts.length = 0;
                    current = '';
                    if (text === '')
                        return;
                    if (typeof onResult === 'function') {
                        try {
                            onResult(text, { turn: payload.turn, agentId: agent.id });
                        }
                        catch {
                            /* 忽略 */
                        }
                    }
                });
                if (typeof offStop === 'function')
                    disposers.push(offStop);
            }
            catch {
                /* 忽略 */
            }
            return { dispose: cleanup };
        },
        /** 供外部（独立 subagent 追加）监听某个 agent 的一次回合。 */
        watchTurn(agent, options = {}) {
            return watch(agent, options);
        },
    };
}
//# sourceMappingURL=dsh-bridge.js.map