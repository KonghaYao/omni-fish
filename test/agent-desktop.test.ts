import { describe, expect, it } from 'vitest';
import {
  AGENT_DESKTOP_TOOL,
  CUA_SYSTEM_PROMPT,
  parseAgentDesktopEnvelope,
  validateAgentDesktopCall,
} from '../src/lib/agent-desktop.js';

describe('agent-desktop CUA bridge', () => {
  it('requires a command and blocks the long-running mcp server', () => {
    expect(() => validateAgentDesktopCall({})).toThrow(/command/);
    expect(() => validateAgentDesktopCall({ command: 'MCP' })).toThrow(/小写命令名/);
    expect(() => validateAgentDesktopCall({ command: 'mcp' })).toThrow(/mcp server/);
    expect(validateAgentDesktopCall({ command: 'snapshot', args: ['--app', 'Finder'] })).toEqual({
      command: 'snapshot',
      args: ['--app', 'Finder'],
    });
  });

  it('validates args and stdin types', () => {
    expect(() => validateAgentDesktopCall({ command: 'click', args: 'x' })).toThrow(/字符串数组/);
    expect(() => validateAgentDesktopCall({ command: 'click', args: [1] })).toThrow(/字符串/);
    expect(() => validateAgentDesktopCall({ command: 'type', stdin: 1 })).toThrow(/stdin/);
    expect(validateAgentDesktopCall({ command: 'type', args: ['--stdin'], stdin: 'hello' }).stdin).toBe('hello');
  });

  it('parses JSON envelopes, including a final log line', () => {
    expect(parseAgentDesktopEnvelope('{"ok":true,"command":"status"}')).toEqual({ ok: true, command: 'status' });
    expect(parseAgentDesktopEnvelope('debug\n{"ok":false,"error":{"code":"STALE_REF"}}\n')).toEqual({
      ok: false,
      error: { code: 'STALE_REF' },
    });
    expect(parseAgentDesktopEnvelope('{\n  "ok": true\n}\n')).toEqual({ ok: true });
    expect(parseAgentDesktopEnvelope('not json')).toBeUndefined();
  });

  it('prompt covers desktop delegation, screen sharing, human review, and privacy', () => {
    expect(CUA_SYSTEM_PROMPT).toContain('delegate_task');
    expect(CUA_SYSTEM_PROMPT).toContain('computer use agent');
    expect(CUA_SYSTEM_PROMPT).toContain('屏幕共享');
    expect(CUA_SYSTEM_PROMPT).toMatch(/用户本人检查/);
    expect(CUA_SYSTEM_PROMPT).toContain('危险或不可逆');
    expect(CUA_SYSTEM_PROMPT).toContain('敏感内容');
  });

  it('prompt limits CUA to explicit user requests and stops immediately on request', () => {
    expect(CUA_SYSTEM_PROMPT).toContain('用户有时不希望后台操作电脑');
    expect(CUA_SYSTEM_PROMPT).toContain('只在用户当前明确要求时操作');
    expect(CUA_SYSTEM_PROMPT).toContain('不主动接管或反复操作');
    expect(CUA_SYSTEM_PROMPT).toContain('立即停止并交回用户本人检查');
  });

  it('tool definition is a single command interface with stdin support', () => {
    expect(AGENT_DESKTOP_TOOL.name).toBe('agent_desktop');
    expect(AGENT_DESKTOP_TOOL.parameters.required).toEqual(['command']);
    expect(Object.keys(AGENT_DESKTOP_TOOL.parameters.properties).sort()).toEqual(['args', 'command', 'stdin']);
    expect(AGENT_DESKTOP_TOOL.isConcurrencySafe()).toBe(false);
    expect(AGENT_DESKTOP_TOOL.description).toContain('skills');
    expect(AGENT_DESKTOP_TOOL.description).toMatch(/用户本人检查|用户检查/);
    expect(AGENT_DESKTOP_TOOL.description).toContain('--headed');
  });
});
