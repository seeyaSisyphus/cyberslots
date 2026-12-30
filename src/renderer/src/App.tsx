import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { rlog } from './log/logger';

import { useBoardInboxCount } from './hooks/useBoardInboxCount';
import { useChatStore } from './store/chatStore';
import { useCustomAcpStore } from './store/customAcpStore';
import { selectWindowOverlayOpen } from './store/shellRoute';
import { SIDEBAR_WIDTH_DEFAULT, useSidebarLayoutStore } from './store/sidebarLayoutStore';
import { useRaceStore } from './store/raceStore';
import { useNotificationStore } from './store/notificationStore';
import { useAppUpdateStore } from './store/appUpdateStore';
import { useStarPromptStore } from './store/starPromptStore';
import type { ResolvedMode, ThemeMode } from '@shared/types';
import { useLang, useT } from './i18n';
import Sidebar from './components/Sidebar';
import { SidebarOverlayContext, type SidebarOverlayApi } from './components/sidebar/SidebarOverlayContext';
import { BrandHero, BrandMark } from './components/brand';
import ChatView from './components/ChatView';
import NewSessionView from './components/NewSessionView';
import ErrorBoundary from './components/ErrorBoundary';
import SettingsView from './components/SettingsView';
import UsageView from './components/UsageView';
import ScheduledView from './components/ScheduledView';
import WorktreeDeleteDialog from './components/WorktreeDeleteDialog';
import WorktreeMergePanel from './components/WorktreeMergePanel';
import GitCommitDialog from './components/git/GitCommitDialog';
import ArchivedView from './components/ArchivedView';
import GlobalSearchDialog from './components/GlobalSearchDialog';
import TrustDialog from './components/TrustDialog';
import { WindowControls } from './components/WindowControls';
import WebPasswordSaveDialog, { shouldShowGlobalPasswordPrompt } from './components/WebPasswordSaveDialog';
import WebPermissionDialog from './components/WebPermissionDialog';
import WebSendConfirmDialog from './components/WebSendConfirmDialog';
import WebAcceptCompareDialog from './components/WebAcceptCompareDialog';
import WebExternalAnnotateDialog from './components/WebExternalAnnotateDialog';
import RaceView from './components/race/RaceView';
import RaceSetup from './components/race/RaceSetup';
import { RaceBattleReportModalHost } from './components/race/RaceBattleReportModal';
import MissionControl from './components/mission/MissionControl';
import NotificationCenterButton from './components/NotificationCenterButton';
import { DeviceOverloadBadge } from './components/DeviceOverloadBadge';
import { ControlStatusBadges } from './components/ControlStatusBadges';
import NotificationBanner from './components/NotificationBanner';
import SettingEffectToast from './components/SettingEffectToast';
import WebNotifyStack from './components/WebNotifyStack';
import Toast from './components/Toast';
import AppUpdateBanner from './components/AppUpdateBanner';
import StarPromptBanner from './components/StarPromptBanner';
import { AppUpdateBadge } from './components/AppUpdateBadge';
import AppUpdateDialog from './components/AppUpdateDialog';
import ControlGlow from './components/ControlGlow';
import WelcomeOverlay from './components/onboarding/WelcomeOverlay';
import { useWebPasswordStore } from './store/webPasswordStore';
import { anyBlockingOverlayOpen, installGlobalShortcuts, isEditableTarget } from './shortcuts';
import { useHostRaceSummaries } from './hooks/useSessionActivity';
import { useAppAirspaceViewReasons } from './hooks/useAppAirspaceViewReasons';
import { useAppExternalRefresh } from './hooks/useAppExternalRefresh';
import { useAirspaceAudit } from './hooks/useAirspaceAudit';
import { useAirspaceIntersection } from './hooks/useAirspaceIntersection';
import { registerTipAirspaceHook } from './components/Tip';
import { MOTION_OVERLAY, resolveMotionMs } from './lib/motionTokens';
import { applyChatContentWidthCss } from './lib/chatWidthCss';
import { IconButton } from './components/IconButton';
import ConfirmActionDialog from './components/ConfirmActionDialog';
import LayerRoot from './layers/LayerRoot';
import { useWindowLayerOpen } from './layers/LayerScope';
import { getWindowLayerOpenSnapshot, isBootOverlayActive, setBootOverlayActive } from './layers/layerStore';
import { Z_CLASS, Z_INDEX } from './layers/zIndex';
import { useOverlayHostStore } from './store/overlayHostStore';
import { useAirspaceLayer } from './store/airspaceStore';

registerTipAirspaceHook((tipRef, active) => {
  useAirspaceIntersection(tipRef, active, 'popover', 'tip.interactive');
});

/**
 * system 模式按 OS 明暗实时解析。
 * 在 Electron 桌面环境中以主进程 nativeTheme（systemThemeGet + onSystemThemeChanged）为唯一权威，
 * 避免 macOS Chromium 的 matchMedia 卡滞或异步 MediaQueryListEvent 与主进程推送竞态；
 * 仅在非桌面单测/无 preload 环境回退到 matchMedia。
 */
function useResolvedMode(mode: ThemeMode | undefined): { mode: ResolvedMode; ready: boolean } {
  const hasNativeTheme = typeof window.cyberslots?.onSystemThemeChanged === 'function';
  const hasNativePull = typeof window.cyberslots?.systemThemeGet === 'function';
  const [systemDark, setSystemDark] = useState<boolean | null>(() => {
    if (hasNativeTheme && hasNativePull) return null;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    if (hasNativeTheme) {
      return window.cyberslots.onSystemThemeChanged((dark) => setSystemDark(dark));
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent): void => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [hasNativeTheme]);

  useEffect(() => {
    if (mode !== 'system' || !hasNativePull) return;
    let cancelled = false;
    void window.cyberslots
      .systemThemeGet()
      .then((dark) => {
        if (!cancelled && typeof dark === 'boolean') setSystemDark(dark);
      })
      .catch(() => {
        if (!cancelled) {
          setSystemDark((cur) => cur ?? window.matchMedia('(prefers-color-scheme: dark)').matches);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mode, hasNativePull]);

  if (!mode) return { mode: 'light', ready: false };
  if (mode !== 'system') return { mode, ready: true };
  if (systemDark !== null) return { mode: systemDark ? 'dark' : 'light', ready: true };
  const initialDom = document.documentElement.dataset.mode;
  const fallback: ResolvedMode =
    initialDom === 'dark' || initialDom === 'light' || initialDom === 'white'
      ? initialDom
      : window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
  return { mode: fallback, ready: !hasNativePull };
}

/** 任务栏角标：待处理数（awaiting/error 会话 + 等人工处理的赛马宿主）画成红圈白字 overlay。 */
function useTaskbarBadge(): void {
  const hostRaces = useHostRaceSummaries();
  const count = useBoardInboxCount(hostRaces);
  useEffect(() => {
    if (count === 0) {
      void window.cyberslots.badgeSet(null, '');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#e5484d';
    ctx.beginPath();
    ctx.arc(16, 16, 16, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 20px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(count > 99 ? '99' : String(count), 16, 17);
    void window.cyberslots.badgeSet(canvas.toDataURL('image/png'), `${count} pending`);
  }, [count]);
}

const PEEK_SIDEBAR_Z = Z_INDEX.shellOverlay;
const PEEK_LEAVE_DELAY_MS = 250;

interface PointerPoint {
  x: number;
  y: number;
}

const OUTSIDE_PEEK_POINT: PointerPoint = { x: Number.NEGATIVE_INFINITY, y: Number.NEGATIVE_INFINITY };

function pointInElement(el: HTMLElement | null, pt: PointerPoint): boolean {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom;
}

function peekHasLayout(panel: HTMLElement | null, hotzone: HTMLElement | null): boolean {
  return (
    (panel?.getBoundingClientRect().width ?? 0) > 0 ||
    (hotzone?.getBoundingClientRect().width ?? 0) > 0
  );
}

function pointInPeekArea(
  panel: HTMLElement | null,
  hotzone: HTMLElement | null,
  sidebarWidth: number,
  pt: PointerPoint,
): boolean {
  if (pointInElement(panel, pt) || pointInElement(hotzone, pt)) return true;
  // 侧栏正从 -sidebarWidth 滑入的 300ms 过渡期，指针已从左缘热区移向右侧按钮时，
  // panel 的实时边缘尚未追上指针；按热区锚定的展开目标矩形保活，防半途误收起。
  if (!hotzone) return false;
  const hr = hotzone.getBoundingClientRect();
  if (hr.width <= 0 || hr.height <= 0) return false;
  return pt.x >= hr.left && pt.x <= hr.left + sidebarWidth && pt.y >= hr.top && pt.y <= hr.bottom;
}

export default function App(): JSX.Element {
  const t = useT();
  const lang = useLang();
  useEffect(() => {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    document.title = 'CyberSlots';
  }, [lang]);
  // App 级视图 airspace（赛马主视图）——状态住在 store / 冻结组件里，
  // 只能在 App 顶层登记；view 类 reason 不渲染「网页已隐藏」提示。
  useAppAirspaceViewReasons();
  useAppExternalRefresh();
  // DEV 现场审计：运行期拼出来的 fixed 层若压到 dock 原生 view，静态守卫看不见，
  // 这里用 MutationObserver + 300ms throttle 兜底告警；生产构建零成本。
  useAirspaceAudit();
  const init = useChatStore((s) => s.init);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const homeView = useChatStore((s) => s.homeView);
  const activeRaceId = useRaceStore((s) => s.activeRaceId);
  const themeMode = useChatStore((s) => s.settings?.themeMode);
  const settingsLoaded = useChatStore((s) => s.settings !== null);
  const chatContentWidth = useChatStore((s) => s.settings?.chatContentWidth);
  const { mode, ready: themeReady } = useResolvedMode(themeMode);
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useChatStore((s) => s.toggleSidebar);
  // 侧栏可拖拽调宽：宽度真源在 sidebarLayoutStore（localStorage cs.sidebarWidth 持久化），
  // 这里只负责外层占位与右缘拖拽条；收起仍走动态负 margin-left（严禁 transform，见下方注释）。
  const sidebarWidth = useSidebarLayoutStore((s) => s.sidebarWidth);
  const setSidebarWidth = useSidebarLayoutStore((s) => s.setSidebarWidth);
  const resizeDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const [resizing, setResizing] = useState(false);
  const searchOpen = useChatStore((s) => s.sidebarSearchOpen);
  const windowOverlayOpen = useChatStore(selectWindowOverlayOpen);
  const windowLayerOpen = useWindowLayerOpen();
  const overlayHostActive = useOverlayHostStore((s) => s.activeCount > 0);
  // 任一全窗视图/模态或列内覆盖层打开时抑制侧栏 peek 与 3px 拖拽把手，
  // 避免 `<main className="isolate">` 后 z-20/z-30 侧栏 chrome 反超打开中的列内弹窗。
  const suppressSidebarChrome = windowOverlayOpen || windowLayerOpen || overlayHostActive;
  const pendingPw = useWebPasswordStore((s) => s.pending);
  const pendingPwSid = pendingPw?.sessionId ?? '';
  const pendingPwView = useChatStore((s) => (pendingPwSid ? s.webViews[pendingPwSid] : undefined));
  const pendingPwPanel = useChatStore((s) => (pendingPwSid ? s.rightPanels[pendingPwSid] : undefined));
  const pendingPwHasSession = useChatStore((s) => (pendingPwSid ? s.sessions.some((m) => m.id === pendingPwSid) : false));
  const passwordAskGlobal = shouldShowGlobalPasswordPrompt({
    pending: pendingPw,
    activeSessionId,
    activeRaceId,
    windowOverlayOpen,
    view: pendingPwView,
    rightPanel: pendingPwPanel,
    hasSession: pendingPwHasSession,
  });
  const [peek, setPeek] = useState(false);
  const [bootPhase, setBootPhase] = useState<'boot' | 'leaving' | 'done'>('boot');
  const peekTimer = useRef<ReturnType<typeof setTimeout>>();
  const peekLockCountRef = useRef(0);
  const peekHotzoneRef = useRef<HTMLDivElement>(null);
  const peekPanelRef = useRef<HTMLDivElement>(null);
  const lastPointerRef = useRef<PointerPoint | null>(null);
  const windowBlurredRef = useRef(false);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;

  useTaskbarBadge();

  useLayoutEffect(() => {
    setBootOverlayActive(bootPhase !== 'done');
    return () => {
      setBootOverlayActive(false);
    };
  }, [bootPhase]);
  useAirspaceLayer(bootPhase !== 'done', 'overlay', 'boot-overlay');

  // 品牌启动蒙层：init（会话列表 + 设置）完成且主界面首帧提交后再淡出；
  // 最小停留 700ms 避免一闪而过；init 失败/挂起都有兜底，绝不卡死在蒙层。
  useEffect(() => {
    let fadeTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    let dismissed = false;
    const dismiss = (): void => {
      if (cancelled || dismissed) return;
      dismissed = true;
      setBootPhase('leaving');
      fadeTimer = setTimeout(() => setBootPhase('done'), resolveMotionMs(MOTION_OVERLAY, 280));
      // 首启引导判定（04-48）：此刻 settings/sessions 已随 init 就绪（init
      // 失败时 settings 为 null 由守卫挡住）——「从未完成过引导 && 无任何
      // 历史会话」才弹欢迎层；老用户升级必有会话，天然免打扰。
      const s = useChatStore.getState();
      if (s.settings && !s.settings.onboardingCompleted && s.sessions.length === 0) {
        useChatStore.setState({ onboardingOpen: true });
      }
    };
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    void Promise.all([
      init(),
      wait(700),
    ])
      .then(dismiss)
      .catch(dismiss);
    hardTimer = setTimeout(dismiss, 5000);
    return () => {
      cancelled = true;
      if (fadeTimer) clearTimeout(fadeTimer);
      if (hardTimer) clearTimeout(hardTimer);
    };
  }, [init]);

  // 键盘导航体系（Alt 系会话切换 / Ctrl+L 聚焦输入框 / Esc 焦点乒乓 /
  // 数字键审批应答 / 打字即聚焦）统一走 shortcuts.ts；下方是既有 Ctrl 系。
  useEffect(() => installGlobalShortcuts(), []);

  // 加载并订阅桌面自定义 ACP 配置快照（零加密 env 明文）。
  useEffect(() => {
    void useCustomAcpStore.getState().load();
    return useCustomAcpStore.getState().subscribe();
  }, []);

  // 托盘「新建会话」与 Ctrl+N 同一行为：走统一导航出口 —— 退出赛马视图/总控台、
  // 关闭设置页等覆盖层，回到新建会话页（openNewSession）。
  useEffect(() => {
    const goNewSession = (): void => {
      useChatStore.getState().openNewSession();
    };
    return window.cyberslots.onAppNewChat(goNewSession);
  }, []);
  // 系统右键「通过 CyberSlots 打开」/ 命令行外部文件夹传入：定位新建会话页并预选项目。
  useEffect(() => {
    return window.cyberslots.onAppOpenExternalFolder(({ folder }) => {
      useChatStore.getState().openExternalFolder(folder);
    });
  }, []);


  // 全局快捷键（会话/看板/新建会话页均生效）：Win/Linux Ctrl+ / macOS Cmd+。
  // 跳过终端焦点 —— 终端里 Ctrl+D/N 必须透传给 xterm；macOS 也保留原生菜单 Settings 事件入口。
  useEffect(() => {
    const isMac = window.cyberslots.platform === 'darwin';
    const onKey = (e: KeyboardEvent): void => {
      if (isBootOverlayActive()) return;
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!mod || e.altKey) return;
      // 键盘 auto-repeat 一律丢弃：本处理器里的 Ctrl+F 是**取反**语义，长按会以 OS
      // 重复率（~30/s）反复翻转，松手落点取决于重复次数的奇偶 —— 用户看到的就是
      // 「我明明按了一下关掉，它自己又弹出来了」（2026-09-25 用户实测反馈）。
      if (e.repeat) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('.xterm')) return;
      const key = e.key.toLowerCase();
      // macOS 用 Cmd+Shift+B 折叠/展开侧栏，避开系统 Cmd+` 同应用切窗热键（弹窗↔主窗）。
      if (isMac && e.shiftKey && key === 'b') {
        e.preventDefault();
        useChatStore.getState().toggleSidebar();
        return;
      }
      if (e.shiftKey) return;
      if (useChatStore.getState().onboardingOpen) return;
      // 文件编辑器 CodeMirror 有自己的 Ctrl+F 搜索面板，不拦截。
      if (key === 'f' && el?.closest?.('.cm-editor')) return;
      // 文件预览（含编辑/预览态，文本已就绪）同样让路：FilePreview 自带
      // Ctrl+F 文件内搜索兜底（含焦点在文件树行上的场景），不误开侧栏会话搜索。
      // 焦点在其他可编辑区（如聊天输入框）时维持全局行为不动。
      if (key === 'f' && !isEditableTarget(el) && document.querySelector('[data-file-preview-ready]')) return;
      // 浮层打开时 Ctrl+F 不再生成一个被盖住的不可见搜索框；已打开搜索框时仍允许关闭。
      if (key === 'f' && anyBlockingOverlayOpen() && !useChatStore.getState().sidebarSearchOpen) return;
      if (key === 'd') {
        if (getWindowLayerOpenSnapshot()) return;
        e.preventDefault();
        void useChatStore.getState().openDashboard();
      } else if (key === 'n') {
        if (getWindowLayerOpenSnapshot()) return;
        e.preventDefault();
        useChatStore.getState().openNewSession();
      } else if (!isMac && key === '`') {
        e.preventDefault();
        useChatStore.getState().toggleSidebar();
      } else if (key === ',') {
        if (getWindowLayerOpenSnapshot()) return;
        e.preventDefault();
        useChatStore.getState().openSettings();
      } else if (key === 'f') {
        e.preventDefault();
        const open = !useChatStore.getState().sidebarSearchOpen;
        useChatStore.getState().setSearchPanelOpen(open, 'hotkey');
      }
    };
    const onOpenSettings = (): void => {
      useChatStore.getState().openSettings();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('cyberslots:open-settings', onOpenSettings);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('cyberslots:open-settings', onOpenSettings);
    };
  }, []);

  // 赛马切片独立初始化（订阅 race:event + 拉取持久化赛马列表）。
  useEffect(() => {
    void useRaceStore.getState().init();
    void useNotificationStore.getState().init();
    // 应用更新：拉首帧状态（主进程据此启动自动检查计时）并订阅后续推送。
    void useAppUpdateStore.getState().init();
    // 克制 Star 引导：拉本地状态并订阅推送（纯本地判定，零网络）。
    void useStarPromptStore.getState().init();
  }, []);

  // 主题属性挂 <html>（而非根 div）：portal 到 body 的弹层
  // （WorkspaceDialog 等）也能继承 CSS 变量；未加载完成前走 CSS :root 回退。
  useEffect(() => {
    if (!themeMode || !themeReady) return;
    document.documentElement.dataset.mode = mode;
  }, [themeMode, themeReady, mode]);

  // 对话区正文外框宽度写入 :root CSS 变量（默认值 768px 零变化；>768px 挂载 data-chat-wide）。
  useEffect(() => {
    if (!settingsLoaded) return;
    applyChatContentWidthCss(chatContentWidth);
  }, [settingsLoaded, chatContentWidth]);

  // 已解析外观推送主进程 → 原生标题栏/窗口底色同步（含 OS 明暗切换）；
  // 设置或 system 模式的权威主进程主题尚未对账前不推，避免陈旧 matchMedia 反向覆盖。
  useEffect(() => {
    if (!themeMode || !themeReady) return;
    void window.cyberslots.themeSync({ mode }).catch((err) => {
      rlog.warn('app', 'theme sync failed', {
        mode,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    // 内置浏览器 view 背景等主题联动（当前为预留契约，附录 E/P2）。
    void window.cyberslots.webThemeSync(mode).catch(() => undefined);
  }, [themeMode, themeReady, mode]);

  // 内置浏览器会话对账：删除/归档/root 变更的会话 → 主进程销毁对应 view（§5.4）。
  // 仅按 { id, root, archived } 拓扑签名去重（顺序无关），避免任意会话 status/updatedAt/title
  // 变动都向主进程序列化推送全量会话列表；IPC 瞬态失败时仅当签名未前进才回滚以便下次重试。
  const sessions = useChatStore((s) => s.sessions);
  const lastWebSyncSigRef = useRef<string | null>(null);
  useEffect(() => {
    if (!sessions) return;
    if (lastWebSyncSigRef.current === null && sessions.length === 0) return;
    const sig = sessions
      .map((s) => JSON.stringify([s.id, s.cwd ?? '', s.archived ? 1 : 0]))
      .sort()
      .join('\n');
    if (sig === lastWebSyncSigRef.current) return;
    const prevSig = lastWebSyncSigRef.current;
    lastWebSyncSigRef.current = sig;
    void window.cyberslots
      .webSyncSessions(sessions.map((s) => ({ id: s.id, root: s.cwd ?? '', archived: !!s.archived })))
      .catch(() => {
        if (lastWebSyncSigRef.current === sig) lastWebSyncSigRef.current = prevSig;
      });
  }, [sessions]);

  // 侧栏右缘拖拽调宽：逐帧只写内存（persist:false），松手才落盘 localStorage；
  // 拖拽期关闭 margin-left 过渡（60fps 跟手）。双击精确复位默认 256px。
  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    resizeDrag.current = { startX: e.clientX, startWidth: sidebarWidth };
    setResizing(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = resizeDrag.current;
    if (!d) return;
    setSidebarWidth(d.startWidth + (e.clientX - d.startX), { persist: false });
  };
  const onResizeUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!resizeDrag.current) return;
    resizeDrag.current = null;
    setResizing(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    // 松手落盘本次最终宽度（拖拽期只改内存，避免每帧同步 IO）。
    setSidebarWidth(useSidebarLayoutStore.getState().sidebarWidth);
  };
  const onResizeReset = (): void => {
    setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
  };

  // 折叠态：悬停左缘热区 → 浮出侧栏；移开延迟收起；常驻展开走标题栏固定按钮。
  const cancelPeekLeave = useCallback((): void => {
    if (peekTimer.current !== undefined) {
      clearTimeout(peekTimer.current);
      peekTimer.current = undefined;
    }
  }, []);

  const schedulePeekLeave = useCallback((): void => {
    if (peekLockCountRef.current > 0 || peekTimer.current !== undefined) return;
    peekTimer.current = setTimeout(() => {
      peekTimer.current = undefined;
      if (peekLockCountRef.current === 0) setPeek(false);
    }, PEEK_LEAVE_DELAY_MS);
  }, []);

  const peekEnter = (e?: ReactMouseEvent): void => {
    windowBlurredRef.current = false;
    if (e && (e.clientX !== 0 || e.clientY !== 0)) {
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
    }
    cancelPeekLeave();
    const s = useChatStore.getState();
    if (selectWindowOverlayOpen(s) || useOverlayHostStore.getState().activeCount > 0) {
      return;
    }
    setPeek(true);
  };
  const peekLeave = (e?: ReactMouseEvent): void => {
    if (e) {
      const rel = e.relatedTarget;
      const hr = peekHotzoneRef.current?.getBoundingClientRect();
      // 向上移入标题栏（.drag 非客户区在 Electron 中可能不再派发 pointermove）：
      // 若恰好停在边界 y === hr.top，仍按热区上沿之外记录，避免锁释放后误判仍在侧栏内。
      const movedAboveIntoTitlebar =
        rel instanceof Element &&
        !rel.closest('[data-airspace-popover], [role="tooltip"]') &&
        hr != null &&
        hr.height > 0 &&
        e.clientY <= hr.top;
      if (movedAboveIntoTitlebar) {
        lastPointerRef.current = { x: e.clientX, y: hr.top - 1 };
      } else if (e.clientX !== 0 || e.clientY !== 0) {
        lastPointerRef.current = { x: e.clientX, y: e.clientY };
      }
    }
    schedulePeekLeave();
  };

  const sidebarOverlayApi = useMemo<SidebarOverlayApi>(
    () => ({
      hostZ: PEEK_SIDEBAR_Z,
      acquirePeekLock: () => {
        let released = false;
        peekLockCountRef.current += 1;
        cancelPeekLeave();
        return () => {
          if (released) return;
          released = true;
          peekLockCountRef.current = Math.max(0, peekLockCountRef.current - 1);
          if (peekLockCountRef.current > 0) return;
          if (windowBlurredRef.current) {
            schedulePeekLeave();
            return;
          }
          const pt = lastPointerRef.current;
          const panel = peekPanelRef.current;
          const hotzone = peekHotzoneRef.current;
          if (pt && peekHasLayout(panel, hotzone) && !pointInPeekArea(panel, hotzone, sidebarWidthRef.current, pt)) {
            schedulePeekLeave();
          }
        };
      },
    }),
    [cancelPeekLeave, schedulePeekLeave],
  );

  useEffect(() => () => cancelPeekLeave(), [cancelPeekLeave]);

  // 展开侧栏或打开全屏/模态覆盖层（如从浮出侧栏点开设置页）时立即收起 peek，
  // 防止浮出侧栏残留在覆盖层之下、关闭设置后悬停态异常复现。
  useEffect(() => {
    if (!sidebarCollapsed || suppressSidebarChrome) {
      windowBlurredRef.current = false;
      cancelPeekLeave();
      setPeek(false);
    }
  }, [sidebarCollapsed, suppressSidebarChrome, cancelPeekLeave]);

  // peek 展开期间跟踪指针：既在弹层锁持有时记录点击遮罩关闭的落点，也兜底修复
  // 「遮罩卸载后指针未重新 enter 即直接移出侧栏时漏派发 onMouseLeave」的竞态；
  // 同时兜底窗口失焦（如点击内置浏览器 WebContentsView / 切窗）与指针直接离窗。
  useEffect(() => {
    if (!sidebarCollapsed || !peek) return;
    const onPointerMove = (e: PointerEvent): void => {
      windowBlurredRef.current = false;
      const pt = { x: e.clientX, y: e.clientY };
      lastPointerRef.current = pt;
      if (peekLockCountRef.current > 0) return;
      const panel = peekPanelRef.current;
      const hotzone = peekHotzoneRef.current;
      if (!peekHasLayout(panel, hotzone)) return;
      if (pointInPeekArea(panel, hotzone, sidebarWidthRef.current, pt)) {
        cancelPeekLeave();
      } else {
        schedulePeekLeave();
      }
    };
    const onPointerDown = (e: PointerEvent): void => {
      windowBlurredRef.current = false;
      if (e.clientX === 0 && e.clientY === 0) return;
      const pt = { x: e.clientX, y: e.clientY };
      lastPointerRef.current = pt;
      if (peekLockCountRef.current > 0) return;
      const panel = peekPanelRef.current;
      const hotzone = peekHotzoneRef.current;
      if (peekHasLayout(panel, hotzone) && !pointInPeekArea(panel, hotzone, sidebarWidthRef.current, pt)) {
        schedulePeekLeave();
      }
    };
    const onWindowBlur = (): void => {
      windowBlurredRef.current = true;
      schedulePeekLeave();
    };
    const onWindowFocus = (): void => {
      windowBlurredRef.current = false;
    };
    const onDocMouseLeave = (): void => {
      lastPointerRef.current = OUTSIDE_PEEK_POINT;
      schedulePeekLeave();
    };
    const docEl = document.documentElement;
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    docEl?.addEventListener('mouseleave', onDocMouseLeave);
    return () => {
      windowBlurredRef.current = false;
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      docEl?.removeEventListener('mouseleave', onDocMouseLeave);
    };
  }, [sidebarCollapsed, peek, cancelPeekLeave, schedulePeekLeave]);

  // 平台分流：Linux 无 WCO 叠加层（契约 144）—— 顶栏右簇改与下方内容行同构对齐
  // （铃铛居中于 48px 槽位 = 右侧 rail 列心；性能徽标右缘 = 内容行 px-5 右缘）。
  const isLinux = window.cyberslots.platform === 'linux';

  return (
    <div className="flex h-full flex-col bg-bg-canvas text-ink">
      {/* 40px 拖拽标题条 — 与侧栏同色融合（codex 桌面版风），无分隔线；
          两侧按系统三键实际所在侧让位（titlebar-inset）—— 三键在右（Windows 默认）或
          在左（Linux 跟随 WM/主题，如 WhiteSur CHM|）时，品牌 logo 与右上角铃铛/光晕
          都不会被三键盖住 */}
      {/* Linux 无 WCO 叠加层：顶栏右侧让位改由「与右侧 rail 同构的 48px 槽位」
          （见下方通知簇）承担 —— 这里清零 .titlebar-inset 的右内边距，否则铃铛列心
          比 rail 图标列心偏左 6px（2026-10-11 用户实测）；win32/darwin 保留 WCO 安全区 */}
      <header
        className="drag titlebar-inset flex h-10 shrink-0 items-center gap-2"
        style={isLinux ? { paddingRight: 0 } : undefined}
      >
        {/* Linux 自绘红绿灯三键（win32/darwin 渲染 null，由原生 WCO 承担；契约 144） */}
        <WindowControls />
        {/* 品牌占标题栏最左（Windows 应用图标惯例位，品牌优先）；
            折叠按钮紧随其后 — 品牌宽度恒定，按钮在两种状态下位置依然不变，图标交叉旋转淡入淡出 */}
        <span className="flex items-center gap-1 text-[12px] font-semibold tracking-wide text-ink-soft">
          {/* 20px 完整形态（≥20 画窗内三星芒/出币槽细节）。
              -ml-[2px] 光学校正让墨迹左缘对齐侧栏 lucide 图标（~17px）；
              gap-1(4px) 使「赛博老虎机」文字左缘 = 14+20+4 = 38px，
              与下方新会话按钮文字左缘（8+1+7+14+8 = 38px）纵向对齐。 */}
          <BrandMark size={20} className="-ml-[2px] text-accent" />
          {t('appName')}
        </span>
        <IconButton
          bare
          label={sidebarCollapsed ? t('expandSidebar') : t('collapseSidebar')}
          onClick={toggleSidebar}
          className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
        >
          <PanelLeftClose
            size={15}
            className={`absolute transition-all duration-200 ${sidebarCollapsed ? 'rotate-90 scale-50 opacity-0' : 'rotate-0 scale-100 opacity-100'
              }`}
          />
          <PanelLeftOpen
            size={15}
            className={`absolute transition-all duration-200 ${sidebarCollapsed ? 'rotate-0 scale-100 opacity-100' : '-rotate-90 scale-50 opacity-0'
              }`}
          />
        </IconButton>
        {/* 通知中心铃铛 + 性能徽标：靠右（drag 区内 button 自动 no-drag 可点）。
            Linux（无 WCO）：与下方内容行共用竖直基准线 —— 铃铛居中于 48px 槽位
            （与右侧 rail 列同宽同轴，列心 = 窗右缘-24px）。
            性能徽标按钮自带 px-2 (8px 右内边距)，下层 ChatView header 为 px-5 (20px 右内边距)；
            故外层设 mr-3 (12px) 使得 12px + 8px = 20px，文字右缘与「● 执行中 · 耗时」
            文字右缘绝对对齐（2026-10-31 用户实测文字墨迹右缘同线）。
            win32/darwin 保持 gap-2 + WCO 安全区让位不变。 */}
        <span className={`ml-auto flex items-center ${isLinux ? '' : 'gap-2'}`}>
          <span className={`flex items-center ${isLinux ? 'mr-3 gap-1.5' : 'gap-2'}`}>
            {/* 有新版本时常驻的徽标（无更新零占位）；button 在 .drag 内自动 no-drag。 */}
            <AppUpdateBadge />
            <ControlStatusBadges />
            <DeviceOverloadBadge />
          </span>
          {isLinux ? (
            <span className="flex w-12 shrink-0 items-center justify-center">
              <NotificationCenterButton />
            </span>
          ) : (
            <NotificationCenterButton />
          )}
        </span>
      </header>

      {/* 桌面控制防干扰横幅：守卫穿透中（或逃生键 suspend 中）常驻顶部；纯展示无按钮 */}

      <div className="relative flex min-h-0 flex-1">
        {/* 侧栏滑入滑出：margin-left 0 ↔ -256px，主内容区平滑跟随。
            不用 overflow/transform 容器 — 它们会裁剪越界弹层（齿轮菜单子菜单）、
            劫持 fixed 定位（菜单点击关闭背景、工作区对话框）。 */}
        <div
          style={{ marginLeft: sidebarCollapsed ? -sidebarWidth : 0 }}
          className={`relative flex h-full shrink-0 ${
            resizing ? '' : 'transition-[margin-left] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]'
          }`}
        >
          <Sidebar />
          {/* 右缘隐形拖拽热区：无可见指示条（避免过度设计与边缘噪点），双击精确复位 256px。收起态不渲染。 */}
          {!sidebarCollapsed && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('resizeSidebar')}
              onPointerDown={onResizeDown}
              onPointerMove={onResizeMove}
              onPointerUp={onResizeUp}
              onDoubleClick={onResizeReset}
              className={`absolute inset-y-0 -right-[3px] z-20 w-1.5 cursor-col-resize touch-none ${
                suppressSidebarChrome ? 'pointer-events-none' : ''
              }`}
            />
          )}
        </div>

        {sidebarCollapsed && (
          <>
            {/* 折叠态：左缘隐形热区（悬停浮出侧栏预览；常驻展开用标题栏按钮） */}
            <div
              ref={peekHotzoneRef}
              data-sidebar-peek-hotzone
              className={`absolute bottom-0 left-0 top-0 z-20 w-2 ${
                suppressSidebarChrome ? 'pointer-events-none' : ''
              }`}
              onMouseEnter={peekEnter}
              onMouseLeave={peekLeave}
            />
            {/* 悬浮浮出的侧栏（overlay，不挤压内容区） */}
            <div
              ref={peekPanelRef}
              data-sidebar-peek={peek ? 'open' : 'closed'}
              onMouseEnter={peekEnter}
              onMouseLeave={peekLeave}
              style={{ marginLeft: peek ? 0 : -sidebarWidth }}
              className={`absolute bottom-0 left-0 top-0 ${Z_CLASS.shellOverlay} shadow-2xl transition-[margin-left,opacity] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                peek ? 'opacity-100' : 'pointer-events-none opacity-0'
              }`}
            >
              <SidebarOverlayContext.Provider value={sidebarOverlayApi}>
                <Sidebar overlay />
              </SidebarOverlayContext.Provider>
            </div>
          </>
        )}

        {/* 主内容「浮层」— 左上大圆角，靠色块与画布分层，不用分隔线。
            isolate：建立独立层叠上下文，将 ChatView 内 LayerRoot(column)=55 及所有列内控件
            物理锁死在主内容区内，杜绝列级弹窗戳穿 SettingsView/UsageView(30) 或全窗模态(60)。
            overflow-clip（非 hidden）：纯裁剪、禁止程序化滚动 —— 窄窗口下
            scrollIntoView/焦点追踪曾把本容器横向滚出错位死态（右侧 dock
            看得见但点击全部落空，实测踩坑） */}
        <main className="isolate flex min-w-0 flex-1 flex-col overflow-clip rounded-tl-[20px] bg-bg shadow-sm">
          <ErrorBoundary>
            {activeRaceId ? (
              <RaceView raceId={activeRaceId} />
            ) : activeSessionId ? (
              <ChatView key={activeSessionId} sessionId={activeSessionId} />
            ) : homeView === 'dashboard' ? (
              <MissionControl />
            ) : (
              <NewSessionView />
            )}
          </ErrorBoundary>
        </main>
        <SettingsView />
        <UsageView />
      </div>

      <LayerRoot scope="window" />
      <ScheduledView />
      <WorktreeDeleteDialog />
      <WorktreeMergePanel />
      <GitCommitDialog />
      <ArchivedView />
      <RaceSetup />
      <RaceBattleReportModalHost />
      <GlobalSearchDialog open={searchOpen} onClose={() => useChatStore.getState().setSearchPanelOpen(false, 'dialog')} />
      <TrustDialog />
      {passwordAskGlobal && <WebPasswordSaveDialog anchor="global" />}
      <WebPermissionDialog />
      <ConfirmActionDialog />
      <WebSendConfirmDialog />
      <WebAcceptCompareDialog />
      <WebExternalAnnotateDialog />
      <ControlGlow />
      <NotificationBanner />
      <SettingEffectToast />
      <WebNotifyStack />
      <Toast />
      {/* 应用更新公告卡：启动蒙层期间不弹（suppressed），蒙层淡出后才允许上屏。 */}
      <AppUpdateBanner suppressed={bootPhase !== 'done'} />
      {/* 克制 Star 引导轻浮卡：最低顶部槽位，不抢任何通知或更新卡。 */}
      <StarPromptBanner suppressed={bootPhase !== 'done'} />
      <AppUpdateDialog />
      <WelcomeOverlay />

      {/* 启动蒙层：全屏品牌拉霸仪式，盖住首帧未就绪的主界面；主题由 preload
          在首帧前注入，深浅两色下都从第一帧就是正确外观，无二次切换。
          蒙层期整屏可拖（drag）；淡出阶段必须摘掉 drag 并挂 no-drag。

          注意这里其实是**两个独立成因**，别混为一谈：
          ① 蒙层自身：它是 `.drag` 子树**外**的兄弟节点（见上方 <header className="drag">），
             且 drag 是**显式**写在它自己 className 上的（不是继承来的）。显式 drag 的
             全屏层在 Electron 33/44 上**都**会产出整窗拖拽命中区（实测 0,0 900x600），
             `pointer-events-none` 也救不了 —— 这是升级前就存在的老问题，与 Chromium 152 无关。
          ② 标题条内联浮层：Chromium 152（Electron 44）起 -webkit-app-region 变为
             **可继承**属性，`.drag` 子树内内联渲染的 fixed/absolute 层会继承 drag，
             命中区同样膨胀为整窗（详见 NotificationCenterButton.tsx 与
             titlebarDragRegion.test.ts）。
          本行修的是 ①；② 由各浮层自己的 no-drag 显式声明修掉。两者都要留。 */}
      {bootPhase !== 'done' && (
        <div
          aria-hidden={bootPhase === 'leaving'}
          data-airspace-safe="boot-overlay"
          style={{ zIndex: Z_INDEX.boot }}
          className={`fixed inset-0 flex flex-col items-center justify-center gap-4 bg-bg-canvas transition-opacity duration-[var(--motion-overlay)] ${
            bootPhase === 'leaving' ? 'no-drag pointer-events-none opacity-0' : 'drag opacity-100'
          }`}
        >
          <BrandHero size={96} />
          <span className="text-[13px] leading-5 text-ink-soft">{t('loading')}</span>
        </div>
      )}
    </div>
  );
}
