/**
 * qoderCatalogLoader — chatStore 的 Qoder 目录懒加载叶子模块（契约 448）。
 *
 * 与 piCatalogLoader 同纪律：force 不被已有请求吞掉；代际防旧响应回写；
 * 失败原因随返回值交给消费点展示，不塞全局错误。
 */

import type { QoderCatalogSnapshot } from '@shared/ipc';
import type { EngineId, QoderCatalogModelView } from '@shared/types';

import { rlog } from '../log/logger';

/** 需要一次性 ACP 目录探针的引擎（当前只有 Qoder）。单一真源。 */
const QODER_CATALOG_ENGINES: Partial<Record<EngineId, true>> = { qoder: true };

export function needsQoderCatalog(engine: EngineId | undefined): boolean {
  return !!engine && QODER_CATALOG_ENGINES[engine] === true;
}

export interface QoderCatalogLoaderSlice {
  qoderModels: QoderCatalogModelView[];
}

export interface QoderCatalogLoaderDeps {
  get: () => QoderCatalogLoaderSlice;
  set: (patch: Partial<QoderCatalogLoaderSlice>) => void;
  force?: boolean;
}

let requestSeq = 0;
let inflight: { seq: number; promise: Promise<QoderCatalogSnapshot | undefined> } | null = null;
/** 上次**成功**写入目录的时刻。渲染层缓存不再是「一次写入永久有效」：
 *  用户新增自定义 provider 后，主进程按 `~/.qoder/settings.json` 指纹判定缓存失效
 *  并重探；渲染层若一直短路（`qoderModels.length > 0` → return），连那次 IPC 都不发，
 *  桌面就永远看不到新 provider（手机端走活会话 runtime 快照所以不受影响）。
 *  TTL 内仍短路，避免选择器每次打开都起一次探针进程。 */
let lastLoadedAt = 0;
export const QODER_CATALOG_TTL_MS = 30_000;

/** 测试用：复位 TTL 记账。 */
export function resetQoderCatalogTtlForTest(): void {
  lastLoadedAt = 0;
}

/** 懒加载 Qoder 模型目录：缓存命中直接返回；否则主进程起一次性 ACP 探针。 */
export async function loadQoderCatalogAction({
  get,
  set,
  force,
}: QoderCatalogLoaderDeps): Promise<QoderCatalogSnapshot | undefined> {
  if (!force && get().qoderModels.length > 0 && Date.now() - lastLoadedAt < QODER_CATALOG_TTL_MS) return undefined;
  if (!force && inflight) return inflight.promise;
  const seq = ++requestSeq;
  const promise = (async (): Promise<QoderCatalogSnapshot | undefined> => {
    try {
      const snap = await window.cyberslots.qoderCatalogGet(!!force);
      const accept = snap.models.length > 0 && Boolean(snap.cliIdentity);
      if (seq === requestSeq && accept) {
        set({ qoderModels: snap.models });
        lastLoadedAt = Date.now();
      }
      return snap;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      rlog.warn('chat', 'qoder catalog load failed', { force: !!force, error: message });
      return { models: [], error: message };
    }
  })();
  inflight = { seq, promise };
  try {
    return await promise;
  } finally {
    if (inflight?.seq === seq) inflight = null;
  }
}

/** 测试用：清空代际/在途。 */
export function resetQoderCatalogLoaderForTest(): void {
  requestSeq = 0;
  inflight = null;
  lastLoadedAt = 0;
}
