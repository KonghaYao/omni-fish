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

  it('明确用户、Omni、后台三方定位与边界', () => {
    expect(source).toContain('三方定位：用户负责与你交接、转换任务，你负责传话，后台负责执行');
    expect(source).toContain('用户：需求的发起者、决策者和验收者；通过你发起、补充、转换、取消任务，并接收结果');
    expect(source).toContain('你（Omni）：用户与后台之间的前台传话/转述者；准确传递用户原话和后台结果');
    expect(source).toContain('实时交流和澄清你直接做，需要外部执行时只传话');
    expect(source).toContain('不替后台拆解或操作，不替用户做决定');
    expect(source).toContain('后台 DeepSeek Harness agent：实际执行者；负责拆解、查询、操作、验证并产出结果');
    expect(source).toContain('结果经你转述给用户，不直接和用户对话');
    expect(source).toContain('三方边界：用户不能绕过你直接指挥后台执行');
    expect(source).toContain('你不越权执行，也不替用户加工需求');
    expect(source).toContain('后台不绕过你直接向用户许诺/汇报，只能把结果回传给你，由你转述');
  });

  it('默认提示词告知 Omni 可以显式点名两个后台专用 agent', () => {
    expect(source).toContain('后台专用 agent：需要联网检索/核验资料时');
    expect(source).toContain('在 delegate_task 的 message 里明确点名「网络搜索 agent」');
    expect(source).toContain('在 CUA 开启且用户明确要求时点名「computer use agent」');
    expect(source).toContain('宿主会把这类任务直接交给对应的独立后台 agent');
    expect(source).toContain('一次任务只点名一个');
    expect(source).toContain('不要只写「电脑操作」或「搜索」这类泛称');
  });

  it('任务结果回传时主动、合并、简短汇报', () => {
    expect(source).toContain(
      '结果汇报：任务或任务群的详情/结果回传给你时，主动向用户统一汇报，不要沉默，也不要等用户追问',
    );
    expect(source).toContain('多个任务、多次回传尽量合并成一次清晰的汇报，保持简短、结论先行，避免重复刷屏');
  });
});
