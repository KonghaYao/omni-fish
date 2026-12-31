/**
 * CUA（Computer Use Agent）桥接：只在用户打开 omni-fish 的 CUA 开关时，向 DSH agent
 * 暴露 agent-desktop 工具。真正操作桌面的是全局安装的 agent-desktop CLI；本模块只负责
 * 参数校验、可执行文件发现和一次命令的调用，不内置模型、不自行循环。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
const MAX_ARGS = 256;
const MAX_ARG_CHARS = 200_000;
const MAX_STDIN_CHARS = 1_000_000;
const MAX_STDOUT_CHARS = 16_000_000;
const MAX_STDERR_CHARS = 2_000_000;
const DEFAULT_TIMEOUT_MS = 120_000;
/** `mcp` 是长期运行的 stdio server，不适合被一次性工具调用拉起。 */
const BLOCKED_COMMANDS = new Set(['mcp']);
const COMMAND_RE = /^[a-z][a-z0-9-]*$/;
/**
 * 给 omni 前台的系统提示补充段。只在 CUA 开关打开时追加；不覆盖用户自定义提示词。
 * 强调：omni 不自己操作桌面，只通过 delegate_task 交给后台；要先能看见画面，且最终由人检查。
 */
export const CUA_SYSTEM_PROMPT = [
    'CUA（桌面操作）已开启：用户允许你协助查看并操作用户本机桌面。这里的“本机”是后台 agent 所在的 host 机器，不一定是用户手持设备或摄像头所在的设备。',
    '用户有时不希望后台操作电脑：即使 CUA 开关开启，也只在用户当前明确要求时操作，不主动接管或反复操作；用户要求停止或表示不想被操作时，立即停止并交回用户本人检查。',
    '当用户要求你在桌面应用里查看、点击、输入、打开或切换窗口、读取界面内容、完成跨应用流程时，用 delegate_task 交给后台，并在 message 里明确点名「computer use agent」（写清目标应用或窗口、要完成的最终结果、禁止做的事）。后台的 computer use agent 有 agent-desktop 工具，会先观察再操作，动作后用新快照验证；不要自己假装已经操作。',
    '如果任务需要你看当前屏幕，先请用户打开浮窗上的「屏幕共享」；没有收到共享画面时，不要假装看见屏幕或窗口里的内容。',
    '删除、付款、发送消息、关闭未保存内容、修改系统设置等危险或不可逆操作，必须先让用户确认；后台完成后，请用户本人检查结果，不要替用户宣称已经确认。',
    '不要在对话中复述无关的屏幕、窗口、文件或账号等敏感内容；只说你完成当前任务所需的信息。',
    '执行前先确认要操作的是 host 桌面还是用户手持设备；CUA 只能操作 host 本机，不能直接操作手机等另一台设备。',
].join('\n');
/** agent-desktop 可执行文件的候选位置；npm 全局 bin 目录可能不在 DSH 进程的 PATH 里。 */
export const agentDesktopBinaryCandidates = () => {
    const candidates = [];
    const envBin = process.env.AGENT_DESKTOP_BIN;
    if (typeof envBin === 'string' && envBin.trim() !== '')
        candidates.push(envBin.trim());
    const home = homedir();
    candidates.push(join(home, '.npm-global', 'bin', 'agent-desktop'));
    candidates.push('/opt/homebrew/bin/agent-desktop');
    candidates.push('/usr/local/bin/agent-desktop');
    if (process.platform === 'win32') {
        candidates.push(join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm', 'agent-desktop.cmd'));
    }
    const names = process.platform === 'win32' ? ['agent-desktop.cmd', 'agent-desktop.exe', 'agent-desktop'] : ['agent-desktop'];
    const pathValue = process.env.PATH || '';
    for (const dir of pathValue.split(delimiter)) {
        if (dir === '')
            continue;
        for (const name of names)
            candidates.push(join(dir, name));
    }
    return [...new Set(candidates)];
};
export const resolveAgentDesktopBinary = () => {
    const envBin = process.env.AGENT_DESKTOP_BIN;
    if (typeof envBin === 'string' && envBin.trim() !== '') {
        return existsSync(envBin.trim()) ? envBin.trim() : null;
    }
    for (const candidate of agentDesktopBinaryCandidates()) {
        if (existsSync(candidate))
            return candidate;
    }
    return null;
};
export const isAgentDesktopAvailable = () => resolveAgentDesktopBinary() !== null;
export const validateAgentDesktopCall = (value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('agent_desktop 参数必须是对象');
    }
    const input = value;
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!COMMAND_RE.test(command)) {
        throw new Error('agent_desktop.command 必须是小写命令名，例如 snapshot、click、set-value、batch、skills');
    }
    if (BLOCKED_COMMANDS.has(command)) {
        throw new Error('agent_desktop 不通过工具启动 mcp server；请使用 agent_desktop 命令接口');
    }
    if (input.args !== undefined && !Array.isArray(input.args)) {
        throw new Error('agent_desktop.args 必须是字符串数组');
    }
    const args = (input.args ?? []);
    if (args.length > MAX_ARGS)
        throw new Error('agent_desktop.args 数量过多');
    const normalizedArgs = [];
    for (const arg of args) {
        if (typeof arg !== 'string')
            throw new Error('agent_desktop.args 的每个元素都必须是字符串');
        if (arg.length > MAX_ARG_CHARS)
            throw new Error('agent_desktop 单个参数过长');
        normalizedArgs.push(arg);
    }
    if (input.stdin !== undefined && typeof input.stdin !== 'string') {
        throw new Error('agent_desktop.stdin 必须是字符串');
    }
    if (typeof input.stdin === 'string' && input.stdin.length > MAX_STDIN_CHARS) {
        throw new Error('agent_desktop.stdin 过长');
    }
    return {
        command,
        args: normalizedArgs,
        ...(typeof input.stdin === 'string' ? { stdin: input.stdin } : {}),
    };
};
/** 有些命令会混入空行或日志；优先解析整段 JSON，失败时从后往前找最后一行 JSON。 */
export const parseAgentDesktopEnvelope = (stdout) => {
    const text = stdout.trim();
    if (text === '')
        return undefined;
    try {
        return JSON.parse(text);
    }
    catch {
        const lines = text.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim();
            if (!line.startsWith('{') && !line.startsWith('['))
                continue;
            try {
                return JSON.parse(line);
            }
            catch {
                /* 继续尝试上一行 */
            }
        }
    }
    return undefined;
};
/**
 * 执行一次 agent-desktop 命令。所有操作默认 headless（agent-desktop 的默认），
 * 由调用方/工具描述决定是否需要 user-requested 的 --headed。
 */
export const runAgentDesktop = (value, options = {}) => {
    let call;
    try {
        call = validateAgentDesktopCall(value);
    }
    catch (error) {
        return Promise.reject(error);
    }
    const binary = resolveAgentDesktopBinary();
    if (binary === null) {
        return Promise.reject(new Error('未找到全局 agent-desktop。请先运行 `npm install -g agent-desktop`，然后运行 `agent-desktop status` 检查权限。'));
    }
    const args = [call.command, ...call.args];
    const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(options.timeoutMs, 600_000)
        : DEFAULT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(binary, args, {
                env: process.env,
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
            });
        }
        catch (error) {
            reject(error);
            return;
        }
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;
        let overflowed = false;
        let aborted = false;
        const onAbort = () => {
            aborted = true;
            child.kill('SIGKILL');
        };
        const signal = options.signal;
        if (signal !== undefined) {
            if (signal.aborted) {
                onAbort();
            }
            else {
                signal.addEventListener('abort', onAbort, { once: true });
            }
        }
        const cleanup = () => {
            clearTimeout(timer);
            if (signal !== undefined)
                signal.removeEventListener('abort', onAbort);
        };
        const rejectOnce = (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(error);
        };
        const succeed = (result) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolve(result);
        };
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        if (typeof timer.unref === 'function')
            timer.unref();
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            stdout += chunk;
            if (stdout.length > MAX_STDOUT_CHARS) {
                overflowed = true;
                child.kill('SIGKILL');
            }
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
            if (stderr.length > MAX_STDERR_CHARS) {
                overflowed = true;
                child.kill('SIGKILL');
            }
        });
        child.stdin.on('error', () => {
            /* 子进程提前退出时写 stdin 可能 EPIPE，结果由 close 事件统一处理 */
        });
        child.on('error', (error) => {
            rejectOnce(new Error(`无法启动 agent-desktop：${String(error?.message ?? error)}`));
        });
        child.on('close', (code, closeSignal) => {
            if (timedOut) {
                rejectOnce(new Error(`agent-desktop ${call.command} 超时（${Math.round(timeoutMs / 1000)}s）`));
                return;
            }
            if (overflowed) {
                rejectOnce(new Error(`agent-desktop ${call.command} 输出超过上限，已中止`));
                return;
            }
            if (aborted || closeSignal !== null) {
                rejectOnce(new Error(`agent-desktop ${call.command} 已取消`));
                return;
            }
            const envelope = parseAgentDesktopEnvelope(stdout);
            if (envelope !== undefined) {
                const ok = code === 0 && !(typeof envelope === 'object' && envelope !== null && envelope.ok === false);
                succeed({
                    ok,
                    exitCode: code,
                    envelope,
                    stdout,
                    stderr,
                    ...(ok ? {} : { error: typeof envelope?.error === 'string' ? envelope.error : undefined }),
                });
                return;
            }
            if (code === 0) {
                succeed({ ok: true, exitCode: code, stdout, stderr });
                return;
            }
            const tail = stderr.trim() || stdout.trim();
            rejectOnce(new Error(`agent-desktop ${call.command} 退出码 ${code}${tail === '' ? '' : `：${tail.slice(-2000)}`}`));
        });
        if (call.stdin !== undefined)
            child.stdin.end(call.stdin);
        else
            child.stdin.end();
    });
};
/** 注册给 DSH 主 agent 的 CUA 工具；是否可见由 omni-fish 的 CUA 开关按 step 决定。 */
export const AGENT_DESKTOP_TOOL = {
    name: 'agent_desktop',
    description: '用全局 agent-desktop 查看并操作后台 host 机器的桌面（macOS/Windows/Linux；不是用户手持设备/摄像头所在设备），支持可访问性树快照、按 ref 点击/输入、窗口/应用管理、截图、剪贴板和批量动作。仅在用户已打开 omni-fish 的 CUA 开关时可用。先调用 command="skills"、args=["get","desktop"] 和 ["get","platform"] 了解流程，再用 snapshot -i 观察、按返回的 ref 操作、动作后用新快照验证；默认 headless，除非用户明确要求可见或物理操作，不要自行加 --headed。不要访问与任务无关的窗口/隐私内容；不可逆、付款、删除、发送消息、关闭未保存内容等先向用户确认；完成后保留最终状态，让用户本人检查结果，并用 omni_reply 简短汇报。',
    parameters: {
        type: 'object',
        properties: {
            command: {
                type: 'string',
                description: 'agent-desktop 子命令，例如 snapshot、find、click、set-value、type、press、wait、screenshot、list-windows、launch、batch、skills、status。mcp 不允许。',
            },
            args: {
                type: 'array',
                items: { type: 'string' },
                description: '传给子命令的 CLI 参数数组；文本输入优先使用 --stdin 配合 stdin 字段。',
            },
            stdin: {
                type: 'string',
                description: '可选：写入 agent-desktop 的标准输入；配合 type/set-value/clipboard-set 的 --stdin 使用。',
            },
        },
        required: ['command'],
        additionalProperties: false,
    },
    output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
            return [{ type: 'text', text: JSON.stringify(value) }];
        },
    },
    isConcurrencySafe: () => false,
};
//# sourceMappingURL=agent-desktop.js.map