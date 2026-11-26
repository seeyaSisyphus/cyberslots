import { useCallback, useEffect, useRef, useState } from 'react';
import { isKnownEngineId } from '@shared/types';
import { hasAvailableKnownEngines } from '../../components/EnginePicker';
import type { ClientState } from '../../rpc/client';
import type { EngineInfo, SessionSummary } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';

const ENGINE_LIST_TIMEOUT_MS = 30_000;

export interface UseSessionEnginesParams {
  sessionId: string;
  effectiveArchivedView: boolean;
  connState: ClientState;
  sessionStatus: SessionSummary['status'] | undefined;
  showEnginePicker: boolean;
}

export interface UseSessionEnginesResult {
  engines: EngineInfo[];
  enginesLoading: boolean;
  retryEngines: () => void;
}

/**
 * 会话页可用引擎清单管理：
 *  - 初值继承 `useRemoteStore.engines`（首页已拉取时首帧即就绪）；
 *  - 连接晚到 ready、引擎从 starting 收尾、或打开切换菜单时仍缺可用引擎，自动单飞补拉；
 *  - 30s 超时 + 卸载防竞态 + 显式重试，防止冷启动期抢跑失败后菜单永久空白。
 */
export function useSessionEngines({
  sessionId,
  effectiveArchivedView,
  connState,
  sessionStatus,
  showEnginePicker,
}: UseSessionEnginesParams): UseSessionEnginesResult {
  const [engines, setEngines] = useState<EngineInfo[]>(() => useRemoteStore.getState().engines ?? []);
  const [enginesLoading, setEnginesLoading] = useState(false);

  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const enginesRef = useRef(engines);
  enginesRef.current = engines;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchEngines = useCallback(
    (opts?: { force?: boolean }): Promise<void> => {
      if (effectiveArchivedView) return Promise.resolve();
      if (inFlightRef.current) return inFlightRef.current;
      const force = opts?.force === true;
      setEnginesLoading(true);
      const req = client
        .call<EngineInfo[]>('engine.listAvailable', force ? { force: true } : {}, ENGINE_LIST_TIMEOUT_MS)
        .then((list) => {
          if (!Array.isArray(list)) return;
          const known = list.filter((e) => isKnownEngineId(e.id));
          if (known.length > 0 || !hasAvailableKnownEngines(enginesRef.current)) {
            if (mountedRef.current) setEngines(known);
            if (hasAvailableKnownEngines(known)) {
              useRemoteStore.setState({ engines: known });
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (inFlightRef.current === req) inFlightRef.current = null;
          if (mountedRef.current) setEnginesLoading(false);
        });
      inFlightRef.current = req;
      return req;
    },
    [effectiveArchivedView],
  );

  // 1. 进会话 / 切会话时静默拉取或刷新。
  useEffect(() => {
    if (effectiveArchivedView) return;
    void fetchEngines();
  }, [sessionId, effectiveArchivedView, fetchEngines]);

  // 2. 连接晚于挂载就绪（冷启动 / F5 / 断线恢复）时自动补拉缺失清单。
  useEffect(() => {
    if (effectiveArchivedView || connState !== 'ready') return;
    if (hasAvailableKnownEngines(enginesRef.current)) return;
    void fetchEngines();
  }, [connState, effectiveArchivedView, fetchEngines]);

  // 3. 会话从引擎启动态（starting）完成过渡后，若仍缺可用引擎自动补拉。
  const prevStatusRef = useRef(sessionStatus);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = sessionStatus;
    if (effectiveArchivedView || connState !== 'ready') return;
    if (prev === 'starting' && sessionStatus && sessionStatus !== 'starting' && !hasAvailableKnownEngines(enginesRef.current)) {
      void fetchEngines({ force: enginesRef.current.length > 0 });
    }
  }, [sessionStatus, connState, effectiveArchivedView, fetchEngines]);

  // 4. 打开切换引擎菜单时若仍无可用引擎，按需立即补拉（已有全不可用快照时强制刷新）。
  useEffect(() => {
    if (effectiveArchivedView || !showEnginePicker) return;
    if (hasAvailableKnownEngines(enginesRef.current)) return;
    void fetchEngines({ force: enginesRef.current.length > 0 });
  }, [showEnginePicker, effectiveArchivedView, fetchEngines]);

  const retryEngines = useCallback(() => {
    if (connState !== 'ready') {
      client.ensureForegroundConnection();
    }
    void fetchEngines({ force: true });
  }, [connState, fetchEngines]);

  return { engines, enginesLoading, retryEngines };
}
