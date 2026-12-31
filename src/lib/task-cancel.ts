/**
 * 从 omni 的 `delegate_task({message})` 文本里识别「取消本地已派发任务」的独立指令。
 *
 * 这里只做保守的文本解析：必须同时出现取消动词和明确的本地任务指代（任务/task、
 * main-N/task-N、明确点名的后台专用 agent，或「它/刚才那个」这类明确的指代）。
 * 像「取消会议」「取消订阅」「取消刚才的会议」这种在说外部动作的请求不会被识别，
 * 仍按新任务派发。
 */

import { detectSpecialistMentions } from './specialists.js';

export type CancelTaskTarget =
  | { type: 'id'; id: string }
  | { type: 'latest' }
  | { type: 'running' }
  | { type: 'description'; description: string }
  | { type: 'allRunning' }
  | { type: 'unsupported'; reason: string };

export type CancelTaskRequest = { raw: string; target: CancelTaskTarget };

export type CancelTaskResolution =
  | { outcome: 'target'; task: any }
  | { outcome: 'all'; tasks: any[] }
  | { outcome: 'none'; message: string }
  | { outcome: 'ambiguous'; message: string; candidates: any[] }
  | { outcome: 'alreadyFinished'; task: any; message: string }
  | { outcome: 'alreadyCanceled'; task: any; message: string };

const PUNCTUATION = /[\s\u3000，。！？、,.!?;；:：~～"'“”‘’()（）【】[\]{}<>《》…·\-_/\\|]/g;
const VERB =
  '(?:取消|停止|中止|终止|叫停|停掉|停下|暂停|别做|不用做|不要做|别再做了?|别继续了?|不用继续了?|不再做了?|别弄|不用弄|不要弄|cancel|stop|abort|halt|kill)';
const POLITE_PREFIX =
  /^(?:(?:请|请你|麻烦|麻烦你|帮我|帮忙|给我|你能不能|能不能|可以|可以帮我|你可以|你能|你去|我要|我想|我想要|想|要|快速|立刻|马上|please|canyou|couldyou|wouldyou|willyou|iwantto|iwouldliketo|lets|letus)+)/;
const POLITE_SUFFIX = /(?:吧|吗|嘛|谢谢|谢谢你|感谢|啊|哈|哦|了|一下|please|thanks|thankyou)+$/;

const TASK_NOUN = /(?:任务|tasks?)/;
const ID_TOKEN = /(main|task)(\d+)/;

const GENERIC_LATEST =
  /刚才那个|刚才的|刚才|刚刚|上一个的|上一个|最近的|最近|最新的|最新|最后的|最后|之前那个|之前的|前面那个|last|latest|previous|recent/;
const GENERIC_ALL = /所有|全部|all|everything/;
const GENERIC_TOKENS =
  /刚才那个|刚才的|刚才|刚刚|上一个的|上一个|最近的|最近|最新的|最新|最后的|最后|之前那个|之前的|前面那个|所有|全部|当前|现在|正在运行|正在执行|运行中|进行中|正在|执行中|运行|进行|它|这个|那个|我的|我|我们|我们的|omni的|后台的|the|current|running|active|ongoing|now|it|this|that|all|everything|latest|last|previous|recent|的/g;

const compact = (value: unknown): string =>
  String(value ?? '')
    .toLowerCase()
    .replace(PUNCTUATION, '');

/** 去掉常见中英文语气词，保留「取消/停止 + 任务目标」的骨架。 */
const cleanMessage = (message: string): string => {
  let text = compact(message);
  text = text.replace(POLITE_PREFIX, '');
  text = text.replace(POLITE_SUFFIX, '');
  return text;
};

/** 去掉任务名词、编号前缀和「这个/那个」等装饰，拿到真正的目标描述。 */
const cleanObject = (object: string): string => {
  let text = object;
  text = text.replace(/^(?:the|a|an)+/, '');
  text = text.replace(/^(?:任务|tasks?)/, '');
  text = text.replace(/(?:任务|tasks?)$/, '');
  text = text.replace(/^(?:这个|那个|编号|id|the)+/, '');
  text = text.replace(/(?:这个|那个|的|编号|id|the)+$/, '');
  return text;
};

const isGenericObject = (object: string): boolean => object.replace(GENERIC_TOKENS, '') === '';

const genericTarget = (object: string): CancelTaskTarget => {
  if (GENERIC_ALL.test(object)) return { type: 'allRunning' };
  if (GENERIC_LATEST.test(object)) return { type: 'latest' };
  return { type: 'running' };
};

/**
 * 解析消息；返回 null 表示这不是「取消本地任务」，调用方应继续按普通任务/追加处理。
 */
export const parseCancelTaskRequest = (message: string): CancelTaskRequest | null => {
  const text = cleanMessage(message);
  if (text === '') return null;

  let object: string | null = null;
  {
    const start = text.match(new RegExp('^' + VERB + '(?:掉|一下|了)?'));
    if (start) object = text.slice(start[0].length);
  }
  if (object === null) {
    const viaBa = text.match(new RegExp('^[把将](.+?)(?:给)?' + VERB + '(?:掉|一下|了)?$'));
    if (viaBa) object = viaBa[1];
  }
  if (object === null) {
    const end = text.match(new RegExp('^(.+?)' + VERB + '(?:掉|一下|了)?$'));
    if (end) object = end[1].replace(/^[把将]/, '');
  }

  if (object === null) {
    // 取消动词不在固定位置（例如「…取消…然后…」）：只要还带本地任务指代，就按取消指令澄清，
    // 绝不能把它当追加/新任务派发。没有本地任务指代的「取消会议」等仍交给普通任务路径。
    if (new RegExp(VERB).test(text) && (TASK_NOUN.test(text) || ID_TOKEN.test(text))) {
      return { raw: message, target: { type: 'unsupported', reason: '取消语句包含多余内容，无法确认要取消的任务' } };
    }
    return null;
  }

  const directId = object.match(/^(?:the|a|an)*(?:任务|tasks?)?(main|task)(\d+)(?:这个|那个)?(?:的)?(?:任务|tasks?)?$/);
  if (directId) return { raw: message, target: { type: 'id', id: `${directId[1]}-${directId[2]}` } };

  const hasTaskNoun = TASK_NOUN.test(object);
  const idMatch = object.match(ID_TOKEN);
  const mentions = detectSpecialistMentions(object);
  const hasSpecialistName = mentions.web || mentions.cua;
  if (!hasTaskNoun && !idMatch && !hasSpecialistName && !isGenericObject(cleanObject(object))) return null;

  const cleaned = cleanObject(object);
  const cleanedId = cleaned.match(/^(main|task)(\d+)$/);
  if (cleanedId) return { raw: message, target: { type: 'id', id: `${cleanedId[1]}-${cleanedId[2]}` } };

  if (cleaned !== '' && isGenericObject(cleaned)) {
    return { raw: message, target: genericTarget(cleaned) };
  }
  if (cleaned === '') return { raw: message, target: { type: 'running' } };

  return { raw: message, target: { type: 'description', description: cleaned } };
};

const statusLabel = (task: any): string => {
  if (task?.status === 'done') return '已完成';
  if (task?.status === 'error') return '失败';
  return '已结束';
};

const running = (tasks: any[]): any[] => tasks.filter((task) => task && task.status === 'running');

const findTask = (tasks: any[], id: string): any | undefined =>
  tasks.find((task) => task && (task.id === id || task.childId === id || task.childName === id));

const stripFillers = (text: string): string =>
  text
    .replace(/正在|在|一下|帮我|请|那个|这个|一个|关于|的|刚才|刚刚|最近|最新|最后|上一个|之前的|前面那个/g, '')
    .replace(/^(?:the|last|latest|previous|recent|current)|(?:the|last|latest|previous|recent|current)$/g, '');

const bigrams = (text: string): string[] => {
  if (text.length < 2) return [];
  const out: string[] = [];
  for (let i = 0; i < text.length - 1; i += 1) out.push(text.slice(i, i + 2));
  return out;
};

/** 任务文本 + 追加 + 名称的轻量匹配；宁可不匹配，也不模糊到误取消。 */
const matchDescription = (task: any, description: string): boolean => {
  const query = stripFillers(compact(description)).replace(
    /^(?:名称为|名称是|名字叫|名字是|名为|名叫|叫做|叫|named|called)/,
    '',
  );
  if (query === '') return false;
  const parts = [
    task?.id,
    task?.task,
    ...(Array.isArray(task?.amendments) ? task.amendments : []),
    task?.childName,
    task?.childId,
  ]
    .filter((value) => typeof value === 'string')
    .map((value) => stripFillers(compact(value)))
    .filter((value) => value !== '');
  if (parts.some((part) => part.includes(query))) return true;
  if (query.length < 3) return false;
  const grams = bigrams(query);
  if (grams.length < 2) return false;
  const joined = parts.join('|');
  const hits = grams.filter((gram) => joined.includes(gram)).length;
  return hits / grams.length >= 0.8;
};

export const resolveCancelTaskRequest = (tasks: any[], request: CancelTaskRequest): CancelTaskResolution => {
  const list = Array.isArray(tasks) ? tasks : [];
  const target = request.target;

  if (target.type === 'unsupported') {
    return { outcome: 'none', message: `无法确认要取消哪个任务：${target.reason}。请只说明任务编号或任务描述。` };
  }

  if (target.type === 'allRunning') {
    const matches = running(list);
    if (matches.length === 0) return { outcome: 'none', message: '现在没有正在运行的任务可取消。' };
    return { outcome: 'all', tasks: matches };
  }

  const finish = (task: any, missingMessage: string): CancelTaskResolution => {
    if (!task) return { outcome: 'none', message: missingMessage };
    if (task.status === 'canceled') {
      return { outcome: 'alreadyCanceled', task, message: `任务 ${task.id} 已经取消，无需重复取消。` };
    }
    if (task.status !== 'running') {
      return {
        outcome: 'alreadyFinished',
        task,
        message: `任务 ${task.id} 已结束（${statusLabel(task)}），无需取消。`,
      };
    }
    return { outcome: 'target', task };
  };

  if (target.type === 'id') {
    return finish(findTask(list, target.id), `没有找到任务 ${target.id}。`);
  }

  if (target.type === 'latest') {
    const latest = list.length > 0 ? list[list.length - 1] : undefined;
    if (!latest) return { outcome: 'none', message: '现在没有已派发的任务。' };
    if (latest.status === 'canceled') {
      return { outcome: 'alreadyCanceled', task: latest, message: `任务 ${latest.id} 已经取消，无需重复取消。` };
    }
    if (latest.status !== 'running') {
      return {
        outcome: 'alreadyFinished',
        task: latest,
        message: `任务 ${latest.id} 已结束（${statusLabel(latest)}），无需取消。`,
      };
    }
    return { outcome: 'target', task: latest };
  }

  if (target.type === 'description') {
    const active = running(list).filter((task) => matchDescription(task, target.description));
    if (active.length === 1) return { outcome: 'target', task: active[0] };
    if (active.length > 1) {
      const ids = active.map((task) => task.id).join('、');
      return {
        outcome: 'ambiguous',
        candidates: active,
        message: `无法确定要取消哪个任务（匹配到 ${ids}）。请说明任务编号。`,
      };
    }
    const finished = list.filter(
      (task) => task && task.status !== 'running' && matchDescription(task, target.description),
    );
    if (finished.length === 1) {
      return finish(finished[0], '');
    }
    return {
      outcome: 'none',
      message: `没有找到匹配「${target.description}」的正在运行任务。请说明任务编号或更明确的描述。`,
    };
  }

  // running/current/generic：只在唯一运行任务时动手，多个运行时要求澄清。
  const active = running(list);
  if (active.length === 0) return { outcome: 'none', message: '现在没有正在运行的任务可取消。' };
  if (active.length > 1) {
    const ids = active.map((task) => task.id).join('、');
    return {
      outcome: 'ambiguous',
      candidates: active,
      message: `无法确定要取消哪个任务（正在运行：${ids}）。请说明任务编号。`,
    };
  }
  return { outcome: 'target', task: active[0] };
};
