/** App — hash 路由：#pair / #home / #session/:id / #settings（规格 §5.1）。 */

import { useEffect, useRef, useState } from 'react';

import { useRemoteStore } from './store/remoteStore';
import { useEnterLeave } from './hooks/useEnterLeave';
import PairPage from './pages/PairPage';
import HomePage from './pages/HomePage';
import SessionPage from './pages/SessionPage';
import SettingsPage from './pages/SettingsPage';

type Route = { page: 'pair' } | { page: 'home' } | { page: 'session'; id: string } | { page: 'settings' };

/** 底部导航右侧连接小圆点：已连=绿实心，重连中=琥珀空心呼吸，
 *  连接中=灰空心，未连接（掉线且未在重试）=红空心；文字统一 ink-faint。 */
function connDotView(connState: string): { glyph: string; color: string; label: string; breathing?: boolean } {
  if (connState === 'ready') return { glyph: '●', color: 'var(--ok)', label: '已连接' };
  if (connState === 'reconnecting') return { glyph: '◌', color: 'var(--warn)', label: '重连中…', breathing: true };
  if (connState === 'disconnected') return { glyph: '○', color: 'var(--err)', label: '未连接' };
  return { glyph: '◌', color: 'var(--ink-faint)', label: '连接中…' };
}

/** 底部导航右侧连接指示（含延迟）：已连=绿实心 + 「已连接 · Nms」（device.ping
 *  RTT，20s 刷新），重连中=琥珀空心呼吸，连接中=灰空心，未连接=红空心。 */
function ConnIndicator(): JSX.Element {
  const connState = useRemoteStore((s) => s.connState);
  const latencyMs = useRemoteStore((s) => s.latencyMs);
  const v = connDotView(connState);
  const label = connState === 'ready' && latencyMs != null ? `${v.label} · ${latencyMs}ms` : v.label;
  return (
    <span className="flex items-center gap-1 text-[11px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
      <span className={v.breathing ? 'breathe' : undefined} style={{ color: v.color }}>
        {v.glyph}
      </span>
      {label}
    </span>
  );
}

function parseHash(): Route {
  const h = location.hash.replace(/^#/, '');
  if (h.startsWith('session/')) return { page: 'session', id: h.slice('session/'.length) };
  if (h === 'settings') return { page: 'settings' };
  if (h === 'home') return { page: 'home' };
  return { page: 'pair' };
}

export default function App(): JSX.Element {
  const [route, setRoute] = useState<Route>(parseHash);
  const init = useRemoteStore((s) => s.init);
  const deviceToken = useRemoteStore((s) => s.deviceToken);
  const hydrated = useRemoteStore((s) => s.hydrated);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const hostId = useRemoteStore((s) => s.hostId);
  const toast = useRemoteStore((s) => s.toast);

  useEffect(() => {
    init();
    const onHash = (): void => setRoute(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
    if (route.page !== 'pair') {
      setRoute({ page: 'pair' });
      location.hash = '#pair';
    }
  }, [deviceToken, relayUrl, hostId, hydrated, route.page]);

  let body: JSX.Element;
  switch (route.page) {
    case 'session':
      body = <SessionPage sessionId={route.id} />;
      break;
    case 'settings':
      body = <SettingsPage />;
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
  const lastToastRef = useRef('');
  if (toast) lastToastRef.current = toast;

  return (
    <div className="flex h-full flex-col" data-mode="dark">
      {/* 页面级切换：进入更深层页（首页→会话/设置）播 page-push 自右推入；
          回首页保持纯 opacity 的 page-in（首页有固定 FAB，transform 动画期会劫持其定位基准）。
          key=page 换页重挂重播；session→session 不换 key 不重播 */}
      <div key={route.page} className={`min-h-0 flex-1 ${route.page === 'session' || route.page === 'settings' ? 'page-push' : 'page-in'}`}>
        {body}
      </div>

      {/* 底部导航（仅 home；会话页返回键即导航）—— navbar-in/out 滑入滑出；
          连接态固定右下角（设置在左，两端对齐） */}
      {navBar.mounted && (
        <div
          className={`flex items-center justify-between px-5 pb-4 pt-1.5 ${navBar.leaving ? 'navbar-out' : 'navbar-in'}`}
          style={{ borderTop: '1px solid var(--line)' }}
        >
          <button onClick={() => (location.hash = '#settings')} className="text-[12px]" style={{ color: 'var(--ink-soft)' }}>
            设置
          </button>
          <ConnIndicator />
        </div>
      )}

      {/* Toast：进场 pop-in，离场 pop-out 播完才卸载 */}
      {toastAnim.mounted && (
        <div className={`pointer-events-none fixed left-0 right-0 top-3 z-50 flex justify-center px-6 ${toastAnim.leaving ? 'overlay-out' : 'overlay-in'}`}>
          <div
            className={`rounded-full px-4 py-1.5 text-[12px] ${toastAnim.leaving ? 'pop-out' : 'pop-in'}`}
            style={{ background: 'var(--bg-active)', color: 'var(--ink)', boxShadow: '0 2px 12px rgba(0,0,0,.25)' }}
          >
            {lastToastRef.current}
          </div>
        </div>
      )}
    </div>
  );
}
