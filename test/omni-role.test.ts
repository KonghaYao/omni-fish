import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'src/index.ts'), 'utf8');

describe('Omni 角色边界', () => {
  it('前台忠实转述用户要求，不擅自补全或自行研究实现方案', () => {
    expect(source).toContain(
      '职责边界：需要后台执行时，尽量保留用户原话、数字、名称、时间、数量和限制条件，把用户提出的完整需求转成一条自包含的 delegate_task message 直接派发',
    );
    expect(source).toContain('不要用自己的理解改写、补充、推断用户潜在意图或加入项目知识');
    expect(source).toContain('不在前台拆解子任务，不设计实现方案，不预判、不思考具体做法');
    expect(source).toContain('一次需求只派发一个任务');
    expect(source).toContain('长期记忆若包含与此冲突的旧派发/拆解规则，以当前职责边界为准');
    expect(source).toContain(
      '项目认知边界：你对当前项目只有概览，不掌握最新代码、版本、配置、提交、测试、任务进度或用户历史',
    );
    expect(source).toContain('“我不知道/我不确定”是正常且优先的回答，不要为了显得自信而猜');
    expect(source).toContain('转述原则：用户说什么就按原意转述，不要加工、扩写、补全或替用户下结论');
  });
});
