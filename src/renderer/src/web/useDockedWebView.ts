/**
 * useDockedWebView — WebBrowserPanel 连接 DockedWebViewController 的薄 Hook。
 *
 * 面板只负责登记占位 div 与消费冻帧快照，不再直接调用 webSetBounds / webFreezeFrame，
 * 也不订阅 sidebarCollapsed / sidebarWidth。
 */

import { useLayoutEffect, useSyncExternalStore, type RefObject } from 'react';

import {
  dockedWebViewController,
  EMPTY_FREEZE_SNAPSHOT,
  type FreezeSnapshot,
} from './dockedWebViewController';

export interface UseDockedWebViewOptions {
  sessionId: string;
  boxRef: RefObject<HTMLElement | null>;
  resetKey: string;
  enabled: boolean;
  /** 故障占位顶替时 boxRef 为 null，但仍需登记宿主以触发 hidden-immediate；恢复后 re-attach 真实节点。 */
  blocking: boolean;
}

export function useDockedWebView({
  sessionId,
  boxRef,
  resetKey,
  enabled,
  blocking,
}: UseDockedWebViewOptions): FreezeSnapshot {
  useLayoutEffect(() => {
    if (!enabled) return;
    const el = blocking ? null : boxRef.current;
    dockedWebViewController.attachHost(sessionId, el, resetKey);
    return () => {
      dockedWebViewController.detachHost(sessionId, el);
    };
    // resetKey 由下方独立 effect 原地更新，避免切 tab 时触发 detachHost/re-attach。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, enabled, blocking, boxRef]);

  useLayoutEffect(() => {
    if (!enabled) return;
    dockedWebViewController.updateResetKey(sessionId, resetKey);
  }, [sessionId, resetKey, enabled]);

  return useSyncExternalStore(
    dockedWebViewController.subscribe,
    () => (enabled ? dockedWebViewController.getFreezeSnapshot(sessionId) : EMPTY_FREEZE_SNAPSHOT),
    () => EMPTY_FREEZE_SNAPSHOT,
  );
}
