/**
 * sidechatPromote — Sidechat 一键转正为挂在原父会话下的正式 fork（保留原只读 sidechat 不关闭）。
 *
 * 从 `SessionSwitchCoordinator` 抽离的 cohesive 叶子模块（守 arch-budget-guard 棘轮）：
 *  - 硬校验 sidechat === true 与宿主谱系（不放宽通用 forkSession 闸口，契约 705）；
 *  - 全 8 引擎强制 seedOnly 并跳过 ensureRuntime(src)，彻底杜绝只读态/逐轮约束残留与源进程副作用；
 *  - 源有 worktree 时走 worktree.forkFrom 建独立检出（失败回滚清理会话、消息库与检出）；
 *  - 忙态与空 sidechat 均拒止。
 */
import { randomUUID } from 'node:crypto';
import { antigravityAccountPoolSupported, formatAntigravityAccountLabel } from '@shared/antigravity';
import { engineSupportsSessionProviderSwitch } from '@shared/codexProvider';
import { normalizePermissionMode } from '@shared/permissionModes';
import type { EngineId, SessionMeta, SessionWorktree, UnifiedMessage } from '@shared/types';
import { hasHistorySeedBody, hasSubstantiveSidechatMessages } from '@shared/sidechat';
import { AppCodedError } from '../../app/appResult';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { isSameWorkspacePath } from '../../workspace/workspacePaths';
import { resolveAntigravitySlotModelFallback } from '../engineCatalogFacade';
import {
  fitHandoverHistoryForWindow,
  resolveCompactedHistory,
} from '../compactionHistory';
import { prepareHandoverDocuments } from '../handoverDocuments';
import { estimateSeedTokens } from '../historySeed';
import { assertPromotableSidechat } from './sessionAccessGuard';
import type { SwitchHost } from './sessionSwitchCoordinator';
import type { LiveSession } from './sessionTypes';

export interface SidechatPromoteDeps {
  readonly host: SwitchHost;
  resolveInheritedAntigravitySlot: (
    meta: SessionMeta,
    targetEngine: EngineId,
    targetModel?: string,
  ) => { slot: SessionMeta['antigravityAccountSlot']; changed: boolean };
  handoverHistorySnapshot: (
    sessionId: string,
    fallbackModel: string,
  ) => { raw: UnifiedMessage[]; recovered: UnifiedMessage[] };
  forkWindowFor: (
    engine: EngineId,
    modelId: string,
    persistedWindow?: number,
    codexProviderId?: string,
  ) => Promise<number | undefined>;
  hydrateUnfinishedSubagents: (sessionId: string, messages: UnifiedMessage[]) => UnifiedMessage[];
  inheritedBranchTitle: (meta: SessionMeta) => string;
}

function assertPromoteConfigUnchanged(
  meta: SessionMeta,
  snapshot: {
    readonly modelId: string | undefined;
    readonly effort: SessionMeta['effort'];
    readonly codexProviderId: string | undefined;
    readonly antigravityAccountSlot: SessionMeta['antigravityAccountSlot'];
  },
  sidechatId: string,
): void {
  const currentProviderId = meta.codexProviderId?.trim() || undefined;
  if (
    meta.modelId !== snapshot.modelId ||
    meta.effort !== snapshot.effort ||
    currentProviderId !== snapshot.codexProviderId ||
    meta.antigravityAccountSlot !== snapshot.antigravityAccountSlot
  ) {
    throw new AppCodedError(
      'conflict',
      L('Sidechat 配置在转正期间已变更，请重试', 'Sidechat settings changed during promotion — please retry'),
      { sessionId: sidechatId, reason: 'conflict' },
    );
  }
}

export function assertSidechatPromoteIdle(host: SwitchHost, sidechatId: string, src: LiveSession): void {
  const busyStatus =
    src.meta.status === 'running' ||
    src.meta.status === 'awaiting' ||
    src.meta.status === 'starting';
  const blocked =
    busyStatus ||
    host.hasPendingWork(sidechatId, true, false) ||
    host.compactingSessions.has(sidechatId) ||
    Boolean(host.isUndoing?.(sidechatId)) ||
    Boolean(host.isClosing?.(sidechatId)) ||
    Boolean(host.isHandovering?.(sidechatId)) ||
    Boolean(host.isProviderHandovering?.(sidechatId)) ||
    Boolean(host.isWorktreeOpBlocking?.(sidechatId)) ||
    Boolean(host.isSessionBusy?.(sidechatId));
  if (blocked) {
    throw new AppCodedError(
      'busy',
      L(
        'Sidechat 正在执行或处理中，请完成后再转正',
        'Sidechat is currently busy — wait for it to finish before promoting',
      ),
      { sessionId: sidechatId, reason: 'busy' },
    );
  }
}

export function recordPromoteOpResult(
  store: Map<string, { sidechatId: string; sessionId: string }>,
  opId: string,
  sidechatId: string,
  sessionId: string,
): void {
  if (!store.has(opId) && store.size >= 256) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(opId, { sidechatId, sessionId });
}

export interface SidechatPromoteInflightEntry {
  readonly promise: Promise<SessionMeta>;
  readonly opIds: Set<string>;
  resolvedSessionId?: string;
}

export interface SidechatPromoteCoordinatorState {
  readonly inflight: Map<string, SidechatPromoteInflightEntry>;
  readonly inflightOpIds: Map<string, string>;
  readonly opResults: Map<string, { sidechatId: string; sessionId: string }>;
}

function normalizePromoteOpId(opId: unknown): string | undefined {
  if (opId === undefined) return undefined;
  if (typeof opId !== 'string') {
    throw new AppCodedError('invalid-params', L('操作 ID 必须是字符串', 'Operation ID must be a string'), {
      reason: 'invalid-op-id',
    });
  }
  if (!opId.trim() || opId.length > 64) {
    throw new AppCodedError('invalid-params', L('操作 ID 不能为空且长度不能超过 64', 'Operation ID must be non-empty and at most 64 characters'), {
      reason: 'invalid-op-id',
    });
  }
  return opId.trim();
}

/**
 * Sidechat 转正入口：按 opId 幂等恢复 + 跨会话在飞碰撞检测 + 按 sidechatId 单飞合流（合流的所有 opId 一并入账）。
 */
export async function promoteSidechatEntry(
  deps: SidechatPromoteDeps,
  state: SidechatPromoteCoordinatorState,
  sidechatId: string,
  opId?: string,
): Promise<SessionMeta> {
  const normalizedOpId = normalizePromoteOpId(opId);
  if (normalizedOpId) {
    const prev = state.opResults.get(normalizedOpId);
    if (prev && prev.sidechatId !== sidechatId) {
      throw new AppCodedError(
        'conflict',
        L('操作 ID 已被其他会话使用', 'Operation ID already used for another session'),
        { reason: 'conflict' },
      );
    }
    if (prev) {
      const existing = deps.host.sessions.get(prev.sessionId)?.meta;
      if (existing) return existing;
    }
    const inflightOwner = state.inflightOpIds.get(normalizedOpId);
    if (inflightOwner && inflightOwner !== sidechatId) {
      throw new AppCodedError(
        'conflict',
        L('操作 ID 正在被其他会话使用', 'Operation ID is currently in use by another session'),
        { reason: 'conflict' },
      );
    }
  }
  const existingInflight = state.inflight.get(sidechatId);
  if (existingInflight) {
    if (normalizedOpId) {
      if (existingInflight.resolvedSessionId && deps.host.sessions.has(existingInflight.resolvedSessionId)) {
        // 已同步写入 opResults 并 return，但 .finally() 尚未微任务清出 inflight：当场补记该 opId，防丢失入账。
        recordPromoteOpResult(state.opResults, normalizedOpId, sidechatId, existingInflight.resolvedSessionId);
      } else if (!existingInflight.resolvedSessionId) {
        existingInflight.opIds.add(normalizedOpId);
        state.inflightOpIds.set(normalizedOpId, sidechatId);
      }
    }
    return existingInflight.promise;
  }
  const opIds = new Set<string>();
  if (normalizedOpId) {
    opIds.add(normalizedOpId);
    state.inflightOpIds.set(normalizedOpId, sidechatId);
  }
  const liveEntry: SidechatPromoteInflightEntry = { promise: undefined!, opIds };
  const promise = runPromoteSidechat(deps, sidechatId, opIds, state.opResults, (resolvedId) => {
    liveEntry.resolvedSessionId = resolvedId;
  }).finally(() => {
    if (state.inflight.get(sidechatId) === liveEntry) {
      state.inflight.delete(sidechatId);
    }
    for (const id of opIds) {
      if (state.inflightOpIds.get(id) === sidechatId) {
        state.inflightOpIds.delete(id);
      }
    }
  });
  Object.assign(liveEntry, { promise });
  state.inflight.set(sidechatId, liveEntry);
  return promise;
}

export async function runPromoteSidechat(
  deps: SidechatPromoteDeps,
  sidechatId: string,
  opIds: ReadonlySet<string>,
  opResults: Map<string, { sidechatId: string; sessionId: string }>,
  onResolved?: (sessionId: string) => void,
): Promise<SessionMeta> {
  const { host } = deps;
  const src = host.sessions.get(sidechatId);
  if (!src) {
    throw new AppCodedError(
      'not-found',
      L('未找到对应的 Sidechat 分支', 'Sidechat branch not found'),
      { sessionId: sidechatId },
    );
  }
  assertPromotableSidechat(src.meta);

  const hostParentId = src.meta.parentId;
  const hostParent = hostParentId ? host.sessions.get(hostParentId) : undefined;
  if (!hostParent || hostParent.meta.sidechat || hostParent.meta.raceId || hostParent.meta.derivedKind) {
    throw new AppCodedError(
      'not-found',
      L('原父对话已不存在，无法转正为分支', 'Parent conversation no longer exists — cannot promote as a fork'),
      { sessionId: sidechatId, parentId: hostParentId, reason: 'parent-not-found' },
    );
  }

  assertSidechatPromoteIdle(host, sidechatId, src);

  const seedCount = src.meta.forkSeedCount ?? 0;
  if (
    !hasSubstantiveSidechatMessages(host.getMessages(sidechatId).slice(seedCount)) &&
    typeof host.getHydratedMessagesAsync === 'function'
  ) {
    await host.getHydratedMessagesAsync(sidechatId);
  }
  if (!hasSubstantiveSidechatMessages(host.getMessages(sidechatId).slice(seedCount))) {
    throw new AppCodedError(
      'invalid-params',
      L('空 Sidechat 不能转正，请先发送一条消息', 'Cannot promote an empty Sidechat — send a message first'),
      { sessionId: sidechatId, reason: 'empty-sidechat' },
    );
  }

  const id = randomUUID();
  const inheritedSlot = deps.resolveInheritedAntigravitySlot(src.meta, src.meta.engine, src.meta.modelId);
  let branchFallback: ReturnType<typeof resolveAntigravitySlotModelFallback>;
  if (antigravityAccountPoolSupported(src.meta.engine) && inheritedSlot.slot !== undefined && src.meta.modelId) {
    const recovery = host.agyRecovery;
    const cliPath = host.settings.get().antigravityCliPath;
    branchFallback = resolveAntigravitySlotModelFallback({
      cliPath,
      targetSlot: inheritedSlot.slot,
      modelId: src.meta.modelId,
      effort: src.meta.effort,
      preferredModelId: host.settings.get().engineDefaults?.[src.meta.engine]?.modelId,
      isSlotModelUnavailable: recovery?.isSlotModelUnavailable
        ? (target, model) => recovery.isSlotModelUnavailable!(target, model)
        : undefined,
    });
  }
  const branchModel = branchFallback?.toModelId ?? src.meta.modelId;
  const rawBranchEffort = branchFallback?.toEffort ?? src.meta.effort;
  const branchEffort =
    antigravityAccountPoolSupported(src.meta.engine) && inheritedSlot.slot !== undefined && rawBranchEffort
      ? (host.agyRecovery?.clampEffortForSlot?.(inheritedSlot.slot, branchModel, rawBranchEffort) ?? rawBranchEffort)
      : rawBranchEffort;
  const configSnapshot = {
    modelId: src.meta.modelId,
    effort: src.meta.effort,
    codexProviderId: src.meta.codexProviderId?.trim() || undefined,
    antigravityAccountSlot: src.meta.antigravityAccountSlot,
  };

  const { recovered: history } = deps.handoverHistorySnapshot(sidechatId, branchModel);
  if (!hasSubstantiveSidechatMessages(history.slice(seedCount))) {
    throw new AppCodedError(
      'invalid-params',
      L('空 Sidechat 不能转正，请先发送一条消息', 'Cannot promote an empty Sidechat — send a message first'),
      { sessionId: sidechatId, reason: 'empty-sidechat' },
    );
  }

  let forkedWorktree: SessionWorktree | undefined;
  let forkedWarnings: string[] = [];
  let cwd = src.meta.cwd;
  let workspaceRoots = src.meta.workspaceRoots;
  if (src.meta.worktree) {
    const fk = await host.worktree.forkFrom(src.meta.worktree, src.meta.engine);
    forkedWorktree = fk.worktree;
    forkedWarnings = fk.warnings;
    const translate = (p: string): string => fk.pathMap.find((m) => isSameWorkspacePath(m.from, p))?.to ?? p;
    cwd = translate(cwd);
    workspaceRoots = workspaceRoots?.map(translate);
  }

  let createdInserted = false;
  try {
    // 慢速 worktree.forkFrom 后复核源/宿主仍存活且源仍空闲，防中途删除或并发开跑产生孤儿/脏分支。
    const liveSrc = host.sessions.get(sidechatId);
    if (!liveSrc) {
      throw new AppCodedError('not-found', L('Sidechat 分支已关闭', 'Sidechat branch was closed'), { sessionId: sidechatId });
    }
    assertPromotableSidechat(liveSrc.meta);
    assertSidechatPromoteIdle(host, sidechatId, liveSrc);
    assertPromoteConfigUnchanged(liveSrc.meta, configSnapshot, sidechatId);
    const liveHost = host.sessions.get(hostParent.meta.id);
    if (!liveHost || liveHost.meta.sidechat || liveHost.meta.raceId || liveHost.meta.derivedKind) {
      throw new AppCodedError(
        'not-found',
        L('原父对话已不存在，无法转正为分支', 'Parent conversation no longer exists — cannot promote as a fork'),
        { sessionId: sidechatId, parentId: hostParent.meta.id, reason: 'parent-not-found' },
      );
    }

    if (forkedWorktree) {
      await host.worktree.markOwnership(forkedWorktree, { sessionId: id, engine: liveSrc.meta.engine }).catch((err) => {
        log.warn('worktree', 'ownership mark failed on sidechat promote', { sessionId: id }, err instanceof Error ? err : undefined);
      });
    }

    // 全 8 引擎强制文本种子 + 全新引擎会话（跳过 ensureRuntime / fileFork / native fork / lazy fork）。
    const effectiveHistory = (
      await resolveCompactedHistory(liveSrc.meta, history, (sid) => host.sessions.get(sid)?.meta)
    ).messages;
    const forkWindow = await deps.forkWindowFor(
      liveSrc.meta.engine,
      branchModel,
      // branchFallback 切换到不同模型时不得复用旧模型 contextWindow（防按旧窗口误裁剪 seed）。
      branchFallback ? undefined : liveSrc.meta.contextWindow,
      liveSrc.meta.codexProviderId,
    );
    const forkSeedSource = deps.hydrateUnfinishedSubagents(sidechatId, effectiveHistory);
    const forkSeedHistory = (await prepareHandoverDocuments(forkSeedSource, new Set())).messages;
    const forkSeed = fitHandoverHistoryForWindow(forkSeedHistory, forkWindow, liveSrc.meta.engine).stats;
    const validSeedText = forkSeed?.text && hasHistorySeedBody(forkSeed.text) ? forkSeed.text : undefined;
    // 二次异步准备（resolveCompactedHistory / forkWindowFor / prepareHandoverDocuments）后再次复核存活与忙态，
    // 防非 worktree 分支或慢窗口解析期间源被删、开跑、配置漂移或父对话被删，抛出后统一走 catch 清理 forkedWorktree。
    const finalSrc = host.sessions.get(sidechatId);
    if (!finalSrc) {
      throw new AppCodedError('not-found', L('Sidechat 分支已关闭', 'Sidechat branch was closed'), { sessionId: sidechatId });
    }
    assertPromotableSidechat(finalSrc.meta);
    assertSidechatPromoteIdle(host, sidechatId, finalSrc);
    assertPromoteConfigUnchanged(finalSrc.meta, configSnapshot, sidechatId);
    // branchFallback 切换到不同模型且新窗口解析失败时不得回落旧模型 contextWindow。
    const contextWindow = branchFallback
      ? forkWindow
      : (finalSrc.meta.contextWindow ?? forkWindow);
    const finalHost = host.sessions.get(hostParent.meta.id);
    if (!finalHost || finalHost.meta.sidechat || finalHost.meta.raceId || finalHost.meta.derivedKind) {
      throw new AppCodedError(
        'not-found',
        L('原父对话已不存在，无法转正为分支', 'Parent conversation no longer exists — cannot promote as a fork'),
        { sessionId: sidechatId, parentId: hostParent.meta.id, reason: 'parent-not-found' },
      );
    }
    const now = Date.now();
    const meta: SessionMeta = {
      id,
      engine: finalSrc.meta.engine,
      antigravityAccountSlot: inheritedSlot.slot,
      ...(engineSupportsSessionProviderSwitch(finalSrc.meta.engine) && finalSrc.meta.codexProviderId?.trim()
        ? { codexProviderId: finalSrc.meta.codexProviderId.trim() }
        : {}),
      cwd,
      chatMode: finalSrc.meta.chatMode,
      workspaceId: finalSrc.meta.workspaceId,
      workspaceRoots,
      ...(forkedWorktree ? { worktree: forkedWorktree } : {}),
      modelId: branchModel,
      effort: branchEffort,
      agentPreset: finalSrc.meta.agentPreset,
      subagentOverrides: finalSrc.meta.subagentOverrides,
      permissionMode: normalizePermissionMode(finalSrc.meta.engine, host.settings.get().defaultPermissionMode),
      planMode: false,
      engineSessionId: undefined,
      forkPendingFromId: undefined,
      forkPendingLastTurnId: undefined,
      nativeHandoverPending: undefined,
      title: `⑂ ${deps.inheritedBranchTitle(finalHost.meta)}`,
      parentId: finalHost.meta.id,
      sidechat: undefined,
      chained: undefined,
      ...(validSeedText
        ? { contextSeed: validSeedText, contextSeedIsHandover: true, branchSeedTokens: estimateSeedTokens(validSeedText) }
        : {}),
      forkSeedCount: history.length,
      ...(finalSrc.meta.forkAnchorId ? { forkAnchorId: finalSrc.meta.forkAnchorId } : {}),
      ...(finalSrc.meta.forkAnchorText ? { forkAnchorText: finalSrc.meta.forkAnchorText } : {}),
      contextWindow,
      status: 'closed',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      locked: false,
    };
    host.sessions.set(id, {
      meta,
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: now,
      bgAlive: 0,
      bgPending: 0,
    });
    createdInserted = true;
    await host.saveMessages(id, history, { copyTranscriptsFrom: sidechatId });
    // 先严格落盘 meta（可抛回滚），落定后再追加/广播系统公告，避免回滚后残留幽灵 note 事件。
    if (host.persistMetasOrThrow) {
      await host.persistMetasOrThrow();
    } else {
      host.persistMetas();
    }
    if (branchFallback && history.length > 0 && inheritedSlot.slot !== undefined) {
      const slotLabel = formatAntigravityAccountLabel(
        inheritedSlot.slot,
        host.agyRecovery?.slotEmail?.(inheritedSlot.slot),
      );
      await host.appendSystemNote(id, {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: L(
          `⚠ Antigravity ${slotLabel} 不支持原模型 ${branchFallback.fromModelId}，分支已自动切换为 ${branchFallback.toModelId}。`,
          `⚠ Antigravity ${slotLabel} does not support model ${branchFallback.fromModelId}; this branch switched to ${branchFallback.toModelId}.`,
        ),
        createdAt: Date.now(),
      }).catch((noteErr) => {
        log.warn('session', 'branch fallback note append failed after promote', { sessionId: id }, noteErr instanceof Error ? noteErr : undefined);
      });
    }
    if (forkedWarnings.length > 0) {
      await host.appendSystemNote(id, {
        kind: 'system',
        id: randomUUID(),
        turnId: -1,
        text: forkedWarnings.map((w) => `⚠ ${w}`).join('\n'),
        createdAt: Date.now(),
      }).catch((noteErr) => {
        log.warn('session', 'worktree warning note append failed after promote', { sessionId: id }, noteErr instanceof Error ? noteErr : undefined);
      });
    }
    for (const recordedOpId of opIds) {
      recordPromoteOpResult(opResults, recordedOpId, sidechatId, id);
    }
    onResolved?.(id);
    log.info('session', 'sidechat promoted to conversation', {
      sessionId: id,
      sidechatId,
      parentId: finalHost.meta.id,
      engine: meta.engine,
      historyMessages: history.length,
      seedChars: validSeedText?.length ?? 0,
      worktreeFork: forkedWorktree?.branch,
    });
    return meta;
  } catch (err) {
    if (createdInserted) {
      host.sessions.delete(id);
      host.dropUsageRowCacheEntry?.(id);
      await host.messageStore.delete(id).catch(() => undefined);
      // 若并发 persistMetas 已把尚未完成落盘的 id 写盘/广播，此处立即覆写撤回。
      if (host.persistMetasNow) {
        await host.persistMetasNow().catch(() => undefined);
      } else {
        host.persistMetas();
      }
    }
    if (forkedWorktree) {
      await host.worktree.cleanup(forkedWorktree).catch((cleanupErr) => {
        log.warn('worktree', 'cleanup failed after aborted sidechat promote', { sessionId: id }, cleanupErr instanceof Error ? cleanupErr : undefined);
      });
    }
    throw err;
  }
}
