/**
 * engineConfigsRefresh — 引擎配置快照请求代际/in-flight 的叶子模块（契约 448）。
 *
 * 为什么单独成文件：chatStore 是体量棘轮在册的大文件；快照读取的代际/合流逻辑
 * 与 store 字段应用解耦后，store 只保留 apply 回调，避免迟到 A 快照清掉已完成的 B。
 */

import type { EngineConfigsSnapshot } from '@shared/types';

export interface EngineConfigsRefreshResult {
  snap: EngineConfigsSnapshot;
  /** 该响应是否已被更新的请求超越（store 不应用，消费方也不应 setSnap）。 */
  stale: boolean;
}

export interface EngineConfigsRefreshDeps {
  force?: boolean;
  getSnap: () => Promise<EngineConfigsSnapshot>;
  /** 仅在当前代际时调用（旧响应不得覆盖新快照）。 */
  apply: (snap: EngineConfigsSnapshot) => void;
}

let inflight: Promise<EngineConfigsRefreshResult> | null = null;
let requestSeq = 0;

export function refreshEngineConfigsTrackedAction({
  force,
  getSnap,
  apply,
}: EngineConfigsRefreshDeps): Promise<EngineConfigsRefreshResult> {
  // 非 force 的并发调用 join 当前请求；force 必须发起新请求并推进代际。
  if (!force && inflight) return inflight;
  const seq = ++requestSeq;
  const promise = (async (): Promise<EngineConfigsRefreshResult> => {
    const snap = await getSnap();
    const stale = seq !== requestSeq;
    if (!stale) apply(snap);
    return { snap, stale };
  })();
  inflight = promise;
  // 只有仍是当前 in-flight 时才清（旧请求的 finally 不得清掉新请求）。
  void promise
    .finally(() => {
      if (inflight === promise) inflight = null;
    })
    .catch(() => undefined);
  return promise;
}

/** 测试用：清空代际/in-flight（模块级状态不随组件卸载重置）。 */
export function resetEngineConfigsRequestStateForTest(): void {
  inflight = null;
  requestSeq = 0;
}
