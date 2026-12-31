import { describe, expect, it } from 'vitest';
import { OMNI_ASYNC_SUBAGENTS_SKILL, OMNI_SKILL_MENTION, OMNI_SKILL_NAME } from '../src/lib/omni-skill.js';

describe('omni async subagent skill', () => {
  it('explicitly requires asynchronous, non-blocking subagents for high concurrency', () => {
    expect(OMNI_ASYNC_SUBAGENTS_SKILL.name).toBe(OMNI_SKILL_NAME);
    expect(OMNI_ASYNC_SUBAGENTS_SKILL.source).toBe('runtime');
    expect(OMNI_SKILL_MENTION).toContain(OMNI_SKILL_NAME);
    const content = OMNI_ASYNC_SUBAGENTS_SKILL.content;
    expect(content).toContain('subagent 必须异步启动');
    expect(content).toContain('不能阻塞');
    expect(content).toContain('高并发');
    expect(content).toContain('同一轮');
    expect(content).toContain('wait_agent');
    expect(content).toContain('omni_reply');
  });

  it('要求 omni_reply 极简，细节留在后台', () => {
    const content = OMNI_ASYNC_SUBAGENTS_SKILL.content;
    expect(content).toContain('最终 `omni_reply` 的 text 必须极简');
    expect(content).toContain('1–2 句、约 80 个汉字以内');
    expect(content).toContain('先给结论');
    expect(content).toContain('只在用户明确要求时才给');
    expect(content).toContain('细节留在后台');
    expect(content).toContain('`omni_reply` 的 text 是否极简（1–2 句、约 80 字以内、结论先行）');
    expect(OMNI_SKILL_MENTION).toContain('最终回复前台必须极简');
    expect(OMNI_SKILL_MENTION).toContain('约 80 字以内');
    expect(OMNI_SKILL_MENTION).toContain('细节留后台');
  });
});
