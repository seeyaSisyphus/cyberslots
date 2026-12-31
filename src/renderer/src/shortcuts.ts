/**
 * shortcuts.ts — 全局快捷键统一注册点（渲染进程）。
 *
 * 覆盖「脱离鼠标」高频场景：会话切换（Alt+↑/↓、Alt+1-9）、聚焦输入框
 *（Ctrl+L / 打字即聚焦）、提示词选择器（Ctrl/Cmd+;）、审批应答（1-9 选项 / Esc 稍后决定）、Esc 焦点乒乓
 *（输入框 ⇄ 消息滚动区）、中止回答（Ctrl+K）。既有快捷键（App.tsx 的 Ctrl+D/N/`/,/F、
 * Composer 的 Ctrl+Tab/M/E、ChatView 的 Ctrl+S）保持原位不动。
 *
 * 守卫一律走本模块 predicate：终端 .xterm / CodeMirror .cm-editor /
 * 可编辑区（INPUT/TEXTAREA/contenteditable）/ store 级覆盖层打开时，
 * 裸键（数字应答、打字聚焦）全部静默，不与弹层自身的 Esc 双重触发。
 * 新增全局快捷键请注册在这里，不要再散落写 window keydown。
 */

import { ALLOW_SESSION_ALL_OPTION_ID } from '@shared/approvalOptions';
import { isSidecarBlobRef, type UnifiedMessage } from '@shared/types';
import { matchWebReloadShortcut } from '@shared/webBrowser';
import { isMacPlatform } from './web/shortcutFormat';
import { useChatStore } from './store/chatStore';
import { selectIsDashboardActive, selectWindowOverlayOpen } from './store/shellRoute';
import { useSidebarLayoutStore } from './store/sidebarLayoutStore';
import { useRaceStore } from './store/raceStore';
import { useWebSendGateStore } from './store/webSendGateStore';
import { useXAgentStore } from './store/xagentStore';
import { isPlanWorktreeIsolateBusy } from './hooks/usePlanWorktreeIsolate';
import { getSessionActivityMap } from './hooks/useSessionActivity';
import { anyOverlayOpen as anyLayerOverlayOpen, getSurfaces, isBootOverlayActive } from './layers/layerStore';
import { latestLegacyEscapeOrder } from './layers/escapeOrder';
import { anyPopoverSurfaceOpen } from './components/PopoverSurface';
import { getOpenFiles } from './components/workspace/workspaceTabs';
import {
  applyFilter,
  filterEmptyGroups,
  flattenVisibleSidebarIds,
  groupSessions,
  isSidebarMember,
  type SidebarSortSignals,
} from './components/sidebar/sidebarModel';

// ------------------------------------------------------------ 守卫 predicate

/** 目标是可编辑区（输入控件 / contenteditable）。 */
export const isEditableTarget = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement &&
  (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);

/** 目标在内置终端里（xterm 有自己的键绑定，全局键一律让位）。 */
export const inTerminal = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && !!el.closest('.xterm');

/** 目标在 CodeMirror 文件编辑器里（CM 自己的 Alt/Ctrl 键绑定优先）。 */
export const inCodeMirror = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && !!el.closest('.cm-editor');

// ------------------------------------------------------ composer 注册点

/** Composer 挂载时注册的能力：聚焦输入框 / 向光标处插入文本。 */
export interface ComposerKeyHandler {
  focus(): void;
  insertText(s: string): void;
  /** 从当前输入框打开提示词选择器；返回 false 表示宿主归档、锁定或不可用。 */
  openPrompts?(): boolean;
}

let composerHandler: ComposerKeyHandler | null = null;

/** 注册当前会话的输入框能力，返回注销函数（ChatView 按会话整树重建，注册点随之轮换）。 */
export function registerComposerHandler(handler: ComposerKeyHandler): () => void {
  composerHandler = handler;
  return () => {
    if (composerHandler === handler) composerHandler = null;
  };
}

/** 聚焦当前会话输入框（无活跃会话/未挂载时静默无操作）。 */
export const focusComposer = (): void => composerHandler?.focus();

// ------------------------------------------------------------ 会话导航

/** 侧栏可见顺序的会话 id 序列（与侧栏真实渲染树序同源，`flattenVisibleSidebarIds`
 *  单一真源）：Pinned → Workspaces → Projects → Chats，组内走 arrange 分支序，
 *  折叠态（一级分类 / 二级工作区项目）与展示集合同源 —— 消除 Alt+↑/↓ 跨组乱跳。
 *  成员口径必须与 Sidebar 展示集同源：不入侧栏的 sidechat 分支与赛马角色会话
 *  不能进序列，否则会跳进侧栏里根本不存在的对话；家族宇宙同样传全量，
 *  保证与侧栏同一时刻的冒泡排序一致。export：单测断言导航序列用。 */
export const orderedSessionIds = (): string[] => {
  const s = useChatStore.getState();
  const xagentSignals = useXAgentStore.getState().parentSignals;
  // 与侧栏同一 SidebarSortSignals：一次全表索引 + 逐会话裁决，避免逐会话重索引 races。
  const activities = getSessionActivityMap();
  const signals: SidebarSortSignals = {
    activities,
    derivedFamilySignals: xagentSignals,
  };
  const visible = applyFilter(s.sessions.filter(isSidebarMember), s.filter, s.worktreePending, s.sessions, undefined, signals);
  const groups = filterEmptyGroups(
    groupSessions(visible, s.settings?.workspaces ?? [], s.sessions, s.filter.sort, signals),
    s.filter.hideEmptyGroups,
  );
  // 可见性态（一级 Pinned/Chats 折叠、二级分页上限、嵌套分支折叠）与渲染同源：
  // 全部住在 sidebarLayoutStore，折叠/分页遮住的会话不会被 Alt+↑/↓ 命中。
  const layout = useSidebarLayoutStore.getState();
  return flattenVisibleSidebarIds(groups, {
    pinnedCollapsed: layout.pinnedCollapsed,
    chatCollapsed: layout.chatsCollapsed,
    wsCollapsed: s.wsCollapsed,
    projCollapsed: s.projCollapsed,
    collapsedWorkspaces: s.collapsedWorkspaces,
    collapsedProjects: s.collapsedProjects,
    groupVisibleLimits: layout.groupVisibleLimits,
    collapsedBranches: layout.collapsedBranches,
    activities,
    activeSessionId: s.activeSessionId,
    allSessions: s.sessions,
  });
};

const cycleSession = (dir: 1 | -1): void => {
  const ids = orderedSessionIds();
  if (ids.length === 0) return;
  const cur = useChatStore.getState().activeSessionId;
  const idx = cur ? ids.indexOf(cur) : -1;
  const next =
    idx === -1 ? ids[dir === 1 ? 0 : ids.length - 1]! : ids[(idx + dir + ids.length) % ids.length]!;
  if (next === cur) return;
  // Alt 导航只在可交互视图上生效：设置页等覆盖层盖着时切换会「切了看不见」
  // （覆盖层不关，用户以为快捷键没反应），与通知定位/新建会话同口径先清覆盖层。
  useChatStore.getState().closeNavigationOverlays();
  useChatStore.getState().selectSession(next);
};

const jumpToSession = (n: number): void => {
  const id = orderedSessionIds()[n - 1];
  if (id && id !== useChatStore.getState().activeSessionId) {
    useChatStore.getState().closeNavigationOverlays();
    useChatStore.getState().selectSession(id);
  }
};

// ------------------------------------------------------------ 审批应答

type Decision = Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>;

/** 当前会话第一条可见的授权/提问 —— 与 PermissionSheet 展示口径一致
 * （未应答且未被「稍后决定」收起）。注意：多条待处理时卡片按分页展示，
 *  这里固定应答第一条，页序不联动。 */
const pendingDecision = (): Decision | undefined => {
  const s = useChatStore.getState();
  const id = s.activeSessionId;
  if (!id) return undefined;
  const snoozed = new Set(s.snoozedDecisions[id] ?? []);
  return (s.ui[id]?.messages ?? []).find(
    (m): m is Decision =>
      (m.kind === 'permission' || m.kind === 'ask_user') &&
      m.answeredOptionId === undefined &&
      !snoozed.has(m.requestId),
  );
};

const answerDecision = (d: Decision, optionId?: string): void => {
  const sessionId = useChatStore.getState().activeSessionId;
  if (!sessionId) return;
  void window.cyberslots.sessionAnswerPermission({ sessionId, requestId: d.requestId, optionId });
};

/** 数字键选第 n 个选项（ask_user 与卡片一致先滤掉 reject 项）；无 pending/越界返回 false。 */
const answerByIndex = (n: number): boolean => {
  const d = pendingDecision();
  if (!d) return false;
  // 待审批/提问仍携带分页延迟占位 bodyRef（正文或选项正在水合）时 fail-closed：消费按键但不答复引擎。
  if (isSidecarBlobRef(d.bodyRef)) return true;
  const sid = useChatStore.getState().activeSessionId;
  if (sid && isPlanWorktreeIsolateBusy(sid)) return true;
  const options =
    d.kind === 'ask_user'
      ? d.options.filter((o) => !o.kind.startsWith('reject'))
      : d.options.filter((o) => o.optionId !== ALLOW_SESSION_ALL_OPTION_ID);
  const opt = options[n - 1];
  if (!opt) return false;
  answerDecision(d, opt.optionId);
  return true;
};

/** Esc：提问/授权均先收起（不答复引擎，底部待批复条可恢复）；取消提问走卡片 X。 */
const dismissPending = (): boolean => {
  const d = pendingDecision();
  if (!d) return false;
  const sessionId = useChatStore.getState().activeSessionId;
  if (!sessionId) return false;
  useChatStore.getState().snoozeDecision(sessionId, d.requestId);
  return true;
};

// ------------------------------------------------------------ 覆盖层

const anyMenuOrLegacyOverlayOpen = (): boolean =>
  latestLegacyEscapeOrder() !== null || anyPopoverSurfaceOpen();

/** 阻断级覆盖层（LayerSurface / Popover / 壳层页 / QuickZoom / 赛马弹层）是否打开。
 *  不把页面级 `useEscClose`（如 RaceView / NewSessionView 返回热键）误判为覆盖层，
 *  供 App.tsx `Ctrl+F` 全局搜索守卫使用。 */
export const anyBlockingOverlayOpen = (): boolean => {
  if (isBootOverlayActive() || anyLayerOverlayOpen() || anyPopoverSurfaceOpen()) return true;
  const c = useChatStore.getState();
  const r = useRaceStore.getState();
  return (
    selectWindowOverlayOpen(c) ||
    c.onboardingOpen ||
    !!c.missionZoomSessionId ||
    !!useWebSendGateStore.getState().pending ||
    r.setupOpen ||
    r.tuneOpen
  );
};

/** store 级或 layer 体系覆盖层任一开 = 裸键静默（弹层自身的 Esc 关闭优先，不双重触发）。
 *  文件预览的 Ctrl+A 等局部快捷键也复用本守卫，避免在覆盖层之上抢键。
 *  DialogFrame / OverlaySurface 走 layerStore，必须一并识别，否则 Esc 会误收后台审批、
 *  数字键会误应答、可打印字符会穿透进后台输入框。 */
export const anyOverlayOpen = (): boolean =>
  anyBlockingOverlayOpen() || latestLegacyEscapeOrder() !== null;

/** 判定是否存在除总控台 Quick Zoom（`mission.quickZoom`）之外的活动覆盖层。 */
export const anyNonZoomOverlayOpen = (): boolean => {
  if (
    isBootOverlayActive() ||
    getSurfaces().some((surface) => surface.active && surface.source !== 'mission.quickZoom') ||
    anyMenuOrLegacyOverlayOpen()
  ) {
    return true;
  }
  const c = useChatStore.getState();
  const r = useRaceStore.getState();
  return (
    selectWindowOverlayOpen(c) ||
    c.onboardingOpen ||
    !!useWebSendGateStore.getState().pending ||
    r.setupOpen ||
    r.tuneOpen
  );
};

const resolveShortcutSessionId = (): string | null => {
  if (useRaceStore.getState().activeRaceId) return null;
  const s = useChatStore.getState();
  if (s.activeSessionId) return s.activeSessionId;
  if (selectIsDashboardActive(s) && s.missionZoomSessionId && !anyNonZoomOverlayOpen()) {
    return s.missionZoomSessionId;
  }
  return null;
};

// ------------------------------------------------------------ 主安装

export { formatShortcutText, isExpandLinkModifiers, isMacPlatform } from './web/shortcutFormat';

const isPrimaryMod = (e: KeyboardEvent): boolean =>
  isMacPlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;

/** 安装全局快捷键，返回卸载函数（App 根挂载一次）。 */
export function installGlobalShortcuts(): () => void {
  const onKey = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null;

    // macOS 可编辑区保护 Cocoa 系统 Emacs 键绑定（Ctrl+K 删至行尾 / Ctrl+A/E/F/B/N/P 等）。
    if (isMacPlatform() && e.ctrlKey && !e.metaKey && !e.altKey && isEditableTarget(target)) {
      return;
    }

    // Alt 系：会话导航。输入框里也可用（不打断打字流），终端/编辑器让位。
    if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey) {
      if (inTerminal(target) || inCodeMirror(target)) return;
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        cycleSession(e.key === 'ArrowDown' ? 1 : -1);
      } else if (/^[1-9]$/.test(e.key)) {
        e.preventDefault();
        jumpToSession(Number(e.key));
      } else if (e.key.toLowerCase() === 'w') {
        e.preventDefault();
        useChatStore.getState().toggleAllWorkspacesCollapse();
      } else if (e.key.toLowerCase() === 'p') {
        e.preventDefault();
        useChatStore.getState().toggleAllProjectsCollapse();
      }
      return;
    }

    // Ctrl/Cmd+L：显式聚焦输入框（浏览器地址栏惯例）。
    if (isPrimaryMod(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
      if (inTerminal(target) || inCodeMirror(target)) return;
      const targetId = resolveShortcutSessionId();
      if (!targetId) return;
      if (useChatStore.getState().activeSessionId ? anyOverlayOpen() : anyNonZoomOverlayOpen()) return;
      e.preventDefault();
      focusComposer();
      return;
    }

    // Ctrl/Cmd+;：仅在对话输入框内打开提示词选择器，保留原光标/选区供插入或 Esc 归还。
    if (isPrimaryMod(e) && !e.shiftKey && !e.altKey && e.key === ';') {
      if (e.repeat || e.isComposing || inTerminal(target) || inCodeMirror(target)) return;
      if (!target?.closest('[data-composer-input]')) return;
      const targetId = resolveShortcutSessionId();
      if (!targetId) return;
      if (useChatStore.getState().activeSessionId ? anyOverlayOpen() : anyNonZoomOverlayOpen()) return;
      if (!composerHandler?.openPrompts?.()) return;
      e.preventDefault();
      return;
    }

    // Ctrl/Cmd+O：临时切换当前会话「标准 / 详细过程（CLI 风格）」——只存内存，
    // 不落盘（对齐 Claude Code CLI 的 ctrl+o 详细转录习惯）。
    // 输入框内**允许生效**（用户在输入框里按也应当切换，故 preventDefault，不插入字符）；
    // 终端（.xterm）与 CodeMirror 内让位（它们有自己的 Ctrl+O 语义）；
    // store 级覆盖层（设置/赛马配置等弹窗）打开时不生效，沿用既有 predicate。
    if (isPrimaryMod(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
      if (inTerminal(target) || inCodeMirror(target)) return;
      const s = useChatStore.getState();
      const sid = resolveShortcutSessionId();
      if (!sid) return;
      if (s.activeSessionId ? anyOverlayOpen() : anyNonZoomOverlayOpen()) return;
      e.preventDefault();
      s.toggleFoldProfile(sid);
      return;
    }

    // Ctrl/Cmd+K：中止当前回答（仅运行/等待中生效；终端里让位给 shell/终端）。
    if (isPrimaryMod(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      if (inTerminal(target)) return;
      if (useRaceStore.getState().activeRaceId) return;
      const s = useChatStore.getState();
      const id = resolveShortcutSessionId();
      if (!id) return;
      if (s.activeSessionId ? anyOverlayOpen() : anyNonZoomOverlayOpen()) return;
      if (s.cancelling[id] || isPlanWorktreeIsolateBusy(id)) return;
      const meta = s.sessions.find((m) => m.id === id);
      const busy =
        meta?.status === 'running' ||
        meta?.status === 'awaiting' ||
        !!s.sending[id] ||
        !!s.dispatchAcked?.[id];
      if (!busy) return;
      e.preventDefault();
      if (id === s.activeSessionId) void s.cancel('shortcut-ctrl-k');
      else void s.cancelSession(id, 'shortcut-ctrl-k');
      return;
    }

    // Ctrl/Cmd+Shift+A：内置浏览器批注开关（当前会话「网页」tab 打开且页面支持时）。
    if (isPrimaryMod(e) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
      const s = useChatStore.getState();
      const id = s.activeSessionId;
      if (!id) return;
      if (s.rightPanels[id]?.activeTab !== 'web') return;
      const view = s.webViews[id];
      if (!view?.annotateSupported) return;
      e.preventDefault();
      void window.cyberslots.webAnnotate(id, !view.annotating).catch(() => undefined);
      return;
    }

    // F5 / Ctrl+R（macOS Cmd+R）：刷新当前内置浏览器页面（右侧「网页」tab 展开且未弹出独立窗时）。
    // 终端/CodeMirror/覆盖层/赛马全屏让位；允许在地址栏或页内查找框按下并阻止默认整窗刷新。
    const webReloadHit = matchWebReloadShortcut({
      key: e.key,
      ctrlKey: !isMacPlatform() && e.ctrlKey && !e.metaKey,
      metaKey: isMacPlatform() && e.metaKey && !e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      isComposing: e.isComposing,
    });
    if (webReloadHit) {
      if (inTerminal(target) || inCodeMirror(target)) return;
      if (anyOverlayOpen() || useRaceStore.getState().activeRaceId) return;
      const s = useChatStore.getState();
      const id = s.activeSessionId;
      if (!id) return;
      const rp = s.rightPanels[id];
      if (!rp?.open || rp.activeTab !== 'web') return;
      if (s.webViews[id]?.popped) return;
      e.preventDefault();
      if (e.repeat) return;
      const detail = { sessionId: id, hard: webReloadHit.hard, handled: false };
      window.dispatchEvent(new CustomEvent('cs:web-reload', { detail }));
      if (!detail.handled) {
        void window.cyberslots?.webReload?.(id, webReloadHit.hard)?.catch?.(() => undefined);
      }
      return;
    }

    // Ctrl/Cmd+B：收起/展开右侧工作区的文件树或变更列表（仅当右侧面板处于 files/changes 且有打开详情时生效）。
    // CodeMirror 编辑区内照常生效（对齐 VS Code Ctrl+B 习惯）；终端与覆盖层让位。
    // 优先经自定义事件交由挂载中的 WorkspacePanel 走统一布局命令（窄态单栏翻 narrowShowList，
    // 宽屏翻 listCollapsed）；面板未挂载时回落直接更新 store。
    if (isPrimaryMod(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
      if (e.repeat) return;
      if (inTerminal(target)) return;
      if (anyOverlayOpen() || useRaceStore.getState().activeRaceId) return;
      const s = useChatStore.getState();
      const id = s.activeSessionId;
      if (!id) return;
      const rp = s.rightPanels[id];
      if (!rp?.open) return;
      const view = s.workspaceViews[id];
      const activeTab =
        rp.activeTab === 'files' && getOpenFiles(view).length > 0
          ? 'files'
          : rp.activeTab === 'changes' && view?.diff
            ? 'changes'
            : null;
      if (!activeTab) return;
      e.preventDefault();
      const detail = { sessionId: id, tab: activeTab, handled: false };
      window.dispatchEvent(new CustomEvent('cs:toggle-workspace-list', { detail }));
      if (!detail.handled) {
        s.toggleWorkspaceListCollapsed(id, activeTab);
      }
      return;
    }

    // Ctrl/Cmd+Shift+F：打开工作区全局搜索 tab 并聚焦输入框（work 会话）。
    if (isPrimaryMod(e) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      const s = useChatStore.getState();
      const id = s.activeSessionId;
      if (!id) return;
      const meta = s.sessions.find((m) => m.id === id);
      if (meta?.chatMode !== 'work') return;
      e.preventDefault();
      s.setRightPanel(id, { activeTab: 'search', open: true });
      s.requestSearchFocus();
      return;
    }

    // Esc：弹层/赛马全屏自身有 Esc 语义时让位；有待审批 → dismiss/稍后决定；
    // 否则焦点乒乓（输入框 ⇄ 消息滚动区，按实际焦点位置判定，可编辑区不豁免）。
    if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      if (inTerminal(target) || inCodeMirror(target)) return;
      if (anyOverlayOpen() || useRaceStore.getState().activeRaceId) return;
      if (dismissPending()) {
        e.preventDefault();
        return;
      }
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return;
      if (active.closest('[data-composer-input]')) {
        const scroll = document.querySelector<HTMLElement>('[data-chat-scroll]');
        if (scroll) {
          e.preventDefault();
          scroll.focus();
        }
      } else if (active.closest('[data-chat-scroll]')) {
        e.preventDefault();
        focusComposer();
      }
      return;
    }

    // F2：选中会话原位重命名（不切走会话；输入框内按下同样生效）。
    // 请求经 store 广播给 SessionRow，由命中行把标题切成紧凑输入框。
    if (e.key === 'F2' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      if (inTerminal(target) || inCodeMirror(target)) return;
      if (anyOverlayOpen() || useRaceStore.getState().activeRaceId) return;
      const s = useChatStore.getState();
      const id = s.activeSessionId;
      if (!id) return;
      const meta = s.sessions.find((m) => m.id === id);
      if (!meta || meta.archived) return;
      e.preventDefault();
      useSidebarLayoutStore.getState().requestSidebarRename(id);
      return;
    }

    // 其余裸键（无修饰）：可编辑区/终端/编辑器/覆盖层/赛马全屏一律不碰。
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (isEditableTarget(target) || inTerminal(target) || inCodeMirror(target)) return;
    if (anyOverlayOpen() || useRaceStore.getState().activeRaceId) return;

    // 数字键：有待审批 → 应答第 n 项；无 pending 落去打字聚焦（数字照常输入）。
    if (/^[1-9]$/.test(e.key) && answerByIndex(Number(e.key))) {
      e.preventDefault();
      return;
    }

    // 打字即聚焦：可打印单字符路由进输入框（IME 组合中不动 — 中文走系统 IME）。
    if (e.key.length === 1 && !e.isComposing && composerHandler) {
      if (!useChatStore.getState().activeSessionId) return;
      e.preventDefault();
      composerHandler.insertText(e.key); // 内部先聚焦再插入
    }
  };
  window.addEventListener('keydown', onKey);
  return () => window.removeEventListener('keydown', onKey);
}
