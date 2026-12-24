import { join } from 'node:path';

import {
  antigravityMultiAccountSupported,
  clampAntigravityEffort,
  mergeAntigravityCatalogModels,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import { harnessEnabled } from '../../devHarness';
import type { AntigravityCatalogSnapshot } from '@shared/ipc';
import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { ANTIGRAVITY_BG_PENDING_TIMEOUT_MS } from '../antigravity/antigravityContinuation';
import { antigravityEffortViewForModel, getAntigravityCatalog } from '../antigravity/antigravityCatalog';
import { antigravityCatalogSnapshotFromProbe, warmAntigravityCatalog } from '../antigravity/antigravityCatalogProbe';
import { getAntigravityWarmupService } from '../antigravity/antigravityWarmup';
import {
  disposeDefaultAntigravityStandbyPool,
  invalidateDefaultAntigravityStandbySlot,
} from '../antigravity/antigravityAcpStandbyPool';
import { reconcileAntigravityToolHistory } from '../antigravity/antigravityAcp';
import { cachedAntigravityVersion, probeAntigravityVersion, resolveAntigravityCli } from '../antigravity/resolveAntigravity';
import { antigravityAccountPool } from '../../providers/antigravity/accountPool';
import { defineProtocolProfile, resolveProtocolProfile, type ProtocolProfile } from '../ir';
import { mergeSystemPrompt } from '../systemPromptSeed';
import { defaultCwdResumeBlocked, registryAcpServers } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/**
 * Antigravity 协议 profile 的唯一真源。适配器的构造兜底（`AntigravityAdapter` 的
 * `DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE`）与本插件共用同一份定义 —— 两处各写一份会在
 * 演进时悄悄分叉（适配器直跑测试与真实插件路径拿到不同内核参数）。
 */
export const DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative', steer: 'authoritative' },
  background: { keyed: true, pendingChannel: true, pendingTtlMs: ANTIGRAVITY_BG_PENDING_TIMEOUT_MS, retiredMax: 64, underflowPolicy: 'ignore', survivableAcrossTurnKinds: ['subagent', 'command'], scenarioLifecycle: 'dispatch-pending' },
  turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.antigravity, selfResumedQuietMs: 30_000, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: true, spontaneousShowStats: false, keepDurationKey: true, errorCodeFallbackToMessage: true },
  usage: { accountingSource: 'result-only', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: false, timing: { main: 'none', subagent: 'transcript-clock' } },
  compaction: { mode: 'prompt-command', autoTriggersSpontaneousTurn: false, noopMeansCancel: false, requiresProjectionRefreshAfter: false, emitsCard: false },
  retry: { ownership: 'client-chain', maxEngineAttempts: 0, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: false, noticeMode: 'none', settleOpenOnTurnEnd: false },
  // supportsBackNavigation 是 K6 的「step-back 信号受理」闸门，不是 UI 能力位：
  // Antigravity 的 elicitation 多问表单由本端逐问控制器支持 `__back__`（回上一题），
  // 故必须为 true；否则 K6 忽略 step-back，旧卡仍是 pending，重开拿不到 reopened=true。
  question: { authority: 'tool-lifecycle', flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: true, clearFlowsOnSettleOpen: true },
  subagentCard: { cardMode: 'snapshot', closeDebounceMs: 0, splitCardsSupported: false, emitCancelOnInterrupt: true },
  steer: { ackMode: 'unsupported', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'none', handoffTimeoutMs: 4_000 },
});

/**
 * Antigravity 模型目录获取的唯一真源（桌面 IPC、手机 RPC `engine.settingsCatalog`、XAgent 后端共用）：
 * - 显式传 `slot`（数字槽位或 `'active'`）：返回对应单个账号槽自己的目录（供对话内模型选择器使用，不合并他槽）；
 * - 缺省 `slot === undefined`：返回池级模型总集 —— 优先探测/读取可用活跃槽，再合并内存/落盘（`catalog-cache.json`）里
 *   其余已配置健康隔离槽的缓存目录；绝不在后台并发唤醒未探测的备用账号跑 ACP 探测（防多号同 IP 并发唤醒风控）。
 */
export async function fetchAntigravityAccountCatalogSnapshot(options: {
  rootDir: string;
  cliPath?: string;
  force?: boolean;
  slot?: AntigravityAccountSlotId | 'active';
}): Promise<AntigravityCatalogSnapshot> {
  const cliPath = options.cliPath || undefined;
  const force = Boolean(options.force);
  const pool = antigravityAccountPool({ rootDir: options.rootDir, cliPath });
  const isSlotUsable = (slot: AntigravityAccountSlotId): boolean =>
    typeof pool.isSlotUsable === 'function' ? pool.isSlotUsable(slot) : true;
  const hasRestricted = (): boolean =>
    typeof pool.hasRestrictedSlot === 'function' && pool.hasRestrictedSlot();
  const resolvePrimarySlot = (): AntigravityAccountSlotId => {
    if (isSlotUsable(pool.activeSlot) || hasRestricted()) return pool.activeSlot;
    return typeof pool.pickUsableSlot === 'function' ? (pool.pickUsableSlot() ?? pool.activeSlot) : pool.activeSlot;
  };

  const expectedCliVersion = probeAntigravityVersion(cliPath);
  if (options.slot !== undefined) {
    const target = options.slot === 'active' ? resolvePrimarySlot() : options.slot;
    // 不可用槽（未登录/受限/凭据未隔离）严禁启动 ACP 探针或吐出残留缓存目录
    if (!isSlotUsable(target)) return { models: [] };
    const result = await warmAntigravityCatalog({
      cliPath,
      account: pool.account(target),
      force,
    });
    return antigravityCatalogSnapshotFromProbe(result, expectedCliVersion);
  }

  const primarySlot = resolvePrimarySlot();
  const primaryAccount = pool.account(primarySlot);
  const primaryUsable = isSlotUsable(primarySlot);
  const primaryResult = primaryUsable
    ? await warmAntigravityCatalog({ cliPath, account: primaryAccount, force })
    : undefined;
  const primarySnap: AntigravityCatalogSnapshot = primaryResult
    ? antigravityCatalogSnapshotFromProbe(primaryResult, expectedCliVersion)
    : { models: [] };
  const snap = pool.snapshot();
  // CLI 未安装 / 路径无法解析时严禁从旧 catalog-cache.json 吐出陈旧模型列表。
  if (snap.cliMissing || (primaryResult && !primaryResult.cliIdentity)) {
    return primarySnap;
  }

  const isHealthyAccountView = (
    account: (typeof snap.accounts)[number] | undefined,
  ): boolean =>
    Boolean(
      account &&
      account.configured !== false &&
      account.status !== 'auth-required' &&
      account.status !== 'restricted' &&
      account.status !== 'unverified',
    );
  const primaryView = snap.accounts.find((a) => a.slot === primaryAccount.slot);
  const primaryHealthy = primaryUsable && isHealthyAccountView(primaryView);
  const emptyPrimaryFallback = (): AntigravityCatalogSnapshot => ({
    models: [],
    ...(primarySnap.error ? { error: primarySnap.error } : {}),
  });
  if (!antigravityMultiAccountSupported(snap)) {
    return primaryHealthy ? primarySnap : emptyPrimaryFallback();
  }

  const collected: AntigravityCatalogSnapshot['models'][] = [];
  let fallbackIdentity: string | undefined;
  let fallbackRevision: number | undefined;
  if (!primarySnap.error && primarySnap.models.length > 0 && primaryHealthy) {
    collected.push(primarySnap.models);
  } else if (primaryHealthy) {
    const primaryCached = getAntigravityCatalog(primaryAccount.catalogKey, expectedCliVersion);
    if (primaryCached?.models.length) {
      collected.push(primaryCached.models);
      fallbackIdentity = primaryCached.cliIdentity;
      fallbackRevision = primaryCached.revision;
    }
  }
  for (const account of snap.accounts) {
    if (account.slot === primaryAccount.slot) continue;
    if (!isHealthyAccountView(account)) continue;
    const accEnv = pool.account(account.slot);
    if (!accEnv.credentialIsolated) continue;
    // 统一按当前 CLI 版本准入：版本失配的旧缓存安全缺席，绝不在后台唤醒备用槽跑 ACP 探测。
    const cached = getAntigravityCatalog(accEnv.catalogKey, expectedCliVersion);
    if (cached?.models.length) {
      collected.push(cached.models);
      if (!fallbackIdentity) {
        fallbackIdentity = cached.cliIdentity;
        fallbackRevision = cached.revision;
      }
    }
  }
  const merged = mergeAntigravityCatalogModels(...collected);
  if (merged.length === 0) return primaryHealthy ? primarySnap : emptyPrimaryFallback();
  if (!primaryHealthy || primarySnap.error) {
    return {
      models: merged,
      ...(fallbackIdentity ? { cliIdentity: fallbackIdentity } : primarySnap.cliIdentity ? { cliIdentity: primarySnap.cliIdentity } : {}),
      ...(fallbackRevision !== undefined ? { revision: fallbackRevision } : {}),
    };
  }
  return {
    ...primarySnap,
    models: merged,
  };
}

export const ANTIGRAVITY_PLUGIN: MainEnginePlugin<'antigravity'> = {
  id: 'antigravity',
  tier: ENGINE_TIER.antigravity,
  capability: ENGINE_CAPABILITIES.antigravity,
  certification: ENGINE_CERTIFIED_VERSIONS.antigravity,
  protocolProfile: DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
  runtimePolicy: { processModel: 'per-session', idleTtlMs: 30 * 60_000, restartCost: 3 },
  supportsAgentPreset: false,
  hasNativeAccountRecovery: true,
  accountPoolProvider: {
    kind: 'antigravity',
    multiAccountSupported: true,
    openPool: (opts) => antigravityAccountPool(opts),
    getWarmupService: () => getAntigravityWarmupService(),
  },
  catalogProvider: {
    mode: 'cli-probe',
    fetchSnapshot: ({ settings, userDataDir, force, slot }) =>
      fetchAntigravityAccountCatalogSnapshot({
        rootDir: join(userDataDir, 'antigravity'),
        cliPath: settings.antigravityCliPath || undefined,
        force: Boolean(force),
        slot,
      }),
  },
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  effortsFor: (modelId, hosts) =>
    antigravityEffortViewForModel(modelId, hosts.antigravityCatalogKey, cachedAntigravityVersion(hosts.antigravityCliPath)),
  cliSpec: {
    resolve: (settings) => resolveAntigravityCli([], settings.antigravityCliPath),
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /already on the latest version|(?:already|is)\s+up to date|no updates available/i,
      manualPattern: /update manually|please upgrade manually|download interrupted/i,
    },
  },
  reconcileToolHistory: (messages, sessionId) => reconcileAntigravityToolHistory(messages, sessionId),
  disposeStandbyPool: () => disposeDefaultAntigravityStandbyPool(),
  invalidateStandbySlot: (slot) => invalidateDefaultAntigravityStandbySlot(slot),
  createAdapter: async (ctx) => {
    const { meta, settings, userDataDir, sink, effectiveResumeSessionId, quietResumeFallback, extraRoots, builtinMcp, mcpEntries, runtimeWire, readOnly } = ctx;
    const [
      { mcpInjectedToolHint },
      { resolveAntigravitySessionAccount },
      { createAntigravityRuntimeTap },
      { AntigravityAdapter },
      { createAntigravityAcpProcess },
      { defaultAntigravityStandbyPool },
    ] = await Promise.all([
      import('../mcpToolHints'),
      import('../../providers/antigravity/accountPool'),
      import('../runtimeWire/antigravityTap'),
      import('../antigravity/AntigravityAdapter'),
      import('../antigravity/AntigravityAcpProcess'),
      import('../antigravity/antigravityAcpStandbyPool'),
    ]);
    const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
    const cliPath = settings.antigravityCliPath || undefined;
    const requestedSlot = meta.antigravityAccountSlot;
    const { account, quota } = resolveAntigravitySessionAccount({
      rootDir: join(userDataDir, 'antigravity'),
      cliPath,
      slot: requestedSlot,
      modelId: meta.modelId,
    });
    const rehomed = requestedSlot !== undefined && account.slot !== requestedSlot;
    meta.antigravityAccountSlot = account.slot;
    if (meta.effort && meta.modelId) {
      const slotEfforts = antigravityEffortViewForModel(
        meta.modelId,
        account.catalogKey,
        cachedAntigravityVersion(cliPath),
      );
      if (slotEfforts?.efforts.length) {
        const clamped = clampAntigravityEffort(meta.effort, slotEfforts.efforts, slotEfforts.defaultEffort);
        if (clamped) meta.effort = clamped;
      }
    }
    const antigravityMcpServers = readOnly ? [] : [...builtinMcp.acpMcpServers, ...registryAcpServers(mcpEntries, 'antigravity')];
    const toolHint = readOnly ? '' : mcpInjectedToolHint(builtinMcp.hintFlags);
    if (!readOnly) builtinMcp.prewarm();
    const useStandbyPool =
      !readOnly &&
      !runtimeWire &&
      extraRoots.length === 0 &&
      account.credentialIsolated !== false &&
      !harnessEnabled() &&
      !process.env.VITEST;
    return new AntigravityAdapter({
      cwd: meta.cwd,
      modelId: meta.modelId,
      effort: meta.effort,
      clampUnsupportedEffort: true,
      permissionMode: meta.permissionMode,
      planMode: meta.planMode,
      resumeSessionId: rehomed ? undefined : effectiveResumeSessionId,
      quietResumeFallback,
      extraDirs: extraRoots,
      mcpServers: antigravityMcpServers.length ? antigravityMcpServers : undefined,
      systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
      contextWindow: meta.contextWindow,
      unattended: sessionPolicyFor(meta).unattended,
      readOnly,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
      cliPath,
      acpArgs: account.acpArgs,
      accountSlot: account.slot,
      catalogKey: account.catalogKey,
      credentialIsolated: account.credentialIsolated,
      quota,
      protocolProfile: resolveProtocolProfile(ANTIGRAVITY_PLUGIN.protocolProfile),
      ...(useStandbyPool ? { standbyPool: defaultAntigravityStandbyPool() } : {}),
      ...(account.env ? { env: account.env } : {}),
      ...(runtimeWire
        ? {
            createProcess: (processOptions: Parameters<typeof createAntigravityAcpProcess>[0]) =>
              createAntigravityAcpProcess({
                ...processOptions,
                tap: createAntigravityRuntimeTap(runtimeWire),
              }),
          }
        : {}),
    }, sink);
  },
};
