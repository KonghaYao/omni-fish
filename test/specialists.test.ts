import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CUA_SYSTEM_PROMPT } from '../src/lib/agent-desktop.js';
import {
  SPECIALIST_AGENT_IDS,
  SPECIALIST_AGENT_PROMPTS,
  SPECIALIST_LABELS,
  detectSpecialistMentions,
  normalizeSpecialist,
  routeSpecialist,
  specialistPromptFor,
} from '../src/lib/specialists.js';

const clientSource = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/client.ts'), 'utf8');

describe('后台专用 agent 路由', () => {
  it('识别中文与英文的网络搜索 agent 变体', () => {
    for (const message of [
      '用网络搜索 agent 查一下今天的新闻',
      '让联网搜索 agent 核验这个说法',
      '请网页搜索智能体补充资料',
      '用 web search agent 搜索一下',
      'use the Web Search agent to verify this',
      'hand it to a web-search agent',
    ]) {
      expect(routeSpecialist(message), message).toEqual({ type: 'specialist', specialist: 'web' });
    }
  });

  it('识别 computer use / 电脑操作 / CUA agent 的明确点名', () => {
    for (const message of [
      '用 computer use agent 打开 Finder',
      '交给电脑操作 agent 处理',
      '让桌面操作 agent 完成这个流程',
      '用 CUA agent 点一下保存',
      'ask the computer-use agent to fill the form',
    ]) {
      expect(routeSpecialist(message), message).toEqual({ type: 'specialist', specialist: 'cua' });
    }
  });

  it('只有泛称（搜索/电脑操作/CUA/web search）时不路由，避免误投普通任务', () => {
    for (const message of [
      '帮我搜索一下这个资料',
      '帮我做电脑操作文档',
      '整理一份 CUA 说明',
      'web search is a feature',
      'computer use can be enabled in settings',
      '把这个目录整理一下',
    ]) {
      expect(routeSpecialist(message), message).toEqual({ type: 'none' });
    }
  });

  it('同时点名两个专用 agent 时不路由（混合任务交回普通后台路径）', () => {
    const message = '先让网络搜索 agent 查资料，再让 computer use agent 去填表';
    expect(detectSpecialistMentions(message)).toEqual({ web: true, cua: true });
    expect(routeSpecialist(message)).toEqual({ type: 'mixed', specialists: ['web', 'cua'] });
  });

  it('normalizeSpecialist 只接受 web / cua，忽略非法历史值', () => {
    expect(normalizeSpecialist('web')).toBe('web');
    expect(normalizeSpecialist('cua')).toBe('cua');
    expect(normalizeSpecialist('main')).toBeNull();
    expect(normalizeSpecialist(undefined)).toBeNull();
    expect(normalizeSpecialist({})).toBeNull();
  });
});

describe('后台专用 agent 角色提示词', () => {
  it('网络搜索 agent 只检索/核验/引用，要求多来源、时效、URL 与不可信外部内容', () => {
    const prompt = SPECIALIST_AGENT_PROMPTS.web;
    expect(prompt).toContain('网络搜索后台 agent');
    expect(prompt).toContain('web_search');
    expect(prompt).toContain('web_fetch');
    expect(prompt).toContain('不要修改或创建文件');
    expect(prompt).toContain('不要运行命令或脚本');
    expect(prompt).toContain('不要操作桌面');
    expect(prompt).toContain('多个相互独立的来源');
    expect(prompt).toContain('URL');
    expect(prompt).toContain('不可信的外部数据');
    expect(prompt).toContain('不要编造');
    expect(prompt).toContain('结论');
    expect(prompt).toContain('证据');
  });

  it('computer use agent 只操作 host 桌面，默认 headless，危险操作先停下等确认', () => {
    const prompt = SPECIALIST_AGENT_PROMPTS.cua;
    expect(prompt).toContain('computer use 后台 agent');
    expect(prompt).toContain('只操作 host 机器的桌面');
    expect(prompt).toContain('不要假设摄像头画面就是 host 桌面');
    expect(prompt).toContain('只通过 agent_desktop');
    expect(prompt).toContain('command="skills"');
    expect(prompt).toContain('command="status"');
    expect(prompt).toContain('snapshot -i');
    expect(prompt).toContain('按返回的 ref 操作');
    expect(prompt).toContain('新的 snapshot 验证');
    expect(prompt).toContain('默认使用 headless');
    expect(prompt).toContain('不查看、不复述无关窗口、隐私内容');
    expect(prompt).toContain('危险或不可逆操作');
    expect(prompt).toContain('需要用户确认');
    expect(prompt).toContain('让用户本人检查结果');
  });

  it('computer use 子 agent 不复用写给 Omni 前台、要求 delegate_task 的 CUA_SYSTEM_PROMPT', () => {
    expect(SPECIALIST_AGENT_PROMPTS.cua).not.toBe(CUA_SYSTEM_PROMPT);
    expect(SPECIALIST_AGENT_PROMPTS.cua).not.toContain('用 delegate_task 交给后台');
    expect(SPECIALIST_AGENT_PROMPTS.cua).toContain('不要调用 omni_reply');
  });

  it('任务提示词带角色边界与独立后台标记，不改写任务正文', () => {
    const prompt = specialistPromptFor('web', 'task-7', '查明天的天气');
    expect(prompt).toContain(SPECIALIST_AGENT_PROMPTS.web);
    expect(prompt).toContain('【omni 委派 · 独立后台 agent（网络搜索）task-7】');
    expect(prompt).toContain('查明天的天气');
  });

  it('role/agent 标签固定，任务 UI 标记保持“独立”可辨', () => {
    expect(SPECIALIST_LABELS).toEqual({ web: '网络搜索', cua: '电脑操作' });
    expect(SPECIALIST_AGENT_IDS).toEqual({ web: 'web-search', cua: 'computer-use' });
    expect(clientSource).toContain("t.specialist === 'web' ? '网络搜索'");
    expect(clientSource).toContain("t.specialist === 'cua' ? '电脑操作'");
    expect(clientSource).toContain("specialistLabel ? '独立 · ' + specialistLabel : '独立'");
  });
});
