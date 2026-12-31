import { describe, expect, it } from 'vitest';
import { DELEGATE_TASK_TOOL_EN, DELEGATE_TASK_TOOL_ZH, delegateTaskToolFor } from '../src/lib/tools.js';

type DelegateTaskTool = typeof DELEGATE_TASK_TOOL_ZH;

/** 递归收集对象结构（键 + 类型），用于比较两套语言变体的工具形状是否一致。 */
const shapeOf = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(shapeOf);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, shapeOf(record[key])]),
    );
  }
  return value === null ? 'null' : typeof value;
};

const expectTrainingShape = (tool: DelegateTaskTool) => {
  expect(tool.type).toBe('function');
  const fn = tool.function;
  expect(fn.name).toBe('delegate_task');
  expect(Object.keys(fn).sort()).toEqual(['description', 'name', 'parameters', 'strict']);
  // 训练版：只有 message 一个入参，不再下发 task_id。
  expect(fn.strict).toBeNull();
  expect(fn.parameters.type).toBe('object');
  expect(Object.keys(fn.parameters.properties)).toEqual(['message']);
  expect(fn.parameters.properties.message.type).toBe('string');
  expect(fn.parameters.required).toEqual([]);
  expect(fn.parameters.additionalProperties).toBe(false);
  // 不出现训练版之外的参数。
  expect(fn.parameters.properties).not.toHaveProperty('task_id');
  expect(fn.parameters.properties).not.toHaveProperty('mode');
  expect(fn.parameters.properties).not.toHaveProperty('sessionId');
};

describe('delegate_task（MiniCPM-o 5.5 训练版工具面）', () => {
  it('zh 变体：名称 delegate_task，仅 message 入参，required []，additionalProperties false，strict null', () => {
    expectTrainingShape(DELEGATE_TASK_TOOL_ZH);
  });

  it('en 变体：名称 delegate_task，仅 message 入参，required []，additionalProperties false，strict null', () => {
    expectTrainingShape(DELEGATE_TASK_TOOL_EN);
  });

  it('中文变体的 description 与 message 说明覆盖训练要求（发起/追加或换题/取消/催进度）', () => {
    const fn = DELEGATE_TASK_TOOL_ZH.function;
    // description：一句话入参 + 结果稍后作为工具返回回填。
    for (const phrase of [
      '把需要检索、计算或多步才能完成的用户请求交给后台',
      '发起任务',
      '追加或收窄条件',
      '换题',
      '取消',
      '催问进度',
      '只填 message',
      '结果稍后作为工具返回回填',
    ]) {
      expect(fn.description).toContain(phrase);
    }
    // message：完整任务、保留要素、追加并入完整任务、取消、催进度不追加条件。
    for (const phrase of [
      '交给后台的完整一句话',
      '发起、追加或换题',
      '保留时间、地点、数量、偏好',
      '追加须把新条件并入完整任务',
      '不要只写增量',
      '取消',
      '催进度',
      '只问办到哪一步',
      '不追加条件',
      '不重复任务正文',
    ]) {
      expect(fn.parameters.properties.message.description).toContain(phrase);
    }
  });

  it('英文变体的 description 与 message 说明覆盖训练要求（start/append-or-narrow/change topic/cancel/progress）', () => {
    const fn = DELEGATE_TASK_TOOL_EN.function;
    for (const phrase of [
      'Send user requests that need research, calculation, or multiple steps to the background',
      'Starting a task',
      'adding or narrowing conditions',
      'changing the topic',
      'cancelling',
      'asking about progress',
      'fill in only message',
      'the result will come back later as the tool result',
    ]) {
      expect(fn.description).toContain(phrase);
    }
    for (const phrase of [
      'The complete request to send to the background',
      'For starting, appending, or changing topic',
      'preserve times, places, quantities, and preferences',
      'merge the new condition into the full task',
      'not just write the delta',
      'For cancellation',
      'For progress queries',
      'asking only which step has been reached',
      'without appending conditions or restating the task body',
    ]) {
      expect(fn.parameters.properties.message.description).toContain(phrase);
    }
  });

  it('工具说明提供两个后台专用 agent 的明确点名入口', () => {
    const zh = DELEGATE_TASK_TOOL_ZH.function.description;
    const en = DELEGATE_TASK_TOOL_EN.function.description;
    expect(zh).toContain('网络搜索 agent');
    expect(zh).toContain('computer use agent');
    expect(zh).toContain('一次任务只点名一个');
    expect(en).toContain('web search agent');
    expect(en).toContain('computer use agent');
    expect(en).toContain('Name at most one agent per task');
  });

  it('delegateTaskToolFor 按语言选择中文/英文变体', () => {
    expect(delegateTaskToolFor('zh')).toBe(DELEGATE_TASK_TOOL_ZH);
    expect(delegateTaskToolFor('en')).toBe(DELEGATE_TASK_TOOL_EN);
    // 未知/缺省语言回退到中文训练版。
    expect(delegateTaskToolFor(undefined)).toBe(DELEGATE_TASK_TOOL_ZH);
    expect(delegateTaskToolFor('fr')).toBe(DELEGATE_TASK_TOOL_ZH);
  });

  it('中英两套变体结构完全一致，仅字符串文案不同', () => {
    expect(shapeOf(DELEGATE_TASK_TOOL_ZH)).toEqual(shapeOf(DELEGATE_TASK_TOOL_EN));
    const zhParams = DELEGATE_TASK_TOOL_ZH.function.parameters;
    const enParams = DELEGATE_TASK_TOOL_EN.function.parameters;
    expect(Object.keys(zhParams.properties.message).sort()).toEqual(Object.keys(enParams.properties.message).sort());
    expect(zhParams.properties.message.type).toBe(enParams.properties.message.type);
    expect(zhParams.required).toEqual(enParams.required);
    expect(zhParams.additionalProperties).toBe(enParams.additionalProperties);
    expect(DELEGATE_TASK_TOOL_ZH.function.strict).toBe(DELEGATE_TASK_TOOL_EN.function.strict);
  });
});
