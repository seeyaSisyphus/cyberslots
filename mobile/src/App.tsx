/** App —— hash 路由：#pair / #home / #archive / #session/:id[?archive=1] / #settings（规格 §5.1）。 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleGauge, Settings } from 'lucide-react';

import { client, useRemoteStore, type ToastItem } from './store/remoteStore';
import { initHostInfoSync } from './store/hostInfoSync';
import {
  handleXAgentRemoteEvent,
  registerXAgentRpcTransport,
  resetMobileXAgentStore,
} from './store/xagentRemoteActions';
import { remoteSyncGate } from './store/syncRequestGate';
import { useThemeStore, setStatusBarThemeColor, statusBarColorFor } from './theme';
import { useI18nStore, useT } from './i18n';
import { useEnterLeave } from './hooks/useEnterLeave';
import { useAutoUpdate } from './hooks/useAutoUpdate';
import { MOBILE_Z_CLASS } from './layers/zIndex';
import { initMobileInteractionStorageSync } from './store/interactionStateStore';
import { BOOT_MARKS } from '@shared/bootTrace';
import { mark } from './log/bootTrace';
import { BrandHero } from './components/BrandHero';
import { BrandSpinner } from './components/BrandSpinner';
import { ConnIndicator } from './components/ConnIndicator';
import { DeviceOverloadIndicator } from './components/DeviceOverloadIndicator';
import { ConnectRecoveryOverlay } from './components/ConnectionRecoveryCard';
import HomePage from './pages/HomePage';
import { HomeMoreMenu } from './components/HomeMoreMenu';
import CronSheet from './components/CronSheet';
import { RaceBattleReportSheetHost } from './components/RaceBattleReportSheet';
import { UsageSheet } from './components/UsageSheet';
import { haptics } from './services/haptics';

// 路由级懒加载：冷启动只载壳子 + 首页；markdown/highlight 链随会话页、
// jsQR 随配对页按需加载（原来 1.38MB 单包全量压在首屏）。
const PairPage = lazy(() => import('./pages/PairPage'));
const SessionPage = lazy(() => import('./pages/SessionPage'));
const RacePage = lazy(() => import('./pages/RacePage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const ArchivePage = lazy(() => import('./pages/ArchivePage'));
type Route =
  | { page: 'pair' }
  | { page: 'home' }
  | { page: 'archive' }
  | { page: 'session'; id: string; archived?: boolean }
  | { page: 'race'; id: string }
  | { page: 'settings'; engine?: string };


function parseHash(): Route {
  const h = location.hash.replace(/^#/, '');
  if (h.startsWith('session/')) {
    const raw = h.slice('session/'.length);
    const q = raw.indexOf('?');
    const id = q >= 0 ? raw.slice(0, q) : raw;
    const archived = q >= 0 && new URLSearchParams(raw.slice(q + 1)).get('archive') === '1';
    return { page: 'session', id, archived };
  }
  if (h.startsWith('race/')) return { page: 'race', id: h.slice('race/'.length) };
  if (h === 'archive') return { page: 'archive' };
  if (h === 'settings' || h.startsWith('settings?')) {
    const q = h.indexOf('?');
    const engine = q >= 0 ? new URLSearchParams(h.slice(q + 1)).get('engine') ?? undefined : undefined;
    return { page: 'settings', engine };
  }
  if (h === 'home') return { page: 'home' };
  return { page: 'pair' };
}

export default function App(): JSX.Element {
  const locale = useI18nStore((s) => s.locale);
  useEffect(() => initMobileInteractionStorageSync(), []);
  useEffect(() => {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
    document.title = 'CyberSlots Remote';
  }, [locale]);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreLastCloseRef = useRef(0);

  const handleCloseMore = useCallback(() => {
    moreLastCloseRef.current = Date.now();
    setMoreOpen(false);
  }, []);

  const handleToggleMore = useCallback(() => {
    // 移动端防穿透与防二次触发：若 350ms 内刚刚发生过关闭（如遮罩点击关闭），绝不反向重新打开
    if (!moreOpen && Date.now() - moreLastCloseRef.current < 350) {
      return;
    }
    if (moreOpen) {
      handleCloseMore();
    } else {
      setMoreOpen(true);
    }
  }, [moreOpen, handleCloseMore]);
  const [cronOpen, setCronOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const archivedSessions = useRemoteStore((s) => s.archivedSessions);
  const crons = useRemoteStore((s) => s.crons);
  const activeCronCount = useMemo(() => (Array.isArray(crons) ? crons.filter((c) => c.enabled).length : 0), [crons]);
  const archivedCount = Array.isArray(archivedSessions) ? archivedSessions.length : 0;
  const [route, setRoute] = useState<Route>(parseHash);
  const init = useRemoteStore((s) => s.init);
  const deviceToken = useRemoteStore((s) => s.deviceToken);
  const hydrated = useRemoteStore((s) => s.hydrated);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const hostId = useRemoteStore((s) => s.hostId);
  const connRecovery = useRemoteStore((s) => s.connRecovery);
  const toast = useRemoteStore((s) => s.toast);
  const settings = useRemoteStore((s) => s.settings);
  const effectiveTheme = useThemeStore((s) => s.effectiveTheme);
  const syncThemeFromDesktop = useThemeStore((s) => s.syncFromDesktop);
  const t = useT();

  const { hasUpdate, applyUpdate, dismissUpdate } = useAutoUpdate();

  useEffect(() => {
    if (settings?.mobileTheme) {
      syncThemeFromDesktop(settings.mobileTheme);
    }
  }, [settings?.mobileTheme, syncThemeFromDesktop]);

  useEffect(() => {
    mark(BOOT_MARKS.mount);
    // 主机信息订阅（幂等常驻）：client.onHostInfo 对迟到订阅者会立即回放最近一次认证结果，
    // 所以即使在冷启动首帧 auth 已完成后才执行，也不会漏掉主机名/版本/构建来源。
    initHostInfoSync();
    init();
    registerXAgentRpcTransport(client);
    const offXAgent = client.onEvent((method, params, sync) => {
      if (params && typeof params === 'object') {
        handleXAgentRemoteEvent(method, params as Record<string, unknown>, sync);
      }
    });
    const onHash = (): void => setRoute(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      offXAgent();
      registerXAgentRpcTransport(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 状态栏 / Chrome 顶部 UI 取色跟随主题（浅色纯白 / 深色墨黑）：
  // 独立窗口（WebAPK standalone）下由 theme 模块内部降级为纯白兜底，规避 Chromium 锁色缺陷。
  useEffect(() => {
    setStatusBarThemeColor(statusBarColorFor(effectiveTheme));
  }, [effectiveTheme]);

  // 待审批低频对账（幽灵卡清理）：手机端的待审批列表是「approval.list 快照 +
  // approval.new/resolved 推送」双源 —— 断线 / 中继抖动丢掉一条 resolved 推送，
  // 就会把已超时（或已在桌面答掉）的卡一直挂在首页横幅上，点进去两端都没有卡。
  // 只要还有待审批就以 15s 周期与宿主对一次账（待审批为 0 时零开销）。
  const hasPendingApprovals = useRemoteStore((s) => s.approvals.length > 0);
  useEffect(() => {
    if (!hasPendingApprovals) return;
    const timer = window.setInterval(() => {
      void useRemoteStore.getState().reconcileApprovals();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [hasPendingApprovals]);

  // 等待态缺失审批卡一次性自愈：若有会话处于 awaiting 但 approvals 里找不到该会话的卡
  // （推送在断线/后台窗丢失等极端情形），等待 250ms 避开正常事件到达微差后补一次
  // approval.list，恢复首页顶部提示横幅与会话内弹窗（按缺失集合去重，不循环轮询）。
  const missingAwaitingApprovalKey = useRemoteStore((s) => {
    if (s.connState !== 'ready' || !Array.isArray(s.sessions)) return '';
    const hasApproval = new Set(Array.isArray(s.approvals) ? s.approvals.map((a) => a.sessionId) : []);
    const ids = s.sessions
      .filter((x) => x.status === 'awaiting' && !hasApproval.has(x.id))
      .map((x) => x.id)
      .sort();
    return ids.join(',');
  });
  const reconciledAwaitingKeyRef = useRef('');
  useEffect(() => {
    if (!missingAwaitingApprovalKey) {
      reconciledAwaitingKeyRef.current = '';
      return;
    }
    if (reconciledAwaitingKeyRef.current === missingAwaitingApprovalKey) return;
    const timer = window.setTimeout(() => {
      reconciledAwaitingKeyRef.current = missingAwaitingApprovalKey;
      void useRemoteStore.getState().reconcileApprovals();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [missingAwaitingApprovalKey]);

  // 未配对强制回 #pair —— 必须等 persist 水合完成再判定（F5 首帧 token 还是空）。
  useEffect(() => {
    if (!hydrated) return;
    const paired = Boolean(deviceToken && relayUrl && hostId);
    if (paired) {
      // 独立 PWA 冷启动从 manifest start_url 进入（通常没有 #hash，落在 #pair）。
      // 此时 token 可能明明还在，背景也已完成认证，若不主动回 #home，用户看到
      // 的就是「配对页」并误以为又要重连，继而反复使用迁移码制造新 device。
      if (route.page === 'pair') {
        setRoute({ page: 'home' });
        location.hash = '#home';
      }
      return;
    }
    remoteSyncGate.resetAll();
    resetMobileXAgentStore();
    if (route.page !== 'pair') {
      setRoute({ page: 'pair' });
      location.hash = '#pair';
    }
  }, [deviceToken, relayUrl, hostId, hydrated, route.page]);

  let body: JSX.Element;
  switch (route.page) {
    case 'session':
      body = <SessionPage sessionId={route.id} archivedView={route.archived === true} />;
      break;
    case 'archive':
      body = <ArchivePage />;
      break;
    case 'race':
      body = <RacePage raceId={route.id} />;
      break;
    case 'settings':
      body = <SettingsPage focusEngine={route.engine} />;
      break;
    case 'home':
      body = <HomePage />;
      break;
    default:
      body = <PairPage />;
  }

  const showBottomNav = route.page === 'home';
  // 底部导航进/离场状态机：离开 home 先播滑出再卸载（防硬切）
  const navBar = useEnterLeave(showBottomNav, 200);
  // Toast 进/离场状态机：2.5s 定时清空后先播 pop-out 再卸载；离场期用
  // 快照文本续显（store 里 toast 已是 null）。
  const toastAnim = useEnterLeave(!!toast, 160);
  const lastToastRef = useRef<ToastItem>({ message: '' });
  if (toast) lastToastRef.current = toast;
  return (
    // 顶部安全区：Android 15 边到边 WebAPK（chrome://flags/#web-app-short-edges-cutout-mode）
    // 与 iOS 刘海会把页面铺到状态栏之下，此处只让内容避开状态栏、其下保留主题底色，
    // 与底部导航的 env(safe-area-inset-bottom) 对称；非边到边环境下该值为 0，行为不变。
    <div
      className="flex h-full flex-col"
      data-mode={effectiveTheme}
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      {/* 页面级切换：进入更深层页（首页→会话/设置）播 page-push 自右推入；
          回首页保持纯 opacity 的 page-in（首页有固定 FAB，transform 动画期会劫持其定位基准）。
          key=page 换页重挂重播；session→session 不换 key 不重播 */}
      <div key={route.page} className={`min-h-0 flex-1 h-full ${route.page === 'session' || route.page === 'race' || route.page === 'settings' || route.page === 'archive' ? 'page-push' : 'page-in'}`}>
        {/* 懒加载 chunk 首次拉取期的面板级等待：品牌动效兜底（见品牌 loading 规范 Lv2） */}
        <Suspense fallback={<div className="flex h-full items-center justify-center"><BrandHero size={48} /></div>}>
          {body}
        </Suspense>
      </div>

      {/* 深链恢复门（E18）：session/archive/race 冷启动在 8s 未连上时用 App 级覆盖层
          兜住「永久等待」；不改路由，恢复后随 connRecovery 离开 failed 自动消失。
          home/pair 路由不渲染（首页有自己的内联 HomeConnectState）。
          数据门在覆盖层内部：`sessionsLoaded===true` 时它自己返回 null（方案 §2.7 不变式
          「已同步过永不出卡」），故已加载的会话/归档页不会被整页盖住。 */}
      {(route.page === 'session' || route.page === 'archive' || route.page === 'race') &&
        connRecovery === 'failed' && <ConnectRecoveryOverlay />}

      {/* 底部导航（仅 home；会话页返回键即导航）—— navbar-in/out 滑入滑出；
          纯毛玻璃底栏，不画顶部分隔线（冷启动时会被看成多余横线） */}
      {navBar.mounted && (
        <div
          className={`flex items-center justify-between px-4 pt-2 ${navBar.leaving ? 'navbar-out' : 'navbar-in'}`}
          style={{
            background: 'color-mix(in srgb, var(--bg) 85%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
            boxShadow: '0 -4px 20px color-mix(in srgb, var(--ink) 3%, transparent)',
            paddingBottom: 'max(16px, env(safe-area-inset-bottom, 0px))',
          }}
        >
          <div className="flex items-center gap-2">
            {/* 用量入口常驻底部栏，在设置左侧 — 点击直接唤出用量统计抽屉（对齐桌面侧栏左下角布局与 CircleGauge 图标） */}
            <button
              type="button"
              onClick={() => {
                haptics.impact('light');
                if (moreOpen) handleCloseMore();
                setUsageOpen((v) => !v);
              }}
              className="flex h-8 w-8 items-center justify-center rounded-full transition-all duration-150 active:scale-90"
              style={{
                color: usageOpen ? 'var(--accent)' : 'var(--ink-soft)',
                background: usageOpen ? 'var(--accent-soft)' : 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
                border: '1px solid color-mix(in srgb, var(--line) 30%, transparent)',
              }}
              aria-label={t('tabUsage')}
              aria-expanded={usageOpen}
              title={t('tabUsage')}
            >
              <CircleGauge size={15} className="shrink-0" />
            </button>
            <button
              type="button"
              onClick={() => {
                haptics.impact('light');
                if (usageOpen) setUsageOpen(false);
                handleToggleMore();
              }}
              className="flex h-8 w-8 items-center justify-center rounded-full transition-all duration-150 active:scale-90"
              style={{
                color: moreOpen ? 'var(--accent)' : 'var(--ink-soft)',
                background: moreOpen ? 'var(--accent-soft)' : 'color-mix(in srgb, var(--bg-panel) 75%, transparent)',
                border: '1px solid color-mix(in srgb, var(--line) 30%, transparent)',
              }}
              aria-label={t('navSettings')}
              aria-expanded={moreOpen}
              title={t('navSettings')}
            >
              <Settings size={15} className="shrink-0" />
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <DeviceOverloadIndicator />
            <ConnIndicator />
          </div>
        </div>
      )}

      {/* 顶部浮层栈：更新提示与 Toast 共用一处定位 —— 统一避让系统状态栏（edge-to-edge 下
          fixed 元素不吃应用外壳的 padding-top），纵向排列避免两条胶囊在同一坐标互相压叠。
          更新提示常驻在最上方，Toast 出现在其下方，避免常驻元素被推来推去。 */}
      <div
        className={`fixed left-0 right-0 ${MOBILE_Z_CLASS.highSheet} flex flex-col items-center gap-2 px-4 pointer-events-none`}
        style={{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)' }}
      >
        {/* 发现新版本非侵入式更新提示：用户自主决定何时更新，绝不静默刷新打断输入 */}
        {hasUpdate && (
          <div className="flex w-full justify-center pointer-events-none">
            <div
              className="pointer-events-auto flex items-center gap-2.5 rounded-full py-1.5 pl-3.5 pr-2 text-[12px] shadow-lg animate-fade-in"
              style={{
                background: 'var(--bg-panel)',
                color: 'var(--ink)',
                border: '1px solid color-mix(in srgb, var(--accent) 55%, var(--line))',
                boxShadow: '0 4px 20px rgba(0,0,0,.25)',
              }}
            >
              <span className="flex h-2 w-2 shrink-0 rounded-full bg-accent animate-pulse" />
              <span className="font-medium text-ink">{t('versionUpdateAvailable')}</span>
              <button
                type="button"
                onClick={applyUpdate}
                className="rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold text-white transition active:scale-95"
                style={{ background: 'var(--accent)' }}
              >
                {t('updateNow')}
              </button>
              <button
                type="button"
                onClick={dismissUpdate}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] text-ink-faint hover:text-ink transition active:scale-90"
                aria-label={t('updateLater')}
                title={t('updateLater')}
              >
                ✕
              </button>
            </div>
          </div>
        )}

        {/* Toast：进场 pop-in，离场 pop-out 播完才卸载 */}
        {toastAnim.mounted && (
          <div
            className={`flex w-full justify-center ${toastAnim.leaving ? 'overlay-out' : 'overlay-in'} ${lastToastRef.current.actionLabel ? 'pointer-events-auto' : 'pointer-events-none'}`}
          >
            <div
              data-mobile-toast="1"
              className={`flex max-w-full items-center ${lastToastRef.current.loading ? 'gap-2' : 'gap-3'} rounded-[20px] py-2 pl-4 text-[12.5px] leading-[18px] ${
                lastToastRef.current.actionLabel ? 'pr-2' : 'pr-4'
              } ${toastAnim.leaving ? 'pop-out' : 'pop-in'}`}
              style={{
                background: 'var(--bg-active)',
                color: 'var(--ink)',
                border: '1px solid color-mix(in srgb, var(--line) 70%, transparent)',
                boxShadow: '0 4px 16px rgba(0,0,0,.25)',
              }}
            >
              {lastToastRef.current.loading && <BrandSpinner size={14} color="var(--accent)" />}
              {lastToastRef.current.loading ? (
                <span className="min-w-0 text-left activity-text" data-text={lastToastRef.current.message}>
                  {lastToastRef.current.message}
                </span>
              ) : (
                <span className="min-w-0 text-left">{lastToastRef.current.message}</span>
              )}
              {lastToastRef.current.actionLabel && (
                <button
                  type="button"
                  onClick={() => {
                    const fn = lastToastRef.current.onAction;
                    useRemoteStore.setState({ toast: null });
                    fn?.();
                  }}
                  className="inline-flex h-6 shrink-0 items-center justify-center whitespace-nowrap rounded-full px-2.5 text-[11.5px] font-semibold leading-none transition-transform active:scale-95"
                  style={{
                    background: 'var(--accent)',
                    color: '#fff',
                  }}
                >
                  {lastToastRef.current.actionLabel}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <HomeMoreMenu
        open={moreOpen}
        onClose={handleCloseMore}
        archivedCount={archivedCount}
        activeCronCount={activeCronCount}
        onOpenCron={() => setCronOpen(true)}
      />
      <CronSheet
        open={cronOpen}
        onClose={() => setCronOpen(false)}
        initialCreate={false}
      />
      <UsageSheet
        open={usageOpen}
        onClose={() => setUsageOpen(false)}
      />
      <RaceBattleReportSheetHost />
    </div>
  );
}
