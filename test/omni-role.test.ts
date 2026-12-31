import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'src/index.ts'), 'utf8');

describe('Omni 角色边界', () => {
  it('前台只整理并派发一个完整任务，不拆解或自行研究实现方案', () => {
    expect(source).toContain(
      '职责边界：需要后台执行时，把用户提出的完整需求整理成一条自包含的 delegate_task message 直接派发',
    );
    expect(source).toContain('不在前台拆解子任务，不设计实现方案，不预判、不思考具体做法');
    expect(source).toContain('一次需求只派发一个任务');
    expect(source).toContain('长期记忆若包含与此冲突的旧派发/拆解规则，以当前职责边界为准');
  });
});
