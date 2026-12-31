import { describe, expect, it } from 'vitest';
import { parseCancelTaskRequest, resolveCancelTaskRequest } from '../src/lib/task-cancel.js';

const task = (id: string, text: string, status = 'running', extra: Record<string, any> = {}) => ({
  id,
  task: text,
  amendments: [],
  status,
  ...extra,
});

describe('取消任务文本识别', () => {
  it('识别当前任务、最近任务、指定 id 和描述', () => {
    expect(parseCancelTaskRequest('停止当前任务')?.target).toEqual({ type: 'running' });
    expect(parseCancelTaskRequest('取消刚才的任务')?.target).toEqual({ type: 'latest' });
    expect(parseCancelTaskRequest('取消 main-5')?.target).toEqual({ type: 'id', id: 'main-5' });
    expect(parseCancelTaskRequest('取消 task-3 这个任务')?.target).toEqual({ type: 'id', id: 'task-3' });
    expect(parseCancelTaskRequest('取消正在检查屏幕的任务')?.target).toEqual({
      type: 'description',
      description: '正在检查屏幕',
    });
    expect(parseCancelTaskRequest('取消所有任务')?.target).toEqual({ type: 'allRunning' });
    expect(parseCancelTaskRequest('别做了')?.target).toEqual({ type: 'running' });
    // 明确点名后台专用 agent 的取消请求也按本地取消处理，不能落到路由创建新任务。
    expect(parseCancelTaskRequest('取消网络搜索 agent')?.target).toEqual({
      type: 'description',
      description: '网络搜索agent',
    });
    expect(parseCancelTaskRequest('停止 computer use agent')?.target).toEqual({
      type: 'description',
      description: 'computeruseagent',
    });
  });

  it('不把外部「取消会议/取消订阅」误认为本地任务取消', () => {
    expect(parseCancelTaskRequest('取消会议')).toBeNull();
    expect(parseCancelTaskRequest('取消订阅')).toBeNull();
    expect(parseCancelTaskRequest('帮我取消明天的会议')).toBeNull();
    expect(parseCancelTaskRequest('取消刚才的会议')).toBeNull();
    expect(parseCancelTaskRequest('取消订阅并顺便查一下天气')).toBeNull();
  });

  it('带任务指代但夹带额外内容时仍按取消处理，不落到追加/新任务', () => {
    const mixed = parseCancelTaskRequest('取消刚才的任务然后查天气');
    expect(mixed).not.toBeNull();
    expect(mixed?.target.type).toBe('description');
    const late = parseCancelTaskRequest('先查天气再把刚才的任务取消');
    expect(late).not.toBeNull();
  });
});

describe('取消目标解析', () => {
  const tasks = [task('main-1', '检查一下屏幕', 'running'), task('task-2', '整理会议纪要', 'running')];

  it('指定 id、最新任务与描述都能唯一命中', () => {
    expect(resolveCancelTaskRequest(tasks, parseCancelTaskRequest('取消 main-1')!)).toMatchObject({
      outcome: 'target',
      task: { id: 'main-1' },
    });
    expect(resolveCancelTaskRequest(tasks, parseCancelTaskRequest('取消刚才的任务')!)).toMatchObject({
      outcome: 'target',
      task: { id: 'task-2' },
    });
    expect(resolveCancelTaskRequest(tasks, parseCancelTaskRequest('取消正在检查屏幕的任务')!)).toMatchObject({
      outcome: 'target',
      task: { id: 'main-1' },
    });
  });

  it('按名称取消：匹配 standalone 的 childName / 名称说法', () => {
    const named = [task('task-3', '随便的任务', 'running', { childName: 'weekly-report' })];
    expect(resolveCancelTaskRequest(named, parseCancelTaskRequest('取消名为 weekly-report 的任务')!)).toMatchObject({
      outcome: 'target',
      task: { id: 'task-3' },
    });
    expect(resolveCancelTaskRequest(named, parseCancelTaskRequest('取消 weekly-report 的任务')!)).toMatchObject({
      outcome: 'target',
      task: { id: 'task-3' },
    });
    expect(resolveCancelTaskRequest(named, parseCancelTaskRequest('取消刚才的 task-3 任务')!)).toMatchObject({
      outcome: 'target',
      task: { id: 'task-3' },
    });
  });

  it('多个运行任务时无目标取消要求澄清，不误取消', () => {
    const result = resolveCancelTaskRequest(tasks, parseCancelTaskRequest('停止当前任务')!);
    expect(result).toMatchObject({ outcome: 'ambiguous' });
    expect(result.outcome === 'ambiguous' && result.candidates.map((item) => item.id)).toEqual(['main-1', 'task-2']);
  });

  it('描述匹配到多个任务时要求澄清', () => {
    const ambiguous = [task('main-1', '检查屏幕后截图'), task('task-2', '检查屏幕并报告')];
    expect(resolveCancelTaskRequest(ambiguous, parseCancelTaskRequest('取消检查屏幕的任务')!)).toMatchObject({
      outcome: 'ambiguous',
    });
  });

  it('无目标任务返回无目标，不创建/修改任何任务', () => {
    expect(resolveCancelTaskRequest([], parseCancelTaskRequest('取消刚才的任务')!)).toMatchObject({ outcome: 'none' });
    expect(resolveCancelTaskRequest(tasks, parseCancelTaskRequest('取消 main-99')!)).toMatchObject({ outcome: 'none' });
    expect(resolveCancelTaskRequest(tasks, parseCancelTaskRequest('取消正在写代码的任务')!)).toMatchObject({
      outcome: 'none',
    });
  });

  it('已结束/已取消任务返回幂等结果', () => {
    const done = [task('main-1', '查天气', 'done')];
    expect(resolveCancelTaskRequest(done, parseCancelTaskRequest('取消刚才的任务')!)).toMatchObject({
      outcome: 'alreadyFinished',
    });
    const canceled = [task('main-1', '查天气', 'canceled')];
    expect(resolveCancelTaskRequest(canceled, parseCancelTaskRequest('取消 main-1')!)).toMatchObject({
      outcome: 'alreadyCanceled',
    });
  });
});
