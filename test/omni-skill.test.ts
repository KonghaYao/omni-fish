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
});
