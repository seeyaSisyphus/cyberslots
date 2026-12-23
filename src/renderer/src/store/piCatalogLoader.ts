/**
 * piCatalogLoader — chatStore 的 Pi 目录懒加载叶子模块（契约 448：大对象叶子抽取）。
 *
 * 为什么单独成文件：chatStore 是体量棘轮在册的大文件，Pi 目录加载只有
 * 「去重 → IPC → 投影」三步，抽出来可单测且不再增长 store 分支。
 * 失败原因随返回值交给消费点（Pi 设置卡）展示，不塞进全局 store。
 *
 * 在途纪律（R2 P2）：`force` 绝不能被已有请求吞掉。同路径非 force 可 join 当前
 * 请求；force 立即发起新请求并推进代际，旧响应迟到时因代际不匹配不得回写
 * renderer 的 `piModels`。主进程侧再按 CLI 身份键隔离缓存/in-flight。
 */

import type { PiCatalogSnapshot } from '@shared/ipc';
import { engineManifest } from '@shared/engines';
import type { EngineId, PiConfigModelView } from '@shared/types';

import { rlog } from '../log/logger';
import { setPiCatalogRevision } from './piCatalogRevision';

export function needsPiCatalog(engine: EngineId | undefined): boolean {
  return engineManifest(engine)?.usesPiProbeCatalog === true;
}

export interface PiCatalogLoaderSlice {
  piModels: PiConfigModelView[];
  piCatalogLoading?: boolean;
  piCatalogError?: string;
}

export interface PiCatalogLoaderDeps {
  get: () => PiCatalogLoaderSlice;
  set: (patch: Partial<PiCatalogLoaderSlice>) => void;
  force?: boolean;
}

/** 请求代际：只有最新一次请求的响应允许回写 piModels。 */
let requestSeq = 0;
let inflight: { seq: number; promise: Promise<PiCatalogSnapshot | undefined> } | null = null;

/** 懒加载 Pi 模型目录：缓存命中直接返回；否则主进程起一次性只读 RPC 探针。
 *  失败不弹全局错误：返回 `{ models: [], error }`，消费点按空目录如实降级。 */
export async function loadPiCatalogAction({
  get,
  set,
  force,
}: PiCatalogLoaderDeps): Promise<PiCatalogSnapshot | undefined> {
  if (!force && get().piModels.length > 0 && !get().piCatalogError) return undefined;
  // 非 force 的重复请求 join 当前在途（同路径语义由主进程身份键保证）。
  if (!force && inflight) return inflight.promise;
  const fn = window.cyberslots?.piCatalogGet;
  if (typeof fn !== 'function') return undefined;
  const seq = ++requestSeq;
  set({ piCatalogLoading: true });
  const promise = (async (): Promise<PiCatalogSnapshot | undefined> => {
    try {
      if (seq !== requestSeq) return undefined;
      const snap = await fn(!!force);
      // 代际防旧响应回写：A pending → blur B（force）后，A 的迟到结果不得覆盖 B。
      // 身份门：无 `cliIdentity` 的结果不得把旧 authority 的模型当成新路径目录回写；
      // 同 CLI 的旧可靠目录（带 error）仍接受，避免一次失败把已展示目录清空。
      const accept = snap.models.length > 0 && Boolean(snap.cliIdentity);
      if (seq === requestSeq) {
        if (accept) {
          set({ piModels: snap.models });
          setPiCatalogRevision(snap.revision ?? 0);
        }
        if (snap.error) set({ piCatalogError: snap.error });
        else set({ piCatalogError: undefined });
      }
      return snap;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      rlog.warn('chat', 'pi catalog load failed', { force: !!force, error: message });
      if (seq === requestSeq) set({ piCatalogError: message });
      return { models: [], error: message };
    }
  })();
  if (seq === requestSeq) inflight = { seq, promise };
  try {
    return await promise;
  } finally {
    if (inflight?.seq === seq) inflight = null;
    if (seq === requestSeq || !inflight) set({ piCatalogLoading: false });
  }
}

/** 测试用：清空代际/在途（模块级状态不随组件卸载重置）。 */
export function resetPiCatalogLoaderForTest(): void {
  requestSeq = 0;
  inflight = null;
}
