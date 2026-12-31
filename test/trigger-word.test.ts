import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRIGGER_WORD,
  TRIGGER_WINDOW_SECONDS,
  buildTriggerWordPrompt,
  isValidTriggerWordInput,
  normalizeTriggerWord,
} from '../src/lib/trigger-word.js';

describe('trigger word prompt support', () => {
  it('defaults to omni and normalizes whitespace', () => {
    expect(DEFAULT_TRIGGER_WORD).toBe('omni');
    expect(normalizeTriggerWord('')).toBe('omni');
    expect(normalizeTriggerWord('  小  助手  ')).toBe('小 助手');
    expect(isValidTriggerWordInput('omni')).toBe(true);
    expect(isValidTriggerWordInput('a'.repeat(65))).toBe(false);
  });

  it('builds a prompt that gates responses for the configured trigger and keeps the 30s window', () => {
    const prompt = buildTriggerWordPrompt('小助手');
    expect(prompt).toContain('语音触发词模式');
    expect(prompt).toContain('触发词：小助手');
    expect(prompt).toContain('没有听到触发词时保持静默');
    expect(prompt).toContain(`${TRIGGER_WINDOW_SECONDS} 秒`);
    expect(prompt).toContain('不调用工具');
    expect(prompt).toContain('用户语音中实际说出的为准');
  });
});
