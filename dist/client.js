"use strict";
/**
 * omni-fish — client half：应用内浮动窗口（仿 MiniCPM-o 5.5 App）。
 *
 * 通过 shell.overlay 注册一个 frame-wide 浮窗（overlay 根节点 click-through），
 * 浮窗提供：可拖拽/折叠的 orb 窗口 / 消息详情与设置卡片 / 底部通话栏。
 * 已接入：麦克风采集（16kHz PCM16 → WS）、摄像头 1fps JPEG（WS）、omni 24kHz 语音播放。
 *
 * orb 的 WebGL 玻璃球与极光丝带实现移植自 Wensity UI 的 Siri Orb 组件
 * （https://ui.wensity.com/live-preview/siri-orb，页面标记 access: pro）。
 * 按用户要求直接采用该实现；授权/许可请自行确认（需持有 Wensity Pro license）。
 * 第三方归属说明见仓库 NOTICE / README「致谢 / 参考」。
 */
window.__ModuleLoader__.load({
    id: '@konghaoyao/omni-fish',
    factory(require) {
        const React = require('react');
        const ReactDOM = require('react-dom');
        const h = React.createElement;
        const { useState, useEffect, useRef, useLayoutEffect } = React;
        const FLOATING_OVERLAY_ID = 'omni-fish.floating';
        const FLOATING_ORDER = 100;
        const FLOAT_PREFS_KEY = 'ofish.floating.v2';
        const MODE_PREFS_KEY = 'ofish.mode.v1';
        const MODE_FLOATING = 'floating';
        const MODE_SIDEBAR = 'sidebar';
        const SIDEBAR_TAB_ID = '@konghaoyao/omni-fish';
        const SIDEBAR_TAB_KIND = 'omni-fish';
        const SIDEBAR_MODE_LABEL = '切换到侧边栏模式';
        const FLOATING_MODE_LABEL = '切换到浮动模式';
        // 侧边栏模式内部的页面 tab：一次只挂载一个页面，避免把卡片继续堆在下方。
        const SIDEBAR_TAB_PANEL_ID = 'ofish-sidebar-panel';
        const SIDEBAR_TABS = [
            { id: 'chat', label: '对话' },
            { id: 'messages', label: '消息' },
            { id: 'logs', label: '详情日志' },
            { id: 'settings', label: '设置' },
        ];
        const DEFAULT_SIDEBAR_TAB = 'chat';
        const nextSidebarTabIndex = (index, key, count) => {
            if (!Number.isFinite(count) || count <= 0)
                return -1;
            if (key === 'ArrowRight')
                return (index + 1) % count;
            if (key === 'ArrowLeft')
                return (index - 1 + count) % count;
            if (key === 'Home')
                return 0;
            if (key === 'End')
                return count - 1;
            return -1;
        };
        const FLOAT_NARROW_QUERY = '(max-width: 1180px)';
        // overlay frame（而非整个视口）窄于该宽度时也把卡片收进窗口流，避免卡片被 frame 左缘裁掉。
        const FLOAT_NARROW_WIDTH = 1180;
        const FLOAT_EDGE_MARGIN = 8;
        const FLOAT_CARD_GAP = 14;
        // 「详情日志」面板：独立卡片，不阻塞 status 轮询；仅面板打开时才拉取/轮询。
        const DETAIL_LOG_KINDS = [
            { value: 'all', label: '全部类型' },
            { value: 'compile', label: '编译 compile' },
            { value: 'compact', label: '整理 compact' },
            { value: 'message-write', label: '消息写入 message-write' },
            { value: 'task', label: '任务 task' },
            { value: 'memory-write', label: '记忆写入 memory-write' },
            { value: 'history-write', label: '历史写入 history-write' },
            { value: 'session', label: '会话 session' },
        ];
        const DETAIL_LOG_KIND_LABELS = {
            compile: '编译',
            compact: '整理',
            'message-write': '消息写入',
            task: '任务',
            'memory-write': '记忆写入',
            'history-write': '历史写入',
            session: '会话',
            other: '其他',
        };
        const DETAIL_LOG_POLL_MS = 2000;
        const formatDetailLogTime = (ts) => {
            const date = new Date(Number(ts));
            if (Number.isNaN(date.getTime()))
                return '-';
            const pad = (value, width = 2) => String(value).padStart(width, '0');
            return (pad(date.getMonth() + 1) +
                '/' +
                pad(date.getDate()) +
                ' ' +
                pad(date.getHours()) +
                ':' +
                pad(date.getMinutes()) +
                ':' +
                pad(date.getSeconds()) +
                '.' +
                pad(date.getMilliseconds(), 3));
        };
        const detailLogKindLabel = (kind) => DETAIL_LOG_KIND_LABELS[kind] || String(kind || 'other');
        // ---- 模式（默认浮动；localStorage 持久化；两个 slot 共享同一份状态） ----
        const readOmniFishMode = () => {
            if (typeof window === 'undefined' || !window.localStorage)
                return MODE_FLOATING;
            try {
                return window.localStorage.getItem(MODE_PREFS_KEY) === MODE_SIDEBAR ? MODE_SIDEBAR : MODE_FLOATING;
            }
            catch {
                return MODE_FLOATING;
            }
        };
        const writeOmniFishMode = (mode) => {
            if (typeof window === 'undefined' || !window.localStorage)
                return;
            try {
                window.localStorage.setItem(MODE_PREFS_KEY, mode === MODE_SIDEBAR ? MODE_SIDEBAR : MODE_FLOATING);
            }
            catch {
                /* 忽略：隐私模式或 localStorage 不可用 */
            }
        };
        const createOmniFishModeStore = () => {
            let mode = readOmniFishMode();
            const listeners = new Set();
            return {
                get: () => mode,
                set(next) {
                    const value = next === MODE_SIDEBAR ? MODE_SIDEBAR : MODE_FLOATING;
                    if (value === mode)
                        return;
                    mode = value;
                    writeOmniFishMode(mode);
                    for (const listener of [...listeners])
                        listener(mode);
                },
                subscribe(listener) {
                    listeners.add(listener);
                    return () => listeners.delete(listener);
                },
            };
        };
        const omniFishModeStore = createOmniFishModeStore();
        const useOmniFishMode = () => {
            const [mode, setMode] = useState(omniFishModeStore.get);
            useEffect(() => omniFishModeStore.subscribe(setMode), []);
            return mode;
        };
        // ---- 侧边栏 body 的 portal 目标：由 body 挂载时登记，overlay 里的常驻应用实例 portal 进去 ----
        const omniFishPortalTargets = new Set();
        const omniFishPortalListeners = new Set();
        let omniFishPortalTarget = null;
        const syncOmniFishPortalTarget = () => {
            const next = omniFishPortalTargets.values().next().value || null;
            if (next === omniFishPortalTarget)
                return;
            omniFishPortalTarget = next;
            for (const listener of [...omniFishPortalListeners])
                listener();
        };
        const registerOmniFishPortalTarget = (element) => {
            omniFishPortalTargets.add(element);
            syncOmniFishPortalTarget();
            return () => {
                omniFishPortalTargets.delete(element);
                syncOmniFishPortalTarget();
            };
        };
        const useOmniFishPortalTarget = () => {
            const [target, setTarget] = useState(() => omniFishPortalTarget);
            useEffect(() => {
                const sync = () => setTarget(omniFishPortalTarget);
                omniFishPortalListeners.add(sync);
                sync();
                return () => {
                    omniFishPortalListeners.delete(sync);
                };
            }, []);
            return target;
        };
        // ---- 模式切换控制器：切到侧边栏时只打开/聚焦标签；切回浮动时只关闭自己的标签，永不结束通话 ----
        let omniFishModeController = null;
        const createOmniFishModeController = (sidebarRight) => {
            const tabsOfKind = (sessionId) => sidebarRight.openTabs
                .getSnapshot()
                .filter((tab) => tab.kind === SIDEBAR_TAB_KIND && (sessionId === undefined || tab.sessionId === sessionId));
            return {
                enterSidebarMode(sessionId) {
                    if (omniFishModeStore.get() === MODE_SIDEBAR)
                        return null;
                    const targetSession = typeof sessionId === 'string' && sessionId !== '' ? sessionId : sidebarRight.mounted.getSnapshot();
                    if (targetSession === undefined)
                        return '当前没有活动会话，无法切换到侧边栏模式。请先打开一个会话。';
                    try {
                        const tabs = tabsOfKind(targetSession);
                        if (tabs.length === 0)
                            sidebarRight.openTab(SIDEBAR_TAB_KIND);
                        else
                            sidebarRight.focus(tabs[0].tabId);
                    }
                    catch (error) {
                        return '切换到侧边栏模式失败：' + String((error && error.message) || error || '未知错误');
                    }
                    omniFishModeStore.set(MODE_SIDEBAR);
                    return null;
                },
                enterFloatingMode() {
                    omniFishModeStore.set(MODE_FLOATING);
                    const sessionId = sidebarRight.mounted.getSnapshot();
                    if (sessionId === undefined)
                        return;
                    for (const tab of tabsOfKind(sessionId)) {
                        try {
                            sidebarRight.close(tab.tabId);
                        }
                        catch {
                            /* 忽略：会话/布局可能已销毁 */
                        }
                    }
                },
                ensureSidebarTab(sessionId) {
                    if (omniFishModeStore.get() !== MODE_SIDEBAR)
                        return;
                    if (typeof sessionId !== 'string' || sessionId === '')
                        return;
                    if (sidebarRight.mounted.getSnapshot() !== sessionId)
                        return;
                    if (tabsOfKind(sessionId).length > 0)
                        return;
                    try {
                        sidebarRight.openTab(SIDEBAR_TAB_KIND);
                    }
                    catch {
                        /* 会话 store 尚未 mint 时忽略，下一次会话渲染会重试 */
                    }
                },
                handleSidebarTabClosed(sessionId) {
                    if (omniFishModeStore.get() !== MODE_SIDEBAR)
                        return;
                    if (sidebarRight.mounted.getSnapshot() !== sessionId)
                        return;
                    if (tabsOfKind(sessionId).length <= 1)
                        omniFishModeStore.set(MODE_FLOATING);
                },
            };
        };
        // 浮窗重挂载（面板重新打开）时先沿用最近一次 /status 快照，避免上下文用量短暂归零。
        let lastStatusSnapshot = null;
        const USER_LINE_MS = 4000;
        const describeClientDevice = () => {
            const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
            const touchMac = /Macintosh/i.test(ua) && Number(navigator.maxTouchPoints || 0) > 1;
            const mobile = /iPhone|iPad|iPod|Android/i.test(ua) ||
                (typeof navigator !== 'undefined' &&
                    navigator.userAgentData &&
                    navigator.userAgentData.mobile === true) ||
                touchMac;
            const os = /iPhone|iPad|iPod/i.test(ua) || touchMac
                ? 'iPadOS'
                : /Macintosh/i.test(ua)
                    ? 'macOS'
                    : /Android/i.test(ua)
                        ? 'Android'
                        : /Windows/i.test(ua)
                            ? 'Windows'
                            : /Linux/i.test(ua)
                                ? 'Linux'
                                : '';
            const browser = /Edg\//i.test(ua)
                ? 'Edge'
                : /Chrome\//i.test(ua)
                    ? 'Chrome'
                    : /Firefox\//i.test(ua)
                        ? 'Firefox'
                        : /Safari\//i.test(ua)
                            ? 'Safari'
                            : '';
            return { kind: mobile ? 'mobile' : 'desktop', os, browser };
        };
        const IS_DESKTOP = typeof window !== 'undefined' && (window.dshDesktop !== undefined || /Electron/i.test(navigator.userAgent || ''));
        // ---- 主题 token（带 fallback） ----
        const C = {
            bgBase: 'var(--dsw-alias-bg-base,#fff)',
            bgLayer1: 'var(--dsw-alias-bg-layer-1,#fff)',
            bgLayer2: 'var(--dsw-alias-bg-layer-2,#f5f6fa)',
            labelPrimary: 'var(--dsw-alias-label-primary,#1f2329)',
            labelSecondary: 'var(--dsw-alias-label-secondary,#6b7280)',
            borderL1: 'var(--dsw-alias-border-l1,rgba(31,35,41,.12))',
            borderL2: 'var(--dsw-alias-border-l2,rgba(31,35,41,.2))',
            brand: 'var(--ofish-accent,#2563eb)',
            error: 'var(--dsw-alias-state-error-primary,#d23f3f)',
            gradient: 'linear-gradient(135deg,#3b82f6,#2563eb 52%,#1d4ed8)',
        };
        const formatTaskDuration = (value) => {
            const total = Math.max(0, Math.round(Number(value) || 0));
            if (total < 60)
                return total + 's';
            const minutes = Math.floor(total / 60);
            const seconds = total % 60;
            if (minutes < 60)
                return seconds === 0 ? minutes + 'm' : minutes + 'm ' + seconds + 's';
            const hours = Math.floor(minutes / 60);
            const remMinutes = minutes % 60;
            return remMinutes === 0 ? hours + 'h' : hours + 'h ' + remMinutes + 'm';
        };
        const ROLE_LABELS = {
            user: '用户',
            task: 'omni 委派任务',
            agent: 'DSH agent 结果',
            assistant: 'omni 说',
            tool: 'omni 调用工具',
            error: '错误',
        };
        const ROLE_COLORS = {
            user: '#64748b',
            task: '#d97706',
            agent: '#2563eb',
            assistant: '#7c3aed',
            tool: '#0f766e',
            error: C.error,
        };
        const STATUS_LABELS = {
            idle: '未连接',
            connecting: '连接中…',
            queue: '排队中…',
            listening: '正在聆听…',
            'running-agent': 'DSH agent 思考中…',
        };
        // ---- 面板局部样式（全部以 ofish- 前缀隔离，不污染宿主） ----
        const CSS = `
.ofish-root, .ofish-root * { box-sizing: border-box; }
.ofish-root {
  --ofish-accent: #2563eb;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  background: radial-gradient(120% 46% at 50% 0%, rgba(37,99,235,.09) 0%, rgba(37,99,235,0) 70%), var(--dsw-alias-bg-base,#fff);
  color: var(--dsw-alias-label-primary,#1f2329);
  font-size: 13px;
}
.ofish-root { position: relative; }
.ofish-root button, .ofish-root input { font-family: inherit; }

/* ---------- 左下角摄像头预览（仅视频模式） ---------- */
.ofish-cam-preview {
  position: absolute; left: 12px; bottom: 12px; width: 132px; aspect-ratio: 4 / 3;
  border-radius: 12px; overflow: hidden; z-index: 30; pointer-events: none;
  border: 1px solid var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  background: rgba(0,0,0,.55);
  box-shadow: 0 4px 14px rgba(31,35,41,.22);
}
.ofish-cam-preview.is-raised { bottom: 150px; }
.ofish-cam-video {
  display: block; width: 100%; height: 100%; object-fit: cover;
  background: #000;
}
/* 仅前摄预览做水平镜像；后摄保持真实朝向（上行帧不受影响）。 */
.ofish-cam-video.is-mirrored { transform: scaleX(-1); }
.ofish-cam-label {
  position: absolute; left: 6px; top: 5px; padding: 1px 5px; border-radius: 5px;
  font-size: 9px; font-weight: 700; letter-spacing: .4px; line-height: 1.5;
  color: #fff; background: rgba(0,0,0,.42);
}
.ofish-root button:focus-visible { outline: 2px solid var(--ofish-accent,#2563eb); outline-offset: 2px; }
.ofish-scroll { scrollbar-width: thin; scrollbar-color: rgba(37,99,235,.25) transparent; }
.ofish-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
.ofish-scroll::-webkit-scrollbar-track { background: transparent; }
.ofish-scroll::-webkit-scrollbar-thumb { background: rgba(37,99,235,.22); border-radius: 999px; }
.ofish-scroll::-webkit-scrollbar-thumb:hover { background: rgba(37,99,235,.36); }

@keyframes ofish-breathe { 0%,100% { transform: scale(1); opacity: .96; } 50% { transform: scale(1.045); opacity: 1; } }
@keyframes ofish-glow-breathe { 0%,100% { opacity: .66; transform: scale(.96); } 50% { opacity: 1; transform: scale(1.06); } }
@keyframes ofish-float { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-3px); } }
@keyframes ofish-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes ofish-pulse { 0%,100% { opacity: .55; transform: scale(.86); } 50% { opacity: 1; transform: scale(1.12); } }
@keyframes ofish-spinner { to { transform: rotate(360deg); } }
@keyframes ofish-wait-pulse { 0%,100% { transform: scale(.985); opacity: .9; } 50% { transform: scale(1.03); opacity: 1; } }
@keyframes ofish-think { 0%,100% { transform: scale(1) rotate(0deg); } 33% { transform: scale(1.035) rotate(1.6deg); } 66% { transform: scale(1.02) rotate(-1.6deg); } }
@keyframes ofish-speak { 0%,100% { transform: scale(1); } 25% { transform: scale(1.055); } 50% { transform: scale(.99); } 75% { transform: scale(1.04); } }
@keyframes ofish-ripple { 0% { transform: scale(.94); opacity: .55; } 100% { transform: scale(1.52); opacity: 0; } }
@keyframes ofish-blob-a { 0%,100% { transform: translate(0,0) scale(1); } 50% { transform: translate(16%, 12%) scale(1.12); } }
@keyframes ofish-blob-b { 0%,100% { transform: translate(0,0) scale(1.05); } 50% { transform: translate(-14%, 14%) scale(.92); } }
@keyframes ofish-blob-c { 0%,100% { transform: translate(0,0) scale(.96); } 50% { transform: translate(10%, -12%) scale(1.14); } }
@keyframes ofish-ribbon-a { 0%,100% { transform: translateX(-4%) scaleX(1) scaleY(1); } 50% { transform: translateX(5%) scaleX(1.05) scaleY(1.08); } }
@keyframes ofish-ribbon-b { 0%,100% { transform: translateX(4%) scaleX(1) scaleY(1); } 50% { transform: translateX(-5%) scaleX(1.04) scaleY(.94); } }
@keyframes ofish-ribbon-c { 0%,100% { transform: translateX(-3%) scale(1); } 50% { transform: translateX(4%) scale(1.06); } }
@keyframes ofish-glow-think { 0%,100% { opacity: .82; transform: scale(.98); } 50% { opacity: 1; transform: scale(1.1); } }
@keyframes ofish-glow-speak { 0%,100% { opacity: .85; transform: scale(1); } 50% { opacity: 1; transform: scale(1.14); } }

/* ---------- 顶部栏 ---------- */
.ofish-header {
  flex-shrink: 0; display: flex; flex-direction: column; gap: 9px;
  padding: 10px 12px 9px;
  border-bottom: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-base,#fff);
}
.ofish-header-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ofish-title-wrap { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
.ofish-title {
  font-size: 15px; font-weight: 680; letter-spacing: -.1px; line-height: 1.25;
  color: var(--dsw-alias-label-primary,#1f2329);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ofish-subtitle {
  font-size: 10.5px; line-height: 1.3;
  color: var(--dsw-alias-label-secondary,#6b7280);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ofish-header-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.ofish-badge {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 3px 7px; border-radius: 999px;
  background: rgba(37,99,235,.08);
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 11px; font-weight: 500; line-height: 1.4; white-space: nowrap;
}
.ofish-badge-dot { display: inline-block; width: 5px; height: 5px; border-radius: 50%; background: rgba(37,99,235,.55); }
.ofish-lang-btn {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 5px 8px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 11.5px; font-weight: 500; line-height: 1.35; white-space: nowrap; cursor: pointer;
  transition: border-color .15s ease, color .15s ease, background .15s ease;
}
.ofish-lang-btn:hover { border-color: var(--dsw-alias-border-l2,rgba(31,35,41,.2)); color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-tabs {
  display: flex; align-items: center; gap: 3px; padding: 3px;
  border-radius: 13px;
  background: rgba(37,99,235,.08);
  border: 1px solid rgba(37,99,235,.10);
}
.ofish-tab {
  flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  padding: 6px 10px; border: none; border-radius: 10px;
  background: transparent; color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 12.5px; font-weight: 500; line-height: 1.35; white-space: nowrap; cursor: pointer;
  min-width: 0; overflow: hidden; text-overflow: ellipsis;
  transition: background .16s ease, color .16s ease, box-shadow .16s ease;
}
.ofish-tab:hover { color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-tab.is-active {
  background: var(--dsw-alias-bg-base,#fff);
  color: var(--dsw-alias-label-primary,#1f2329);
  font-weight: 650;
  box-shadow: 0 1px 4px rgba(31,35,41,.14), 0 0 0 1px rgba(37,99,235,.08);
}

/* ---------- CSS orb ---------- */
.ofish-chat { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.ofish-chat--center { overflow-y: auto; }
/* 整组（orb + 最新回复）在可用高度内垂直居中；内容超高时 auto margin 归零、可正常从顶部滚动 */
.ofish-chat-group {
  margin: auto 0; width: 100%; display: flex; flex-direction: column; align-items: center;
  flex-shrink: 0; gap: 4px;
}
.ofish-chat--center .ofish-latest-reply { flex: 0 0 auto; overflow: visible; }
.ofish-orb-area {
  display: flex; flex-direction: column; align-items: center; gap: 12px;
  padding: clamp(16px, 4vh, 34px) 16px 10px; flex-shrink: 0;
  overflow: visible;
}
.ofish-orb-wrap {
  position: relative;
  width: clamp(136px, 38%, 188px);
  overflow: visible;
  aspect-ratio: 1 / 1; flex-shrink: 0;
  transition: filter .5s ease;
}
.ofish-orb-wrap.is-clickable { cursor: pointer; transition: filter .25s ease; user-select: none; }
.ofish-orb-wrap.is-clickable:hover { filter: drop-shadow(0 10px 26px rgba(37,99,235,.26)) brightness(1.03); }
.ofish-orb-wrap.is-clickable:active { filter: brightness(.97); }
.ofish-orb-wrap:focus-visible { outline: 2px solid var(--ofish-accent,#2563eb); outline-offset: 6px; border-radius: 50%; }
.ofish-orb {
  position: absolute; inset: 0; border-radius: 50%; overflow: hidden; z-index: 1;
  -webkit-clip-path: circle(50% at 50% 50%);
  clip-path: circle(50% at 50% 50%);
  isolation: isolate;
  transform-origin: center;
  transform: scale(var(--ofish-audio-scale, 1)) scale(var(--ofish-state-scale, 1));
  will-change: transform;
  filter: grayscale(0) brightness(1);
  transition: filter .45s ease;
  /* 球体与丝带由 WebGL shader（或回退的 Canvas2D）绘制；CSS 只负责圆形裁切与未连接时的灰度 */
}
.ofish-orb-wrap[data-state="idle"] .ofish-orb {
  filter: grayscale(1) brightness(.97);
}
/* Canvas/WebGL 画面层（整个球体由 JS 绘制） */
.ofish-orb-canvas-host {
  position: absolute; inset: 0; z-index: 2; border-radius: 50%; overflow: hidden;
  -webkit-clip-path: circle(50% at 50% 50%);
  clip-path: circle(50% at 50% 50%);
  pointer-events: none;
}
.ofish-orb-canvas {
  position: absolute; left: 50%; top: 50%; width: 100%; height: 100%; display: block;
  transform: translate(-50%, -50%);
  pointer-events: none;
}
/* 内部彩色极光/丝带（参考白玻璃 Siri 球）：横幅椭圆渐变带，状态变量控制配色与速度 */
.ofish-orb-blob {
  position: absolute; border-radius: 50%; pointer-events: none; z-index: 2;
  -webkit-clip-path: circle(50% at 50% 50%);
  clip-path: circle(50% at 50% 50%);
  filter: blur(4px); mix-blend-mode: multiply;
  opacity: var(--aurora-opacity, .9);
  will-change: transform; rotate: var(--ribbon-rotate, 0deg);
  transition: opacity .5s ease;
}
.ofish-orb-blob.is-1 {
  width: 128%; height: 26%; left: -14%; top: 28%; --ribbon-rotate: -9deg;
  background: linear-gradient(90deg, var(--aur-a,#ff4aa5), var(--aur-b,#ff7ad1) 26%, var(--aur-c,#a15cff) 52%, var(--aur-d,#58c8ff) 78%, var(--aur-a,#ff4aa5));
  animation: ofish-ribbon-a 9s ease-in-out infinite;
}
.ofish-orb-blob.is-2 {
  width: 84%; height: 18%; right: -14%; top: 50%; --ribbon-rotate: 5deg;
  background: linear-gradient(90deg, var(--aur-e,#4a8bff), var(--aur-d,#58c8ff) 46%, var(--aur-c,#a15cff));
  animation: ofish-ribbon-b 11s ease-in-out infinite;
}
.ofish-orb-blob.is-3 {
  width: 60%; height: 14%; left: 4%; top: 54%; --ribbon-rotate: -4deg;
  background: linear-gradient(90deg, var(--aur-f,#ffb84d), var(--aur-g,#ffe28a) 52%, var(--aur-f,#ffb84d));
  animation: ofish-ribbon-c 12s ease-in-out infinite;
}
.ofish-orb-blob.is-4 {
  width: 42%; height: 11%; left: 12%; top: 26%; --ribbon-rotate: 8deg;
  background: linear-gradient(90deg, var(--aur-a,#ff4aa5), var(--aur-b,#ff7ad1) 55%, var(--aur-c,#a15cff));
  animation: ofish-ribbon-b 10s ease-in-out infinite reverse;
}
.ofish-orb-wave {
  position: absolute; inset: -6%; border-radius: 50%; z-index: 0;
  -webkit-clip-path: circle(50% at 50% 50%);
  clip-path: circle(50% at 50% 50%);
  background: linear-gradient(125deg, rgba(255,255,255,0) 32%, rgba(255,255,255,.55) 50%, rgba(255,255,255,0) 68%);
  filter: blur(14px); mix-blend-mode: normal; opacity: .6;
  animation: ofish-spin 36s linear infinite reverse;
}

/* 云雾层：多层径向云团 + 漂移/旋转/形变；状态驱动速度与颜色 */
.ofish-orb-mist {
  position: absolute; inset: -16%; border-radius: 50%; pointer-events: none;
  -webkit-clip-path: circle(50% at 50% 50%);
  clip-path: circle(50% at 50% 50%);
  z-index: 3; mix-blend-mode: multiply;
  filter: blur(18px);
  opacity: var(--mist-opacity, .5);
  transition: opacity .5s ease;
  will-change: transform, opacity;
}
.ofish-orb-mist.is-1 {
  background:
    radial-gradient(ellipse 46% 30% at 30% 34%, var(--mist-c1, rgba(190,205,255,.55)), transparent 72%),
    radial-gradient(ellipse 40% 26% at 68% 62%, var(--mist-c2, rgba(150,175,255,.45)), transparent 70%);
  animation: ofish-mist-a var(--mist-a, 20s) ease-in-out infinite;
}
.ofish-orb-mist.is-2 {
  background:
    radial-gradient(ellipse 42% 28% at 62% 30%, var(--mist-c3, rgba(180,160,255,.45)), transparent 70%),
    radial-gradient(ellipse 36% 24% at 34% 68%, var(--mist-c1, rgba(190,205,255,.5)), transparent 72%);
  animation: ofish-mist-b var(--mist-b, 24s) ease-in-out infinite;
}
.ofish-orb-mist.is-3 {
  background:
    radial-gradient(ellipse 50% 30% at 50% 50%, var(--mist-c2, rgba(150,175,255,.4)), transparent 70%),
    radial-gradient(ellipse 34% 24% at 76% 78%, var(--mist-c3, rgba(180,160,255,.4)), transparent 72%);
  animation: ofish-mist-c var(--mist-c, 28s) ease-in-out infinite;
}
@keyframes ofish-mist-a {
  0%,100% { transform: translate(0,0) scale(1) rotate(0deg); opacity: .82; }
  33% { transform: translate(9%, 7%) scale(1.14) rotate(22deg); opacity: 1; }
  66% { transform: translate(-7%, 9%) scale(.95) rotate(-16deg); opacity: .7; }
}
@keyframes ofish-mist-b {
  0%,100% { transform: translate(0,0) scale(1.04) rotate(0deg); opacity: .78; }
  50% { transform: translate(-11%, -7%) scale(1.18) rotate(-28deg); opacity: 1; }
}
@keyframes ofish-mist-c {
  0%,100% { transform: translate(0,0) scale(.96) rotate(0deg); opacity: .75; }
  50% { transform: translate(7%, -10%) scale(1.16) rotate(24deg); opacity: 1; }
}
/* 状态速度/颜色：idle 最慢冷色、listening 中速青蓝、speaking 最快暖色、thinking 紫快、connecting/queue 偏慢 */
.ofish-orb-wrap[data-state="idle"] {
  --mist-a: 22s; --mist-b: 26s; --mist-c: 30s; --mist-opacity: .38;
  --mist-c1: rgba(170,186,235,.42); --mist-c2: rgba(140,165,235,.34); --mist-c3: rgba(178,170,235,.34);
  --aur-a: #ff4fa8; --aur-b: #ff86d6; --aur-c: #a15cff; --aur-d: #4fc8ff; --aur-e: #4f8bff; --aur-f: #ffb84d; --aur-g: #ffe58a;
  --aurora-opacity: .96;
}
.ofish-orb-wrap[data-state="listening"] {
  --mist-a: 9s; --mist-b: 11s; --mist-c: 13s; --mist-opacity: .7;
  --mist-c1: rgba(120,230,255,.58); --mist-c2: rgba(80,190,255,.48); --mist-c3: rgba(130,245,215,.46);
  --aur-a: #3fc9ff; --aur-b: #63b6ff; --aur-c: #6e8dff; --aur-d: #6ff0e0; --aur-e: #4f7dff; --aur-f: #7fe0ff; --aur-g: #c2f4ff;
  --aurora-opacity: .92;
}
.ofish-orb-wrap[data-state="speaking"] {
  --mist-a: 4s; --mist-b: 4.6s; --mist-c: 5.2s; --mist-opacity: .85;
  --mist-c1: rgba(255,150,210,.68); --mist-c2: rgba(255,185,135,.55); --mist-c3: rgba(220,130,255,.55);
  --aur-a: #ff3d9a; --aur-b: #ff7cc8; --aur-c: #ff8f5a; --aur-d: #ffd35a; --aur-e: #ff6b4a; --aur-f: #ffb84d; --aur-g: #ffe88a;
  --aurora-opacity: 1;
}
.ofish-orb-wrap[data-state="thinking"] {
  --mist-a: 6s; --mist-b: 7s; --mist-c: 8s; --mist-opacity: .72;
  --mist-c1: rgba(200,150,255,.6); --mist-c2: rgba(150,120,255,.55); --mist-c3: rgba(190,160,255,.5);
  --aur-a: #b26bff; --aur-b: #e070ff; --aur-c: #7c6cff; --aur-d: #6bc8ff; --aur-e: #4f8bff; --aur-f: #d29bff; --aur-g: #f0c6ff;
  --aurora-opacity: .95;
}
.ofish-orb-wrap[data-state="connecting"], .ofish-orb-wrap[data-state="queue"] {
  --mist-a: 15s; --mist-b: 18s; --mist-c: 20s; --mist-opacity: .5;
  --aur-a: #d3bfff; --aur-b: #e2cfff; --aur-c: #b7b7ff; --aur-d: #cfd9ff; --aur-e: #c2ccff; --aur-f: #e8d9e8; --aur-g: #f2e9f2;
  --aurora-opacity: .75;
}

.ofish-status {
  display: inline-flex; align-items: center; gap: 7px;
  padding: 6px 12px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 11.5px; font-weight: 500; line-height: 1.4;
  box-shadow: 0 1px 2px rgba(31,35,41,.04);
}
.ofish-dot {
  display: inline-block; width: 7px; height: 7px; border-radius: 50%;
  background: var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  flex-shrink: 0;
}
.ofish-dot.is-live {
  background: linear-gradient(135deg,#3b82f6,#1d4ed8);
  box-shadow: 0 0 0 3px rgba(37,99,235,.14);
  animation: ofish-pulse 1.6s ease-in-out infinite;
}

/* ---------- 空态 ---------- */
.ofish-empty {
  flex: 1; min-height: 0; display: flex; flex-direction: column;
  align-items: center; justify-content: center; text-align: center;
  gap: 10px; padding: 4px 24px 28px;
}
.ofish-empty-icon {
  display: flex; align-items: center; justify-content: center;
  width: 42px; height: 42px; border-radius: 14px;
  color: var(--ofish-accent,#2563eb);
  background: linear-gradient(135deg, rgba(59,130,246,.16), rgba(29,78,216,.10));
  border: 1px solid rgba(37,99,235,.16);
  box-shadow: 0 6px 16px rgba(37,99,235,.10);
}
.ofish-empty-title {
  font-size: 13.5px; font-weight: 650; letter-spacing: -.1px;
  color: var(--dsw-alias-label-primary,#1f2329);
}
.ofish-empty-desc {
  max-width: 280px; font-size: 12px; line-height: 1.7;
  color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-empty-pills {
  display: flex; align-items: center; justify-content: center; flex-wrap: wrap;
  gap: 6px; margin-top: 2px;
}
.ofish-pill {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 4px 9px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 10.5px; line-height: 1.4; white-space: nowrap;
}

/* ---------- transcript ---------- */
.ofish-list {
  flex: 1; min-height: 0; width: 100%; overflow-y: auto;
  padding: 6px 14px 16px; display: flex; flex-direction: column; gap: 11px;
}
.ofish-msg {
  --ofish-msg-accent: var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  padding: 0 0 0 10px;
  border: 0; border-left: 2px solid var(--ofish-msg-accent); border-radius: 0;
  background: transparent; box-shadow: none;
  display: flex; flex-direction: column; gap: 2px;
}
.ofish-msg--assistant { --ofish-msg-accent: #7c3aed; }
.ofish-msg--task { --ofish-msg-accent: #d97706; }
.ofish-msg--user { --ofish-msg-accent: #64748b; }
.ofish-msg--agent { --ofish-msg-accent: #2563eb; }
.ofish-msg--tool { --ofish-msg-accent: #0f766e; }
.ofish-msg--error { --ofish-msg-accent: var(--dsw-alias-state-error-primary,#d23f3f); }
.ofish-msg-role {
  display: flex; align-items: center; gap: 5px;
  font-size: 10px; font-weight: 650; letter-spacing: .25px; line-height: 1.4;
}
.ofish-msg-dot { display: inline-block; width: 5px; height: 5px; border-radius: 50%; flex-shrink: 0; }
.ofish-msg-text {
  font-size: 12.5px; line-height: 1.6; white-space: pre-wrap;
  word-break: break-word; color: var(--dsw-alias-label-primary,#1f2329);
}

/* ---------- 最新回复（对话 tab，纯文本，无卡片，整体居中） ---------- */
.ofish-latest-reply {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 8px 14px 16px; display: flex; flex-direction: column; gap: 4px;
  align-items: center; text-align: center;
}
.ofish-latest-reply-role {
  font-size: 10.5px; font-weight: 650; letter-spacing: .2px; line-height: 1.4;
  color: var(--dsw-alias-label-secondary,#6b7280);
  text-align: center;
}
.ofish-latest-reply-text {
  font-size: 13px; line-height: 1.6; white-space: pre-wrap;
  word-break: break-word; color: var(--dsw-alias-label-primary,#1f2329);
  text-align: center; max-width: 88%; margin: 0 auto;
}

/* ---------- 上下文用量 ---------- */
.ofish-context {
  flex-shrink: 0; margin: 8px 12px 0; padding: 9px 12px 8px; border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-2,#f5f6fa);
}
.ofish-context-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.ofish-context-title { font-size: 11px; font-weight: 700; color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-context-percent { font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-context-bar {
  position: relative; height: 6px; margin: 6px 0 5px; border-radius: 999px;
  background: rgba(107,114,128,.18); overflow: hidden;
}
.ofish-context-fill { height: 100%; border-radius: 999px; background: var(--ofish-accent,#2563eb); transition: width .25s ease; }
.ofish-context-tick { position: absolute; top: 0; bottom: 0; left: 80%; width: 1px; background: rgba(31,35,41,.32); }
.ofish-context.is-high .ofish-context-fill { background: #d97706; }
.ofish-context.is-critical .ofish-context-fill { background: #dc2626; }
.ofish-context.is-high .ofish-context-percent { color: #b45309; }
.ofish-context.is-critical .ofish-context-percent { color: #b91c1c; }
.ofish-context-meta { font-size: 10px; line-height: 1.35; color: var(--dsw-alias-label-secondary,#6b7280); font-variant-numeric: tabular-nums; }
/* 主窗口：位于最新回复与底部通话栏（结束通话按钮）之间，按窗口宽度自适应。 */
.ofish-context--main {
  width: auto; max-width: none; min-width: 0;
  margin: 0 10px 8px; padding: 8px 10px 7px;
  border-radius: 12px;
}
.ofish-context--main .ofish-context-head { gap: 8px; }
.ofish-context--main .ofish-context-meta { overflow-wrap: anywhere; }

/* ---------- 任务列表 ---------- */
.ofish-tasks {
  flex-shrink: 0; max-height: min(32vh, 280px); overflow-y: auto;
  margin: 0 12px 8px; padding: 10px 12px 6px; border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-2,#f5f6fa);
}
.ofish-tasks-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  margin-bottom: 2px;
}
.ofish-tasks-heading { display: flex; align-items: baseline; gap: 7px; min-width: 0; }
.ofish-tasks-title {
  font-size: 11px; font-weight: 700; letter-spacing: .2px;
  color: var(--dsw-alias-label-primary,#1f2329); white-space: nowrap;
}
.ofish-tasks-count {
  font-size: 10px; color: var(--dsw-alias-label-secondary,#6b7280);
  white-space: nowrap; font-variant-numeric: tabular-nums;
}
.ofish-tasks-toggle {
  flex-shrink: 0; padding: 2px 0; border: 0; background: transparent;
  font-size: 10px; font-weight: 600; color: var(--ofish-accent,#2563eb); cursor: pointer;
}
.ofish-tasks-toggle:hover { text-decoration: underline; }
.ofish-tasks-list { display: flex; flex-direction: column; }
.ofish-task {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 8px 0; border-top: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.10));
}
.ofish-tasks-list > .ofish-task:first-child { border-top: 0; }
.ofish-task.is-running { background: linear-gradient(90deg, rgba(37,99,235,.05), transparent 62%); }
.ofish-task-dot {
  width: 7px; height: 7px; border-radius: 50%; margin-top: 5px; flex-shrink: 0;
  background: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-task.is-running .ofish-task-dot { background: var(--ofish-accent,#2563eb); box-shadow: 0 0 0 3px rgba(37,99,235,.12); }
.ofish-task.is-done .ofish-task-dot { background: var(--dsw-alias-state-success-primary,#2f9e44); }
.ofish-task.is-error .ofish-task-dot { background: var(--dsw-alias-state-error-primary,#d23f3f); }
.ofish-task.is-canceled .ofish-task-dot { background: var(--dsw-alias-label-secondary,#6b7280); }
.ofish-task-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.ofish-task-title {
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-primary,#1f2329);
  word-break: break-word;
}
.ofish-task-meta {
  display: flex; align-items: center; flex-wrap: wrap; gap: 3px 8px;
  font-size: 10px; line-height: 1.4; color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-task-kind {
  flex-shrink: 0; padding: 0 5px; border-radius: 5px; font-size: 9.5px; line-height: 1.55;
  background: var(--dsw-alias-border-l1,rgba(31,35,41,.08));
}
.ofish-task-state { font-weight: 650; color: var(--dsw-alias-label-secondary,#6b7280); white-space: nowrap; }
.ofish-task.is-running .ofish-task-state { color: var(--ofish-accent,#2563eb); }
.ofish-task.is-error .ofish-task-state { color: var(--dsw-alias-state-error-primary,#d23f3f); }
.ofish-task.is-canceled .ofish-task-state { color: var(--dsw-alias-label-secondary,#6b7280); }
.ofish-task-time { font-variant-numeric: tabular-nums; white-space: nowrap; }
.ofish-task-amend {
  padding: 0 5px; border-radius: 5px; font-size: 9.5px; line-height: 1.55;
  color: var(--ofish-accent,#2563eb); background: rgba(37,99,235,.08); white-space: nowrap;
}
.ofish-task-progress {
  font-size: 10px; line-height: 1.45; color: var(--dsw-alias-label-secondary,#6b7280);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ofish-task-progress.is-error { color: var(--dsw-alias-state-error-primary,#d23f3f); }

/* ---------- 底部通话栏 ---------- */
.ofish-bottom {
  flex-shrink: 0; display: flex; flex-direction: column; gap: 2px;
  padding: 3px 8px 4px;
  border-top: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  box-shadow: 0 -6px 20px rgba(31,35,41,.04);
}
.ofish-controls {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 2px 6px;
  padding: 1px 6px; border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-base,#fff);
}
.ofish-ctrl {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 10.5px; font-weight: 500;
  color: var(--dsw-alias-label-secondary,#6b7280);
  white-space: nowrap;
}
.ofish-ctrl-label { display: inline-flex; align-items: center; gap: 3px; }
.ofish-switch {
  position: relative; width: 30px; height: 16px; padding: 0;
  border: none; border-radius: 999px; cursor: pointer; flex-shrink: 0;
  background: var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  transition: background .18s ease, box-shadow .18s ease;
}
.ofish-switch.is-on {
  background: linear-gradient(135deg,#3b82f6,#2563eb 52%,#1d4ed8);
  box-shadow: 0 1px 4px rgba(37,99,235,.26);
}
.ofish-switch-thumb {
  position: absolute; top: 2px; left: 2px; width: 12px; height: 12px;
  border-radius: 50%; background: #fff;
  box-shadow: 0 1px 2px rgba(0,0,0,.24);
  transition: transform .18s ease;
}
.ofish-switch.is-on .ofish-switch-thumb { transform: translateX(14px); }

.ofish-seg {
  display: inline-flex; align-items: center; gap: 2px; padding: 3px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-base,#fff);
  flex-shrink: 0;
}
.ofish-seg-btn {
  padding: 5px 14px; border-radius: 9px; border: none;
  background: transparent; color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 12px; font-weight: 500; line-height: 1.35; white-space: nowrap;
  cursor: pointer;
  transition: background .16s ease, color .16s ease, box-shadow .16s ease;
}
.ofish-seg-btn:hover { color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-seg-btn.is-active {
  background: linear-gradient(135deg,#3b82f6,#2563eb 52%,#1d4ed8);
  color: #fff; font-weight: 600;
  box-shadow: 0 3px 10px rgba(37,99,235,.24);
}
.ofish-seg--compact { padding: 1px; border-radius: 8px; }
.ofish-seg--compact .ofish-seg-btn { padding: 1px 6px; font-size: 10px; border-radius: 6px; }

.ofish-cta {
  width: 100%; min-height: 28px;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  padding: 0 12px; border: none; border-radius: 999px;
  background: linear-gradient(135deg, #3b82f6 0%, #2563eb 48%, #1d4ed8 100%);
  color: #fff; font-size: 12px; font-weight: 650; letter-spacing: .2px; line-height: 1.2;
  cursor: pointer;
  box-shadow: 0 5px 14px rgba(37,99,235,.26), inset 0 1px 0 rgba(255,255,255,.28);
  transition: transform .16s ease, box-shadow .16s ease, opacity .16s ease;
}
.ofish-cta:hover {
  transform: translateY(-1px);
  box-shadow: 0 8px 18px rgba(37,99,235,.30), inset 0 1px 0 rgba(255,255,255,.3);
}
.ofish-cta:active { transform: translateY(0) scale(.995); }
.ofish-cta:disabled {
  opacity: .62; cursor: default; transform: none;
  box-shadow: 0 3px 10px rgba(37,99,235,.20);
}
.ofish-spinner {
  width: 14px; height: 14px; border-radius: 50%; flex-shrink: 0;
  border: 2px solid rgba(255,255,255,.35); border-top-color: #fff;
  animation: ofish-spinner .8s linear infinite;
}
.ofish-error {
  display: flex; align-items: flex-start; gap: 7px;
  padding: 8px 10px; border-radius: 12px;
  border: 1px solid rgba(210,63,63,.26);
  background: rgba(210,63,63,.08);
  color: var(--dsw-alias-state-error-primary,#d23f3f);
  font-size: 11.5px; line-height: 1.45; word-break: break-word;
}
.ofish-error svg { margin-top: 1px; }

/* ---------- 设置 tab ---------- */
.ofish-settings {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 14px 14px 22px;
  display: flex; flex-direction: column; gap: 12px;
}
.ofish-card {
  display: flex; flex-direction: column; gap: 10px;
  padding: 12px 12px 13px; border-radius: 16px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  box-shadow: 0 1px 2px rgba(31,35,41,.03);
}
.ofish-card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ofish-card-title {
  font-size: 12.5px; font-weight: 650; letter-spacing: .1px;
  color: var(--dsw-alias-label-primary,#1f2329);
}
.ofish-card-extra {
  font-size: 11px; color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-card-body { display: flex; flex-direction: column; gap: 9px; }
.ofish-field { display: flex; flex-direction: column; gap: 5px; }
.ofish-field-label {
  font-size: 11px; font-weight: 500;
  color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-input {
  width: 100%; padding: 9px 11px; border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-base,#fff);
  color: var(--dsw-alias-label-primary,#1f2329);
  font-size: 12.5px; line-height: 1.4; outline: none;
  transition: border-color .15s ease, box-shadow .15s ease;
}
.ofish-input::placeholder { color: var(--dsw-alias-label-secondary,#6b7280); opacity: .72; }
.ofish-input:focus {
  border-color: var(--ofish-accent,#2563eb);
  box-shadow: 0 0 0 3px rgba(37,99,235,.16);
}
.ofish-input--readonly {
  color: var(--dsw-alias-label-secondary,#6b7280);
  background: var(--dsw-alias-bg-layer-2,#f5f6fa);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
}
.ofish-input--readonly:focus {
  border-color: var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  box-shadow: none;
}
.ofish-inline { display: flex; align-items: center; gap: 8px; }
.ofish-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  padding: 9px 13px; border-radius: 10px; border: none;
  font-size: 12px; font-weight: 600; line-height: 1.35; white-space: nowrap; flex-shrink: 0;
  cursor: pointer;
  transition: transform .15s ease, box-shadow .15s ease, opacity .15s ease, background .15s ease;
}
.ofish-btn--primary {
  background: linear-gradient(135deg,#3b82f6,#2563eb 52%,#1d4ed8);
  color: #fff;
  box-shadow: 0 4px 12px rgba(37,99,235,.24);
}
.ofish-btn--primary:hover { transform: translateY(-1px); box-shadow: 0 6px 16px rgba(37,99,235,.30); }
.ofish-btn--primary:disabled {
  background: var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  color: #fff; opacity: .75; cursor: default; transform: none; box-shadow: none;
}
.ofish-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.ofish-row-label {
  font-size: 12px; font-weight: 500;
  color: var(--dsw-alias-label-primary,#1f2329);
}
.ofish-divider {
  height: 1px; margin: 1px 0;
  background: var(--dsw-alias-border-l1,rgba(31,35,41,.12));
}
.ofish-tag {
  display: inline-flex; align-items: center;
  padding: 2px 7px; border-radius: 999px;
  background: rgba(37,99,235,.08);
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 10.5px; font-weight: 500; line-height: 1.4;
}
.ofish-tag.is-ok {
  background: rgba(37,99,235,.12);
  color: var(--ofish-accent,#2563eb);
}
.ofish-inline-msg { font-size: 11px; line-height: 1.45; }
.ofish-inline-msg.is-ok { color: var(--ofish-accent,#2563eb); }
.ofish-inline-msg.is-err { color: var(--dsw-alias-state-error-primary,#d23f3f); }
.ofish-help {
  font-size: 11px; line-height: 1.55;
  color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-adv { margin-top: 4px; padding-top: 10px; border-top: 1px dashed var(--dsw-alias-border-l1,rgba(31,35,41,.12)); }
.ofish-adv-toggle {
  display: flex; align-items: center; gap: 6px; width: 100%;
  padding: 2px 0; background: none; border: none; cursor: pointer;
  font-size: 11.5px; font-weight: 650; text-align: left;
  color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-adv-toggle:hover { color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-adv-chevron { display: inline-block; font-size: 10px; line-height: 1; transition: transform .18s ease; }
.ofish-adv-toggle[aria-expanded="true"] .ofish-adv-chevron { transform: rotate(90deg); }
.ofish-adv-panel { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.ofish-footnote {
  display: flex; align-items: center; gap: 6px;
  padding: 0 4px; font-size: 11px; line-height: 1.5;
  color: var(--dsw-alias-label-secondary,#6b7280);
}

@media (prefers-reduced-motion: reduce) {
  .ofish-orb-wrap, .ofish-orb, .ofish-orb::before, .ofish-orb-wave, .ofish-orb-blob, .ofish-orb-mist,
  .ofish-orb-ripple, .ofish-orb-glow, .ofish-orb-ring,
  .ofish-dot.is-live, .ofish-spinner {
    animation: none !important;
  }
  .ofish-orb-ripple { display: none; }
  .ofish-cta, .ofish-btn--primary { transition: none; }
}

/* ---------- 应用内浮动窗口（shell.overlay） ---------- */
.ofish-floating {
  /* 测量 overlay frame 后由 JS 写入 --ofish-frame-w/h；首帧回退到视口。
     contain 只限制布局/样式，不做 paint containment，避免裁剪浮窗与卡片。 */
  --ofish-frame-w: 100vw;
  --ofish-frame-h: 100vh;
  position: absolute; inset: 0;
  pointer-events: none;
  background: none;
  overflow: visible;
  contain: layout style;
}
.ofish-floating .ofish-window {
  position: absolute; top: 24px; left: 50%; transform: translateX(-50%); right: auto; bottom: auto;
  display: flex; flex-direction: column;
  width: 372px; max-width: calc(100% - 24px); max-height: calc(100% - 24px);
  pointer-events: auto;
  background: none;
  overflow: visible;
}
.ofish-window-shell {
  position: relative; display: flex; flex-direction: column;
  width: 100%; max-height: calc(var(--ofish-frame-h, 100vh) - 24px); min-height: 0;
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  background: radial-gradient(120% 60% at 50% 0%, rgba(37,99,235,.10) 0%, rgba(37,99,235,0) 70%), var(--dsw-alias-bg-base,#fff);
  box-shadow: 0 18px 48px rgba(15,23,42,.22), 0 2px 8px rgba(15,23,42,.08);
  pointer-events: auto;
}

/* 头部是拖动把手；按钮不参与拖动 */
.ofish-floating .ofish-header { cursor: grab; touch-action: none; user-select: none; }
.ofish-floating .ofish-header:active { cursor: grabbing; }
.ofish-floating .ofish-header button { cursor: pointer; }
.ofish-float-iconbtn {
  width: 28px; height: 28px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  cursor: pointer;
  transition: background .15s ease, border-color .15s ease, color .15s ease;
}
.ofish-float-iconbtn:hover { border-color: var(--dsw-alias-border-l2,rgba(31,35,41,.2)); color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-float-iconbtn.is-active {
  background: rgba(37,99,235,.12);
  border-color: rgba(37,99,235,.24);
  color: var(--ofish-accent,#2563eb);
}

/* orb 作为紧凑主角；摄像头/屏幕控制围绕它 */
.ofish-orb-hero {
  position: relative;
  display: flex; flex-direction: column; align-items: center; gap: 10px;
  overflow: visible;
}
.ofish-orb-controls { display: flex; align-items: flex-start; justify-content: center; gap: 14px; }
.ofish-orb-control-wrap { display: flex; flex-direction: column; align-items: center; gap: 4px; }
.ofish-orb-control {
  width: 36px; height: 36px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 50%;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  cursor: pointer;
  transition: transform .15s ease, background .15s ease, border-color .15s ease, color .15s ease, box-shadow .15s ease;
}
.ofish-orb-control:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  color: var(--dsw-alias-label-primary,#1f2329);
  transform: translateY(-1px);
}
.ofish-orb-control.is-on {
  background: linear-gradient(135deg,#3b82f6,#2563eb 52%,#1d4ed8);
  border-color: transparent;
  color: #fff;
  box-shadow: 0 4px 12px rgba(37,99,235,.28);
}
.ofish-orb-control:disabled { opacity: .45; cursor: not-allowed; transform: none; }
.ofish-orb-control-label {
  font-size: 10px; line-height: 1.3; white-space: nowrap;
  color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-orb-control-wrap.is-on .ofish-orb-control-label { color: var(--ofish-accent,#2563eb); font-weight: 600; }
.ofish-camera-hint {
  padding: 2px 8px; border-radius: 999px;
  background: rgba(37,99,235,.06);
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 10.5px; line-height: 1.5; white-space: nowrap;
}
.ofish-launcher-badge {
  position: absolute; top: 2px; right: 2px; z-index: 5;
  width: 20px; height: 20px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 50%;
  background: var(--dsw-alias-bg-base,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  box-shadow: 0 2px 6px rgba(15,23,42,.18);
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  padding: 0;
  pointer-events: auto;
  cursor: pointer;
  transform: rotate(180deg);
}
.ofish-launcher-badge:hover { color: var(--ofish-accent,#2563eb); border-color: rgba(37,99,235,.24); }
.ofish-orb-wrap.is-launcher .ofish-launcher-badge {
  opacity: 0;
  pointer-events: none;
  transform: rotate(180deg) scale(.82);
  transition: opacity .16s ease, transform .16s ease;
}
.ofish-orb-wrap.is-launcher:hover .ofish-launcher-badge,
.ofish-orb-wrap.is-launcher:focus-visible .ofish-launcher-badge,
.ofish-orb-wrap.is-launcher .ofish-launcher-badge:focus-visible {
  opacity: 1;
  pointer-events: auto;
  transform: rotate(180deg) scale(1);
}
.ofish-orb-wrap.is-launcher { touch-action: none; user-select: none; }
/* 收起态左上角的后台任务数量角标：与右上角展开按钮分开，且不拦截 orb 的点击/拖动。 */
.ofish-launcher-task-badge {
  position: absolute; top: 2px; left: 2px; z-index: 4;
  min-width: 20px; height: 20px;
  display: inline-flex; align-items: center; justify-content: center;
  padding: 0 5px;
  border-radius: 999px;
  border: 1px solid rgba(255,255,255,.72);
  background: linear-gradient(135deg,#3b82f6,#2563eb 52%,#1d4ed8);
  color: #fff;
  box-shadow: 0 2px 6px rgba(37,99,235,.32);
  font-size: 10.5px; font-weight: 650; line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
  user-select: none;
}
/* 手动关闭语音输出与聆听（「闭上耳朵」）：圆球左上角红叉 + 声音图标提示
   若后台任务角标也在左上角，则把静音徽标下移，避免两个角标重叠。 */
.ofish-mute-badge {
  position: absolute; left: 2px; top: 2px; z-index: 6;
  width: 26px; height: 26px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 50%;
  border: 1px solid rgba(220,38,38,.28);
  background: var(--dsw-alias-bg-base,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  box-shadow: 0 2px 8px rgba(15,23,42,.18);
  cursor: pointer;
}
.ofish-mute-badge:hover { border-color: rgba(220,38,38,.5); color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-mute-badge:focus-visible { outline: 2px solid var(--ofish-accent,#2563eb); outline-offset: 2px; }
.ofish-mute-badge-x {
  position: absolute; right: -3px; top: -3px;
  width: 14px; height: 14px; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  background: #fff; color: #dc2626;
  box-shadow: 0 1px 3px rgba(15,23,42,.18);
}
/* 收起态同时显示后台任务数量角标时，静音徽标下移，展开按钮仍在右上角。 */
.ofish-orb-wrap .ofish-launcher-task-badge ~ .ofish-mute-badge { top: 28px; }

/* 用户/委派文本：作为浮窗外的一行短暂字幕，不参与浮窗尺寸，不抢占 orb 的点击与拖动。 */
.ofish-user-line {
  position: absolute; z-index: 6;
  display: flex; align-items: center; gap: 6px;
  max-width: min(320px, calc(var(--ofish-frame-w, 100vw) - 160px));
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid rgba(37,99,235,.14);
  background: var(--dsw-alias-bg-layer-1,#fff);
  box-shadow: 0 2px 10px rgba(15,23,42,.07);
  pointer-events: none;
  font-size: 12px; line-height: 1.4;
  white-space: nowrap; overflow: hidden;
}
.ofish-user-line-label {
  flex: none;
  font-size: 10px; font-weight: 650; letter-spacing: .2px;
  color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-user-line-text {
  min-width: 0;
  color: var(--dsw-alias-label-primary,#1f2329);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ofish-session-warning {
  display: flex; align-items: flex-start; gap: 6px;
  max-width: 100%; padding: 5px 8px; border-radius: 9px;
  border: 1px solid rgba(210,63,63,.24);
  background: rgba(210,63,63,.08);
  color: var(--dsw-alias-state-error-primary,#d23f3f);
  font-size: 10.5px; line-height: 1.4; text-align: left;
}

/* 对话区：去掉原全高居中的大留白，orb + 最新回复紧凑排列 */
.ofish-float-chat { flex: 0 0 auto; min-height: 0; overflow: visible; }
.ofish-float-chat .ofish-chat-group { margin: 0; width: 100%; gap: 0; }
.ofish-float-chat .ofish-orb-area { padding: 14px 16px 10px; gap: 8px; }
.ofish-float-chat .ofish-orb-wrap { width: 148px; }
.ofish-float-chat .ofish-latest-reply {
  flex: 0 0 auto; max-height: 96px; padding: 4px 14px 10px; overflow-y: auto;
}
.ofish-float-tip {
  padding: 0 18px 10px;
  font-size: 11.5px; line-height: 1.5; text-align: center;
  color: var(--dsw-alias-label-secondary,#6b7280);
}

/* 消息详情/设置独立卡片：宽屏时贴在 orb 窗口左侧，不遮挡 orb */
.ofish-float-cards {
  position: absolute; right: calc(100% + 14px); bottom: 0;
  display: flex; align-items: flex-end; gap: 14px;
  pointer-events: none;
}
.ofish-float-card {
  display: flex; flex-direction: column;
  width: 360px; max-width: min(360px, calc(var(--ofish-frame-w, 100vw) - 32px));
  max-height: min(72vh, 640px, calc(var(--ofish-frame-h, 100vh) - 24px)); min-height: 0;
  border-radius: 18px;
  border: 1px solid var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  background: radial-gradient(120% 60% at 50% 0%, rgba(37,99,235,.08) 0%, rgba(37,99,235,0) 70%), var(--dsw-alias-bg-base,#fff);
  box-shadow: 0 14px 38px rgba(15,23,42,.20), 0 2px 6px rgba(15,23,42,.06);
  overflow: hidden;
  pointer-events: auto;
}
.ofish-float-card-header {
  flex-shrink: 0; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 9px 10px 9px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
}
.ofish-float-card-title {
  display: inline-flex; align-items: center; gap: 6px;
  font-size: 12.5px; font-weight: 650; color: var(--dsw-alias-label-primary,#1f2329);
}
.ofish-float-card-close {
  width: 26px; height: 26px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 8px; border: none; background: transparent;
  color: var(--dsw-alias-label-secondary,#6b7280);
  cursor: pointer;
}
.ofish-float-card-close:hover { background: var(--dsw-alias-bg-layer-2,#f5f6fa); color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-float-card-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ofish-float-card-body > .ofish-chat { flex: 1; min-height: 0; }
.ofish-float-card-body > .ofish-settings { flex: 1; min-height: 0; overflow-y: auto; }
.ofish-float-card-body .ofish-list { flex: 1; min-height: 0; }

/* 详情日志：独立卡片内的可过滤时间线，完整 detail 点击展开 */
.ofish-float-card-body > .ofish-logs { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ofish-logs { display: flex; flex-direction: column; min-height: 0; flex: 1; }
.ofish-log-meta {
  flex-shrink: 0; display: flex; flex-direction: column; gap: 2px;
  padding: 7px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  font-size: 10.5px; line-height: 1.45; color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-log-count { font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-tertiary,#8b93a1); }
.ofish-log-toolbar {
  flex-shrink: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
  padding: 7px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
}
.ofish-log-filter {
  max-width: 100%; min-width: 0; height: 24px; padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l2,rgba(31,35,41,.2)); border-radius: 7px;
  background: var(--dsw-alias-bg-base,#fff); color: var(--dsw-alias-label-primary,#1f2329); font-size: 11px;
}
.ofish-log-toggle { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--dsw-alias-label-secondary,#6b7280); cursor: pointer; }
.ofish-log-toggle input { accent-color: #2563eb; }
.ofish-log-btn {
  height: 24px; padding: 0 8px; border-radius: 7px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2,rgba(31,35,41,.2));
  background: var(--dsw-alias-bg-layer-1,#fff); color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 11px; white-space: nowrap;
}
.ofish-log-btn:hover { color: #2563eb; border-color: rgba(37,99,235,.35); background: rgba(37,99,235,.06); }
.ofish-log-error { flex-shrink: 0; padding: 6px 10px; font-size: 11px; color: #b42318; background: rgba(180,35,24,.06); }
.ofish-log-state {
  flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center;
  padding: 18px 14px; text-align: center; font-size: 11.5px; line-height: 1.5;
  color: var(--dsw-alias-label-secondary,#6b7280);
}
.ofish-log-list { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 8px 10px; }
.ofish-log-item { border-bottom: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.08)); }
.ofish-log-item:last-child { border-bottom: none; }
.ofish-log-row {
  width: 100%; display: block; text-align: left; padding: 7px 4px;
  border: none; background: transparent; color: inherit; cursor: pointer; border-radius: 8px;
}
.ofish-log-row:hover { background: var(--dsw-alias-bg-layer-2,#f5f6fa); }
.ofish-log-row-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.ofish-log-time { font-size: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--dsw-alias-label-tertiary,#8b93a1); }
.ofish-log-kind {
  flex-shrink: 0; padding: 1px 6px; border-radius: 999px; font-size: 9.5px; line-height: 1.5; font-weight: 600;
  color: #1d4ed8; background: rgba(37,99,235,.1);
}
.ofish-log-ref {
  min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 10px; color: var(--dsw-alias-label-tertiary,#8b93a1);
}
.ofish-log-title { margin-top: 2px; font-size: 12px; line-height: 1.45; font-weight: 600; color: var(--dsw-alias-label-primary,#1f2329); }
.ofish-log-summary {
  margin-top: 1px; font-size: 10.5px; line-height: 1.45; color: var(--dsw-alias-label-secondary,#6b7280);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ofish-log-detail-wrap { padding: 2px 4px 10px; }
.ofish-log-detail {
  margin: 0; padding: 8px; max-height: 300px; overflow: auto;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.1)); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2,#f7f8fa);
  color: var(--dsw-alias-label-primary,#1f2329);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word;
}

/* 窄屏：卡片进入窗口流内，一次只保留一张；宽屏卡片仍在左侧浮层 */
.ofish-floating.is-narrow .ofish-window { overflow-y: auto; }
.ofish-floating.is-default-position .ofish-float-cards { top: 0; bottom: auto; align-items: flex-start; }
.ofish-floating.is-cards-right .ofish-float-cards { right: auto; left: calc(100% + 14px); }
.ofish-floating.is-cards-stacked .ofish-float-cards {
  flex-direction: column; align-items: flex-start;
  max-height: calc(var(--ofish-frame-h, 100vh) - 16px); overflow-y: auto; pointer-events: auto;
}
.ofish-floating.is-cards-stacked .ofish-float-card {
  max-height: min(38vh, 480px, calc(var(--ofish-frame-h, 100vh) - 80px));
}
.ofish-floating.is-narrow .ofish-float-cards {
  position: static; right: auto; bottom: auto;
  align-items: stretch; justify-content: stretch;
  padding: 8px 10px 10px;
  pointer-events: auto;
}
.ofish-floating.is-narrow .ofish-float-card {
  width: 100%; max-width: none;
  max-height: min(48vh, calc(var(--ofish-frame-h, 100vh) - 24px));
}

/* 折叠：窗口缩成 orb launcher；保留 orb DOM 与通话/媒体状态 */
.ofish-floating.is-collapsed .ofish-window {
  width: auto;
  max-width: calc(100% - 16px);
  max-height: calc(100% - 16px);
  overflow: visible;
}
.ofish-floating.is-collapsed .ofish-window-shell {
  width: auto; max-height: none; overflow: visible;
  border-color: transparent; border-radius: 0;
  background: transparent; box-shadow: none;
}
.ofish-floating.is-collapsed .ofish-orb-area { padding: 0; gap: 0; overflow: visible; }
.ofish-floating.is-collapsed .ofish-orb-hero { gap: 6px; align-items: flex-end; overflow: visible; }
.ofish-floating.is-collapsed .ofish-orb-wrap { width: 76px; }
.ofish-floating.is-collapsed .ofish-float-chat { overflow: visible; }
/* 收起态的用户文本收窄并限制 2 行，避免在小浮层里向上溢出。 */
.ofish-floating.is-collapsed .ofish-orb-user {
  max-width: min(208px, calc(var(--ofish-frame-w, 100vw) - 32px));
  align-items: flex-end; text-align: right;
}
.ofish-floating.is-collapsed .ofish-orb-user-text { -webkit-line-clamp: 2; }
.ofish-floating.is-collapsed .ofish-cam-preview { display: none; }

/* ---------- 侧边栏模式（同一应用实例 portal 进 sidebar tab body） ---------- */
.ofish-sidebar-app {
  display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden;
  background: var(--dsw-alias-bg-base,#fff);
  color: var(--dsw-alias-label-primary,#1f2329);
}
.ofish-sidebar-app .ofish-sidebar-shell { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; }
.ofish-sidebar-app .ofish-header { padding: 12px 16px 10px; }
.ofish-sidebar-app .ofish-sidebar-header { cursor: default; }
.ofish-sidebar-app .ofish-sidebar-tabs {
  flex-shrink: 0; display: flex; align-items: center; gap: 4px;
  padding: 0 12px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  overflow-x: auto; overflow-y: hidden; scrollbar-width: thin;
  -webkit-overflow-scrolling: touch;
}
.ofish-sidebar-app .ofish-sidebar-tab {
  flex: 0 0 auto; display: inline-flex; align-items: center; gap: 5px;
  height: 30px; padding: 0 10px; border-radius: 9px;
  border: 1px solid transparent; background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 11.5px; font-weight: 600; line-height: 1; white-space: nowrap;
  transition: color .15s ease, background .15s ease, border-color .15s ease;
}
.ofish-sidebar-app .ofish-sidebar-tab:hover {
  color: var(--dsw-alias-label-primary,#1f2329); background: var(--dsw-alias-bg-layer-2,#f5f6fa);
}
.ofish-sidebar-app .ofish-sidebar-tab.is-active {
  color: var(--ofish-accent,#2563eb);
  border-color: rgba(37,99,235,.22);
  background: rgba(37,99,235,.08);
}
.ofish-sidebar-app .ofish-sidebar-tab:focus-visible {
  outline: 2px solid var(--ofish-accent,#2563eb); outline-offset: 2px;
}
.ofish-sidebar-app .ofish-sidebar-tab-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ofish-sidebar-app .ofish-sidebar-page {
  flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden;
}
.ofish-sidebar-app .ofish-sidebar-page-scroll {
  flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column;
}
.ofish-sidebar-app .ofish-chat { flex: 0 0 auto; }
.ofish-sidebar-app .ofish-sidebar-page > .ofish-chat { flex: 1 1 auto; min-height: 0; }
.ofish-sidebar-app .ofish-sidebar-page > .ofish-settings { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.ofish-sidebar-app .ofish-sidebar-page > .ofish-logs { flex: 1 1 auto; min-height: 0; }
.ofish-sidebar-app .ofish-context { margin: 8px 16px 0; }
.ofish-sidebar-app .ofish-user-line.is-sidebar { position: static; max-width: none; margin: 10px 16px 0; white-space: normal; }
.ofish-sidebar-app .ofish-user-line.is-sidebar .ofish-user-line-text { white-space: normal; }
.ofish-sidebar-app .ofish-cam-preview.is-sidebar { position: static; width: 132px; margin: 10px 16px; }
.ofish-sidebar-app .ofish-status .ofish-task-count-badge { margin-left: 2px; }
.ofish-sidebar-app .ofish-bottom { padding-bottom: 8px; }
.ofish-task-count-badge {
  flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center;
  min-width: 20px; height: 20px; padding: 0 5px; border-radius: 999px;
  background: linear-gradient(135deg,#3b82f6,#2563eb 52%,#1d4ed8);
  color: #fff; font-size: 10.5px; font-weight: 650; line-height: 1;
  font-variant-numeric: tabular-nums; white-space: nowrap;
  box-shadow: 0 2px 6px rgba(37,99,235,.32);
}
.ofish-mode-switch {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 4px 9px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 11px; font-weight: 600; line-height: 1.35; white-space: nowrap;
  cursor: pointer; pointer-events: auto;
  transition: border-color .15s ease, color .15s ease, background .15s ease;
}
.ofish-mode-switch:hover {
  border-color: rgba(37,99,235,.28); color: var(--ofish-accent,#2563eb);
  background: rgba(37,99,235,.06);
}
.ofish-sidebar-tab-title { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.ofish-sidebar-tab-title-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ofish-sidebar-tab-switch {
  flex: none; display: inline-flex; align-items: center; gap: 3px;
  padding: 2px 6px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12));
  background: var(--dsw-alias-bg-layer-1,#fff);
  color: var(--dsw-alias-label-secondary,#6b7280);
  font-size: 10px; font-weight: 600; line-height: 1.4; white-space: nowrap;
  cursor: pointer;
}
.ofish-sidebar-tab-switch:hover { border-color: rgba(37,99,235,.28); color: var(--ofish-accent,#2563eb); }
.ofish-sidebar-host { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; }
.ofish-sidebar-placeholder {
  flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 12px; padding: 24px; text-align: center;
  color: var(--dsw-alias-label-secondary,#6b7280); font-size: 12.5px; line-height: 1.6;
}
.ofish-sidebar-placeholder-title { font-size: 14px; font-weight: 650; color: var(--dsw-alias-label-primary,#1f2329); }
`;
        // ---- 内联 SVG 图标 ----
        function svg(size, children) {
            return h('svg', {
                width: size,
                height: size,
                viewBox: '0 0 24 24',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.8,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                style: { display: 'block', flexShrink: 0 },
            }, children);
        }
        const iconChevron = (size) => svg(size || 11, h('path', { d: 'M6 9l6 6 6-6' }));
        const iconSidebar = (size) => svg(size || 15, h(React.Fragment, null, h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 3 }), h('path', { d: 'M15 4v16' })));
        const iconFloat = (size) => svg(size || 15, h(React.Fragment, null, h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 3 }), h('path', { d: 'M13 12h5v4h-5z' })));
        const iconVideo = (size) => svg(size || 15, h(React.Fragment, null, h('path', { d: 'M15 10l4.55-2.27A1 1 0 0 1 21 8.66v6.68a1 1 0 0 1-1.45.93L15 14' }), h('rect', { x: 3, y: 6, width: 12, height: 12, rx: 2 })));
        const iconStop = (size) => svg(size || 15, h('rect', {
            x: 6,
            y: 6,
            width: 12,
            height: 12,
            rx: 2.5,
            fill: 'currentColor',
            stroke: 'none',
        }));
        const iconGlobe = (size) => svg(size || 13, h(React.Fragment, null, h('circle', { cx: 12, cy: 12, r: 9 }), h('path', { d: 'M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z' })));
        const iconChat = (size) => svg(size || 20, h(React.Fragment, null, h('path', { d: 'M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5Z' }), h('circle', { cx: 8, cy: 11.5, r: 1, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 12, cy: 11.5, r: 1, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 16, cy: 11.5, r: 1, fill: 'currentColor', stroke: 'none' })));
        const iconLogs = (size) => svg(size || 15, h(React.Fragment, null, h('path', { d: 'M4 6h16M4 12h16M4 18h10' })));
        const iconAlert = (size) => svg(size || 14, h(React.Fragment, null, h('path', { d: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z' }), h('path', { d: 'M12 9v4M12 17h.01' })));
        const iconCamera = (size) => svg(size || 13, h(React.Fragment, null, h('path', { d: 'M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z' }), h('circle', { cx: 12, cy: 13, r: 3.2 })));
        const iconCameraSwitch = (size) => svg(size || 13, h(React.Fragment, null, h('path', { d: 'M4 9a8 8 0 0 1 13.7-3.3L20 8' }), h('path', { d: 'M20 4v4h-4' }), h('path', { d: 'M20 15a8 8 0 0 1-13.7 3.3L4 16' }), h('path', { d: 'M4 20v-4h4' })));
        const iconScreen = (size) => svg(size || 13, h(React.Fragment, null, h('rect', { x: 3, y: 4, width: 18, height: 12, rx: 2 }), h('path', { d: 'M8 20h8M12 16v4' })));
        const iconSettings = (size) => svg(size || 15, h(React.Fragment, null, h('path', {
            d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z',
        }), h('circle', { cx: 12, cy: 12, r: 3 })));
        const iconClose = (size) => svg(size || 14, h(React.Fragment, null, h('path', { d: 'M6 6l12 12M18 6L6 18' })));
        const iconSpeaker = (size) => svg(size || 16, h(React.Fragment, null, h('path', { d: 'M4 9.5h3.2L12 6v12l-4.8-3.5H4z' }), h('path', { d: 'M15 9a4.2 4.2 0 0 1 0 6' }), h('path', { d: 'M17.5 6.5a7.6 7.6 0 0 1 0 11' })));
        const iconLock = (size) => svg(size || 12, h(React.Fragment, null, h('rect', { x: 4, y: 10, width: 16, height: 11, rx: 2 }), h('path', { d: 'M8 10V7a4 4 0 0 1 8 0v3' })));
        // ---- orb 内部极光丝带：Canvas 2D 绘制（液态丝带，接近参考图的白色玻璃球） ----
        const ORB_PALETTES = {
            idle: {
                speed: 0.55,
                amp: 1,
                upper: ['#ff0080', '#ff1fae', '#8a1cff', '#1e45ff', '#00a6ff', '#4fe6ff'],
                lower: ['#ffe46f', '#ffb23f', '#ff8a2f'],
                streak: ['#2f45ff', '#00b4ff'],
            },
            listening: {
                speed: 1.15,
                amp: 1.15,
                upper: ['#1f8dff', '#2fb6ff', '#20d6ff', '#4f7dff', '#6fe6ff', '#b8f4ff'],
                lower: ['#d8f6ff', '#7fe0ff', '#4fc8ff'],
                streak: ['#3f7dff', '#2fd6ff'],
            },
            speaking: {
                speed: 2.2,
                amp: 1.4,
                upper: ['#ff1787', '#ff2fbb', '#ff5c9a', '#ff8a3f', '#ffd35a', '#ffe88a'],
                lower: ['#ffe46f', '#ffb23f', '#ff7a2f'],
                streak: ['#ff7a5a', '#ffd35a'],
            },
            thinking: {
                speed: 1.6,
                amp: 1.2,
                upper: ['#b03cff', '#c04cff', '#7c5cff', '#3f6cff', '#4fc8ff', '#9fe6ff'],
                lower: ['#e6c6ff', '#d29bff', '#b06bff'],
                streak: ['#7c6cff', '#4fc8ff'],
            },
            connecting: {
                speed: 0.8,
                amp: 0.95,
                upper: ['#c79cff', '#d6a8ff', '#a9a0ff', '#8fa8ff', '#9fd0ff', '#cfefff'],
                lower: ['#f0e2c8', '#e8c9b8', '#d9b8c8'],
                streak: ['#a9a0ff', '#9fc8ff'],
            },
            queue: {
                speed: 0.8,
                amp: 0.95,
                upper: ['#c79cff', '#d6a8ff', '#a9a0ff', '#8fa8ff', '#9fd0ff', '#cfefff'],
                lower: ['#f0e2c8', '#e8c9b8', '#d9b8c8'],
                streak: ['#a9a0ff', '#9fc8ff'],
            },
        };
        function orbLinear(ctx, x0, x1, colors) {
            const gradient = ctx.createLinearGradient(x0, 0, x1, 0);
            const last = Math.max(1, colors.length - 1);
            for (let i = 0; i < colors.length; i++) {
                gradient.addColorStop(colors.length === 1 ? 0 : i / last, colors[i]);
            }
            return gradient;
        }
        function drawOrbCanvas(canvas, ctx, timeSec, state) {
            const palette = ORB_PALETTES[state] || ORB_PALETTES.idle;
            const w = canvas.width;
            const h = canvas.height;
            if (w === 0 || h === 0)
                return;
            const t = timeSec * (palette.speed || 1);
            const amp = palette.amp || 1;
            const wob = Math.sin(t * 1.1) * 0.012 * amp;
            const wob2 = Math.cos(t * 0.9) * 0.009 * amp;
            const cx = w / 2;
            const cy = h / 2;
            const radius = w / 2;
            ctx.clearRect(0, 0, w, h);
            // ---------- 白色玻璃球体（整球用 canvas 绘制：底色/暗部/高光/反光/银边） ----------
            const base = ctx.createRadialGradient(cx - 0.16 * w, cy - 0.2 * h, 0.02 * w, cx, cy, radius * 1.02);
            base.addColorStop(0, '#ffffff');
            base.addColorStop(0.42, '#fdfdff');
            base.addColorStop(0.7, '#f4f5fa');
            base.addColorStop(0.88, '#dfe2ec');
            base.addColorStop(1, '#bfc4d1');
            ctx.fillStyle = base;
            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.fill();
            ctx.save();
            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.clip();
            const shade = ctx.createLinearGradient(0.18 * w, 0.08 * h, 0.92 * w, 1.0 * h);
            shade.addColorStop(0, 'rgba(255,255,255,0)');
            shade.addColorStop(0.55, 'rgba(130,142,170,0)');
            shade.addColorStop(0.76, 'rgba(110,122,150,.28)');
            shade.addColorStop(1, 'rgba(70,84,116,.58)');
            ctx.fillStyle = shade;
            ctx.fillRect(0, 0, w, h);
            const highlight = ctx.createRadialGradient(0.34 * w, 0.2 * h, 0.01 * w, 0.36 * w, 0.22 * h, 0.5 * w);
            highlight.addColorStop(0, 'rgba(255,255,255,1)');
            highlight.addColorStop(0.42, 'rgba(255,255,255,.62)');
            highlight.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = highlight;
            ctx.fillRect(0, 0, w, h);
            const reflection = ctx.createRadialGradient(0.62 * w, 0.9 * h, 0.01 * w, 0.62 * w, 0.9 * h, 0.34 * w);
            reflection.addColorStop(0, 'rgba(255,255,255,.72)');
            reflection.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = reflection;
            ctx.fillRect(0, 0, w, h);
            ctx.restore();
            // ---------- 极光丝带（球内圆形裁切） ----------
            ctx.save();
            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.clip();
            // 下方 黄→橙 丝带
            const yb = 0.585 + wob2;
            ctx.save();
            ctx.filter = 'blur(' + w * 0.008 + 'px)';
            ctx.fillStyle = orbLinear(ctx, 0.08 * w, 0.74 * w, palette.lower);
            ctx.beginPath();
            ctx.moveTo(0.1 * w, yb * h);
            ctx.bezierCurveTo(0.28 * w, (yb - 0.085) * h, 0.5 * w, (yb - 0.075) * h, 0.68 * w, (yb - 0.02) * h);
            ctx.bezierCurveTo(0.52 * w, (yb + 0.07) * h, 0.32 * w, (yb + 0.078) * h, 0.1 * w, yb * h);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
            // 右侧 蓝/青 副带
            ctx.save();
            ctx.filter = 'blur(' + w * 0.009 + 'px)';
            ctx.fillStyle = orbLinear(ctx, 0.36 * w, 0.97 * w, palette.streak);
            ctx.beginPath();
            ctx.moveTo(0.34 * w, (0.455 + wob) * h);
            ctx.bezierCurveTo(0.52 * w, (0.4 + wob) * h, 0.78 * w, (0.4 + wob) * h, 0.96 * w, (0.46 + wob) * h);
            ctx.bezierCurveTo(0.78 * w, (0.55 + wob) * h, 0.54 * w, (0.56 + wob) * h, 0.34 * w, (0.455 + wob) * h);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
            // 右下 蓝色小光斑（取自参考图右侧的蓝色团）
            ctx.save();
            ctx.filter = 'blur(' + w * 0.012 + 'px)';
            const blob = ctx.createRadialGradient(0.63 * w, 0.62 * h, 0.01 * w, 0.63 * w, 0.62 * h, 0.15 * w);
            blob.addColorStop(0, 'rgba(40,110,255,.8)');
            blob.addColorStop(0.55, 'rgba(60,160,255,.45)');
            blob.addColorStop(1, 'rgba(60,160,255,0)');
            ctx.fillStyle = blob;
            ctx.beginPath();
            ctx.ellipse(0.63 * w, 0.62 * h, 0.17 * w, 0.1 * w, -0.25, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
            // 上方 洋红→粉→紫→蓝→青 透镜形主带
            ctx.save();
            ctx.filter = 'blur(' + w * 0.006 + 'px)';
            ctx.fillStyle = orbLinear(ctx, 0.02 * w, 0.98 * w, palette.upper);
            ctx.beginPath();
            ctx.moveTo(0.04 * w, (0.45 + wob) * h);
            ctx.bezierCurveTo(0.22 * w, (0.16 + wob) * h, 0.58 * w, (0.15 + wob) * h, 0.9 * w, (0.4 + wob) * h);
            ctx.bezierCurveTo(0.6 * w, (0.55 + wob) * h, 0.3 * w, (0.58 + wob) * h, 0.04 * w, (0.45 + wob) * h);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
            // 右端 橙→黄→青 副弧
            ctx.save();
            ctx.filter = 'blur(' + w * 0.006 + 'px)';
            const rightArc = ctx.createLinearGradient(0.72 * w, 0, 0.98 * w, 0);
            rightArc.addColorStop(0, 'rgba(255,138,47,.9)');
            rightArc.addColorStop(0.6, 'rgba(255,196,80,.9)');
            rightArc.addColorStop(1, 'rgba(120,220,255,.85)');
            ctx.fillStyle = rightArc;
            ctx.beginPath();
            ctx.moveTo(0.72 * w, (0.455 + wob) * h);
            ctx.bezierCurveTo(0.8 * w, (0.4 + wob) * h, 0.9 * w, (0.42 + wob) * h, 0.97 * w, (0.48 + wob) * h);
            ctx.bezierCurveTo(0.9 * w, (0.54 + wob) * h, 0.8 * w, (0.53 + wob) * h, 0.72 * w, (0.455 + wob) * h);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
            // 中间白色高光带
            ctx.save();
            ctx.filter = 'blur(' + w * 0.004 + 'px)';
            ctx.strokeStyle = 'rgba(255,255,255,.94)';
            ctx.lineWidth = w * 0.034;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(0.07 * w, (0.49 + wob) * h);
            ctx.bezierCurveTo(0.28 * w, (0.43 + wob) * h, 0.56 * w, (0.47 + wob) * h, 0.8 * w, (0.45 + wob) * h);
            ctx.stroke();
            ctx.restore();
            // 右端白色小高光
            ctx.save();
            ctx.filter = 'blur(' + w * 0.01 + 'px)';
            ctx.fillStyle = 'rgba(255,255,255,.7)';
            ctx.beginPath();
            ctx.ellipse(0.8 * w, (0.445 + wob) * h, 0.06 * w, 0.022 * w, -0.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
            // 玻璃反光叠加（不完全盖住丝带）
            ctx.save();
            const sheen = ctx.createRadialGradient(0.3 * w, 0.18 * h, 0.01 * w, 0.32 * w, 0.2 * h, 0.42 * w);
            sheen.addColorStop(0, 'rgba(255,255,255,.66)');
            sheen.addColorStop(0.5, 'rgba(255,255,255,.18)');
            sheen.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = sheen;
            ctx.fillRect(0, 0, w, h);
            ctx.restore();
            ctx.restore();
            // ---------- 银灰边缘 ----------
            ctx.save();
            const rimWidth = Math.max(1.2, w * 0.015);
            const rim = ctx.createLinearGradient(0.12 * w, 0.08 * h, 0.88 * w, 0.95 * h);
            rim.addColorStop(0, 'rgba(255,255,255,.95)');
            rim.addColorStop(0.4, 'rgba(198,206,222,.75)');
            rim.addColorStop(0.75, 'rgba(140,152,176,.62)');
            rim.addColorStop(1, 'rgba(96,110,140,.7)');
            ctx.strokeStyle = rim;
            ctx.lineWidth = rimWidth;
            ctx.beginPath();
            ctx.arc(cx, cy, radius - rimWidth * 0.5, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
        }
        // ---- orb 渲染器：移植 Wensity UI 的 Siri Orb WebGL 实现 ----
        // 来源：Wensity UI — Siri Orb (https://ui.wensity.com/live-preview/siri-orb)。
        // 该组件在页面上标记为 access: pro；此处按用户要求直接移植其 shader 与初始化逻辑。
        // 许可与授权由使用者自行确认（需持有 Wensity Pro license 后再使用/分发）。
        // 适配点仅限：尺寸改为跟随 .ofish-orb 容器、状态映射为 speed/intensity/hue/length、
        // WebGL 不可用或上下文恢复失败时回退到本插件原有的 Canvas2D orb。
        const ORB_PROPS = {
            idle: { speed: 0.55, intensity: 0.98, hue: 0, length: 0.92 },
            listening: { speed: 1.15, intensity: 1.02, hue: -75, length: 0.95 },
            speaking: { speed: 1.8, intensity: 1.25, hue: 35, length: 1.0 },
            thinking: { speed: 1.5, intensity: 1.08, hue: 110, length: 0.95 },
            connecting: { speed: 0.7, intensity: 0.85, hue: 0, length: 0.85 },
            queue: { speed: 0.7, intensity: 0.85, hue: 0, length: 0.85 },
        };
        const ORB_GL_VERT = `
attribute vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;
        // 以下片元 shader 原样取自 Wensity Siri Orb 组件（仅将 PAD 常量替换为字面量 1.040）。
        const ORB_GL_FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 u_resolution;
uniform float u_time;
uniform float u_intensity;
uniform float u_hue;
uniform float u_span;
/** 0 = smoked glass on a dark page, 1 = clear glass on a light one. */
uniform float u_light;

const float PAD = 1.040;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.6;
  for (int i = 0; i < 3; i++) {
    v += a * noise(p);
    p *= 2.0;
    a *= 0.5;
  }
  return v;
}

/** Unit-height gaussian — the shape of one spectral lobe. */
float lobe(float x, float w) {
  float t = x / w;
  return exp(-t * t);
}

/**
 * Spectrum carried along the upper sheet: a cool white tip, a short blowout at
 * the crest, then gold → amber → orange → ember.
 *
 * White is deliberately confined to a narrow stretch around the crest. Let it
 * run long and the whole sheet turns pastel — the saturated stops are what
 * carry the character.
 */
vec3 warmRamp(float s) {
  vec3 c = vec3(0.72, 0.80, 1.00);
  c = mix(c, vec3(1.00, 1.00, 1.00), smoothstep(0.02, 0.12, s));
  c = mix(c, vec3(1.00, 0.92, 0.45), smoothstep(0.28, 0.44, s));
  c = mix(c, vec3(1.00, 0.72, 0.10), smoothstep(0.44, 0.62, s));
  c = mix(c, vec3(1.00, 0.40, 0.03), smoothstep(0.62, 0.80, s));
  c = mix(c, vec3(0.92, 0.12, 0.02), smoothstep(0.80, 0.97, s));
  return c;
}

/**
 * Middle strand: magenta at the left, running through violet and cyan out to
 * emerald. Routing the hue the "short way" round — magenta → blue → cyan →
 * green — keeps every stop saturated; interpolating magenta straight to green
 * would pass through grey.
 */
vec3 midRamp(float s) {
  vec3 c = vec3(1.00, 0.95, 0.98);
  c = mix(c, vec3(1.00, 0.14, 0.72), smoothstep(0.02, 0.14, s));
  c = mix(c, vec3(0.52, 0.18, 1.00), smoothstep(0.22, 0.42, s));
  c = mix(c, vec3(0.10, 0.62, 1.00), smoothstep(0.42, 0.62, s));
  c = mix(c, vec3(0.20, 0.98, 0.45), smoothstep(0.62, 0.82, s));
  c = mix(c, vec3(0.65, 1.00, 0.35), smoothstep(0.82, 0.98, s));
  return c;
}

/**
 * Bottom strand: red at the left, deepening through crimson and violet into
 * the cobalt mass that dominates the right half.
 */
vec3 coolRamp(float s) {
  vec3 c = vec3(1.00, 0.70, 0.80);
  c = mix(c, vec3(1.00, 0.10, 0.14), smoothstep(0.02, 0.18, s));
  c = mix(c, vec3(0.80, 0.06, 0.42), smoothstep(0.28, 0.44, s));
  c = mix(c, vec3(0.32, 0.12, 1.00), smoothstep(0.38, 0.56, s));
  c = mix(c, vec3(0.04, 0.34, 1.00), smoothstep(0.56, 0.78, s));
  c = mix(c, vec3(0.02, 0.62, 1.00), smoothstep(0.78, 0.98, s));
  return c;
}

/**
 * Push chroma back after the tone-map knee. Compressing three channels toward
 * 1.0 desaturates by construction, so saturated input lands grey without this.
 * Neutrals are unaffected, so the white pinches stay white.
 */
vec3 revive(vec3 c, float k) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return max(mix(vec3(l), c, k), 0.0);
}

float maxc(vec3 c) {
  return max(c.r, max(c.g, c.b));
}

/** Rodrigues rotation about the RGB grey axis. */
vec3 hueRotate(vec3 c, float a) {
  vec3 k = vec3(0.57735027);
  float cs = cos(a);
  float sn = sin(a);
  return c * cs + cross(k, c) * sn + k * dot(k, c) * (1.0 - cs);
}

void main() {
  // |p| == 1 at the sphere rim; the canvas reaches a hair past that for AA.
  vec2 p = (gl_FragCoord.xy / u_resolution.xy * 2.0 - 1.0) * PAD;
  float r = length(p);
  float t = u_time;

  float inside = smoothstep(1.0, 0.988, r);
  float rc = min(r, 1.0);
  float z = sqrt(max(0.0, 1.0 - rc * rc));

  // Refraction through solid glass: the interior image compresses toward the
  // rim, so sample progressively farther out as the surface turns away. The
  // squared falloff keeps the middle undistorted and bends only the edges.
  vec2 q = p * (1.0 + 0.55 * pow(1.0 - z, 2.0));

  // The whole ribbon tips slowly rather than staying pinned to the horizon.
  float ang = 0.16 * sin(t * 0.29) + 0.07 * sin(t * 0.71 + 2.0);
  mat2 tip = mat2(cos(ang), -sin(ang), sin(ang), cos(ang));
  q = tip * q;

  // Longitude has to come off the *unrefracted* position. Refraction pushes
  // |q.x| past 1 well before the silhouette, so feeding q.x to asin flatlines
  // it across a whole annulus — every pixel out there resolves to the same
  // longitude and the ribbon smears into hard radial streaks. |p| <= 1 inside
  // the sphere, so pr.x is always a valid sine. The 0.985 caps the derivative
  // at the very edge, where asin would otherwise compress the ramp to
  // sub-pixel frequencies and alias.
  vec2 pr = tip * p;
  float lon = asin(clamp(pr.x * 0.985, -1.0, 1.0)) / 1.5707963;

  // A slow global sway, so the strands are never pinned to the horizon.
  float sway = 0.055 * sin(lon * 1.7 + t * 0.55)
             + (fbm(vec2(lon * 1.4 + t * 0.19, t * 0.13)) - 0.5) * 0.055;
  float d = q.y - sway;

  // Translucent strands crossing inside a lens-shaped envelope.
  //
  // The important bit: each sheet carries its spectrum *along* its length, not
  // across it, and each has a hard bright leading edge. A spectrum stacked
  // across the band gives a flat rainbow stripe; running it lengthways with a
  // crisp edge is what makes them read as folded sheets of light.
  // Longitude, not flat screen x. Measuring along the sphere's surface is what
  // makes the strands wrap the glass and bunch toward the rim the way a band
  // painted on a ball does — and it is what lets the lens grow past the
  // silhouette instead of running off the side of a flat disc.
  float u = clamp(lon / max(u_span, 0.05), -1.0, 1.0);
  float taper = pow(max(0.0, 1.0 - u * u), 0.45);
  float s = u * 0.5 + 0.5; // 0 → 1 along the lens, drives all three ramps

  // A band on a sphere foreshortens as the surface turns away, so tighten the
  // strands toward the rim rather than letting them stay full height.
  float fore = mix(1.0, 0.62, 1.0 - z);

  // Motion. A single travelling sine slides the whole form as one rigid shape;
  // three incommensurate waves make the crossings migrate along the lens
  // instead, so it never repeats and never reads as a loop.
  float wA = sin(u * 2.10 + t * 0.44);
  float wB = sin(u * 1.55 - t * 0.31 + 2.1);
  float wC = sin(u * 2.70 + t * 0.57 + 4.3);

  // The lens breathes — separation and thickness swell and settle on their own
  // slow cycles, so it looks alive rather than scrolling. The swing is kept
  // shallow on purpose: let separation fall below strand thickness and all
  // three collapse into one pale smear.
  float breathe = 0.90 + 0.10 * sin(t * 0.23);
  float amp = 0.250 * taper * breathe * fore;
  float h = (0.150 * taper + 0.018) * (0.94 + 0.09 * sin(t * 0.31 + 1.2)) * fore;

  // Hues drift slowly along the ribbon on top of the geometry.
  float sD = clamp(s + 0.06 * sin(t * 0.19), 0.0, 1.0);

  // Three strands, not two. Read top to bottom the reference stacks white /
  // magenta / red at the left tip and orange / emerald / blue at the right —
  // that middle strand is the only thing that can put green in the lens, and
  // without it the whole form is missing a third of its color.
  //
  // The outer two mirror the same primary wave so they genuinely cross, but
  // each carries a different secondary so they never move in lockstep.
  float dW = d - amp * (1.00 * wA + 0.24 * wB);
  float dM = d + amp * 0.22 * wC;
  float dC = d + amp * (1.00 * wA + 0.22 * wC);

  // The blue strand carries the mass, the warm one is a thin crisp crest, and
  // the middle stays narrow — widen the middle and it swamps the pinch where
  // all three coincide and the lens washes out pastel.
  float hW = h * 0.80;
  float hM = h * 0.85;
  float hC = h * 1.25;

  float bodyW = lobe(dW, hW);
  float edgeW = lobe(dW - hW * 0.70, hW * 0.26);
  float bodyM = lobe(dM, hM);
  float edgeM = lobe(dM - hM * 0.62, hM * 0.30);
  float bodyC = lobe(dC, hC);
  float edgeC = lobe(dC - hC * 0.70, hC * 0.28);

  // Bloom: a far wider, dimmer copy of each strand. Light inside glass
  // scatters, so without this the strands read as hard-edged decals pasted on
  // the shell rather than something luminous suspended in it.
  float glowW = lobe(dW, hW * 2.2);
  float glowM = lobe(dM, hM * 2.2);
  float glowC = lobe(dC, hC * 2.2);

  float caustic = 0.80 + 0.40 * fbm(vec2(q.x * 2.3 - t * 0.31, 3.7));
  vec3 spectrum =
      warmRamp(sD) * (bodyW * 0.95 + edgeW * 1.45)
    + midRamp(sD)  * (bodyM * 0.60 + edgeM * 0.95)
    + coolRamp(sD) * (bodyC * 1.00 + edgeC * 1.25);
  spectrum *= caustic * 1.60 * pow(taper, 0.35);
  spectrum = hueRotate(spectrum * u_intensity, u_hue);

  // Filmic knee, then chroma restored. Lower exposure keeps the blowout to the
  // crossings only; the revive pass puts back the saturation the knee costs.
  vec3 ribbon = revive(1.0 - exp(-max(spectrum, 0.0) * 0.85), 1.45);

  // Bloom is added *after* the knee, never through it. Fed into the tone map
  // it would push the cores to saturation and flatten every color; layered on
  // top it stays a halo and the strands keep their edges.
  vec3 halo =
      warmRamp(sD) * glowW * 0.12
    + midRamp(sD)  * glowM * 0.07
    + coolRamp(sD) * glowC * 0.12;
  halo += vec3(0.30, 0.34, 0.55) * lobe(d, 0.34) * 0.035;
  ribbon += hueRotate(halo * pow(taper, 0.35) * u_intensity, u_hue);

  // ── glass shell ──────────────────────────────────────────────────────────
  // Shaded off a real sphere normal rather than painted rims: the tight
  // Blinn glint plus a fresnel-weighted environment is what separates polished
  // glass from a matte ball with a gradient on it.
  vec3 n = vec3(p.x, p.y, z);
  vec2 nd = p / max(r, 1e-4);
  // Tight exponent on purpose: a broad fresnel wash turns the shell into a
  // grey donut. The rim should be dark, with the arcs doing the lighting.
  float fres = pow(1.0 - z, 6.5);
  // The light-mode shell wants the opposite: a broad, soft thickening toward
  // the rim. On white, a tight rim reads as a drawn outline rather than glass,
  // and the gradient across the whole ball is what gives it volume.
  float fresL = pow(1.0 - z, 2.4);

  // A glass ball reflects the dark above it and gathers light in its belly, so
  // the crown stays near-black while the lower hemisphere lifts to silver.
  // Having this the right way up is most of what sells it as a sphere of glass
  // rather than a flat disc with a rim on it.
  vec3 env = mix(
    vec3(0.010, 0.012, 0.018),
    vec3(0.26, 0.29, 0.38),
    smoothstep(0.45, -0.95, n.y)
  );

  // Crisp specular arcs riding just inside the rim. This is the single
  // strongest "this is glass" cue and the one a soft blob highlight never
  // delivers — the reflection of a studio strip has edges.
  // Both the radial band and the angular masks stay narrow — widen either and
  // the whole circumference lights up as a grey bubble outline.
  float shell = lobe(r - 0.945, 0.022);
  float arcTop = smoothstep(0.62, 1.0, dot(nd, normalize(vec2(-0.42, 0.91))));
  float arcLow = smoothstep(0.70, 1.0, dot(nd, normalize(vec2(0.22, -0.97))));
  float arcs = shell * (arcTop * arcTop + 0.45 * arcLow * arcLow);

  // Barely-there outline so the silhouette reads against pure black without
  // drawing a ring.
  float outline = lobe(r - 0.990, 0.010);

  // Light that made it through the glass and pools along the lower rim — the
  // give-away that the sphere is filled rather than hollow.
  float pool = smoothstep(0.78, 1.0, r) * smoothstep(0.15, -0.95, n.y);

  // Broad silver lift through the whole lower hemisphere, not just its rim.
  float belly = smoothstep(0.10, -0.95, n.y) * smoothstep(1.04, 0.35, r);

  // Light that passed through the strands and pooled in the glass beneath
  // them, carrying their color down with it.
  vec3 transmit = (warmRamp(s) + midRamp(s) + coolRamp(s)) * 0.3333;
  float seep = smoothstep(-0.02, -0.70, d) * smoothstep(1.02, 0.40, r) * taper;

  vec3 bodyDark =
      vec3(0.010, 0.011, 0.017)
    + env * fres * 0.30
    + vec3(0.15, 0.17, 0.23) * belly * 0.55
    + transmit * seep * 0.13
    + vec3(0.26, 0.30, 0.40) * pool * 0.18
    + vec3(0.96, 0.97, 1.00) * arcs * 1.15
    + vec3(0.34, 0.38, 0.50) * outline * 0.14;

  // Clear glass in a bright room. The same geometry drives it, but the terms
  // mostly *subtract*: on a near-white body, shading is what describes the
  // sphere, and the one thing still added is the studio glint.
  vec3 bodyLight =
      vec3(0.965, 0.970, 0.985)
    - vec3(0.30, 0.29, 0.26) * fresL * 0.62
    - vec3(0.10, 0.11, 0.14) * (1.0 - belly) * 0.16
    + transmit * seep * 0.22
    - vec3(0.16, 0.17, 0.22) * pool * 0.22
    + vec3(1.00, 1.00, 1.00) * arcs * 0.60
    - vec3(0.30, 0.32, 0.40) * outline * 0.30;

  // The ribbon is light trapped inside the glass, so it never crosses the
  // silhouette — it dims as it approaches the rim instead of spilling past it.
  // Above length 1 the taper never reaches zero, so without this the strands
  // arrive at the silhouette still bright and get hard-clipped by the mask —
  // which reads as a glitch. Fade them into the rim instead, tight enough that
  // shorter lengths keep their full reach.
  float contain = inside * smoothstep(1.0, 0.90, r)
                * mix(0.35, 1.0, smoothstep(1.0, 0.74, r));

  // Light mode composites rather than adds. Coverage comes from the ribbon's
  // own brightness and the colour is renormalised to full value first, so the
  // dim bloom lays down a faint saturated wash instead of a grey film — the
  // same thing adding it would do on black, just the other way up.
  float cover = clamp(maxc(ribbon), 0.0, 1.0);
  vec3 tint = ribbon / max(cover, 1e-3);

  vec3 shaded = mix(
    bodyDark + ribbon * contain,
    mix(bodyLight, tint, cover * contain),
    u_light
  );

  gl_FragColor = vec4(shaded * inside, inside);
}
`;
        function startOrbWebGL(canvas, host, stateRef, onFail) {
            const glOptions = { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true };
            let gl = null;
            try {
                gl = canvas.getContext('webgl', glOptions) || canvas.getContext('experimental-webgl', glOptions);
            }
            catch {
                gl = null;
            }
            if (!gl || gl.isContextLost())
                return null;
            const compile = (type, source) => {
                const shader = gl.createShader(type);
                if (!shader)
                    return null;
                gl.shaderSource(shader, source);
                gl.compileShader(shader);
                if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                    gl.deleteShader(shader);
                    return null;
                }
                return shader;
            };
            const quad = new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]);
            let program = null;
            let buffer = null;
            let u = null;
            const applyState = () => {
                if (!program || !buffer)
                    return;
                gl.useProgram(program);
                gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
                gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
                const aPos = gl.getAttribLocation(program, 'a_pos');
                gl.enableVertexAttribArray(aPos);
                gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
                gl.disable(gl.DEPTH_TEST);
                gl.disable(gl.CULL_FACE);
                gl.enable(gl.BLEND);
                gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                gl.clearColor(0, 0, 0, 0);
            };
            const initGL = () => {
                const vs = compile(gl.VERTEX_SHADER, ORB_GL_VERT);
                const fs = compile(gl.FRAGMENT_SHADER, ORB_GL_FRAG);
                if (!vs || !fs) {
                    if (vs)
                        gl.deleteShader(vs);
                    if (fs)
                        gl.deleteShader(fs);
                    return false;
                }
                const prog = gl.createProgram();
                if (!prog) {
                    gl.deleteShader(vs);
                    gl.deleteShader(fs);
                    return false;
                }
                gl.attachShader(prog, vs);
                gl.attachShader(prog, fs);
                gl.linkProgram(prog);
                gl.deleteShader(vs);
                gl.deleteShader(fs);
                if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
                    gl.deleteProgram(prog);
                    return false;
                }
                const buf = gl.createBuffer();
                if (!buf) {
                    gl.deleteProgram(prog);
                    return false;
                }
                program = prog;
                buffer = buf;
                u = {
                    uResolution: gl.getUniformLocation(program, 'u_resolution'),
                    uTime: gl.getUniformLocation(program, 'u_time'),
                    uIntensity: gl.getUniformLocation(program, 'u_intensity'),
                    uHue: gl.getUniformLocation(program, 'u_hue'),
                    uSpan: gl.getUniformLocation(program, 'u_span'),
                    uLight: gl.getUniformLocation(program, 'u_light'),
                };
                applyState();
                return true;
            };
            let isDark = document.documentElement.classList.contains('dark');
            const themeObserver = new MutationObserver(() => {
                isDark = document.documentElement.classList.contains('dark');
            });
            themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
            const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            let size = 0;
            const measure = () => {
                const next = Math.max(1, Math.round(host.clientWidth || host.getBoundingClientRect().width || 1));
                const dpr = Math.min(window.devicePixelRatio || 1, 2);
                const display = Math.max(1, Math.round(next * 1.04));
                const pixels = Math.max(1, Math.round(next * dpr));
                if (canvas.style.width !== display + 'px') {
                    canvas.style.width = display + 'px';
                    canvas.style.height = display + 'px';
                }
                if (canvas.width !== pixels || canvas.height !== pixels) {
                    canvas.width = pixels;
                    canvas.height = pixels;
                }
                const changed = next !== size;
                size = next;
                if (changed)
                    applyState();
                gl.viewport(0, 0, pixels, pixels);
            };
            measure();
            if (!initGL())
                return null;
            let raf = 0;
            let running = false;
            let disposed = false;
            let lost = false;
            let phase = 0;
            let lastNow = 0;
            // 平滑控制量：状态切换不瞬跳；speaking 时 speak 从 0 平滑爬到 1（离开后回落）
            const stateOf = () => stateRef.current || 'idle';
            const targetOf = (state) => ORB_PROPS[state] || ORB_PROPS.idle;
            let speak = 0;
            const current = Object.assign({}, targetOf(stateOf()));
            const orbEl = host.parentElement || host;
            let appliedScale = 1;
            const applyScale = (value) => {
                if (Math.abs(value - appliedScale) < 0.0005)
                    return;
                appliedScale = value;
                // 状态缩放写入 CSS 变量，与音频响应缩放（--ofish-audio-scale）在 .ofish-orb 上叠加。
                orbEl.style.setProperty('--ofish-state-scale', value.toFixed(4));
            };
            const draw = (timeSec, intensity, hueDeg, length, scale) => {
                if (disposed || lost || !program || gl.isContextLost())
                    return;
                gl.useProgram(program);
                gl.uniform2f(u.uResolution, canvas.width, canvas.width);
                gl.uniform1f(u.uIntensity, Math.max(0, intensity));
                gl.uniform1f(u.uHue, (hueDeg * Math.PI) / 180);
                gl.uniform1f(u.uSpan, Math.max(0.05, length));
                gl.uniform1f(u.uLight, isDark ? 0 : 1);
                gl.uniform1f(u.uTime, reduceMotion ? 0 : timeSec);
                gl.clear(gl.COLOR_BUFFER_BIT);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
                applyScale(scale);
            };
            const tick = (now) => {
                if (disposed)
                    return;
                raf = 0;
                if (!running || lost)
                    return;
                const state = stateOf();
                const target = targetOf(state);
                const dt = Math.min(0.05, Math.max(0, (now - lastNow) / 1000));
                lastNow = now;
                // reference 参数平滑（速度/强度/色调/长度），u_time 连续累加不重置
                const blend = 1 - Math.exp(-dt / 0.55);
                current.speed += (target.speed - current.speed) * blend;
                current.intensity += (target.intensity - current.intensity) * blend;
                current.hue += (target.hue - current.hue) * blend;
                current.length += (target.length - current.length) * blend;
                // speaking ramp：说话时持续爬到 1，离开 speaking 后平滑回落
                const rising = state === 'speaking';
                const speakTau = rising ? 2.0 : 0.65;
                speak += ((rising ? 1 : 0) - speak) * (1 - Math.exp(-dt / speakTau));
                const speed = current.speed + speak * 2.4;
                const intensity = current.intensity + speak * 0.25;
                const length = Math.min(1.15, current.length + speak * 0.05);
                const scale = 1 + speak * 0.1;
                phase += dt * speed;
                draw(phase, intensity, current.hue, length, scale);
                if (running && !reduceMotion)
                    raf = requestAnimationFrame(tick);
            };
            const start = () => {
                if (disposed || running || reduceMotion || lost || document.hidden)
                    return;
                running = true;
                lastNow = performance.now();
                raf = requestAnimationFrame(tick);
            };
            const stop = () => {
                running = false;
                if (raf) {
                    cancelAnimationFrame(raf);
                    raf = 0;
                }
            };
            const onVisibility = () => {
                if (document.visibilityState === 'hidden')
                    stop();
                else if (!running && !reduceMotion) {
                    lastNow = performance.now();
                    running = true;
                    raf = requestAnimationFrame(tick);
                }
            };
            const onContextLost = (event) => {
                event.preventDefault();
                lost = true;
                stop();
            };
            const onContextRestored = () => {
                lost = false;
                if (initGL()) {
                    measure();
                    start();
                }
                else if (typeof onFail === 'function') {
                    onFail();
                }
            };
            document.addEventListener('visibilitychange', onVisibility);
            canvas.addEventListener('webglcontextlost', onContextLost);
            canvas.addEventListener('webglcontextrestored', onContextRestored);
            const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
            if (resizeObserver)
                resizeObserver.observe(host);
            if (reduceMotion) {
                const p = targetOf(stateOf());
                draw(0, p.intensity, p.hue, p.length, 1);
            }
            else {
                start();
            }
            return () => {
                disposed = true;
                stop();
                if (resizeObserver)
                    resizeObserver.disconnect();
                themeObserver.disconnect();
                document.removeEventListener('visibilitychange', onVisibility);
                canvas.removeEventListener('webglcontextlost', onContextLost);
                canvas.removeEventListener('webglcontextrestored', onContextRestored);
                try {
                    if (!gl.isContextLost() && program && buffer) {
                        gl.deleteBuffer(buffer);
                        gl.deleteProgram(program);
                    }
                }
                catch {
                    /* 忽略 */
                }
            };
        }
        function startOrbCanvas2d(canvas, stateRef) {
            const ctx = canvas.getContext('2d');
            if (!ctx)
                return null;
            let raf = 0;
            let disposed = false;
            const dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
            const resize = () => {
                const rect = canvas.getBoundingClientRect();
                if (!rect.width)
                    return;
                const size = Math.max(1, Math.round(rect.width * dpr));
                if (canvas.width !== size || canvas.height !== size) {
                    canvas.width = size;
                    canvas.height = size;
                }
            };
            resize();
            const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
            if (observer)
                observer.observe(canvas);
            const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
            const tick = (now) => {
                if (disposed)
                    return;
                drawOrbCanvas(canvas, ctx, (now - start) / 1000, stateRef.current || 'idle');
                raf = requestAnimationFrame(tick);
            };
            if (reduce)
                drawOrbCanvas(canvas, ctx, 0, stateRef.current || 'idle');
            else
                raf = requestAnimationFrame(tick);
            return () => {
                disposed = true;
                if (raf)
                    cancelAnimationFrame(raf);
                if (observer)
                    observer.disconnect();
            };
        }
        function OrbCanvas({ state }) {
            const ref = useRef(null);
            const stateRef = useRef(state);
            stateRef.current = state;
            useEffect(() => {
                const host = ref.current;
                if (!host)
                    return undefined;
                let disposed = false;
                let glDispose = null;
                let fbDispose = null;
                let glCanvas = null;
                let fbCanvas = null;
                const removeChildren = () => {
                    while (host.firstChild)
                        host.removeChild(host.firstChild);
                };
                const fallbackTo2D = () => {
                    if (disposed || fbCanvas)
                        return;
                    if (glDispose) {
                        try {
                            glDispose();
                        }
                        catch {
                            /* 忽略 */
                        }
                        glDispose = null;
                    }
                    if (glCanvas) {
                        try {
                            host.removeChild(glCanvas);
                        }
                        catch {
                            /* 忽略 */
                        }
                        glCanvas = null;
                    }
                    fbCanvas = document.createElement('canvas');
                    fbCanvas.className = 'ofish-orb-canvas';
                    fbCanvas.setAttribute('aria-hidden', 'true');
                    host.appendChild(fbCanvas);
                    fbDispose = startOrbCanvas2d(fbCanvas, stateRef);
                    if (!fbDispose) {
                        try {
                            host.removeChild(fbCanvas);
                        }
                        catch {
                            /* 忽略 */
                        }
                        fbCanvas = null;
                    }
                };
                glCanvas = document.createElement('canvas');
                glCanvas.className = 'ofish-orb-canvas';
                glCanvas.setAttribute('aria-hidden', 'true');
                host.appendChild(glCanvas);
                glDispose = startOrbWebGL(glCanvas, host, stateRef, fallbackTo2D);
                if (!glDispose)
                    fallbackTo2D();
                return () => {
                    disposed = true;
                    if (glDispose) {
                        try {
                            glDispose();
                        }
                        catch {
                            /* 忽略 */
                        }
                        glDispose = null;
                    }
                    if (fbDispose) {
                        try {
                            fbDispose();
                        }
                        catch {
                            /* 忽略 */
                        }
                        fbDispose = null;
                    }
                    removeChildren();
                };
            }, []);
            return h('div', { ref, className: 'ofish-orb-canvas-host', 'aria-hidden': 'true' });
        }
        // ---- 通用小控件 ----
        function Segmented({ value, options, onChange, compact }) {
            return h('div', {
                className: 'ofish-seg' + (compact ? ' ofish-seg--compact' : ''),
            }, options.map((o) => h('button', {
                key: o.value,
                type: 'button',
                onClick: () => onChange(o.value),
                className: 'ofish-seg-btn' + (value === o.value ? ' is-active' : ''),
                'aria-pressed': value === o.value,
            }, o.label)));
        }
        function Switch({ checked, onChange, disabled, label }) {
            return h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': !!checked,
                'aria-label': label || '切换',
                className: 'ofish-switch' + (checked ? ' is-on' : ''),
                disabled: !!disabled,
                onClick: () => onChange(!checked),
            }, h('span', { className: 'ofish-switch-thumb' }));
        }
        function Section({ title, extra, children }) {
            return h('section', { className: 'ofish-card' }, title
                ? h('div', { className: 'ofish-card-head' }, h('span', { className: 'ofish-card-title' }, title), extra ? h('span', { className: 'ofish-card-extra' }, extra) : null)
                : null, h('div', { className: 'ofish-card-body' }, children));
        }
        function readFloatingPrefs() {
            if (typeof window === 'undefined' || !window.localStorage)
                return {};
            try {
                const raw = window.localStorage.getItem(FLOAT_PREFS_KEY);
                if (!raw)
                    return {};
                const value = JSON.parse(raw);
                return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
            }
            catch {
                return {};
            }
        }
        function hasStoredFloatingPrefs() {
            if (typeof window === 'undefined' || !window.localStorage)
                return true;
            try {
                return window.localStorage.getItem(FLOAT_PREFS_KEY) !== null;
            }
            catch {
                return true;
            }
        }
        // overlay 没有 ownerProps.sessionId：从标准 useSessions 里取 retainedBy.mainView > 0 的活动会话。
        function selectCurrentSession(state) {
            if (!state || typeof state !== 'object' || !state.byId) {
                return { id: '', title: '', phase: 'pending' };
            }
            const isCurrent = (summary) => !!(summary && summary.retainedBy && summary.retainedBy.mainView && summary.retainedBy.mainView > 0);
            let id = '';
            if (Array.isArray(state.ids)) {
                for (const candidate of state.ids) {
                    if (isCurrent(state.byId[candidate])) {
                        id = String(candidate);
                        break;
                    }
                }
            }
            if (id === '') {
                for (const candidate of Object.keys(state.byId)) {
                    if (isCurrent(state.byId[candidate])) {
                        id = candidate;
                        break;
                    }
                }
            }
            const summary = id !== '' ? state.byId[id] : null;
            return {
                id,
                title: summary && typeof summary.displayTitle === 'string' ? summary.displayTitle : '',
                phase: state.phase === 'ready' ? 'ready' : 'pending',
            };
        }
        function sameSessionInfo(left, right) {
            return left.id === right.id && left.title === right.title && left.phase === right.phase;
        }
        // 详情日志独立面板：打开时挂载（拉取/轮询），关闭即卸载并停止所有请求。
        function DetailLogsPane() {
            const [entries, setEntries] = useState([]);
            const [filter, setFilter] = useState('all');
            const [auto, setAuto] = useState(true);
            const [expandedId, setExpandedId] = useState(null);
            const [loading, setLoading] = useState(true);
            const [error, setError] = useState(null);
            const [reloadSeq, setReloadSeq] = useState(0);
            const cursorRef = useRef('');
            const lastIdRef = useRef('');
            const busyRef = useRef(false);
            useEffect(() => {
                let alive = true;
                busyRef.current = true;
                setLoading(true);
                const load = async () => {
                    try {
                        const response = await fetch('/api/omni-fish/v4/logs?limit=300');
                        if (!response.ok)
                            throw new Error('HTTP ' + response.status);
                        const page = await response.json();
                        if (!alive)
                            return;
                        const incoming = Array.isArray(page?.logs) ? page.logs : [];
                        setEntries(incoming);
                        cursorRef.current = typeof page?.nextSince === 'string' ? page.nextSince : '';
                        if (incoming.length > 0)
                            lastIdRef.current = incoming[incoming.length - 1].id;
                        setError(null);
                    }
                    catch (err) {
                        if (alive)
                            setError(String((err && err.message) || err || '加载详情日志失败'));
                    }
                    finally {
                        busyRef.current = false;
                        if (alive)
                            setLoading(false);
                    }
                };
                void load();
                return () => {
                    alive = false;
                };
            }, [reloadSeq]);
            useEffect(() => {
                if (!auto)
                    return undefined;
                let alive = true;
                const tick = async () => {
                    if (busyRef.current)
                        return;
                    busyRef.current = true;
                    try {
                        const params = new URLSearchParams({ limit: '500' });
                        if (cursorRef.current !== '')
                            params.set('since', cursorRef.current);
                        const response = await fetch('/api/omni-fish/v4/logs?' + params.toString());
                        if (!response.ok)
                            throw new Error('HTTP ' + response.status);
                        const page = await response.json();
                        if (!alive)
                            return;
                        const incoming = Array.isArray(page?.logs) ? page.logs : [];
                        if (incoming.length > 0) {
                            setEntries((prev) => {
                                const seen = new Set(prev.map((entry) => entry.id));
                                const appended = incoming.filter((entry) => entry && !seen.has(entry.id));
                                return appended.length > 0 ? [...prev, ...appended] : prev;
                            });
                            lastIdRef.current = incoming[incoming.length - 1].id;
                        }
                        if (typeof page?.nextSince === 'string' && page.nextSince !== '')
                            cursorRef.current = page.nextSince;
                        setError(null);
                    }
                    catch (err) {
                        if (alive)
                            setError(String((err && err.message) || err || '更新详情日志失败'));
                    }
                    finally {
                        busyRef.current = false;
                    }
                };
                // 首次由上面的 effect 拉取；这里只做定时增量，关闭面板/自动更新会清掉 interval。
                const timer = setInterval(() => {
                    if (alive)
                        void tick();
                }, DETAIL_LOG_POLL_MS);
                return () => {
                    alive = false;
                    clearInterval(timer);
                };
            }, [auto, reloadSeq]);
            const visible = entries.filter((entry) => filter === 'all' || entry.kind === filter);
            const ordered = visible.slice().reverse();
            const reload = () => {
                cursorRef.current = '';
                setExpandedId(null);
                setReloadSeq((value) => value + 1);
            };
            const clearLocal = () => {
                // 仅清空本地显示，不动宿主日志；游标停在当前最新 id，后续只追加新日志。
                if (lastIdRef.current !== '')
                    cursorRef.current = lastIdRef.current;
                setEntries([]);
                setExpandedId(null);
                setError(null);
            };
            const toolbar = h('div', { className: 'ofish-log-toolbar' }, h('select', {
                className: 'ofish-log-filter',
                'aria-label': '按类型过滤详情日志',
                value: filter,
                onChange: (event) => setFilter(event.target.value),
            }, DETAIL_LOG_KINDS.map((option) => h('option', { key: option.value, value: option.value }, option.label))), h('label', { className: 'ofish-log-toggle', title: '每 2 秒增量拉取新日志（仅在面板打开时）' }, h('input', {
                type: 'checkbox',
                checked: auto,
                onChange: (event) => setAuto(event.target.checked),
            }), '自动更新'), h('button', {
                type: 'button',
                className: 'ofish-log-btn',
                title: '重新从宿主拉取最近日志',
                onClick: reload,
            }, '重新加载'), h('button', {
                type: 'button',
                className: 'ofish-log-btn',
                title: '只清空面板里的本地显示，不删除宿主日志',
                onClick: clearLocal,
            }, '清空本地'));
            const rows = ordered.map((entry) => {
                const open = expandedId === entry.id;
                const detail = String(entry.detail ?? '');
                const summary = detail.replace(/\s+/g, ' ').trim();
                return h('div', { className: 'ofish-log-item' + (open ? ' is-open' : ''), key: entry.id }, h('button', {
                    type: 'button',
                    className: 'ofish-log-row',
                    'aria-expanded': open,
                    'aria-controls': 'ofish-log-detail-' + entry.id,
                    title: '点击展开完整详情',
                    onClick: () => setExpandedId(open ? null : entry.id),
                }, h('div', { className: 'ofish-log-row-top' }, h('span', { className: 'ofish-log-time' }, formatDetailLogTime(entry.ts)), h('span', { className: 'ofish-log-kind' }, detailLogKindLabel(entry.kind)), entry.ref ? h('span', { className: 'ofish-log-ref' }, String(entry.ref)) : null), h('div', { className: 'ofish-log-title' }, String(entry.title ?? '')), summary !== '' ? h('div', { className: 'ofish-log-summary' }, summary.slice(0, 140)) : null), open
                    ? h('div', { className: 'ofish-log-detail-wrap', id: 'ofish-log-detail-' + entry.id }, h('pre', { className: 'ofish-log-detail' }, detail || '(无详情)'))
                    : null);
            });
            return h('div', { className: 'ofish-logs' }, h('div', { className: 'ofish-log-meta' }, h('span', null, '记录 compile 编译 / compact 记忆整理 / 消息写入 / 任务与落盘；仅当前面板打开时自动更新。'), h('span', { className: 'ofish-log-count' }, '显示 ' +
                visible.length +
                ' / 本地 ' +
                entries.length +
                ' 条' +
                (auto ? ' · 自动更新中' : ' · 已暂停自动更新'))), toolbar, error ? h('div', { className: 'ofish-log-error' }, '日志加载失败：' + error) : null, loading && entries.length === 0
                ? h('div', { className: 'ofish-log-state' }, '正在加载详情日志…')
                : ordered.length === 0
                    ? h('div', { className: 'ofish-log-state' }, entries.length === 0 ? '暂无详情日志（开始通话或整理上下文后出现记录）' : '当前类型没有日志')
                    : h('div', { className: 'ofish-log-list ofish-scroll' }, rows));
        }
        function OmniFishFloating(props) {
            const sessionInfo = props.useSessions(selectCurrentSession, sameSessionInfo);
            const activePanelId = props.usePanelInfo((state) => state.activePanelId);
            const mode = useOmniFishMode();
            const sidebarPortalTarget = useOmniFishPortalTarget();
            const isSidebar = mode === MODE_SIDEBAR;
            const initialPrefsRef = useRef(null);
            const firstRunRef = useRef(null);
            if (initialPrefsRef.current === null)
                initialPrefsRef.current = readFloatingPrefs();
            if (firstRunRef.current === null)
                firstRunRef.current = !hasStoredFloatingPrefs();
            const initialPrefs = initialPrefsRef.current;
            const firstRun = firstRunRef.current;
            // 首次进入没有浮窗偏好：直接展开并显示设置页，先完成服务连接；已有用户维持原默认收起态。
            const [collapsed, setCollapsed] = useState(firstRun ? false : initialPrefs.collapsed !== false);
            // 侧边栏模式始终展示完整面板；浮动模式的折叠状态只在切回浮动时恢复。
            const compact = !isSidebar && collapsed;
            const [messagesOpen, setMessagesOpen] = useState(false);
            const [logsOpen, setLogsOpen] = useState(false);
            const [sidebarTab, setSidebarTab] = useState(DEFAULT_SIDEBAR_TAB);
            const sidebarTabRefs = useRef([]);
            const [tasksExpanded, setTasksExpanded] = useState(false);
            const [settingsOpen, setSettingsOpen] = useState(firstRun);
            const [position, setPosition] = useState(() => {
                if (typeof initialPrefs.right === 'number' &&
                    Number.isFinite(initialPrefs.right) &&
                    typeof initialPrefs.bottom === 'number' &&
                    Number.isFinite(initialPrefs.bottom)) {
                    return { right: initialPrefs.right, bottom: initialPrefs.bottom };
                }
                return null;
            });
            // 分别记住收起/展开两个状态的位置；切换时恢复对应状态的位置，避免弹窗或折叠操作改变它们。
            const collapsedPositionRef = useRef(position);
            const expandedPositionRef = useRef(position);
            const [isNarrow, setIsNarrow] = useState(typeof window !== 'undefined' && typeof window.matchMedia === 'function'
                ? window.matchMedia(FLOAT_NARROW_QUERY).matches
                : false);
            // overlay frame 的真实尺寸（以 root 的实测 rect 为准，而不是 100vw/100vh）。
            const [frameSize, setFrameSize] = useState({ width: 0, height: 0 });
            const narrowLayout = isNarrow || (frameSize.width > 0 && frameSize.width < FLOAT_NARROW_WIDTH);
            const [config, setConfig] = useState({
                endpoint: '',
                refAudioLang: 'zh',
                voiceRef: '',
                voiceOptions: [],
                voiceHint: '',
                video: false,
                tools: false,
                quality: 'sd',
                hasKey: false,
                keyRef: '',
                systemPrompt: '',
                defaultSystemPrompt: '',
                cua: false,
                cuaAvailable: false,
            });
            const [status, setStatus] = useState(() => lastStatusSnapshot ?? {
                status: 'idle',
                connected: false,
                endpoint: false,
                transcript: [],
                tasks: [],
                context: null,
                lastError: null,
            });
            const [statusLoaded, setStatusLoaded] = useState(lastStatusSnapshot !== null);
            const [callSessionId, setCallSessionId] = useState('');
            const [callVideoMode, setCallVideoMode] = useState(false);
            const [configLoaded, setConfigLoaded] = useState(false);
            const [lang, setLang] = useState('zh');
            const [video, setVideo] = useState(false);
            const [quality, setQuality] = useState('sd');
            const [starting, setStarting] = useState(false);
            const [localError, setLocalError] = useState(null);
            const [modeError, setModeError] = useState(null);
            const [keyValue, setKeyValue] = useState('');
            const [savingKey, setSavingKey] = useState(false);
            const [keyMsg, setKeyMsg] = useState(null);
            const [sysPrompt, setSysPrompt] = useState('');
            const [savingSys, setSavingSys] = useState(false);
            const [sysMsg, setSysMsg] = useState(null);
            const [voiceLang, setVoiceLang] = useState('zh');
            const [voiceRef, setVoiceRef] = useState('');
            const [voiceAdvanced, setVoiceAdvanced] = useState(false);
            const [savingVoice, setSavingVoice] = useState(false);
            const [voiceMsg, setVoiceMsg] = useState(null);
            const [cua, setCua] = useState(false);
            const [cuaAvailable, setCuaAvailable] = useState(false);
            const [savingCua, setSavingCua] = useState(false);
            const [cuaMsg, setCuaMsg] = useState(null);
            // ---- 音视频（麦克风/摄像头/播放） ----
            const [avError, setAvError] = useState(null);
            const [speaking, setSpeaking] = useState(false);
            const [soundMuted, setSoundMuted] = useState(false);
            const soundMutedRef = useRef(false);
            const speakingTimerRef = useRef(null);
            const [cameraOn, setCameraOn] = useState(false);
            const [cameraFacing, setCameraFacing] = useState('user');
            const [cameraDeviceCount, setCameraDeviceCount] = useState(0);
            const [cameraSwitching, setCameraSwitching] = useState(false);
            const [cameraPreviewVersion, setCameraPreviewVersion] = useState(0);
            const [screenOn, setScreenOn] = useState(false);
            const videoMode = video || screenOn;
            const [bottomBarH, setBottomBarH] = useState(0);
            const bottomBarRef = useRef(null);
            const wsRef = useRef(null);
            const wsPendingRef = useRef(false);
            const audioGenRef = useRef(0);
            const micRef = useRef(null);
            const micGenRef = useRef(0);
            const camRef = useRef(null);
            const camPreviewRef = useRef(null);
            const cameraFacingRef = useRef('user');
            const cameraSwitchingRef = useRef(false);
            const cameraGenRef = useRef(0);
            const videoRef = useRef(video);
            videoRef.current = video;
            const screenRef = useRef(null);
            const playRef = useRef(null);
            const msgListRef = useRef(null);
            const rootRef = useRef(null);
            const windowRef = useRef(null);
            const cardsRef = useRef(null);
            const orbRef = useRef(null);
            const [userLine, setUserLine] = useState(null);
            const userLineShownRef = useRef('');
            // 实时音频电平（不触发 React 重渲染）：mic / play 各自的 AnalyserNode，level 为平滑后的 0..1。
            const audioMeterRef = useRef({ mic: null, play: null, level: 0 });
            const dragRef = useRef(null);
            const orbDragRef = useRef(null);
            const lastOrbDragEndRef = useRef(0);
            const startedCallRef = useRef(false);
            const wasConnectedRef = useRef(false);
            const qualityRef = useRef(quality);
            qualityRef.current = quality;
            const videoLocked = (status.connected || starting || status.status === 'connecting') && !callVideoMode;
            const videoControlsLocked = !statusLoaded || videoLocked;
            const videoControlReason = !statusLoaded
                ? '正在检查通话状态…'
                : videoLocked
                    ? status.connected && !configLoaded
                        ? '正在确认通话模式…'
                        : '语音通话中不能开启视频：请结束通话后重新以视频模式开始。'
                    : '';
            const startReady = statusLoaded && sessionInfo.phase === 'ready' && sessionInfo.id !== '';
            const startBlockedReason = !statusLoaded
                ? '正在检查通话状态…'
                : sessionInfo.phase !== 'ready'
                    ? '正在加载会话…'
                    : sessionInfo.id === ''
                        ? '没有活动会话'
                        : '';
            const activeCallSessionId = status.connected && typeof status.sessionId === 'string' ? status.sessionId : '';
            const sessionBindingMismatch = statusLoaded &&
                status.connected &&
                activeCallSessionId !== '' &&
                callSessionId !== '' &&
                activeCallSessionId !== callSessionId;
            const sessionSwitchedDuringCall = statusLoaded &&
                status.connected &&
                activeCallSessionId !== '' &&
                sessionInfo.phase === 'ready' &&
                sessionInfo.id !== '' &&
                activeCallSessionId !== sessionInfo.id;
            // 挂载时拉配置
            useEffect(() => {
                let alive = true;
                fetch('/api/omni-fish/v4/config')
                    .then((r) => (r.ok ? r.json() : null))
                    .then((c) => {
                    if (!alive || !c || typeof c !== 'object')
                        return;
                    setConfig(c);
                    setLang(c.refAudioLang === 'en' ? 'en' : 'zh');
                    // 摄像头/屏幕共享默认关闭：config.video 只作为通话模式提示，不自动打开摄像头。
                    setQuality(c.quality === 'hd' ? 'hd' : 'sd');
                    setSysPrompt(typeof c.systemPrompt === 'string' && c.systemPrompt.trim() !== ''
                        ? c.systemPrompt
                        : typeof c.defaultSystemPrompt === 'string'
                            ? c.defaultSystemPrompt
                            : '');
                    setVoiceLang(c.refAudioLang === 'en' ? 'en' : 'zh');
                    setVoiceRef(typeof c.voiceRef === 'string' ? c.voiceRef : '');
                    setCua(c.cua === true);
                    setCuaAvailable(c.cuaAvailable === true);
                    setConfigLoaded(true);
                })
                    .catch(() => { });
                return () => {
                    alive = false;
                };
            }, []);
            // 每 1.3 秒轮询状态
            useEffect(() => {
                let alive = true;
                const tick = () => {
                    fetch('/api/omni-fish/v4/status')
                        .then((r) => (r.ok ? r.json() : null))
                        .then((s) => {
                        if (alive && s && typeof s === 'object' && !Array.isArray(s)) {
                            lastStatusSnapshot = s;
                            setStatus(s);
                            setStatusLoaded(true);
                        }
                    })
                        .catch(() => { });
                };
                tick();
                const timer = setInterval(tick, 1300);
                return () => {
                    alive = false;
                    clearInterval(timer);
                };
            }, []);
            const refreshStatus = () => {
                fetch('/api/omni-fish/v4/status')
                    .then((r) => (r.ok ? r.json() : null))
                    .then((s) => {
                    if (s && typeof s === 'object' && !Array.isArray(s)) {
                        lastStatusSnapshot = s;
                        setStatus(s);
                        setStatusLoaded(true);
                    }
                })
                    .catch(() => { });
            };
            // 通话模式在开始时固定；server /status 目前没有 activeVideo，重挂载时用 config.video 推断。
            useEffect(() => {
                if (!statusLoaded)
                    return;
                if (status.connected) {
                    wasConnectedRef.current = true;
                    if (!startedCallRef.current) {
                        setCallVideoMode(config.video === true);
                        if (typeof status.sessionId === 'string' && status.sessionId !== '') {
                            setCallSessionId(status.sessionId);
                        }
                    }
                    return;
                }
                if (wasConnectedRef.current) {
                    wasConnectedRef.current = false;
                    startedCallRef.current = false;
                    setCallVideoMode(false);
                }
            }, [status.connected, statusLoaded, status.sessionId, config.video]);
            // 侧边栏模式：会话切换/刷新恢复后确保本插件标签存在；显式关闭标签由 close handler 回退到浮动。
            useEffect(() => {
                if (!isSidebar || sessionInfo.phase !== 'ready' || sessionInfo.id === '')
                    return undefined;
                const timer = setTimeout(() => {
                    if (omniFishModeController)
                        omniFishModeController.ensureSidebarTab(sessionInfo.id);
                }, 0);
                return () => clearTimeout(timer);
            }, [isSidebar, sessionInfo.id, sessionInfo.phase]);
            // 卡片默认关闭；仅在挂载后恢复上次打开状态（避免组件渲染初始状态就被持久化值打开）。
            useEffect(() => {
                if (initialPrefs.messagesOpen === true)
                    setMessagesOpen(true);
                if (initialPrefs.logsOpen === true)
                    setLogsOpen(true);
                if (initialPrefs.settingsOpen === true)
                    setSettingsOpen(true);
            }, []);
            // 持久化折叠状态、卡片开关与浮窗几何。
            useEffect(() => {
                try {
                    window.localStorage.setItem(FLOAT_PREFS_KEY, JSON.stringify({
                        collapsed,
                        messagesOpen,
                        logsOpen,
                        settingsOpen,
                        right: position ? position.right : undefined,
                        bottom: position ? position.bottom : undefined,
                    }));
                }
                catch {
                    /* 忽略：隐私模式或 localStorage 不可用 */
                }
            }, [collapsed, messagesOpen, logsOpen, settingsOpen, position]);
            useEffect(() => {
                if (typeof window === 'undefined' || typeof window.matchMedia !== 'function')
                    return undefined;
                const query = window.matchMedia(FLOAT_NARROW_QUERY);
                const sync = () => setIsNarrow(query.matches);
                sync();
                if (typeof query.addEventListener === 'function') {
                    query.addEventListener('change', sync);
                    return () => query.removeEventListener('change', sync);
                }
                if (typeof query.addListener === 'function') {
                    query.addListener(sync);
                    return () => query.removeListener(sync);
                }
                return undefined;
            }, []);
            // 实测 overlay frame（root）尺寸：frame 不等于视口，CSS 中的 100vw/100vh 会把窗口撑出 frame。
            useEffect(() => {
                const root = rootRef.current;
                if (!root)
                    return undefined;
                const measure = () => {
                    const rect = root.getBoundingClientRect();
                    const width = Math.round(rect.width);
                    const height = Math.round(rect.height);
                    if (width <= 0 || height <= 0)
                        return;
                    setFrameSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
                };
                measure();
                let ro = null;
                if (typeof ResizeObserver !== 'undefined') {
                    ro = new ResizeObserver(measure);
                    ro.observe(root);
                }
                window.addEventListener('resize', measure);
                return () => {
                    if (ro)
                        ro.disconnect();
                    window.removeEventListener('resize', measure);
                };
            }, [isSidebar]);
            // 窄屏（视口或 overlay frame）只保留一张卡片，避免消息详情、详情日志与设置互相遮挡。
            useEffect(() => {
                if (!narrowLayout)
                    return;
                let open = 0;
                if (messagesOpen)
                    open += 1;
                if (logsOpen)
                    open += 1;
                if (settingsOpen)
                    open += 1;
                if (open <= 1)
                    return;
                // 最后打开的卡片优先：日志 > 消息 > 设置；日志打开时收起其它卡片。
                if (logsOpen) {
                    if (messagesOpen)
                        setMessagesOpen(false);
                    if (settingsOpen)
                        setSettingsOpen(false);
                }
                else if (messagesOpen) {
                    setSettingsOpen(false);
                }
            }, [narrowLayout, messagesOpen, logsOpen, settingsOpen]);
            // 浮窗只允许落在 overlay frame 内，避免拖动/缩放后跑出可见区域。
            // 宽屏卡片在窗口左侧时，还要为卡片预留宽度，否则窗口被拖到左边会把卡片裁掉。
            useEffect(() => {
                const clamp = () => {
                    setPosition((p) => {
                        if (!p)
                            return p;
                        const root = rootRef.current;
                        const win = windowRef.current;
                        if (!root || !win)
                            return p;
                        const rootRect = root.getBoundingClientRect();
                        const winRect = win.getBoundingClientRect();
                        const margin = FLOAT_EDGE_MARGIN;
                        // 卡片改为独立的侧边浮层；打开卡片不再推挤窗口位置。
                        const maxRight = Math.max(margin, rootRect.width - winRect.width - margin);
                        const maxBottom = Math.max(margin, rootRect.height - winRect.height - margin);
                        const right = Math.min(Math.max(margin, p.right), maxRight);
                        const bottom = Math.min(Math.max(margin, p.bottom), maxBottom);
                        return right === p.right && bottom === p.bottom ? p : { right, bottom };
                    });
                };
                clamp();
                window.addEventListener('resize', clamp);
                let ro = null;
                if (typeof ResizeObserver !== 'undefined') {
                    ro = new ResizeObserver(clamp);
                    const win = windowRef.current;
                    if (win)
                        ro.observe(win);
                    const cards = cardsRef.current;
                    if (cards)
                        ro.observe(cards);
                }
                return () => {
                    if (ro)
                        ro.disconnect();
                    window.removeEventListener('resize', clamp);
                };
            }, [isSidebar, collapsed, messagesOpen, logsOpen, settingsOpen, narrowLayout, frameSize.width, frameSize.height]);
            // 收起 / 展开后恢复该状态上次保存的位置；位置由用户拖动或初始锚点决定。
            const setCollapsedKeepingOrb = (next) => {
                if (next) {
                    setPosition(collapsedPositionRef.current);
                    setCollapsed(true);
                    return;
                }
                setPosition(expandedPositionRef.current);
                setCollapsed(false);
            };
            useEffect(() => {
                if (collapsed)
                    collapsedPositionRef.current = position;
                else
                    expandedPositionRef.current = position;
            }, [collapsed, position]);
            const runAction = (path, body = undefined) => {
                if (starting)
                    return;
                setStarting(true);
                setLocalError(null);
                const init = { method: 'POST' };
                if (body !== undefined) {
                    init.headers = { 'Content-Type': 'application/json' };
                    init.body = JSON.stringify(body);
                }
                fetch(path, init)
                    .then((r) => (r.json ? r.json().catch(() => ({ ok: false })) : { ok: false }))
                    .then((res) => {
                    if (res && res.ok === false)
                        setLocalError(res.error || '操作失败');
                    refreshStatus();
                })
                    .catch((err) => {
                    setLocalError(String((err && err.message) || err || '操作失败'));
                })
                    .finally(() => setStarting(false));
            };
            const onMainClick = () => {
                if (starting)
                    return;
                if (status.connected) {
                    runAction('/api/omni-fish/v4/stop');
                    return;
                }
                if (!statusLoaded) {
                    setLocalError('正在检查通话状态，请稍候再开始。');
                    return;
                }
                if (sessionInfo.phase !== 'ready') {
                    setLocalError('正在加载会话，请稍候再开始。');
                    return;
                }
                if (!sessionInfo.id) {
                    setLocalError('没有活动会话，无法开始通话。请先打开一个对话。');
                    return;
                }
                startedCallRef.current = true;
                setCallVideoMode(videoMode);
                setCallSessionId(sessionInfo.id);
                setConfig((c) => Object.assign({}, c, { video: videoMode }));
                runAction('/api/omni-fish/v4/start', {
                    video: videoMode,
                    lang,
                    tools: true,
                    quality,
                    sessionId: sessionInfo.id,
                    clientDevice: describeClientDevice(),
                });
            };
            // 未连接时点击 orb 开始/打开通话；已连接时点击 orb 进入消息详情，不再由 orb 结束通话。
            // 结束通话只走底部“结束通话”按钮；折叠/展开只影响窗口形态。
            const openDetailsFromOrb = () => {
                if (isSidebar) {
                    setSidebarTab('messages');
                    return;
                }
                if (compact)
                    setCollapsedKeepingOrb(false);
                setMessagesOpen(true);
            };
            const onOrbClick = () => {
                if (Date.now() - lastOrbDragEndRef.current < 250)
                    return;
                if (starting)
                    return;
                if (status.connected) {
                    openDetailsFromOrb();
                    return;
                }
                onMainClick();
            };
            // ---- 音频播放（MiniCPM-o spoken 音频：24kHz PCM16） ----
            const playPcm16 = (bytes) => {
                if (!bytes || bytes.byteLength === 0)
                    return;
                const AC = window.AudioContext || window.webkitAudioContext;
                if (!AC)
                    return;
                if (!playRef.current)
                    playRef.current = { ctx: new AC(), nextTime: 0, analyser: null, gain: null };
                const p = playRef.current;
                if (p.ctx.state === 'suspended')
                    p.ctx.resume().catch(() => { });
                // 播放链路：source → master gain（静音模式置 0）→ AnalyserNode → destination。
                // gain 放在分析节点前，静音时 orb 也不再对播放声音做响应；不修改播放时序。
                if (!p.gain) {
                    try {
                        const gain = p.ctx.createGain();
                        gain.gain.value = soundMutedRef.current ? 0 : 1;
                        p.gain = gain;
                        if (!p.analyser) {
                            try {
                                const analyser = p.ctx.createAnalyser();
                                analyser.fftSize = 512;
                                analyser.smoothingTimeConstant = 0.6;
                                analyser.connect(p.ctx.destination);
                                p.analyser = analyser;
                                audioMeterRef.current.play = analyser;
                            }
                            catch {
                                p.analyser = null;
                            }
                        }
                        if (p.analyser)
                            gain.connect(p.analyser);
                        else
                            gain.connect(p.ctx.destination);
                    }
                    catch {
                        p.gain = null;
                    }
                }
                if (!p.analyser) {
                    try {
                        const analyser = p.ctx.createAnalyser();
                        analyser.fftSize = 512;
                        analyser.smoothingTimeConstant = 0.6;
                        analyser.connect(p.ctx.destination);
                        p.analyser = analyser;
                        audioMeterRef.current.play = analyser;
                    }
                    catch {
                        p.analyser = null;
                    }
                }
                const n = Math.floor(bytes.byteLength / 2);
                if (n <= 0)
                    return;
                const buffer = p.ctx.createBuffer(1, n, 24000);
                const ch = buffer.getChannelData(0);
                const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                for (let i = 0; i < n; i++)
                    ch[i] = dv.getInt16(i * 2, true) / 32768;
                const src = p.ctx.createBufferSource();
                src.buffer = buffer;
                if (p.gain)
                    src.connect(p.gain);
                else if (p.analyser)
                    src.connect(p.analyser);
                else
                    src.connect(p.ctx.destination);
                const now = p.ctx.currentTime;
                if (p.nextTime < now)
                    p.nextTime = now;
                src.start(p.nextTime);
                p.nextTime += buffer.duration;
                if (speakingTimerRef.current)
                    clearTimeout(speakingTimerRef.current);
                setSpeaking(true);
                const remaining = Math.max(0, (p.nextTime - p.ctx.currentTime) * 1000) + 320;
                speakingTimerRef.current = setTimeout(() => {
                    speakingTimerRef.current = null;
                    const cur = playRef.current;
                    if (cur && cur.ctx.currentTime + 0.05 < cur.nextTime)
                        return;
                    setSpeaking(false);
                }, remaining);
            };
            // 静音控制消息只走现有音频 WebSocket，不关闭视频/播放通道。
            const sendAudioMute = (muted) => {
                const ws = wsRef.current;
                if (!ws || ws.readyState !== 1)
                    return;
                try {
                    ws.send(JSON.stringify({ type: 'mute', muted }));
                }
                catch {
                    /* 忽略 */
                }
            };
            const toggleSoundMuted = () => {
                const next = !soundMutedRef.current;
                soundMutedRef.current = next;
                setSoundMuted(next);
                const p = playRef.current;
                if (p && p.gain) {
                    try {
                        p.gain.gain.value = next ? 0 : 1;
                    }
                    catch {
                        /* 忽略 */
                    }
                }
                // 闭上耳朵 = 关闭 omni 语音输出 + 停止麦克风聆听；恢复聆听时仅在通话仍连接时恢复采集。
                if (next)
                    stopMic();
                sendAudioMute(next);
                if (!next && status.connected)
                    void startMic();
            };
            // 结束通话 / 卸载时恢复未静音，避免静音状态跨通话残留。
            const resetSoundMuted = () => {
                soundMutedRef.current = false;
                setSoundMuted(false);
                const p = playRef.current;
                if (p && p.gain) {
                    try {
                        p.gain.gain.value = 1;
                    }
                    catch {
                        /* 忽略 */
                    }
                }
            };
            const stopPlayback = () => {
                if (speakingTimerRef.current) {
                    clearTimeout(speakingTimerRef.current);
                    speakingTimerRef.current = null;
                }
                setSpeaking(false);
                const p = playRef.current;
                if (!p)
                    return;
                playRef.current = null;
                if (p.analyser)
                    audioMeterRef.current.play = null;
                try {
                    p.ctx.close();
                }
                catch {
                    /* 忽略 */
                }
            };
            const stopMic = () => {
                // 让仍在等待 getUserMedia 的旧启动失效，即使当前还没有 micRef。
                micGenRef.current += 1;
                const m = micRef.current;
                if (!m)
                    return;
                micRef.current = null;
                if (m.analyser)
                    audioMeterRef.current.mic = null;
                try {
                    m.proc.onaudioprocess = null;
                }
                catch {
                    /* 忽略 */
                }
                try {
                    m.proc.disconnect();
                }
                catch {
                    /* 忽略 */
                }
                try {
                    m.source.disconnect();
                }
                catch {
                    /* 忽略 */
                }
                try {
                    if (m.analyser)
                        m.analyser.disconnect();
                }
                catch {
                    /* 忽略 */
                }
                try {
                    m.mute.disconnect();
                }
                catch {
                    /* 忽略 */
                }
                try {
                    m.ctx.close();
                }
                catch {
                    /* 忽略 */
                }
                try {
                    m.stream.getTracks().forEach((t) => t.stop());
                }
                catch {
                    /* 忽略 */
                }
            };
            const stopCamera = () => {
                // 让仍在等待 getUserMedia 的旧启动失效，避免切换/关闭后旧流回填。
                cameraGenRef.current += 1;
                setCameraOn(false);
                const c = camRef.current;
                if (!c)
                    return;
                camRef.current = null;
                if (c.timer)
                    clearInterval(c.timer);
                try {
                    c.stream.getTracks().forEach((t) => t.stop());
                }
                catch {
                    /* 忽略 */
                }
                try {
                    c.video.srcObject = null;
                }
                catch {
                    /* 忽略 */
                }
            };
            const describeAvError = (kind, error) => {
                const name = (error && error.name) || '';
                const msg = error && error.message ? String(error.message) : '';
                const label = kind === 'camera' ? '摄像头' : '麦克风';
                if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
                    return (label +
                        '权限被拒绝：请在浏览器地址栏的站点权限，或系统「隐私与安全性」里允许' +
                        label +
                        '访问，然后点「重试授权」。');
                }
                if (name === 'NotFoundError' || name === 'DevicesNotFoundError')
                    return '未找到可用的' + label + '设备。';
                if (name === 'NotReadableError' || name === 'TrackStartError')
                    return label + '正被其他程序占用，请关闭占用程序后重试。';
                return label + '不可用：' + (msg || name || '未知错误');
            };
            const cameraFacingText = (facing) => (facing === 'environment' ? '后摄' : '前摄');
            const cameraFacingPattern = (facing) => facing === 'environment'
                ? /(?:back|rear|environment|后置|后摄|背面)/i
                : /(?:front|user|内建|内置|前置|前摄|facetime)/i;
            const facingFromStream = (stream) => {
                let track = null;
                try {
                    track = stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks()[0] || null : null;
                }
                catch {
                    /* 忽略 */
                }
                if (!track)
                    return '';
                if (typeof track.getSettings === 'function') {
                    try {
                        const settings = track.getSettings() || {};
                        if (settings.facingMode === 'environment' || settings.facingMode === 'user')
                            return settings.facingMode;
                    }
                    catch {
                        /* 忽略 */
                    }
                }
                const label = String(track.label || '');
                if (cameraFacingPattern('environment').test(label))
                    return 'environment';
                if (cameraFacingPattern('user').test(label))
                    return 'user';
                return '';
            };
            const refreshCameraDevices = async () => {
                if (typeof navigator === 'undefined' ||
                    !navigator.mediaDevices ||
                    typeof navigator.mediaDevices.enumerateDevices !== 'function') {
                    return;
                }
                try {
                    const devices = await navigator.mediaDevices.enumerateDevices();
                    const count = devices.filter((device) => device.kind === 'videoinput').length;
                    setCameraDeviceCount(count);
                }
                catch {
                    /* 枚举失败时保留上一次结果 */
                }
            };
            const requestCameraStream = async (facing) => {
                const md = navigator.mediaDevices;
                if (!md || typeof md.getUserMedia !== 'function') {
                    throw new Error('当前环境不支持摄像头采集，请在浏览器中打开 Web GUI 并允许摄像头权限。');
                }
                const size = { width: { ideal: 1280 }, height: { ideal: 720 } };
                let stream = await md.getUserMedia({ video: { facingMode: { ideal: facing }, ...size } });
                let actual = facingFromStream(stream);
                if (actual === facing)
                    return { stream, facing: actual };
                // facingMode 不可靠时（浏览器忽略 ideal 或不支持该约束），按设备标签回退到目标朝向。
                if (typeof md.enumerateDevices === 'function') {
                    try {
                        const devices = await md.enumerateDevices();
                        const videoInputs = devices.filter((device) => device.kind === 'videoinput');
                        if (videoInputs.length > 1) {
                            let currentId = '';
                            try {
                                const currentTrack = stream.getVideoTracks()[0];
                                const settings = currentTrack && typeof currentTrack.getSettings === 'function' ? currentTrack.getSettings() : null;
                                currentId = settings && settings.deviceId ? String(settings.deviceId) : '';
                            }
                            catch {
                                /* 忽略 */
                            }
                            const matcher = cameraFacingPattern(facing);
                            const candidate = videoInputs.find((device) => String(device.deviceId || '') !== currentId && matcher.test(String(device.label || '')));
                            if (candidate) {
                                try {
                                    const next = await md.getUserMedia({
                                        video: { deviceId: { exact: candidate.deviceId }, ...size },
                                    });
                                    const nextFacing = facingFromStream(next);
                                    if (nextFacing === facing || nextFacing === '') {
                                        try {
                                            stream.getTracks().forEach((track) => track.stop());
                                        }
                                        catch {
                                            /* 忽略 */
                                        }
                                        stream = next;
                                        actual = nextFacing || facing;
                                        return { stream, facing: actual };
                                    }
                                    try {
                                        next.getTracks().forEach((track) => track.stop());
                                    }
                                    catch {
                                        /* 忽略 */
                                    }
                                }
                                catch {
                                    /* 回退失败时继续使用原流 */
                                }
                            }
                        }
                    }
                    catch {
                        /* 回退失败时继续使用原流 */
                    }
                }
                return { stream, facing: actual || facing };
            };
            const startCamera = async () => {
                if (camRef.current)
                    return { ok: true, facing: cameraFacingRef.current, canceled: false, message: '' };
                const gen = cameraGenRef.current + 1;
                cameraGenRef.current = gen;
                const requestedFacing = cameraFacingRef.current;
                try {
                    const opened = await requestCameraStream(requestedFacing);
                    const { stream, facing } = opened;
                    if (gen !== cameraGenRef.current) {
                        try {
                            stream.getTracks().forEach((track) => track.stop());
                        }
                        catch {
                            /* 忽略 */
                        }
                        return { ok: false, facing: '', canceled: true, message: '' };
                    }
                    const videoEl = document.createElement('video');
                    videoEl.autoplay = true;
                    videoEl.muted = true;
                    videoEl.playsInline = true;
                    videoEl.srcObject = stream;
                    try {
                        await videoEl.play();
                    }
                    catch {
                        /* 忽略 */
                    }
                    const canvas = document.createElement('canvas');
                    const sendFrame = () => {
                        if (!camRef.current)
                            return;
                        if (screenRef.current)
                            return; // 屏幕共享优先：屏幕帧接管 omni 的画面输入
                        const ws = wsRef.current;
                        if (!ws || ws.readyState !== 1)
                            return;
                        const w = videoEl.videoWidth;
                        const h = videoEl.videoHeight;
                        if (!w || !h)
                            return;
                        const scale = Math.min(1280 / w, 1280 / h, 1);
                        canvas.width = Math.max(1, Math.round(w * scale));
                        canvas.height = Math.max(1, Math.round(h * scale));
                        const c2d = canvas.getContext('2d');
                        if (!c2d)
                            return;
                        c2d.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
                        const dataUrl = canvas.toDataURL('image/jpeg', qualityRef.current === 'hd' ? 0.9 : 0.6);
                        try {
                            ws.send(JSON.stringify({ type: 'video', data: dataUrl.replace(/^data:[^,]*,/, '') }));
                        }
                        catch {
                            /* 忽略 */
                        }
                    };
                    const timer = setInterval(sendFrame, 1000);
                    camRef.current = { stream, video: videoEl, canvas, timer };
                    if (facing !== requestedFacing) {
                        // 浏览器返回了不同朝向（例如单摄像头设备忽略 facingMode）：以实际朝向为准。
                        cameraFacingRef.current = facing;
                        setCameraFacing(facing);
                    }
                    setCameraOn(true);
                    setCameraPreviewVersion((version) => version + 1);
                    void refreshCameraDevices();
                    return { ok: true, facing, canceled: false, message: '' };
                }
                catch (error) {
                    if (gen !== cameraGenRef.current)
                        return { ok: false, facing: '', canceled: true, message: '' };
                    const message = describeAvError('camera', error);
                    setCameraOn(false);
                    setAvError(message);
                    return { ok: false, facing: '', canceled: false, message };
                }
            };
            const stopScreen = () => {
                const s = screenRef.current;
                screenRef.current = null;
                setScreenOn(false);
                if (!s)
                    return;
                if (s.timer)
                    clearInterval(s.timer);
                try {
                    s.stream.getTracks().forEach((t) => {
                        t.onended = null;
                        t.stop();
                    });
                }
                catch {
                    /* 忽略 */
                }
                try {
                    s.video.srcObject = null;
                }
                catch {
                    /* 忽略 */
                }
            };
            const startScreenShare = async () => {
                if (screenRef.current)
                    return;
                if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
                    setLocalError('当前环境不支持屏幕共享：请在 Chrome 中打开 Web GUI（需要安全上下文），并允许屏幕共享。');
                    return;
                }
                // 视频帧只会在 omni/视频模式会话里被接受；已连接的音频模式会话无法中途切换。
                if (videoControlsLocked) {
                    setLocalError(videoControlReason || '语音通话中不能开启屏幕共享。');
                    return;
                }
                setLocalError(null);
                try {
                    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
                    if (screenRef.current) {
                        try {
                            stream.getTracks().forEach((t) => t.stop());
                        }
                        catch {
                            /* 忽略 */
                        }
                        return;
                    }
                    const videoEl = document.createElement('video');
                    videoEl.autoplay = true;
                    videoEl.muted = true;
                    videoEl.playsInline = true;
                    videoEl.srcObject = stream;
                    try {
                        await videoEl.play();
                    }
                    catch {
                        /* 忽略 */
                    }
                    const canvas = document.createElement('canvas');
                    const sendFrame = () => {
                        if (!screenRef.current)
                            return;
                        const ws = wsRef.current;
                        if (!ws || ws.readyState !== 1)
                            return;
                        const w = videoEl.videoWidth;
                        const h = videoEl.videoHeight;
                        if (!w || !h)
                            return;
                        const scale = Math.min(1280 / w, 1280 / h, 1);
                        canvas.width = Math.max(1, Math.round(w * scale));
                        canvas.height = Math.max(1, Math.round(h * scale));
                        const c2d = canvas.getContext('2d');
                        if (!c2d)
                            return;
                        c2d.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
                        const dataUrl = canvas.toDataURL('image/jpeg', qualityRef.current === 'hd' ? 0.9 : 0.6);
                        try {
                            ws.send(JSON.stringify({ type: 'video', data: dataUrl.replace(/^data:[^,]*,/, '') }));
                        }
                        catch {
                            /* 忽略 */
                        }
                    };
                    const timer = setInterval(sendFrame, 1000);
                    const track = typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks()[0] : null;
                    if (track) {
                        track.onended = () => {
                            stopScreen();
                        };
                    }
                    screenRef.current = { stream, video: videoEl, canvas, timer };
                    setScreenOn(true);
                    // 屏幕优先于摄像头：摄像头预览保持运行，但 sendFrame 在 screenRef 存在时跳过摄像头帧；
                    // 关闭屏幕共享后无需重启摄像头即可恢复发送（保留当前“屏幕共享期间保留摄像头预览”的行为）。
                }
                catch (error) {
                    const name = (error && error.name) || '';
                    // 用户取消/拒绝选择屏幕：静默回到关闭，不报错。
                    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'AbortError')
                        return;
                    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
                        setLocalError('未找到可共享的屏幕或窗口。');
                        return;
                    }
                    if (name === 'SecurityError') {
                        setLocalError('屏幕共享被浏览器安全策略拒绝：请使用 Chrome 打开 Web GUI，并通过 https 或 localhost 访问。');
                        return;
                    }
                    setLocalError('屏幕共享失败：' + (error && error.message ? String(error.message) : name || '未知错误'));
                }
            };
            const toggleCamera = (on) => {
                if (on && videoControlsLocked) {
                    setLocalError(videoControlReason || '当前无法开启摄像头。');
                    return;
                }
                if (on) {
                    setVideo(true);
                    if (!camRef.current)
                        void startCamera();
                    return;
                }
                setVideo(false);
                stopCamera();
            };
            const switchCameraFacing = async () => {
                if (cameraSwitchingRef.current)
                    return;
                if (cameraDeviceCount === 1) {
                    setLocalError('当前设备只有一个摄像头，无法切换前/后摄。');
                    return;
                }
                const previous = cameraFacingRef.current;
                const next = previous === 'user' ? 'environment' : 'user';
                cameraSwitchingRef.current = true;
                setCameraSwitching(true);
                setLocalError(null);
                cameraFacingRef.current = next;
                setCameraFacing(next);
                // 摄像头关闭时只记录下一次打开要用的朝向；真正切换在 startCamera 里按新朝向打开。
                if (!videoRef.current) {
                    cameraSwitchingRef.current = false;
                    setCameraSwitching(false);
                    return;
                }
                // 先停掉旧帧（流 + 帧定时器 + 使待启动失效），再以新朝向重新打开。
                if (camRef.current)
                    stopCamera();
                else
                    cameraGenRef.current += 1;
                const result = await startCamera();
                if (!result.ok) {
                    if (result.canceled) {
                        cameraSwitchingRef.current = false;
                        setCameraSwitching(false);
                        return;
                    }
                    // 以新朝向打开失败：恢复原朝向并重新打开原摄像头。
                    cameraFacingRef.current = previous;
                    setCameraFacing(previous);
                    setAvError(null);
                    if (videoRef.current)
                        await startCamera();
                    setLocalError('切换摄像头失败' +
                        (result.message ? '：' + result.message : '。') +
                        ' 已恢复为' +
                        cameraFacingText(previous) +
                        '。');
                }
                else if (result.facing && result.facing !== next) {
                    // 浏览器没有可用的目标朝向：startCamera 已按实际朝向回填状态，流继续可用。
                    setLocalError('切换摄像头失败：浏览器没有返回' +
                        cameraFacingText(next) +
                        '画面，已保持' +
                        cameraFacingText(result.facing) +
                        '。');
                }
                cameraSwitchingRef.current = false;
                setCameraSwitching(false);
            };
            const toggleScreen = (on) => {
                if (on && videoControlsLocked) {
                    setLocalError(videoControlReason || '当前无法开启屏幕共享。');
                    return;
                }
                if (on)
                    void startScreenShare();
                else
                    stopScreen();
            };
            const startMic = async () => {
                if (micRef.current)
                    return;
                if (soundMutedRef.current)
                    return;
                if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
                    setAvError('当前环境不支持麦克风采集，请在浏览器中打开 Web GUI 并允许麦克风权限。');
                    return;
                }
                const gen = micGenRef.current + 1;
                micGenRef.current = gen;
                try {
                    const stream = await navigator.mediaDevices.getUserMedia({
                        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
                    });
                    // 授权期间已经静音/断开：立刻释放轨道，不能残留采集。
                    if (gen !== micGenRef.current || soundMutedRef.current) {
                        try {
                            stream.getTracks().forEach((track) => track.stop());
                        }
                        catch {
                            /* 忽略 */
                        }
                        return;
                    }
                    const AC = window.AudioContext || window.webkitAudioContext;
                    let ctx;
                    try {
                        ctx = new AC({ sampleRate: 16000 });
                    }
                    catch {
                        ctx = new AC();
                    }
                    if (ctx.state === 'suspended') {
                        try {
                            await ctx.resume();
                        }
                        catch {
                            /* 忽略 */
                        }
                    }
                    if (gen !== micGenRef.current || soundMutedRef.current) {
                        try {
                            ctx.close();
                        }
                        catch {
                            /* 忽略 */
                        }
                        try {
                            stream.getTracks().forEach((track) => track.stop());
                        }
                        catch {
                            /* 忽略 */
                        }
                        return;
                    }
                    const source = ctx.createMediaStreamSource(stream);
                    // 麦克风分析节点串在采集链路中（Analyser 直通），不改变送往 WS 的 PCM 数据与 AEC/NS 设置。
                    const analyser = ctx.createAnalyser();
                    analyser.fftSize = 512;
                    analyser.smoothingTimeConstant = 0.6;
                    const proc = ctx.createScriptProcessor(4096, 1, 1);
                    const mute = ctx.createGain();
                    mute.gain.value = 0;
                    const ratio = ctx.sampleRate / 16000;
                    let pending = [];
                    proc.onaudioprocess = (e) => {
                        const input = e.inputBuffer.getChannelData(0);
                        let samples = input;
                        if (Math.abs(ratio - 1) > 0.001) {
                            const outLen = Math.max(1, Math.floor(input.length / ratio));
                            const out = new Float32Array(outLen);
                            for (let i = 0; i < outLen; i++) {
                                const pos = i * ratio;
                                const i0 = Math.floor(pos);
                                const frac = pos - i0;
                                const a = input[i0] || 0;
                                const b = input[Math.min(i0 + 1, input.length - 1)] || 0;
                                out[i] = a * (1 - frac) + b * frac;
                            }
                            samples = out;
                        }
                        const pcm = new Int16Array(samples.length);
                        for (let i = 0; i < samples.length; i++) {
                            const s = Math.max(-1, Math.min(1, samples[i]));
                            pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
                        }
                        for (let i = 0; i < pcm.length; i++)
                            pending.push(pcm[i]);
                        const ws = wsRef.current;
                        while (pending.length >= 2048) {
                            const chunk = new Int16Array(pending.slice(0, 2048));
                            pending = pending.slice(2048);
                            if (ws && ws.readyState === 1) {
                                try {
                                    ws.send(chunk.buffer);
                                }
                                catch {
                                    /* 忽略 */
                                }
                            }
                        }
                    };
                    source.connect(analyser);
                    analyser.connect(proc);
                    proc.connect(mute);
                    mute.connect(ctx.destination);
                    micRef.current = { ctx, source, proc, mute, stream, analyser };
                    audioMeterRef.current.mic = analyser;
                }
                catch (error) {
                    setAvError(describeAvError('mic', error));
                }
            };
            const retryAv = () => {
                setAvError(null);
                if (status.connected)
                    void startMic();
                if (video)
                    void startCamera();
                if (!status.connected && !video) {
                    setLocalError('请先开始通话，再重试麦克风授权');
                }
            };
            const openAudioSocket = async (gen) => {
                if (wsRef.current || wsPendingRef.current)
                    return wsRef.current;
                wsPendingRef.current = true;
                try {
                    let base = '';
                    try {
                        const boot = window.dshDesktopBoot;
                        if (boot !== undefined && boot !== null && typeof boot.ready === 'function') {
                            const info = await boot.ready();
                            if (info !== null && info !== undefined && typeof info.streamBaseUrl === 'string')
                                base = info.streamBaseUrl;
                        }
                    }
                    catch {
                        /* 回退同源 */
                    }
                    if (gen !== undefined && gen !== audioGenRef.current)
                        return null;
                    if (base === '')
                        base = location.origin;
                    const wsUrl = base.replace(/^http/, 'ws').replace(/\/$/, '') + '/api/omni-fish/v4/audio';
                    const ws = new WebSocket(wsUrl);
                    ws.binaryType = 'arraybuffer';
                    // 通道打开前如果已经静音，补发控制消息，确保后台清空/忽略麦克风音频。
                    ws.onopen = () => {
                        if (soundMutedRef.current)
                            sendAudioMute(true);
                    };
                    ws.onmessage = (ev) => {
                        if (ev.data instanceof ArrayBuffer)
                            playPcm16(new Uint8Array(ev.data));
                    };
                    ws.onerror = () => {
                        setAvError('音频通道连接失败');
                    };
                    wsRef.current = ws;
                    return ws;
                }
                catch {
                    setAvError('音频通道连接失败');
                    return null;
                }
                finally {
                    wsPendingRef.current = false;
                }
            };
            const openInBrowser = () => {
                setLocalError(null);
                fetch('/api/omni-fish/v4/open-browser', { method: 'POST' })
                    .then((r) => r.json().catch(() => ({ ok: false })))
                    .then((res) => {
                    if (res && res.ok === false)
                        setLocalError(res.error || '打开浏览器失败');
                })
                    .catch((err) => {
                    setLocalError(String((err && err.message) || err || '打开浏览器失败'));
                });
            };
            // 连接后自动开麦克风；断开后收掉麦克风、播放、音频通道与屏幕共享（摄像头由 video 开关单独控制）。
            useEffect(() => {
                if (!status.connected) {
                    audioGenRef.current += 1;
                    resetSoundMuted();
                    stopMic();
                    stopPlayback();
                    stopScreen();
                    const ws = wsRef.current;
                    wsRef.current = null;
                    if (ws) {
                        try {
                            ws.close();
                        }
                        catch {
                            /* 忽略 */
                        }
                    }
                    setAvError(null);
                    return undefined;
                }
                setAvError(null);
                const gen = ++audioGenRef.current;
                void openAudioSocket(gen);
                void startMic();
                return undefined;
            }, [status.connected]);
            // orb 音频响应：读取麦克风/播放的实时音量与频谱，直接写 CSS 变量驱动轻微缩放。
            // 全程不 setState，避免每帧触发 React 重渲染；无音频时平滑回落到 scale(1)。
            useEffect(() => {
                if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function')
                    return undefined;
                let raf = 0;
                let last = 0;
                let timeData = new Float32Array(512);
                let byteTimeData = new Uint8Array(512);
                let freqData = new Uint8Array(256);
                const measureTarget = (analyser) => {
                    const sampleCount = analyser.fftSize;
                    const binCount = analyser.frequencyBinCount;
                    if (timeData.length !== sampleCount)
                        timeData = new Float32Array(sampleCount);
                    if (byteTimeData.length !== sampleCount)
                        byteTimeData = new Uint8Array(sampleCount);
                    if (freqData.length !== binCount)
                        freqData = new Uint8Array(binCount);
                    let sum = 0;
                    if (typeof analyser.getFloatTimeDomainData === 'function') {
                        analyser.getFloatTimeDomainData(timeData);
                        for (let i = 0; i < sampleCount; i++) {
                            const v = timeData[i];
                            sum += v * v;
                        }
                    }
                    else {
                        analyser.getByteTimeDomainData(byteTimeData);
                        for (let i = 0; i < sampleCount; i++) {
                            const v = (byteTimeData[i] - 128) / 128;
                            sum += v * v;
                        }
                    }
                    const rms = Math.sqrt(sum / Math.max(1, sampleCount));
                    analyser.getByteFrequencyData(freqData);
                    let total = 0;
                    let weighted = 0;
                    let high = 0;
                    const half = Math.floor(binCount * 0.5);
                    for (let i = 0; i < binCount; i++) {
                        const v = freqData[i];
                        total += v;
                        weighted += v * i;
                        if (i >= half)
                            high += v;
                    }
                    const centroid = total > 1 ? weighted / total / Math.max(1, binCount - 1) : 0;
                    const highRatio = total > 1 ? high / total : 0;
                    // 音量（RMS，带噪声门）与频谱亮度共同决定目标值；频率成分 = 质心 + 高频占比。
                    const volume = Math.min(1, Math.max(0, (rms - 0.004) * 6));
                    const tone = Math.min(1, centroid * 0.5 + highRatio * 0.5);
                    return Math.min(1, volume * (0.65 + 0.35 * tone));
                };
                const tick = (ts) => {
                    raf = window.requestAnimationFrame(tick);
                    if (last !== 0 && ts - last < 30)
                        return;
                    const dt = last === 0 ? 0.03 : Math.min(0.12, Math.max(0.001, (ts - last) / 1000));
                    last = ts;
                    const meters = audioMeterRef.current;
                    // 同时读取麦克风与助手播放，取更响的一路；播放器空闲时仍能响应麦克风。
                    let target = 0;
                    if (meters.play)
                        target = measureTarget(meters.play);
                    if (meters.mic)
                        target = Math.max(target, measureTarget(meters.mic));
                    const smoothing = target > meters.level ? 12 : 4.5;
                    meters.level += (target - meters.level) * (1 - Math.exp(-smoothing * dt));
                    if (meters.level < 0.001)
                        meters.level = 0;
                    const orb = orbRef.current;
                    if (orb) {
                        const scale = 1 + meters.level * 0.06;
                        orb.style.setProperty('--ofish-audio-scale', scale.toFixed(3));
                    }
                };
                raf = window.requestAnimationFrame(tick);
                return () => {
                    window.cancelAnimationFrame(raf);
                    const orb = orbRef.current;
                    if (orb)
                        orb.style.removeProperty('--ofish-audio-scale');
                };
            }, []);
            // 摄像头预览只跟开关走：开关打开就启动摄像头（即使尚未开始通话），关闭就停止。
            // 屏幕共享不占用/替换摄像头预览：摄像头开则照常显示摄像头，屏幕帧只是优先于摄像头帧发送。
            useEffect(() => {
                if (video)
                    void startCamera();
                else
                    stopCamera();
            }, [video]);
            // 统计摄像头数量：挂载时枚举一次，权限授予后（startCamera 成功）与设备热插拔时刷新。
            useEffect(() => {
                void refreshCameraDevices();
                const md = typeof navigator !== 'undefined' && navigator.mediaDevices ? navigator.mediaDevices : null;
                if (!md || typeof md.addEventListener !== 'function')
                    return undefined;
                const handleDeviceChange = () => {
                    void refreshCameraDevices();
                };
                md.addEventListener('devicechange', handleDeviceChange);
                return () => md.removeEventListener('devicechange', handleDeviceChange);
            }, []);
            // 左下角摄像头预览：stream 与截帧共用同一个 MediaStream；切换摄像头后按新流重新挂载。
            useEffect(() => {
                const v = camPreviewRef.current;
                const c = camRef.current;
                if (!v || !c)
                    return undefined;
                try {
                    v.srcObject = c.stream;
                    const p = v.play();
                    if (p && typeof p.catch === 'function')
                        p.catch(() => { });
                }
                catch {
                    /* 忽略 */
                }
                return () => {
                    try {
                        v.srcObject = null;
                    }
                    catch {
                        /* 忽略 */
                    }
                };
            }, [cameraOn, cameraPreviewVersion, isSidebar]);
            // 卸载清理
            useEffect(() => () => {
                resetSoundMuted();
                stopMic();
                stopCamera();
                stopScreen();
                stopPlayback();
                const ws = wsRef.current;
                wsRef.current = null;
                if (ws) {
                    try {
                        ws.close();
                    }
                    catch {
                        /* 忽略 */
                    }
                }
            }, []);
            const saveCua = (enabled) => {
                if (savingCua)
                    return;
                if (enabled && !cuaAvailable) {
                    setCuaMsg({ ok: false, text: '未检测到 agent-desktop，请先全局安装后刷新设置页' });
                    return;
                }
                setSavingCua(true);
                setCuaMsg(null);
                fetch('/api/omni-fish/v4/cua', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled }),
                })
                    .then((r) => r.json().catch(() => ({ ok: false })))
                    .then((res) => {
                    if (res && res.ok !== false) {
                        setCua(res.cua === true);
                        setCuaAvailable(res.cuaAvailable !== false);
                        setCuaMsg({ ok: true, text: '已保存（下次开始通话生效）' });
                        setConfig((c) => Object.assign({}, c, { cua: res.cua === true, cuaAvailable: res.cuaAvailable !== false }));
                    }
                    else {
                        setCuaMsg({ ok: false, text: '保存失败：' + ((res && res.error) || '未知错误') });
                    }
                })
                    .catch((err) => setCuaMsg({ ok: false, text: '保存失败：' + String((err && err.message) || err) }))
                    .finally(() => setSavingCua(false));
            };
            const saveVoice = () => {
                if (savingVoice)
                    return;
                setSavingVoice(true);
                setVoiceMsg(null);
                fetch('/api/omni-fish/v4/voice', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ refAudioLang: voiceLang, voiceRef }),
                })
                    .then((r) => r.json().catch(() => ({ ok: false })))
                    .then((res) => {
                    if (res && res.ok !== false) {
                        setVoiceMsg({ ok: true, text: '已保存（下次开始通话生效）' });
                        setLang(voiceLang);
                        setConfig((c) => Object.assign({}, c, { refAudioLang: voiceLang, voiceRef }));
                    }
                    else {
                        setVoiceMsg({ ok: false, text: '保存失败：' + ((res && res.error) || '未知错误') });
                    }
                })
                    .catch((err) => setVoiceMsg({ ok: false, text: '保存失败：' + String((err && err.message) || err) }))
                    .finally(() => setSavingVoice(false));
            };
            const saveSystemPrompt = (value) => {
                if (savingSys)
                    return;
                const text = typeof value === 'string' ? value : sysPrompt;
                setSavingSys(true);
                setSysMsg(null);
                fetch('/api/omni-fish/v4/system-prompt', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ value: text }),
                })
                    .then((r) => r.json().catch(() => ({ ok: false })))
                    .then((res) => {
                    if (res && res.ok !== false) {
                        const next = typeof value === 'string' && value === '' ? config.defaultSystemPrompt || '' : text;
                        if (typeof value === 'string' && value === '')
                            setSysPrompt(next);
                        setSysMsg({
                            ok: true,
                            text: typeof value === 'string' && value === ''
                                ? '已恢复默认提示词（下次通话生效）'
                                : '已保存（下次通话生效）',
                        });
                        setConfig((c) => Object.assign({}, c, { systemPrompt: typeof value === 'string' && value === '' ? '' : text }));
                    }
                    else {
                        setSysMsg({ ok: false, text: '保存失败：' + ((res && res.error) || '未知错误') });
                    }
                })
                    .catch((err) => setSysMsg({ ok: false, text: '保存失败：' + String((err && err.message) || err) }))
                    .finally(() => setSavingSys(false));
            };
            const saveKey = () => {
                if (savingKey || !keyValue)
                    return;
                setSavingKey(true);
                setKeyMsg(null);
                fetch('/api/omni-fish/v4/key', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ value: keyValue }),
                })
                    .then((r) => r.json().catch(() => ({ ok: false })))
                    .then((res) => {
                    if (res && res.ok !== false) {
                        setKeyValue('');
                        setKeyMsg({ ok: true, text: '已保存' });
                        setConfig((c) => Object.assign({}, c, { hasKey: true }));
                    }
                    else {
                        setKeyMsg({ ok: false, text: res && res.error ? '保存失败：' + res.error : '保存失败' });
                    }
                })
                    .catch(() => setKeyMsg({ ok: false, text: '保存失败' }))
                    .finally(() => setSavingKey(false));
            };
            const tasks = Array.isArray(status.tasks) ? status.tasks : [];
            const orderedTasks = tasks.slice().reverse();
            const runningTasks = orderedTasks.filter((t) => t && t.status === 'running');
            const finishedTasks = orderedTasks.filter((t) => t && t.status !== 'running');
            const shownFinished = tasksExpanded ? finishedTasks : finishedTasks.slice(0, 3);
            const hasMoreFinished = finishedTasks.length > 3;
            const renderTask = (t, index) => {
                const running = t && t.status === 'running';
                const canceled = t && t.status === 'canceled';
                const elapsed = Math.max(0, Math.round(((t.finishedAt || Date.now()) - (t.startedAt || Date.now())) / 1000));
                const stateLabel = running ? '进行中' : canceled ? '已取消' : t.status === 'error' ? '失败' : '已完成';
                const specialistLabel = t.specialist === 'web' ? '网络搜索' : t.specialist === 'cua' ? '电脑操作' : '';
                const kindLabel = t.kind === 'standalone' ? (specialistLabel ? '独立 · ' + specialistLabel : '独立') : '主任务';
                const title = String(t.task || '未命名任务');
                return h('div', {
                    key: t.id || index,
                    className: 'ofish-task' +
                        (running ? ' is-running' : canceled ? ' is-canceled' : t.status === 'error' ? ' is-error' : ' is-done'),
                    title,
                }, h('span', { className: 'ofish-task-dot' }), h('div', { className: 'ofish-task-body' }, h('div', { className: 'ofish-task-title' }, title), h('div', { className: 'ofish-task-meta' }, h('span', { className: 'ofish-task-kind' }, kindLabel), h('span', { className: 'ofish-task-state' }, stateLabel), h('span', { className: 'ofish-task-time' }, formatTaskDuration(elapsed)), t.amendments > 0 ? h('span', { className: 'ofish-task-amend' }, '追加 ' + t.amendments) : null), running && t.progress ? h('div', { className: 'ofish-task-progress' }, String(t.progress)) : null, t.status === 'error' && t.error
                    ? h('div', { className: 'ofish-task-progress is-error' }, String(t.error))
                    : null));
            };
            const contextInfo = status.context !== null && status.context !== undefined && typeof status.context === 'object'
                ? status.context
                : null;
            const contextPercentRaw = contextInfo && Number.isFinite(Number(contextInfo.percent)) ? Number(contextInfo.percent) : 0;
            const contextPercent = Math.max(0, Math.min(100, contextPercentRaw));
            const contextPercentLabel = (Math.floor(contextPercent * 10) / 10).toFixed(1);
            const contextUsed = contextInfo && Number.isFinite(Number(contextInfo.usedTokens)) ? Number(contextInfo.usedTokens) : 0;
            const contextCapacity = contextInfo && Number.isFinite(Number(contextInfo.capacityTokens)) ? Number(contextInfo.capacityTokens) : 0;
            const formatContextTokens = (value) => value >= 1000 ? Math.round(value / 100) / 10 + 'k' : String(Math.max(0, Math.round(value)));
            const contextSourceLabel = contextInfo && contextInfo.source === 'server' ? '模型 metrics' : '本地估算';
            const contextBusy = contextInfo && (contextInfo.compacting === true || contextInfo.rotating === true);
            const contextMeter = h('div', {
                className: 'ofish-context ofish-context--main' +
                    (contextPercent >= 92 ? ' is-critical' : contextPercent >= 80 ? ' is-high' : ''),
                title: contextInfo
                    ? `上下文 ${contextPercentLabel}% · ${formatContextTokens(contextUsed)} / ${formatContextTokens(contextCapacity)} token（${contextSourceLabel}）`
                    : '等待模型上报上下文用量',
            }, h('div', { className: 'ofish-context-head' }, h('span', { className: 'ofish-context-title' }, '上下文用量'), h('span', { className: 'ofish-context-percent' }, contextInfo ? contextPercentLabel + '%' : '—')), h('div', { className: 'ofish-context-bar' }, h('div', { className: 'ofish-context-fill', style: { width: contextPercent + '%' } }), h('span', { className: 'ofish-context-tick', title: '80% 自动整理' })), h('div', { className: 'ofish-context-meta' }, contextInfo
                ? formatContextTokens(contextUsed) +
                    ' / ' +
                    formatContextTokens(contextCapacity) +
                    ' token · ' +
                    contextSourceLabel +
                    (contextBusy ? ' · 正在整理上下文…' : '')
                : '等待模型上报上下文用量'));
            const taskList = tasks.length > 0
                ? h('div', { className: 'ofish-tasks' }, h('div', { className: 'ofish-tasks-head' }, h('div', { className: 'ofish-tasks-heading' }, h('span', { className: 'ofish-tasks-title' }, '后台任务'), h('span', { className: 'ofish-tasks-count' }, (runningTasks.length > 0 ? runningTasks.length + ' 进行中 · ' : '') + '共 ' + tasks.length)), hasMoreFinished
                    ? h('button', {
                        type: 'button',
                        className: 'ofish-tasks-toggle',
                        'aria-expanded': tasksExpanded,
                        onClick: () => setTasksExpanded((v) => !v),
                    }, tasksExpanded ? '收起' : '展开全部')
                    : null), h('div', { className: 'ofish-tasks-list' }, runningTasks.map(renderTask), shownFinished.map(renderTask)))
                : null;
            const transcript = Array.isArray(status.transcript) ? status.transcript : [];
            const connected = !!status.connected;
            const lastError = localError || avError || modeError || status.lastError || null;
            const langLabel = lang === 'en' ? 'English' : '中文';
            const statusLabel = !statusLoaded
                ? '正在检查…'
                : STATUS_LABELS[status.status] || (connected ? '已连接' : '未连接');
            const activeStatus = statusLoaded &&
                (connected ||
                    status.status === 'connecting' ||
                    status.status === 'queue' ||
                    status.status === 'listening' ||
                    status.status === 'running-agent');
            // transcript 更新时自动滚到底部（浮动模式在消息卡片打开时；侧边栏模式在「消息」页激活时）
            useEffect(() => {
                const visible = isSidebar ? sidebarTab === 'messages' : messagesOpen;
                const el = visible ? msgListRef.current : null;
                if (el)
                    el.scrollTop = el.scrollHeight;
            }, [transcript.length, messagesOpen, isSidebar, sidebarTab]);
            const renderRow = (m, i) => {
                const role = m && m.role;
                const label = ROLE_LABELS[role] || role || '消息';
                const color = ROLE_COLORS[role] || C.labelSecondary;
                const roleKey = role === 'assistant' ||
                    role === 'task' ||
                    role === 'agent' ||
                    role === 'error' ||
                    role === 'user' ||
                    role === 'tool'
                    ? role
                    : 'other';
                return h('div', {
                    key: i,
                    className: 'ofish-msg ofish-msg--' + roleKey,
                }, h('div', { className: 'ofish-msg-role', style: { color } }, h('span', { className: 'ofish-msg-dot', style: { background: color } }), label), h('div', { className: 'ofish-msg-text' }, m && m.text != null ? String(m.text) : ''));
            };
            const rows = transcript.map((m, i) => renderRow(m, i));
            // 对话 tab 只显示 omni 自己的最新一条回复：仅取最近一条 role 为 assistant 且有文本的消息，
            // 不显示 DSH agent 结果，也不回退到 agent/task/error 等其他 role。
            const latestReply = (() => {
                for (let i = transcript.length - 1; i >= 0; i--) {
                    const m = transcript[i];
                    if (!m || m.role !== 'assistant')
                        continue;
                    if (typeof m.text !== 'string' || m.text.trim() === '')
                        continue;
                    return m;
                }
                return null;
            })();
            // 用户侧文本：优先最近一条 role=user，没有则回退最近一条 role=task（omni 委派任务）。
            // 目前宿主尚未提供原始 ASR，这里只展示已进入 transcript 的文本，不编造语音识别结果。
            const latestUserUtterance = (() => {
                let fallbackTask = null;
                for (let i = transcript.length - 1; i >= 0; i--) {
                    const m = transcript[i];
                    if (!m || typeof m.text !== 'string')
                        continue;
                    const text = m.text.trim();
                    if (text === '')
                        continue;
                    if (m.role === 'user')
                        return m;
                    if (m.role === 'task' && fallbackTask === null)
                        fallbackTask = m;
                }
                return fallbackTask;
            })();
            const latestUserText = latestUserUtterance ? String(latestUserUtterance.text).trim() : '';
            const latestUserLabel = latestUserUtterance && latestUserUtterance.role === 'task' ? '委派任务' : '你';
            const latestUserRole = latestUserUtterance ? String(latestUserUtterance.role ?? '') : '';
            const latestUserKey = latestUserUtterance
                ? `${String(latestUserUtterance.ts ?? '')}:${String(latestUserUtterance.role ?? '')}:${latestUserText}`
                : '';
            // 一行用户/委派字幕：新用户文本出现时更新；之后 4 秒没有新的对话动态（含回应）就消失。
            const latestTranscriptTs = transcript.reduce((max, m) => {
                const ts = Number(m && m.ts);
                return Number.isFinite(ts) ? Math.max(max, ts) : max;
            }, 0);
            useEffect(() => {
                if (!latestUserKey || latestUserText === '') {
                    userLineShownRef.current = '';
                    setUserLine(null);
                    return;
                }
                if (userLineShownRef.current === latestUserKey)
                    return;
                userLineShownRef.current = latestUserKey;
                setUserLine({ role: latestUserRole, label: latestUserLabel, text: latestUserText });
            }, [latestUserKey, latestUserLabel, latestUserText, latestUserRole]);
            useEffect(() => {
                if (!userLine)
                    return undefined;
                const timer = setTimeout(() => setUserLine(null), USER_LINE_MS);
                return () => clearTimeout(timer);
            }, [userLine, latestTranscriptTs]);
            const sessionTitle = sessionInfo.id ? sessionInfo.title || sessionInfo.id : '';
            const sessionSubtitle = sessionInfo.phase !== 'ready' ? '正在加载会话…' : sessionInfo.id ? '会话 · ' + sessionTitle : '没有活动会话';
            const sessionHint = activePanelId !== null
                ? '当前显示全局面板；通话仍绑定最近的会话'
                : '当前会话绑定：' + (sessionTitle || '未选择');
            const toggleMessagesCard = () => {
                const next = !messagesOpen;
                setMessagesOpen(next);
                if (next && narrowLayout) {
                    setSettingsOpen(false);
                    setLogsOpen(false);
                }
            };
            const toggleLogsCard = () => {
                const next = !logsOpen;
                setLogsOpen(next);
                if (next && narrowLayout) {
                    setMessagesOpen(false);
                    setSettingsOpen(false);
                }
            };
            const toggleSettingsCard = () => {
                const next = !settingsOpen;
                setSettingsOpen(next);
                if (next && narrowLayout) {
                    setMessagesOpen(false);
                    setLogsOpen(false);
                }
            };
            // 侧边栏页面 tab 键盘导航：左右移动并激活，Home/End 跳到首尾。
            const onSidebarTabKeyDown = (event, index) => {
                const nextIndex = nextSidebarTabIndex(index, event.key, SIDEBAR_TABS.length);
                if (nextIndex < 0)
                    return;
                const nextTab = SIDEBAR_TABS[nextIndex];
                if (!nextTab)
                    return;
                event.preventDefault();
                setSidebarTab(nextTab.id);
                const element = sidebarTabRefs.current[nextIndex];
                if (element && typeof element.focus === 'function')
                    element.focus();
            };
            const switchToSidebarMode = () => {
                const error = omniFishModeController
                    ? omniFishModeController.enterSidebarMode()
                    : '当前 DSH 没有可用的右侧边栏服务，无法切换到侧边栏模式。';
                setModeError(error || null);
            };
            const switchToFloatingMode = () => {
                if (!omniFishModeController) {
                    setModeError('当前 DSH 没有可用的右侧边栏服务，无法切换模式。');
                    return;
                }
                setModeError(null);
                omniFishModeController.enterFloatingMode();
            };
            const onHeaderPointerDown = (event) => {
                if (event.button !== undefined && event.button !== 0)
                    return;
                const target = event.target;
                if (target && typeof target.closest === 'function' && target.closest('button, input, textarea, select, a'))
                    return;
                const root = rootRef.current;
                const win = windowRef.current;
                if (!root || !win)
                    return;
                const rootRect = root.getBoundingClientRect();
                const winRect = win.getBoundingClientRect();
                dragRef.current = {
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    startY: event.clientY,
                    startRight: rootRect.right - winRect.right,
                    startBottom: rootRect.bottom - winRect.bottom,
                };
                try {
                    event.currentTarget.setPointerCapture(event.pointerId);
                }
                catch {
                    /* 忽略 */
                }
                event.preventDefault();
            };
            const onHeaderPointerMove = (event) => {
                const drag = dragRef.current;
                if (!drag || drag.pointerId !== event.pointerId)
                    return;
                const root = rootRef.current;
                const win = windowRef.current;
                if (!root || !win)
                    return;
                const rootRect = root.getBoundingClientRect();
                const winRect = win.getBoundingClientRect();
                const margin = 8;
                const maxRight = Math.max(margin, rootRect.width - winRect.width - margin);
                const maxBottom = Math.max(margin, rootRect.height - winRect.height - margin);
                const right = Math.min(Math.max(margin, drag.startRight - (event.clientX - drag.startX)), maxRight);
                const bottom = Math.min(Math.max(margin, drag.startBottom - (event.clientY - drag.startY)), maxBottom);
                setPosition({ right, bottom });
            };
            const endHeaderDrag = (event) => {
                const drag = dragRef.current;
                if (!drag)
                    return;
                if (event && drag.pointerId !== event.pointerId)
                    return;
                dragRef.current = null;
                try {
                    if (event && event.currentTarget && typeof event.currentTarget.releasePointerCapture === 'function') {
                        event.currentTarget.releasePointerCapture(event.pointerId);
                    }
                }
                catch {
                    /* 忽略 */
                }
            };
            // 收起态的小球直接拖动（带 5px 阈值，拖动后不触发点击开始/结束通话）。
            const onOrbPointerDown = (event) => {
                if (!compact)
                    return;
                if (event.button !== undefined && event.button !== 0)
                    return;
                const target = event.target;
                if (target && typeof target.closest === 'function' && target.closest('button'))
                    return;
                const root = rootRef.current;
                const win = windowRef.current;
                if (!root || !win)
                    return;
                const rootRect = root.getBoundingClientRect();
                const winRect = win.getBoundingClientRect();
                orbDragRef.current = {
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    startY: event.clientY,
                    startRight: rootRect.right - winRect.right,
                    startBottom: rootRect.bottom - winRect.bottom,
                    moved: false,
                };
                try {
                    event.currentTarget.setPointerCapture(event.pointerId);
                }
                catch {
                    /* 忽略 */
                }
            };
            const onOrbPointerMove = (event) => {
                const drag = orbDragRef.current;
                if (!drag || drag.pointerId !== event.pointerId)
                    return;
                const dx = event.clientX - drag.startX;
                const dy = event.clientY - drag.startY;
                if (!drag.moved && Math.hypot(dx, dy) < 5)
                    return;
                drag.moved = true;
                const root = rootRef.current;
                const win = windowRef.current;
                if (!root || !win)
                    return;
                const rootRect = root.getBoundingClientRect();
                const winRect = win.getBoundingClientRect();
                const margin = 8;
                const maxRight = Math.max(margin, rootRect.width - winRect.width - margin);
                const maxBottom = Math.max(margin, rootRect.height - winRect.height - margin);
                const right = Math.min(Math.max(margin, drag.startRight - dx), maxRight);
                const bottom = Math.min(Math.max(margin, drag.startBottom - dy), maxBottom);
                if (typeof event.preventDefault === 'function')
                    event.preventDefault();
                setPosition({ right, bottom });
            };
            const endOrbDrag = (event) => {
                const drag = orbDragRef.current;
                if (!drag)
                    return;
                if (event && drag.pointerId !== event.pointerId)
                    return;
                orbDragRef.current = null;
                if (drag.moved)
                    lastOrbDragEndRef.current = Date.now();
                try {
                    if (event && event.currentTarget && typeof event.currentTarget.releasePointerCapture === 'function') {
                        event.currentTarget.releasePointerCapture(event.pointerId);
                    }
                }
                catch {
                    /* 忽略 */
                }
            };
            const cardButton = (id, label, open, icon, controls, onToggle) => h('button', {
                id,
                type: 'button',
                className: 'ofish-float-iconbtn' + (open ? ' is-active' : ''),
                title: (open ? '关闭' : '打开') + label,
                'aria-label': (open ? '关闭' : '打开') + label,
                'aria-pressed': open,
                'aria-controls': controls,
                'aria-expanded': open,
                onClick: onToggle,
            }, icon);
            const modeSwitchButton = (toSidebar) => h('button', {
                type: 'button',
                className: 'ofish-float-iconbtn',
                title: toSidebar ? SIDEBAR_MODE_LABEL : FLOATING_MODE_LABEL,
                'aria-label': toSidebar ? SIDEBAR_MODE_LABEL : FLOATING_MODE_LABEL,
                onClick: toSidebar ? switchToSidebarMode : switchToFloatingMode,
            }, toSidebar ? iconSidebar(15) : iconFloat(15));
            const runningTaskBadge = runningTasks.length > 0
                ? h('span', {
                    className: 'ofish-task-count-badge',
                    role: 'status',
                    title: runningTasks.length + ' 个后台任务正在运行',
                    'aria-label': runningTasks.length + ' 个后台任务正在运行',
                }, runningTasks.length)
                : null;
            const renderHeader = (sidebarHeader) => {
                const headerProps = sidebarHeader
                    ? { className: 'ofish-header ofish-sidebar-header' }
                    : {
                        className: 'ofish-header',
                        title: '拖动浮窗',
                        onPointerDown: onHeaderPointerDown,
                        onPointerMove: onHeaderPointerMove,
                        onPointerUp: endHeaderDrag,
                        onPointerCancel: endHeaderDrag,
                        onLostPointerCapture: endHeaderDrag,
                    };
                return h('header', headerProps, h('div', { className: 'ofish-header-top' }, h('div', { className: 'ofish-title-wrap' }, h('div', { className: 'ofish-title' }, 'MiniCPM-o 5.5'), h('div', { className: 'ofish-subtitle', title: sessionHint }, sessionSubtitle)), h('div', { className: 'ofish-header-actions' }, 
                // 侧边栏模式用页面 tab 承载消息/详情日志/设置，不再保留会打开卡片堆叠的按钮。
                sidebarHeader ? null : runningTaskBadge, sidebarHeader
                    ? null
                    : cardButton('ofish-open-messages', '消息详情', messagesOpen, iconChat(15), 'ofish-card-messages', toggleMessagesCard), sidebarHeader
                    ? null
                    : cardButton('ofish-open-logs', '详情日志', logsOpen, iconLogs(15), 'ofish-card-logs', toggleLogsCard), sidebarHeader
                    ? null
                    : cardButton('ofish-open-settings', '设置', settingsOpen, iconSettings(15), 'ofish-card-settings', toggleSettingsCard), modeSwitchButton(!sidebarHeader), sidebarHeader
                    ? null
                    : h('button', {
                        type: 'button',
                        className: 'ofish-float-iconbtn',
                        title: '折叠为 orb',
                        'aria-label': '折叠为 orb',
                        onClick: () => setCollapsedKeepingOrb(true),
                    }, iconChevron(14)))));
            };
            const topBar = renderHeader(false);
            const sidebarHeader = renderHeader(true);
            const orbState = !connected
                ? 'idle'
                : speaking
                    ? 'speaking'
                    : status.status === 'running-agent'
                        ? 'thinking'
                        : status.status === 'queue'
                            ? 'queue'
                            : status.status === 'connecting'
                                ? 'connecting'
                                : 'listening';
            const orbLocked = starting || (!connected && !startReady);
            const orbClickable = !orbLocked;
            const orbLabel = connected
                ? '查看消息详情'
                : startReady
                    ? videoMode
                        ? '开始视频通话'
                        : '开始语音通话'
                    : startBlockedReason || '正在检查通话状态…';
            const orbTitle = connected
                ? '点击进入消息详情'
                : startReady
                    ? '点击开始通话'
                    : startBlockedReason || '正在检查通话状态…';
            const orbWrap = h('div', {
                className: 'ofish-orb-wrap' +
                    (connected ? ' is-live' : '') +
                    (orbClickable ? ' is-clickable' : '') +
                    (compact ? ' is-launcher ofish-orb-launcher' : ''),
                'data-state': orbState,
                role: 'button',
                tabIndex: 0,
                'aria-label': orbLabel,
                'aria-disabled': orbLocked ? 'true' : undefined,
                title: orbTitle,
                onClick: onOrbClick,
                onPointerDown: onOrbPointerDown,
                onPointerMove: onOrbPointerMove,
                onPointerUp: endOrbDrag,
                onPointerCancel: endOrbDrag,
                onLostPointerCapture: endOrbDrag,
                onKeyDown: (e) => {
                    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                        e.preventDefault();
                        if (!orbLocked)
                            onOrbClick();
                    }
                },
            }, h('div', {
                className: 'ofish-orb',
                ref: orbRef,
                style: {
                    clipPath: 'circle(50% at 50% 50%)',
                    WebkitClipPath: 'circle(50% at 50% 50%)',
                    borderRadius: '50%',
                },
            }, h(OrbCanvas, { state: orbState })), compact && runningTasks.length > 0
                ? h('span', {
                    className: 'ofish-launcher-task-badge',
                    role: 'status',
                    'aria-live': 'polite',
                    'aria-label': runningTasks.length + ' 个后台任务正在运行',
                    title: runningTasks.length + ' 个后台任务正在运行',
                }, runningTasks.length)
                : null, soundMuted
                ? h('button', {
                    type: 'button',
                    className: 'ofish-mute-badge',
                    title: 'omni 语音已关闭，麦克风聆听也已停止，点击恢复聆听',
                    'aria-label': 'omni 语音与麦克风聆听已关闭，点击恢复聆听',
                    onClick: (event) => {
                        event.stopPropagation();
                        toggleSoundMuted();
                    },
                    onPointerDown: (event) => event.stopPropagation(),
                    onKeyDown: (event) => {
                        if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                            event.stopPropagation();
                        }
                    },
                }, h('span', { className: 'ofish-mute-badge-speaker' }, iconSpeaker(14)), h('span', { className: 'ofish-mute-badge-x' }, iconClose(9)))
                : null, compact
                ? h('button', {
                    type: 'button',
                    className: 'ofish-launcher-badge',
                    title: '展开 omni-fish 浮窗',
                    'aria-label': '展开 omni-fish 浮窗',
                    onClick: (event) => {
                        event.stopPropagation();
                        setCollapsedKeepingOrb(false);
                    },
                }, iconChevron(12))
                : null);
            const cameraDisabled = videoControlsLocked && !video;
            const cameraControl = h('div', { className: 'ofish-orb-control-wrap' + (video ? ' is-on' : '') }, h('button', {
                type: 'button',
                className: 'ofish-orb-control' + (video ? ' is-on' : ''),
                'aria-label': video ? '关闭摄像头' : '开启摄像头',
                'aria-pressed': video,
                title: cameraDisabled
                    ? videoControlReason || '当前无法开启摄像头。'
                    : video
                        ? '关闭摄像头；下次通话将使用语音模式'
                        : '开启摄像头；下次通话将使用视频模式',
                disabled: cameraDisabled,
                onClick: () => toggleCamera(!video),
            }, iconCamera(16)), h('span', { className: 'ofish-orb-control-label' }, '摄像头'));
            const singleCamera = cameraDeviceCount === 1;
            const facingCurrentLabel = cameraFacingText(cameraFacing);
            const facingNextFacing = cameraFacing === 'user' ? 'environment' : 'user';
            const facingNextLabel = cameraFacingText(facingNextFacing);
            const facingDisabled = singleCamera || cameraSwitching;
            const facingTitle = singleCamera
                ? '当前设备只有一个摄像头，无法切换前/后摄'
                : cameraSwitching
                    ? '正在切换摄像头…'
                    : '当前' + facingCurrentLabel + '，点击切换到' + facingNextLabel;
            const cameraFacingControl = h('div', { className: 'ofish-orb-control-wrap', title: facingTitle }, h('button', {
                type: 'button',
                className: 'ofish-orb-control',
                'aria-label': singleCamera
                    ? '当前设备只有一个摄像头，无法切换前/后摄'
                    : '切换摄像头：当前' + facingCurrentLabel + '，点击切换到' + facingNextLabel,
                'aria-describedby': singleCamera ? 'ofish-camera-hint' : undefined,
                'aria-busy': cameraSwitching,
                title: facingTitle,
                disabled: facingDisabled,
                onClick: () => void switchCameraFacing(),
            }, iconCameraSwitch(16)), h('span', { className: 'ofish-orb-control-label' }, facingCurrentLabel));
            const screenDisabled = videoControlsLocked && !screenOn;
            const screenControl = h('div', { className: 'ofish-orb-control-wrap' + (screenOn ? ' is-on' : '') }, h('button', {
                type: 'button',
                className: 'ofish-orb-control' + (screenOn ? ' is-on' : ''),
                'aria-label': screenOn ? '停止屏幕共享' : '开启屏幕共享',
                'aria-pressed': screenOn,
                title: screenDisabled
                    ? videoControlReason || '当前无法开启屏幕共享。'
                    : screenOn
                        ? '停止屏幕共享'
                        : '开启屏幕共享（通过浏览器选择器）',
                disabled: screenDisabled,
                onClick: () => toggleScreen(!screenOn),
            }, iconScreen(16)), h('span', { className: 'ofish-orb-control-label' }, '屏幕共享'));
            const soundControl = h('div', { className: 'ofish-orb-control-wrap' + (soundMuted ? ' is-on' : '') }, h('button', {
                type: 'button',
                className: 'ofish-orb-control' + (soundMuted ? ' is-on' : ''),
                'aria-label': soundMuted
                    ? '恢复聆听，重新开启 omni 语音输出与麦克风聆听'
                    : '闭上耳朵，关闭 omni 语音输出并停止麦克风聆听',
                'aria-pressed': soundMuted,
                title: soundMuted
                    ? '恢复聆听，重新开启 omni 语音输出与麦克风聆听'
                    : '闭上耳朵，同时关闭 omni 语音输出与麦克风聆听',
                onClick: toggleSoundMuted,
            }, iconSpeaker(16)), h('span', { className: 'ofish-orb-control-label' }, soundMuted ? '恢复聆听' : '闭上耳朵'));
            // 卡片只做侧边弹层，不再通过移动窗口来给卡片腾空间；窗口位置始终由用户/默认锚点决定。
            const cardsVisible = !compact && (messagesOpen || logsOpen || settingsOpen);
            const cardsStacked = cardsVisible && !narrowLayout && [messagesOpen, logsOpen, settingsOpen].filter(Boolean).length > 1;
            const cardsNeed = 360 + FLOAT_CARD_GAP;
            let cardsSide = 'left';
            if (cardsVisible && !narrowLayout) {
                const leftSpace = position ? frameSize.width - position.right - 372 : (frameSize.width - 372) / 2;
                const rightSpace = position ? position.right : (frameSize.width - 372) / 2;
                if (leftSpace < cardsNeed && rightSpace >= leftSpace)
                    cardsSide = 'right';
            }
            const userLineBlock = userLine
                ? h('div', {
                    className: 'ofish-user-line' + (isSidebar ? ' is-sidebar' : ''),
                    role: 'status',
                    'data-role': userLine.role,
                    title: userLine.text,
                    style: isSidebar
                        ? undefined
                        : (() => {
                            if (!position) {
                                const windowWidth = compact ? 76 : 372;
                                return {
                                    top: '48px',
                                    right: `calc(50% + ${windowWidth / 2 + 12}px)`,
                                };
                            }
                            const windowWidth = compact ? 76 : 372;
                            const hasRoomOnLeft = frameSize.width <= 0 || position.right + windowWidth + 12 + 220 <= frameSize.width;
                            return {
                                right: (hasRoomOnLeft ? position.right + windowWidth + 12 : 12) + 'px',
                                bottom: position.bottom + 16 + 'px',
                            };
                        })(),
                }, h('span', { className: 'ofish-user-line-label' }, userLine.label), h('span', { className: 'ofish-user-line-text' }, userLine.text))
                : null;
            const orbArea = h('div', { className: 'ofish-orb-area' }, h('div', { className: 'ofish-orb-hero' }, orbWrap, !compact
                ? h('div', { className: 'ofish-orb-controls' }, cameraControl, cameraFacingControl, screenControl, soundControl)
                : null), !compact && singleCamera
                ? h('div', { className: 'ofish-camera-hint', id: 'ofish-camera-hint', role: 'status' }, '当前设备只有一个摄像头，无法切换前/后摄')
                : null, !compact
                ? h('div', { className: 'ofish-status' }, h('span', { className: 'ofish-dot' + (activeStatus ? ' is-live' : '') }), h('span', null, statusLabel), 
                // 侧边栏模式：任务数量角标放在「对话」页状态旁；浮动模式仍由顶部栏显示。
                isSidebar ? runningTaskBadge : null)
                : null, !compact && (sessionBindingMismatch || sessionSwitchedDuringCall)
                ? h('div', { className: 'ofish-session-warning', role: 'status' }, iconAlert(13), h('span', null, sessionBindingMismatch
                    ? '服务端通话会话与启动时不一致；请结束通话后重新开始。'
                    : '当前会话已切换；通话仍绑定原会话。'))
                : null);
            const tipText = !statusLoaded
                ? '正在检查通话状态…'
                : connected
                    ? '通话进行中'
                    : startReady
                        ? '点击 orb 或下方按钮开始' + (videoMode ? '视频' : '语音') + '通话'
                        : startBlockedReason;
            const emptyState = h('div', { className: 'ofish-float-tip' }, tipText);
            const latestReplyBlock = latestReply
                ? h('div', { className: 'ofish-latest-reply' }, h('div', { className: 'ofish-latest-reply-role' }, ROLE_LABELS[latestReply.role] || '最新回复'), h('div', { className: 'ofish-latest-reply-text' }, String(latestReply.text)))
                : emptyState;
            const chatPane = h('div', { className: 'ofish-chat ofish-chat--center ofish-float-chat' }, h('div', { className: 'ofish-chat-group' }, orbArea, compact ? null : latestReplyBlock));
            const emptyMessages = h('div', { className: 'ofish-empty' }, h('div', { className: 'ofish-empty-icon' }, iconChat(20)), h('div', { className: 'ofish-empty-title' }, '暂无消息'), h('div', { className: 'ofish-empty-desc' }, 'omni 的对话、委派任务与 agent 结果都会显示在这里。'));
            const messagesPane = h('div', { className: 'ofish-chat' }, taskList, rows.length > 0 ? h('div', { className: 'ofish-list ofish-scroll', ref: msgListRef }, rows) : emptyMessages);
            const logsPane = h(DetailLogsPane);
            const settingsPane = h('div', { className: 'ofish-settings ofish-scroll' }, h(Section, {
                title: '服务连接',
                extra: h('span', { className: 'ofish-tag' + (config.hasKey ? ' is-ok' : '') }, config.hasKey ? '已配置' : '未配置'),
            }, h('div', { className: 'ofish-field' }, h('div', { className: 'ofish-field-label' }, '实时端点 endpoint'), h('input', {
                type: 'text',
                readOnly: true,
                spellCheck: false,
                className: 'ofish-input ofish-input--readonly',
                value: config.endpoint || '',
                placeholder: '未配置 endpoint',
            })), h('div', { className: 'ofish-divider' }), h('div', { className: 'ofish-field' }, h('div', { className: 'ofish-field-label' }, 'API Key'), h('div', { className: 'ofish-inline' }, h('input', {
                type: 'password',
                autoComplete: 'new-password',
                spellCheck: false,
                className: 'ofish-input',
                style: { flex: 1, minWidth: 0 },
                value: keyValue,
                placeholder: config.hasKey ? '已配置，输入新 Key 可覆盖' : '输入 API Key',
                onChange: (e) => {
                    setKeyValue(e.target.value);
                    setKeyMsg(null);
                },
            }), h('button', {
                type: 'button',
                disabled: savingKey || !keyValue,
                onClick: saveKey,
                className: 'ofish-btn ofish-btn--primary',
            }, savingKey ? '保存中…' : '保存'))), keyMsg
                ? h('div', {
                    className: 'ofish-inline-msg ' + (keyMsg.ok ? 'is-ok' : 'is-err'),
                }, keyMsg.text)
                : null), h(Section, {
                title: '系统提示词',
                extra: h('span', { className: 'ofish-tag' }, (config.defaultSystemPrompt && sysPrompt === config.defaultSystemPrompt) || sysPrompt.trim() === ''
                    ? '默认'
                    : '自定义'),
            }, h('div', { className: 'ofish-help' }, '当前框内就是生效的提示词（默认已填入，可直接改）；保存后在下次开始通话时生效。'), h('textarea', {
                className: 'ofish-input',
                rows: 8,
                spellCheck: false,
                style: { width: '100%', resize: 'vertical', minHeight: 150, lineHeight: 1.5 },
                value: sysPrompt,
                placeholder: config.defaultSystemPrompt || '输入系统提示词',
                onChange: (e) => {
                    setSysPrompt(e.target.value);
                    setSysMsg(null);
                },
            }), h('div', { className: 'ofish-inline', style: { marginTop: 8, gap: 8 } }, h('button', {
                type: 'button',
                disabled: savingSys,
                onClick: () => saveSystemPrompt(sysPrompt),
                className: 'ofish-btn ofish-btn--primary',
            }, savingSys ? '保存中…' : '保存'), h('button', {
                type: 'button',
                disabled: savingSys,
                onClick: () => saveSystemPrompt(''),
                className: 'ofish-btn',
            }, '恢复默认')), sysMsg
                ? h('div', {
                    className: 'ofish-inline-msg ' + (sysMsg.ok ? 'is-ok' : 'is-err'),
                }, sysMsg.text)
                : null, h('details', { className: 'ofish-help', style: { marginTop: 8 } }, h('summary', { style: { cursor: 'pointer' } }, '查看默认提示词'), h('pre', {
                style: {
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    margin: '6px 0 0',
                    fontSize: 11,
                    lineHeight: 1.5,
                },
            }, String(config.defaultSystemPrompt || '')))), h(Section, {
                title: 'CUA · 桌面操作',
                extra: h('span', { className: 'ofish-tag' + (cua && cuaAvailable ? ' is-ok' : '') }, !cuaAvailable ? '未安装' : cua ? '已开启' : '关闭'),
            }, h('div', { className: 'ofish-inline', style: { justifyContent: 'space-between', gap: 10 } }, h('span', { className: 'ofish-field-label', style: { marginBottom: 0 } }, '允许后台操作用户桌面'), h(Switch, {
                checked: cua,
                disabled: savingCua || (!cua && !cuaAvailable),
                onChange: saveCua,
                label: 'CUA 桌面操作',
            })), h('div', { className: 'ofish-help' }, '开启后，omni 可通过后台主 agent 使用 agent-desktop 查看并操作桌面应用；需要 omni 看当前画面时，请同时打开浮窗的「屏幕共享」。操作完成后请由你本人检查结果，危险或不可逆动作仍需先确认。'), h('div', { className: 'ofish-help' }, cuaAvailable
                ? '已检测到全局 agent-desktop。首次使用可先运行 agent-desktop status 检查辅助功能与屏幕录制权限。'
                : '未检测到全局 agent-desktop。请先运行 npm install -g agent-desktop，再刷新设置页。'), h('div', { className: 'ofish-help' }, '开启后会在系统提示词末尾自动追加 CUA 指令（下次通话生效）。'), cuaMsg
                ? h('div', {
                    className: 'ofish-inline-msg ' + (cuaMsg.ok ? 'is-ok' : 'is-err'),
                }, cuaMsg.text)
                : null), h(Section, { title: '麦克风与摄像头权限' }, h('div', { className: 'ofish-help' }, '声音和视频录制默认开启。若被系统或浏览器拒绝，请在地址栏站点权限或系统「隐私与安全性」中允许访问后点「重试授权」。'), IS_DESKTOP
                ? h('button', {
                    type: 'button',
                    onClick: openInBrowser,
                    className: 'ofish-btn ofish-btn--primary',
                }, '在浏览器中打开（启用摄像头）')
                : null), h(Section, {
                title: '声音',
                extra: h('span', { className: 'ofish-tag' }, voiceRef.trim() === '' ? '默认音色' : '自定义参考音频'),
            }, h('div', { className: 'ofish-field' }, h('div', { className: 'ofish-field-label' }, '默认音色语言（ref_audio_lang）'), h(Segmented, {
                value: voiceLang,
                options: [
                    { value: 'zh', label: '中文 zh' },
                    { value: 'en', label: 'English en' },
                ],
                onChange: (v) => {
                    setVoiceLang(v);
                    setVoiceMsg(null);
                },
            })), h('div', { className: 'ofish-help' }, '内置音色由 ref_audio_lang 选择；保存后下次开始通话生效。'), h('div', { className: 'ofish-adv' }, h('button', {
                type: 'button',
                className: 'ofish-adv-toggle',
                'aria-expanded': voiceAdvanced,
                onClick: () => {
                    setVoiceAdvanced((v) => !v);
                    setVoiceMsg(null);
                },
            }, h('span', { className: 'ofish-adv-chevron', 'aria-hidden': 'true' }, '\u25B8'), h('span', null, '高级 · 私有化部署')), voiceAdvanced
                ? h('div', { className: 'ofish-adv-panel' }, h('div', { className: 'ofish-field' }, h('div', { className: 'ofish-field-label' }, '参考音频 WAV 路径（音色克隆 · 需私有化部署）'), h('input', {
                    type: 'text',
                    spellCheck: false,
                    className: 'ofish-input',
                    value: voiceRef,
                    placeholder: '/path/to/voice.wav（留空 = 默认音色）',
                    onChange: (e) => {
                        setVoiceRef(e.target.value);
                        setVoiceMsg(null);
                    },
                })), h('div', { className: 'ofish-help ofish-adv-note' }, '自定义参考音色（音色克隆）需要私有化部署的 MiniCPM-o 5.5 实时服务；托管端点（api.modelbest.cn）会忽略该字段，仍使用默认音色。需为 16kHz 单声道 PCM16 WAV；留空 = 只用 ref_audio_lang 的 zh / en 内置音色；保存后下次开始通话生效。'))
                : null), h('div', { className: 'ofish-inline', style: { marginTop: 8, gap: 8 } }, h('button', {
                type: 'button',
                disabled: savingVoice,
                onClick: saveVoice,
                className: 'ofish-btn ofish-btn--primary',
            }, savingVoice ? '保存中…' : '保存')), voiceMsg
                ? h('div', {
                    className: 'ofish-inline-msg ' + (voiceMsg.ok ? 'is-ok' : 'is-err'),
                }, voiceMsg.text)
                : null), h('div', { className: 'ofish-footnote' }, iconLock(12), h('span', null, 'API Key 存于 DSH 凭据库，不写入配置文件')));
            const messagesCard = messagesOpen
                ? h('section', { className: 'ofish-float-card', id: 'ofish-card-messages', 'aria-label': '消息详情' }, h('header', { className: 'ofish-float-card-header' }, h('span', { className: 'ofish-float-card-title' }, iconChat(15), h('span', null, '消息详情')), h('button', {
                    type: 'button',
                    className: 'ofish-float-card-close',
                    title: '关闭消息详情',
                    'aria-label': '关闭消息详情',
                    onClick: () => setMessagesOpen(false),
                }, iconClose(14))), h('div', { className: 'ofish-float-card-body' }, messagesPane))
                : null;
            const logsCard = logsOpen
                ? h('section', { className: 'ofish-float-card', id: 'ofish-card-logs', 'aria-label': '详情日志' }, h('header', { className: 'ofish-float-card-header' }, h('span', { className: 'ofish-float-card-title' }, iconLogs(15), h('span', null, '详情日志')), h('button', {
                    type: 'button',
                    className: 'ofish-float-card-close',
                    title: '关闭详情日志',
                    'aria-label': '关闭详情日志',
                    onClick: () => setLogsOpen(false),
                }, iconClose(14))), h('div', { className: 'ofish-float-card-body' }, logsPane))
                : null;
            const settingsCard = settingsOpen
                ? h('section', { className: 'ofish-float-card', id: 'ofish-card-settings', 'aria-label': '设置' }, h('header', { className: 'ofish-float-card-header' }, h('span', { className: 'ofish-float-card-title' }, iconSettings(15), h('span', null, '设置')), h('button', {
                    type: 'button',
                    className: 'ofish-float-card-close',
                    title: '关闭设置',
                    'aria-label': '关闭设置',
                    onClick: () => setSettingsOpen(false),
                }, iconClose(14))), h('div', { className: 'ofish-float-card-body' }, settingsPane))
                : null;
            const cards = !compact && (messagesCard || logsCard || settingsCard)
                ? h('div', { className: 'ofish-float-cards', ref: cardsRef }, messagesCard, logsCard, settingsCard)
                : null;
            const bottomBar = h('div', { className: 'ofish-bottom', ref: bottomBarRef }, lastError
                ? h('div', { className: 'ofish-error' }, iconAlert(14), h('span', null, String(lastError)), avError
                    ? h('button', {
                        type: 'button',
                        className: 'ofish-lang-btn',
                        onClick: retryAv,
                    }, '重试授权')
                    : null)
                : null, h('div', { className: 'ofish-controls' }, h('button', {
                type: 'button',
                className: 'ofish-lang-btn',
                title: '切换通话语言（当前：' + langLabel + '）',
                'aria-label': '切换通话语言，当前' + langLabel,
                onClick: () => setLang((v) => (v === 'zh' ? 'en' : 'zh')),
            }, iconGlobe(13), h('span', null, langLabel), iconChevron(10)), h('div', { className: 'ofish-ctrl' }, h('span', { className: 'ofish-ctrl-label' }, '清晰度'), h(Segmented, {
                value: quality,
                compact: true,
                options: [
                    { value: 'sd', label: '普通' },
                    { value: 'hd', label: '高清' },
                ],
                onChange: setQuality,
            }))), h('button', {
                type: 'button',
                onClick: onMainClick,
                disabled: starting || (!connected && !startReady),
                'aria-busy': starting,
                title: !connected && !startReady ? startBlockedReason : connected ? '结束通话' : undefined,
                className: 'ofish-cta',
            }, starting ? h('span', { className: 'ofish-spinner' }) : connected ? iconStop(15) : iconVideo(16), connected ? '结束通话' : videoMode ? '开始视频通话' : '开始语音通话'));
            // 底部通话栏高度（含错误提示行），摄像头小窗悬浮在它上方
            useEffect(() => {
                const el = bottomBarRef.current;
                if (!el) {
                    setBottomBarH(0);
                    return undefined;
                }
                const update = () => setBottomBarH(Math.ceil(el.getBoundingClientRect().height));
                update();
                let ro = null;
                if (typeof ResizeObserver !== 'undefined') {
                    ro = new ResizeObserver(update);
                    ro.observe(el);
                }
                return () => {
                    if (ro)
                        ro.disconnect();
                };
            }, [collapsed, isSidebar]);
            const previewBottom = bottomBarH > 0 ? bottomBarH + 12 : 84;
            const cameraPreview = cameraOn
                ? h('div', {
                    className: 'ofish-cam-preview' + (isSidebar ? ' is-sidebar' : ''),
                    style: isSidebar ? undefined : { bottom: previewBottom + 'px' },
                }, h('video', {
                    ref: camPreviewRef,
                    className: 'ofish-cam-video' + (cameraFacing === 'user' ? ' is-mirrored' : ''),
                    autoPlay: true,
                    muted: true,
                    playsInline: true,
                }), h('span', { className: 'ofish-cam-label' }, 'PREVIEW'))
                : null;
            // 侧边栏页面 tab 栏：四个页面共用下方一个 tabpanel，一次只渲染当前页。
            const sidebarTabBar = h('div', {
                className: 'ofish-sidebar-tabs',
                id: 'ofish-sidebar-tablist',
                role: 'tablist',
                'aria-label': 'omni-fish 侧边栏页面',
            }, SIDEBAR_TABS.map((tab, index) => {
                const selected = sidebarTab === tab.id;
                const icon = tab.id === 'messages'
                    ? iconChat(14)
                    : tab.id === 'logs'
                        ? iconLogs(14)
                        : tab.id === 'settings'
                            ? iconSettings(14)
                            : iconChat(14);
                return h('button', {
                    key: tab.id,
                    type: 'button',
                    role: 'tab',
                    id: 'ofish-sidebar-tab-' + tab.id,
                    className: 'ofish-sidebar-tab' + (selected ? ' is-active' : ''),
                    'aria-selected': selected,
                    'aria-controls': SIDEBAR_TAB_PANEL_ID,
                    tabIndex: selected ? 0 : -1,
                    title: tab.label,
                    ref: (element) => {
                        sidebarTabRefs.current[index] = element;
                    },
                    onClick: () => setSidebarTab(tab.id),
                    onKeyDown: (event) => onSidebarTabKeyDown(event, index),
                }, icon, h('span', { className: 'ofish-sidebar-tab-label' }, tab.label));
            }));
            const sidebarChatPage = h('div', { className: 'ofish-sidebar-page-scroll' }, userLineBlock, chatPane, cameraPreview, contextMeter);
            // 只有选中的页面会进入 React 树：切走「详情日志」时 DetailLogsPane 直接卸载并清理轮询。
            const sidebarPageBody = sidebarTab === 'messages'
                ? messagesPane
                : sidebarTab === 'logs'
                    ? logsPane
                    : sidebarTab === 'settings'
                        ? settingsPane
                        : sidebarChatPage;
            const sidebarPage = h('div', {
                className: 'ofish-sidebar-page',
                id: SIDEBAR_TAB_PANEL_ID,
                role: 'tabpanel',
                'aria-labelledby': 'ofish-sidebar-tab-' + sidebarTab,
                tabIndex: 0,
            }, sidebarPageBody);
            // 侧边栏模式复用同一个组件实例：只改变渲染容器，不卸载通话/音频状态。
            const sidebarApp = h('div', { className: 'ofish-root ofish-sidebar-app' }, h('style', null, CSS), h('div', { className: 'ofish-sidebar-shell' }, sidebarHeader, sidebarTabBar, sidebarPage, bottomBar));
            if (isSidebar) {
                if (!sidebarPortalTarget)
                    return null;
                return ReactDOM.createPortal(sidebarApp, sidebarPortalTarget);
            }
            return h('div', {
                className: 'ofish-floating' +
                    (compact ? ' is-collapsed' : '') +
                    (narrowLayout ? ' is-narrow' : '') +
                    (position ? '' : ' is-default-position') +
                    (cardsVisible && !narrowLayout && cardsSide === 'right' ? ' is-cards-right' : '') +
                    (cardsStacked ? ' is-cards-stacked' : ''),
                ref: rootRef,
                style: {
                    position: 'absolute',
                    inset: 0,
                    pointerEvents: 'none',
                    ...(frameSize.width > 0 && frameSize.height > 0
                        ? {
                            '--ofish-frame-w': frameSize.width + 'px',
                            '--ofish-frame-h': frameSize.height + 'px',
                        }
                        : {}),
                },
            }, h('style', null, CSS), h('div', {
                className: 'ofish-root ofish-window',
                ref: windowRef,
                style: position
                    ? {
                        right: position.right + 'px',
                        bottom: position.bottom + 'px',
                        top: 'auto',
                        left: 'auto',
                        transform: 'none',
                    }
                    : undefined,
            }, h('div', { className: 'ofish-window-shell' }, !compact ? topBar : null, chatPane, !compact ? contextMeter : null, !compact ? bottomBar : null, cameraPreview), cards), userLineBlock);
        }
        // 面板头部（tab strip 的 title 槽）：侧边栏模式下提供「切换到浮动模式」。
        function OmniFishSidebarTitle() {
            const mode = useOmniFishMode();
            const switchToFloating = (event) => {
                event.stopPropagation();
                if (omniFishModeController)
                    omniFishModeController.enterFloatingMode();
            };
            return h('span', {
                className: 'ofish-sidebar-tab-title',
                style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 },
            }, h('span', {
                className: 'ofish-sidebar-tab-title-label',
                style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, 'omni-fish'), mode === MODE_SIDEBAR
                ? h('button', {
                    type: 'button',
                    className: 'ofish-sidebar-tab-switch',
                    title: FLOATING_MODE_LABEL,
                    'aria-label': FLOATING_MODE_LABEL,
                    'data-ofish-mode-switch': 'floating',
                    style: {
                        flex: 'none',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '3px',
                        padding: '2px 6px',
                        borderRadius: '999px',
                        border: '1px solid var(--dsw-alias-border-l1,rgba(31,35,41,.12))',
                        background: 'var(--dsw-alias-bg-layer-1,#fff)',
                        color: 'var(--dsw-alias-label-secondary,#6b7280)',
                        fontSize: '10px',
                        fontWeight: 600,
                        lineHeight: 1.4,
                        whiteSpace: 'nowrap',
                        cursor: 'pointer',
                    },
                    onClick: switchToFloating,
                    onPointerDown: (event) => event.stopPropagation(),
                    onKeyDown: (event) => event.stopPropagation(),
                }, iconFloat(12), h('span', null, '浮动模式'))
                : null);
        }
        // 标签正文：它只是一个空容器；真正的应用实例常驻在 shell.overlay，通过 portal 渲染进来。
        function OmniFishSidebarBody(props) {
            const tabInfo = props.useTabInfo();
            const mode = useOmniFishMode();
            const targetRef = useRef(null);
            const [modeError, setModeError] = useState(null);
            const visible = tabInfo.tab.visible;
            const isSidebar = mode === MODE_SIDEBAR;
            useLayoutEffect(() => {
                const element = targetRef.current;
                if (!element || !isSidebar || !visible)
                    return undefined;
                return registerOmniFishPortalTarget(element);
            }, [isSidebar, visible]);
            if (isSidebar) {
                return h('div', { className: 'ofish-sidebar-host' }, h('div', {
                    ref: targetRef,
                    'data-ofish-sidebar-target': 'true',
                    style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, height: '100%' },
                }));
            }
            return h('div', { className: 'ofish-sidebar-host' }, h('div', { className: 'ofish-sidebar-placeholder' }, h('div', { className: 'ofish-sidebar-placeholder-title' }, 'omni-fish 当前以浮动模式运行'), h('div', null, '切换到侧边栏模式后，浮动球与浮动窗口会完全隐藏；正在进行的通话会保留连接，不会结束。'), h('button', {
                type: 'button',
                className: 'ofish-btn ofish-btn--primary',
                onClick: () => {
                    const error = omniFishModeController
                        ? omniFishModeController.enterSidebarMode()
                        : '当前 DSH 没有可用的右侧边栏服务，无法切换到侧边栏模式。';
                    setModeError(error || null);
                },
            }, SIDEBAR_MODE_LABEL), modeError ? h('div', { className: 'ofish-inline-msg is-err' }, modeError) : null));
        }
        return {
            inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
            apply(ctx) {
                const t = ctx.locale.bind('omniFish');
                ctx.effect(() => ctx.locale.register('omniFish', {
                    zh: {
                        'tab.title': 'omni-fish',
                        'guide.title': 'omni-fish',
                        'guide.description': 'MiniCPM-o 全模态前台 + DeepSeek Harness agent 后台',
                    },
                    en: {
                        'tab.title': 'omni-fish',
                        'guide.title': 'omni-fish',
                        'guide.description': 'MiniCPM-o omni foreground with a DeepSeek Harness agent backend',
                    },
                }), 'omni-fish.locale');
                // 侧边栏标签类型/正文/标题各注册一次；模式切换只控制渲染，绝不重复注册。
                ctx.effect(() => ctx.sidebarRightTabs.register({
                    id: SIDEBAR_TAB_ID,
                    kind: SIDEBAR_TAB_KIND,
                    multiple: false,
                    priority: 'extension',
                    title: () => t('tab.title'),
                    guide: [
                        {
                            id: 'open',
                            order: 10,
                            title: () => t('guide.title'),
                            description: () => t('guide.description'),
                        },
                    ],
                }), 'omni-fish.sidebar.type');
                ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: SIDEBAR_TAB_ID }, OmniFishSidebarBody)), 'omni-fish.sidebar.body');
                ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: SIDEBAR_TAB_ID }, OmniFishSidebarTitle)), 'omni-fish.sidebar.title');
                ctx.effect(() => {
                    const controller = createOmniFishModeController(ctx.sidebarRight);
                    omniFishModeController = controller;
                    const registerCloseHandler = ctx.sidebarRight.registerCloseHandler;
                    const disposeCloseHandler = typeof registerCloseHandler === 'function'
                        ? registerCloseHandler.call(ctx.sidebarRight, SIDEBAR_TAB_KIND, (sessionId) => controller.handleSidebarTabClosed(sessionId))
                        : null;
                    return () => {
                        if (typeof disposeCloseHandler === 'function')
                            disposeCloseHandler();
                        if (omniFishModeController === controller)
                            omniFishModeController = null;
                    };
                }, 'omni-fish.mode');
                ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
                    name: 'shell.overlay',
                    id: FLOATING_OVERLAY_ID,
                    order: FLOATING_ORDER,
                    label: () => t('tab.title'),
                }, OmniFishFloating)), 'omni-fish.floating');
            },
        };
    },
});
//# sourceMappingURL=client.js.map