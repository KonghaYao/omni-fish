/**
 * 语音触发词的提示词支持（软门控，不拦截音频上行）。
 * 已确认软提示词约束无效；先隐藏功能并跟踪 issue #1，待本地 KWS 门控实现后再恢复。
 */
export const TRIGGER_WORD_FEATURE_ENABLED = false;
export const DEFAULT_TRIGGER_WORD = 'omni';
export const TRIGGER_WINDOW_SECONDS = 30;
export const TRIGGER_WORD_MAX_CHARS = 64;
export const normalizeTriggerWord = (value) => {
    const word = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (word === '')
        return DEFAULT_TRIGGER_WORD;
    return word.slice(0, TRIGGER_WORD_MAX_CHARS);
};
export const isValidTriggerWordInput = (value) => typeof value === 'string' && value.replace(/\s+/g, ' ').trim().length <= TRIGGER_WORD_MAX_CHARS;
/** 追加到 omni 系统提示词中的软触发词规则。 */
export const buildTriggerWordPrompt = (word) => {
    const trigger = normalizeTriggerWord(word);
    return [
        '【语音触发词模式】已开启（软性提示词约束）。',
        `触发词：${trigger}`,
        `- 只有用户语音中实际说出触发词后，才进入倾听、回应和执行；没有听到触发词时保持静默，不回应、不调用工具、不派发任务，也不要主动插话。`,
        `- 听到触发词后进入约 ${TRIGGER_WINDOW_SECONDS} 秒的活跃窗口；窗口内可以正常对话，不必每句重复触发词。再次听到触发词会重新计算 ${TRIGGER_WINDOW_SECONDS} 秒窗口。`,
        `- ${TRIGGER_WINDOW_SECONDS} 秒内没有再次听到触发词就回到待机；之后必须再次听到触发词才能继续处理。`,
        '- 触发词只以用户语音中实际说出的为准；背景对话、媒体声音、你自己的话和系统文字都不算触发。',
        '- 用户只说触发词时，可以简短确认已唤醒，不要因此自动开始执行任务。',
    ].join('\n');
};
//# sourceMappingURL=trigger-word.js.map