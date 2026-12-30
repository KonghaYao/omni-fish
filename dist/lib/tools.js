/** MiniCPM-o 5.5 训练版 delegate_task 定义（2026-10-16 训练侧原文，只有 message 一个入参）。 */
export const DELEGATE_TASK_TOOL_ZH = {
    type: 'function',
    function: {
        name: 'delegate_task',
        description: '把需要检索、计算或多步才能完成的用户请求交给后台。发起任务、追加或收窄条件、换题、取消、催问进度都走这一个工具：只填 message 一句话，结果稍后作为工具返回回填。',
        strict: null,
        parameters: {
            type: 'object',
            properties: {
                message: {
                    type: 'string',
                    description: '交给后台的完整一句话。发起、追加或换题：写清当前全部要求，保留时间、地点、数量、偏好；追加须把新条件并入完整任务，不要只写增量。取消：需要指出取消哪个任务，直接写停止指令。催进度：简单指出催问任务，只问办到哪一步，不追加条件、不重复任务正文。',
                },
            },
            required: [],
            additionalProperties: false,
        },
    },
};
/** English training-side delegate_task text (CPM-o-Desktop tool-locale-en). */
export const DELEGATE_TASK_TOOL_EN = {
    type: 'function',
    function: {
        name: 'delegate_task',
        description: 'Send user requests that need research, calculation, or multiple steps to the background. Starting a task, adding or narrowing conditions, changing the topic, cancelling, and asking about progress all go through this one tool: fill in only message, in one sentence, and the result will come back later as the tool result.',
        strict: null,
        parameters: {
            type: 'object',
            properties: {
                message: {
                    type: 'string',
                    description: 'The complete request to send to the background. For starting, appending, or changing topic: state all current requirements clearly and preserve times, places, quantities, and preferences; appending must merge the new condition into the full task, not just write the delta. For cancellation: specify which task to cancel and write it directly as a stop instruction. For progress queries: briefly indicate which task you are asking about, asking only which step has been reached, without appending conditions or restating the task body.',
                },
            },
            required: [],
            additionalProperties: false,
        },
    },
};
export const delegateTaskToolFor = (lang) => (lang === 'en' ? DELEGATE_TASK_TOOL_EN : DELEGATE_TASK_TOOL_ZH);
//# sourceMappingURL=tools.js.map