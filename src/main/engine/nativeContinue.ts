/**
 * nativeContinue — 主进程侧「原生继续生成」的统一编排（叶子件）。
 *
 * 只做三件事：归档/忙态门禁、懒启动 runtime、调用实现了 `Continuable` facet 的
 * 适配器。能力判据是**实例方法存在性**（facet 形态下的能力面单一真源）；UI 侧
 * 永远先试原生、失败回落文本「继续」，故不需要额外的能力快照位。
 *
 * 收在叶子件：`SessionManager` 已接近体量上限（arch-budget 棘轮，契约 452）。
 */
import { asContinuable, type Continuable, type EngineAdapter } from './EngineAdapter';

export interface NativeContinueDeps {
  /** 已归档只读（`SessionMeta.archived` 是可缺省字段，故这里也接受 undefined）。 */
  archived?: boolean;
  status: string;
  ensureRuntime: () => Promise<void>;
  adapter: () => (EngineAdapter & Partial<Continuable>) | undefined;
  onError: (err: unknown) => void;
}

/**
 * @returns true = 引擎已受理并起跑；false = 不支持 / 不可续跑 / 启动失败。
 */
export async function requestNativeContinue(deps: NativeContinueDeps): Promise<boolean> {
  if (deps.archived === true) return false;
  if (deps.status === 'running' || deps.status === 'awaiting') return false;
  try {
    await deps.ensureRuntime();
    const continuable = asContinuable(deps.adapter());
    if (!continuable) return false;
    return await continuable.continueTurn();
  } catch (err) {
    deps.onError(err);
    return false;
  }
}
