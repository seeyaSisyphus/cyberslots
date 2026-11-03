import { usePageBack } from '../hooks/useBackIntercept';
import { canAdoptMobileSearch, canRestoreMobileSearch, rebaseSearchReturn } from '@shared/searchReturn';
import { useSearchReturnStore } from '../services/searchReturn';
export { useBackIntercept } from '../hooks/useBackIntercept';

export function useSessionSearchReturn(sessionId: string, archived: boolean): (options?: { replace?: boolean }) => void {
  const snapshot = useSearchReturnStore((s) => s.snapshot);
  const goBack = (options?: { replace?: boolean }): void => {
    const snapshot = useSearchReturnStore.getState().snapshot;
    if (canRestoreMobileSearch(snapshot, sessionId)) {
      const surface = snapshot?.surface === 'mobile-archive' ? 'mobile-archive' : 'mobile-home';
      // 系统 popstate 到达时浏览器已退到搜索帧；只有按钮尚未 traversal 才需主动 back。
      if (!canAdoptMobileSearch(snapshot, surface, history.state)) history.back();
      return;
    }
    useSearchReturnStore.getState().set(null);
    const hash = archived ? '#archive' : '#home';
    if (options?.replace) {
      history.replaceState(null, '', hash);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    } else location.hash = hash;
  };
  usePageBack(canRestoreMobileSearch(snapshot, sessionId), goBack);
  return goBack;
}

export function replaceSessionRoute(previousId: string, nextId: string): void {
  const store = useSearchReturnStore.getState();
  store.set(rebaseSearchReturn(store.snapshot, previousId, nextId));
  history.replaceState(null, '', `#session/${nextId}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}
