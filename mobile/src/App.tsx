/** App — hash 路由：#pair / #home / #session/:id / #settings（规格 §5.1）。 */

import { useEffect, useState } from 'react';

import { useRemoteStore } from './store/remoteStore';
import PairPage from './pages/PairPage';
import HomePage from './pages/HomePage';
import SessionPage from './pages/SessionPage';
import SettingsPage from './pages/SettingsPage';

type Route = { page: 'pair' } | { page: 'home' } | { page: 'session'; id: string } | { page: 'settings' };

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
  const connState = useRemoteStore((s) => s.connState);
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
    if (!deviceToken && route.page !== 'pair') {
      setRoute({ page: 'pair' });
      location.hash = '#pair';
    }
  }, [deviceToken, hydrated, route.page]);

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

  return (
    <div className="flex h-full flex-col" data-mode="dark">
      <div className="min-h-0 flex-1">{body}</div>

      {/* 底部导航（仅 home；会话页返回键即导航） */}
      {showBottomNav && (
        <div className="flex items-center justify-around px-6 pb-4 pt-1.5" style={{ borderTop: '1px solid var(--line)' }}>
          <button onClick={() => (location.hash = '#settings')} className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>
            设置
          </button>
          <span className="text-[10px]" style={{ color: 'var(--ink-faint)' }}>
            {connState === 'ready' ? '已连接桌面' : '未连接'}
          </span>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div className="pointer-events-none fixed left-0 right-0 top-3 z-50 flex justify-center px-6">
          <div
            className="rounded-full px-4 py-1.5 text-[12px]"
            style={{ background: 'var(--bg-active)', color: 'var(--ink)', boxShadow: '0 2px 12px rgba(0,0,0,.25)' }}
          >
            {toast}
          </div>
        </div>
      )}
    </div>
  );
}
