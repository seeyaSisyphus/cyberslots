import { resolveCodexCatalogForSession } from '@shared/codexProvider';
import { isContextOverflow } from '@shared/contextWindowNotice';
import { engineManifest, type EngineModelCatalogSource } from '@shared/engines';
import type { EngineId, KimiCatalogModel } from '@shared/types';

import type { ChatState } from './chatStoreTypes';
import { antigravityMetadataModelsForSession } from './antigravityCatalogLoader';
import { CTX_OVERFLOW_DISMISS_KEY, persistDismissMap } from './dismissMap';
import { getEngineConfigsSnapshot } from './engineConfigsSnapshot';

type SetFn = (fn: (s: ChatState) => Partial<ChatState>) => void;
type GetFn = () => ChatState;

export type ModelContextWindowSource = Pick<
  ChatState,
  'codexCatalog' | 'kimiModels' | 'opencodeCatalog' | 'ompCatalog' | 'dshCatalog' | 'piModels' | 'antigravityModels'
> &
  Partial<Pick<ChatState, 'antigravitySlotModels' | 'antigravityActiveSlotModels' | 'codexProviderCatalogs'>>;

/** 引擎+模型 → 目录里声明的上下文窗口大小（token）。目录无此模型或未声明
 *  窗口时返回 undefined（保持原值，等引擎 usage 回推）。 */
export function contextWindowForModel(
  snap: ModelContextWindowSource,
  engine: EngineId | undefined,
  modelId: string,
  kimiCatalog?: ReadonlyArray<KimiCatalogModel>,
  antigravityAccountSlot?: number,
  codexProviderId?: string,
): number | undefined {
  if (!modelId || !engine) return undefined;
  const source = engineManifest(engine)?.modelCatalogSource;
  if (!source) return undefined;
  const agyModels = antigravityMetadataModelsForSession(
    {
      antigravityModels: snap.antigravityModels,
      antigravitySlotModels: snap.antigravitySlotModels ?? {},
      antigravityActiveSlotModels: snap.antigravityActiveSlotModels ?? [],
    },
    antigravityAccountSlot,
  );
  const readers: Record<EngineModelCatalogSource, () => number | undefined> = {
    'kimi-catalog': () => kimiCatalog?.find((m) => m.model === modelId)?.maxContextSize ?? snap.kimiModels.find((m) => m.alias === modelId)?.maxContextSize,
    'omp-catalog': () => snap.ompCatalog?.models?.find((m) => m.slug === modelId)?.contextWindow,
    'opencode-catalog': () => snap.opencodeCatalog?.models?.find((m) => m.slug === modelId)?.contextWindow,
    'dsh-catalog': () => snap.dshCatalog?.models?.find((m) => m.slug === modelId)?.contextWindow,
    'pi-probe': () => snap.piModels.find((m) => m.slug === modelId)?.contextWindow,
    'antigravity-probe': () =>
      agyModels.find((m) => m.slug === modelId)?.contextWindow ??
      snap.antigravityModels.find((m) => m.slug === modelId)?.contextWindow,
    'codex-config': () =>
      resolveCodexCatalogForSession({
        engine,
        sessionProviderId: codexProviderId,
        codexSnap: getEngineConfigsSnapshot()?.codex,
        codexProviderCatalogs: snap.codexProviderCatalogs,
        globalCatalog: snap.codexCatalog,
      }).catalog.find((c) => c.slug === modelId)?.contextWindow,
    'claude-aliases': () => undefined,
  };
  return readers[source]();
}


/** 模型切换后立即把 ContextRing/ContextBar 的窗口大小同步到新模型。引擎侧
 *  usage.update 要等下个回合才带新模型的 size（codex/opencode/omp/claude 的
 *  setModel 都不发 usage），期间圆圈占比会停留在旧模型窗口——短→长切换的
 *  体感就是「没更新」。目录已知新窗口且 usage 已存在时更新 size（used 是真实
 *  已用 token，不受切换影响）；目录未知则保持原值，等引擎下个回合回推。
 *  超窗提示是**派生状态**：双端输入框上方行条按 `@shared/contextWindowNotice`
 *  的 `isContextOverflow` 实时显隐（切回大窗口即消失），主进程与渲染层都
 *  不再往消息流写「已超过新模型窗口」公告。 */
export function syncUsageContextWindow(
  get: GetFn,
  set: SetFn,
  sessionId: string,
  modelId: string,
): void {
  const s = get();
  const usage = s.ui[sessionId]?.usage;
  if (!usage || usage.size <= 0) return;
  const meta = s.sessions.find((m) => m.id === sessionId);
  if (!meta) return;
  const size = contextWindowForModel(
    s,
    meta.engine,
    modelId,
    s.ui[sessionId]?.models.catalog,
    meta.antigravityAccountSlot,
    meta.codexProviderId,
  );
  if (!size || size <= 0 || size === usage.size) return;
  set((state) => ({
    ui: {
      ...state.ui,
      [sessionId]: { ...state.ui[sessionId]!, usage: { ...usage, size } },
    },
  }));
  clearOverflowDismissIfResolved(set, get, sessionId, { used: usage.used, size });
}

/** 超窗状态解除即清关闭记忆：换回大窗口模型 / 压缩完成之后，用户此前对这条
 *  提示的「已读」不再有意义 —— 之后再次超窗是新事件、必须重新提示。
 *  每一处 usage 写入后调用（状态由 used/size 实时派生，见 @shared/contextWindowNotice）。
 *
 *  **只在窗口已知（size>0）且已不再超窗时才清**：size=0 是「窗口未知」而非
 *  「状态解除」，清掉会让同一状态（窗口恢复上报后签名依旧相同）重新弹一遍
 *  —— 与 ShadowGitRail 的「同原因同规模 = 同一状态」关闭语义相悖。 */
export function clearOverflowDismissIfResolved(
  set: SetFn,
  get: GetFn,
  sessionId: string,
  usage: { used: number; size: number } | undefined,
  forceClear = false,
): void {
  if (!forceClear) {
    if (!usage || !(usage.size > 0)) return;
    if (isContextOverflow(usage.used, usage.size)) return;
  }
  if (get().dismissedContextOverflow[sessionId] === undefined) return;
  const next = { ...get().dismissedContextOverflow, [sessionId]: undefined };
  persistDismissMap(CTX_OVERFLOW_DISMISS_KEY, next);
  set(() => ({ dismissedContextOverflow: next }));
}
