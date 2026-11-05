/**
 * continueTurnAction — 渲染层「继续生成」的回落编排（叶子件）。
 *
 * 先试引擎原生续跑（`sessionContinue` IPC → 适配器 `Continuable` facet）；引擎
 * 不支持 / 当前不可续跑时回落**通用**路径：发送一条文本「继续」的用户消息。
 * 失败不升级成错误卡 —— 用户的主操作仍能完成。
 *
 * 收在叶子件：`chatStore` 已接近体量上限（arch-budget 棘轮，契约 452）。
 */
export interface ContinueTurnDeps {
  archived: boolean;
  native: () => Promise<boolean>;
  fallback: () => Promise<unknown>;
  onError: (err: unknown) => void;
}

/** @returns true = 原生续跑已受理；false = 走了回落路径或归档只读。 */
export async function runContinueTurn(deps: ContinueTurnDeps): Promise<boolean> {
  if (deps.archived) return false;
  let native = false;
  try {
    native = await deps.native();
  } catch (err) {
    deps.onError(err);
  }
  if (native) return true;
  await deps.fallback().catch(() => undefined);
  return false;
}
