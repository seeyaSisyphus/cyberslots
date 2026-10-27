/**
 * piCatalogLoader — chatStore 的 Pi 目录懒加载叶子模块（契约 448：大对象叶子抽取）。
 *
 * 为什么单独成文件：chatStore 是体量棘轮在册的大文件，Pi 目录加载只有
 * 「去重 → IPC → 投影」三步，抽出来可单测且不再增长 store 分支。
 * 失败原因随返回值交给消费点（Pi 设置卡）展示，不塞进全局 store。
 */

import type { PiCatalogSnapshot } from '@shared/ipc';
import type { EngineId, PiConfigModelView } from '@shared/types';

import { rlog } from '../log/logger';

/** 需要一次性只读目录探针的引擎（当前只有 Pi）。**单一真源**：所有消费点
 *  一律调 `needsPiCatalog`，不得再复制一份引擎表（契约 202/450）。 */
const PI_CATALOG_ENGINES: Partial<Record<EngineId, true>> = { pi: true };

export function needsPiCatalog(engine: EngineId | undefined): boolean {
  return !!engine && PI_CATALOG_ENGINES[engine] === true;
}

export interface PiCatalogLoaderSlice {
  piModels: PiConfigModelView[];
}

export interface PiCatalogLoaderDeps {
  get: () => PiCatalogLoaderSlice;
  set: (patch: Partial<PiCatalogLoaderSlice>) => void;
  force?: boolean;
}

/** 进程内单飞（loading 不需要进 store：只有 Pi 设置卡展示本地 loading）。 */
let loading = false;

/** 懒加载 Pi 模型目录：缓存命中直接返回；否则主进程起一次性只读 RPC 探针。
 *  失败不弹全局错误：返回 `{ models: [], error }`，消费点按空目录如实降级。 */
export async function loadPiCatalogAction({
  get,
  set,
  force,
}: PiCatalogLoaderDeps): Promise<PiCatalogSnapshot | undefined> {
  if (loading) return undefined;
  if (!force && get().piModels.length > 0) return undefined;
  loading = true;
  try {
    const snap = await window.cyberslots.piCatalogGet(force);
    if (snap.models.length > 0) set({ piModels: snap.models });
    return snap;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    rlog.warn('chat', 'pi catalog load failed', { force: !!force, error: message });
    return { models: [], error: message };
  } finally {
    loading = false;
  }
}
