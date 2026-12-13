/**
 * Pure second-stage runtime projection selector (`selectRuntimeView`).
 *
 * Merges pure event-folded state (`SessionRuntimeFoldState`) with policy inputs
 * (hidden model filters, model catalog fallbacks, thinking fallbacks, usage seed,
 * live host mirrors, XAgent fields, and fresh turn-elapsed clock sampling) to produce
 * `SessionRuntimeView`.
 *
 * Clocks (`turnElapsedMs`, `settledAgoMs`) are calculated at read time using `now`
 * and never cached inside `SessionRuntimeFoldState`.
 */

import {
  countRunningSwarmTasks,
  hasEngineBackgroundTaskLedger,
  isActiveBackgroundTask,
  isGenericBackgroundTask,
  type BackgroundTaskSnapshot,
  type BackgroundTaskView,
} from './backgroundTask';
import { usesClaudeModelLabels } from './claudeModelLabels';
import { canonicalizeEngineModelId, resolveEngineThinkingFallback } from './engineModelCatalog';
import { filterHiddenSlugs, visibleProviderNames } from './modelCatalog';
import { normalizePermissionMode, permissionModesFor } from './permissionModes';
import type { RemoteBackgroundTask, SessionRuntimeView } from './remote';
import type { SessionRuntimeFoldState } from './sessionRuntimeFold';
import type { PermissionMode, SessionMeta, ShadowRefusal, SwarmSnapshot, TowerSnapshot } from './types';

export interface EffortFallback {
  efforts: string[];
  defaultEffort?: string;
}

export interface RemoteRuntimeSnapFallback {
  models?: { current: string; available: string[] };
  thinking?: { current: string; available: string[]; model?: string };
  modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
}

export type XAgentRuntimeFields = Pick<SessionRuntimeView, 'xagentAskReturnCount'>;

export interface SelectRuntimeViewCtx {
  meta: SessionMeta;
  /** Latest adapter snapshot on SessionManager (fallback when fold lacks event cache). */
  snap?: RemoteRuntimeSnapFallback;
  /** Authoritative background task registry snapshot (fallback on cold connect). */
  bgTasksSnap?: BackgroundTaskSnapshot;
  /** Hydrated catalog model list fallback for this engine. */
  fallbackModels?: readonly string[];
  /** Hidden model slugs configured in settings for this engine. */
  hiddenSlugs: readonly string[];
  /** Display labels for Claude aliases (when `usesClaudeModelLabels(meta.engine)` is true). */
  claudeAliasLabels?: Record<string, string>;
  /** Engine catalog model display labels. */
  catalogLabels?: Record<string, string>;
  /** Engine catalog model -> provider map (e.g. kimi KAP). */
  modelProviders?: Record<string, string>;
  /** Engine catalog provider -> display name map (e.g. opencode). */
  modelProviderNames?: Record<string, string>;
  /** Resolve catalog thinking fallback for `(engine, modelId)`. */
  resolveThinkingFallback: (modelId: string) => EffortFallback | undefined;
  /** Usage fallback from message store seed when no `usage.update` arrived yet. */
  usageFallback?: { used: number; size: number };
  /** Pre-projected subagents view for this session. */
  subagents?: SessionRuntimeView['subagents'];
  /** In-memory bg counts fallback when no `background.status` arrived yet. */
  bgCountsFallback?: { alive: number; pending: number };
  /** In-memory shadow refusal fallback. */
  shadowRefusalFallback?: ShadowRefusal;
  /** In-memory tower snapshot fallback. */
  towerSnapshotFallback?: TowerSnapshot;
  /** In-memory tower running count fallback. */
  towerRunningFallback?: number;
  /** In-memory swarm snapshot fallback. */
  swarmSnapshotFallback?: SwarmSnapshot;
  /** Freshly sampled turn clock (never cached). */
  turnClock?: { ms: number; id: string };
  /** Pre-projected XAgent runtime fields. */
  xagentFields?: XAgentRuntimeFields;
  /** Wall clock timestamp for task elapsed/settled derivations. Defaults to `Date.now()`. */
  now?: number;
}

/** 宿主任务 error 随 `session.runtime` 内联的字符上限（与 settingsProjection 的 REMOTE_BODY_INLINE_MAX 同值）。 */
const REMOTE_RUNTIME_ERROR_INLINE_MAX = 4096;

/** Whitelist-project main-process background tasks to remote-safe summaries. */
export function projectRemoteBackgroundTasks(
  tasks: readonly BackgroundTaskView[],
  now: number = Date.now(),
): RemoteBackgroundTask[] {
  return tasks.filter(isGenericBackgroundTask).map((task) => {
    const active = isActiveBackgroundTask(task);
    const settledAt = task.endedAt ?? task.updatedAt;
    const byClock = active
      ? task.startedAt !== undefined
        ? Math.max(0, now - task.startedAt)
        : undefined
      : task.startedAt !== undefined
        ? Math.max(0, settledAt - task.startedAt)
        : undefined;
    const candidates = [task.elapsedMs, byClock].filter((v): v is number => v !== undefined);
    const elapsedMs = candidates.length > 0 ? Math.max(...candidates) : undefined;
    return {
      id: task.id,
      kind: task.kind,
      status: task.status,
      title: task.title,
      ...(task.subtitle !== undefined ? { subtitle: task.subtitle } : {}),
      ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
      updatedAt: task.updatedAt,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(active ? {} : { settledAgoMs: Math.max(0, now - settledAt) }),
      ...(task.progressText !== undefined ? { progressText: task.progressText } : {}),
      ...(task.eventCount !== undefined ? { eventCount: task.eventCount } : {}),
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
      // 宿主派生任务（XAgent）的失败错误可能极长：超限不随运行时帧下发（TaskCard / session.messageBody 仍可取全文），避免爆帧。
      ...(task.error !== undefined && !(task.owner === 'host' && task.error.length > REMOTE_RUNTIME_ERROR_INLINE_MAX)
        ? { error: task.error }
        : {}),
      ...(task.timedOut !== undefined ? { timedOut: task.timedOut } : {}),
      cancellable: task.cancellable,
      tracking: task.tracking,
      ...(task.owner !== undefined ? { owner: task.owner } : {}),
      ...(task.link?.toolCallId !== undefined ? { toolCallId: task.link.toolCallId } : {}),
      ...(task.link?.messageId !== undefined ? { messageId: task.link.messageId } : {}),
    };
  });
}

function selectThinking(
  fold: SessionRuntimeFoldState,
  ctx: SelectRuntimeViewCtx,
  currentModelId: string,
  modelsCurrent: string,
): SessionRuntimeView['thinking'] {
  let thinking = fold.thinking ?? ctx.snap?.thinking;
  const activeModel = currentModelId || modelsCurrent;
  if (thinking && thinking.model && thinking.model !== activeModel) thinking = undefined;
  if (thinking && !thinking.available.some(Boolean)) thinking = undefined;
  if (!thinking) {
    const resolved = resolveEngineThinkingFallback(
      ctx.meta.engine,
      ctx.resolveThinkingFallback(currentModelId),
      currentModelId,
    );
    if (resolved && resolved.efforts.length > 0) {
      const cur = ctx.meta.effort;
      const current = cur && resolved.efforts.includes(cur)
        ? cur
        : resolved.defaultEffort && resolved.efforts.includes(resolved.defaultEffort)
          ? resolved.defaultEffort
          : '';
      thinking = { current, available: resolved.efforts };
    }
  }
  if (thinking) {
    const explicit = ctx.meta.effort;
    if (explicit && thinking.available.includes(explicit)) {
      thinking = { ...thinking, current: explicit };
    }
  }
  return thinking;
}

/**
 * Pure runtime projection selector (`foldSessionRuntime` -> `SessionRuntimeView`).
 * Preserves `backgroundTasks: undefined` (uninitialized) vs `[]` (authoritative empty).
 */
export function selectRuntimeView(
  fold: SessionRuntimeFoldState,
  ctx: SelectRuntimeViewCtx,
): SessionRuntimeView {
  const { meta, snap, bgTasksSnap, fallbackModels, now = Date.now() } = ctx;
  const cachedModels = fold.models ?? snap?.models;

  const canonicalizeId = (id: string, list: readonly string[]): string =>
    canonicalizeEngineModelId(meta.engine, id, fallbackModels?.length ? fallbackModels : list);
  const canonicalizeList = (list: readonly string[]): string[] =>
    [...new Set(list.map((id) => canonicalizeId(id, list)))];

  const currentModelId = canonicalizeId(meta.modelId, cachedModels?.available ?? []);
  const ensureCurrent = (list: string[]): string[] =>
    list.includes(currentModelId) ? list : [currentModelId, ...list];
  const fallbackWithCurrent = fallbackModels?.length ? ensureCurrent(canonicalizeList(fallbackModels)) : undefined;

  const rawModels = cachedModels
    ? {
        current: cachedModels.current ? canonicalizeId(cachedModels.current, cachedModels.available ?? []) : currentModelId,
        available: cachedModels.available?.length
          ? ensureCurrent(canonicalizeList(cachedModels.available))
          : (fallbackWithCurrent ?? cachedModels.available ?? []),
      }
    : {
        current: currentModelId,
        available: fallbackWithCurrent ?? [currentModelId],
      };

  const models: SessionRuntimeView['models'] = {
    current: rawModels.current,
    available: filterHiddenSlugs(rawModels.available, ctx.hiddenSlugs, meta.modelId),
  };

  const provisional =
    ((!fold.models && !snap?.models) && !fallbackWithCurrent?.length) || models.available.length === 0;
  if (meta.status === 'starting' && provisional) models.pending = true;

  const labels = usesClaudeModelLabels(meta.engine) ? ctx.claudeAliasLabels : ctx.catalogLabels;
  if (labels && Object.keys(labels).length) models.labels = labels;

  // fold.models.catalog 携带运行期 KimiCatalogModel[]（models.update 推送）：
  // 作为未水合窗口期的 providers 兜底，ctx.modelProviders 优先覆盖。
  let mergedProviders = ctx.modelProviders;
  if (fold.models?.catalog?.length) {
    const foldProviders: Record<string, string> = {};
    for (const entry of fold.models.catalog) {
      if (entry.model && entry.provider && !(entry.model in foldProviders)) {
        foldProviders[entry.model] = entry.provider;
      }
    }
    if (Object.keys(foldProviders).length) {
      mergedProviders = mergedProviders ? { ...foldProviders, ...mergedProviders } : foldProviders;
    }
  }

  const visibleIds =
    models.current && !models.available.includes(models.current)
      ? [models.current, ...models.available]
      : models.available;

  if (mergedProviders) {
    const visible: Record<string, string> = {};
    for (const id of visibleIds) {
      const provider = mergedProviders[id];
      if (provider) visible[id] = provider;
    }
    if (Object.keys(visible).length) models.providers = visible;
  }

  const providerNames = visibleProviderNames(visibleIds, mergedProviders, ctx.modelProviderNames);
  if (providerNames) models.providerNames = providerNames;

  const thinking = selectThinking(fold, ctx, currentModelId, models.current);
  const fallbackMode = normalizePermissionMode(meta.engine, meta.permissionMode);

  const bgSnap = fold.backgroundTasks
    ? fold.backgroundTasks
    : bgTasksSnap && bgTasksSnap.structuralRevision > 0
      ? bgTasksSnap
      : undefined;
  const engineBgLedger = hasEngineBackgroundTaskLedger(bgSnap);
  // 仅宿主（XAgent）写过台账且已全量剪枝为空时退回 undefined，不锁死无台账引擎的消息派生与计数兜底。
  const rawBgTasks = bgSnap
    ? engineBgLedger || bgSnap.tasks.length > 0
      ? bgSnap.tasks
      : undefined
    : undefined;
  const swarmRunning = countRunningSwarmTasks(rawBgTasks);
  const backgroundTasks: RemoteBackgroundTask[] | undefined = rawBgTasks
    ? projectRemoteBackgroundTasks(rawBgTasks, now)
    : undefined;

  const retryProjection: SessionRuntimeView['retry'] = fold.retry
    ? {
        ...(fold.retry.turnId !== undefined ? { turnId: fold.retry.turnId } : {}),
        attempt: fold.retry.attempt,
        maxAttempts: fold.retry.maxAttempts,
        phase: fold.retry.phase,
        ...(fold.retry.message !== undefined ? { message: fold.retry.message } : {}),
        ...(fold.retry.nextAt !== undefined ? { nextAt: fold.retry.nextAt } : {}),
        ...(fold.retry.phase === 'waiting' && fold.retry.nextAt !== undefined
          ? { remainingMs: Math.max(0, fold.retry.nextAt - now) }
          : {}),
        ...(fold.retry.reason !== undefined ? { reason: fold.retry.reason } : {}),
        ...(fold.retry.canRetryNow !== undefined ? { canRetryNow: fold.retry.canRetryNow } : {}),
      }
    : undefined;

  return {
    models,
    thinking,
    modes: fold.modes ?? snap?.modes ?? {
      current: fallbackMode,
      available: [...permissionModesFor(meta.engine)],
      planMode: meta.planMode,
    },
    capabilities: meta.capabilities,
    usage: fold.usage ? { used: fold.usage.used, size: fold.usage.size } : ctx.usageFallback,
    goal: fold.goal ?? null,
    retry: retryProjection,
    subagents: ctx.subagents,
    bg: fold.bg ?? ctx.bgCountsFallback ?? { alive: 0, pending: 0 },
    backgroundTasks,
    ...(rawBgTasks !== undefined && !engineBgLedger ? { hasEngineBackgroundLedger: false } : {}),
    shadowRefusal: fold.shadowRefusal ?? ctx.shadowRefusalFallback ?? undefined,
    swarm: fold.swarm,
    tower: fold.tower,
    towerSnapshot: fold.towerSnapshot ?? ctx.towerSnapshotFallback ?? undefined,
    towerRunning: fold.towerRunning ?? ctx.towerRunningFallback ?? 0,
    swarmSnapshot: fold.swarmSnapshot ?? ctx.swarmSnapshotFallback ?? undefined,
    ...(swarmRunning > 0 ? { swarmRunning } : {}),
    turnElapsedMs: ctx.turnClock?.ms,
    turnClockId: ctx.turnClock?.id,
    ...ctx.xagentFields,
  };
}
