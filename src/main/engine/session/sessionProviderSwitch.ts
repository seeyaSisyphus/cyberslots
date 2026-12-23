/**
 * sessionProviderSwitch — 会话级 Codex Provider 切换事务协调器。
 *
 * 设计不变量（V2+）：
 *  - 绝不修改 `~/.codex/config.toml`：切换仅作用于单条会话的 `meta.codexProviderId`；
 *  - 与 `setModel` 共用 `runSerializedModelWrite` 锁、与 runtime 启动/切号共用 `serializeProviderHandover` 锁，杜绝竞态；
 *  - 有真实对话历史（或待 fork 上下文）时默认直接重建并携带本地历史继续；新建预热空会话（虽有预热 engineSessionId 但无对话消息）免重建公告与种子，静默重启新 Provider 线程；仅显式传 `confirmRebuild: false` 且有历史时以 `CONFIRM_REBUILD_REQUIRED` 拒绝；
 *  - 写盘走严格 `persistMetasOrThrow()`，失败同步回滚全部已改字段；
 *  - 关闭旧进程在 `handovering` 态下执行（保留 Outbox 队列与后台任务、不广播 `destroyed`）。
 */

import {
  CODEX_BUILTIN_NON_OPENAI_PROVIDERS,
  CONFIRM_REBUILD_REQUIRED_CODE,
  DEFAULT_CODEX_PROVIDER_ID,
  codexProviderDisplayLabel,
  engineSupportsSessionProviderSwitch,
  resolveCodexEffectiveProviderId,
  type SwitchProviderRequest,
  type SwitchProviderResult,
} from '@shared/codexProvider';
import { isCodexAuthed, type EngineEvent, type SessionMeta, type UnifiedMessage } from '@shared/types';
import {
  discoverCodexProviderCatalog,
  readCodexProvidersSummary,
} from '../../config/codexProviders';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { MessageStore } from '../messageStore';
import { assertSessionWriteControlAllowed } from './sessionAccessGuard';
import type { LiveSession } from './sessionTypes';

export { CONFIRM_REBUILD_REQUIRED_CODE };

export class ProviderSwitchConfirmRequiredError extends Error {
  readonly code = CONFIRM_REBUILD_REQUIRED_CODE;

  constructor(providerLabel: string, modelId: string) {
    super(
      L(
        `当前对话已有上下文，切换为 ${providerLabel} / ${modelId} 需要确认重建 Codex 线程并携带本地历史继续`,
        `This conversation has existing context. Confirm rebuilding the Codex thread to switch to ${providerLabel} / ${modelId}`,
      ),
    );
    this.name = 'ProviderSwitchConfirmRequiredError';
  }
}

export interface ProviderSwitchHost {
  readonly sessions: Map<string, LiveSession>;
  readonly closingSessions: Set<string>;
  readonly undoingSessions: Set<string>;
  readonly compactingSessions?: Set<string>;
  readonly messageStore: Pick<MessageStore, 'flush'>;
  readonly codexHome?: string;
  isShuttingDown: () => boolean;
  require: (sessionId: string) => LiveSession;
  hasPendingWork?: (sessionId: string, ignoreIdleAdapter?: boolean, ignoreStarting?: boolean) => boolean;
  getMessages: (sessionId: string) => UnifiedMessage[];
  seedHistoryFor: (sessionId: string, opts?: { replayOriginal?: boolean }) => Promise<{ wrote: boolean }>;
  persistMetasOrThrow: () => Promise<void>;
  close: (sessionId: string) => Promise<void>;
  forward: (sessionId: string, event: EngineEvent) => void;
  notifyMetasChanged?: () => void;
  appendSystemText?: (sessionId: string, text: string) => Promise<void>;
  clearSessionRuntimeModels?: (sessionId: string) => void;
  removeSeedFile?: (sessionId: string) => void;
  restoreSeedFile?: (sessionId: string, seed: string) => Promise<void>;
  retireOrForceDisposeAdapter?: (s: LiveSession) => void;
  providerSwitchEpochOf?: (sessionId: string) => number;
  bumpProviderSwitchEpoch?: (sessionId: string) => void;
  onRuntimeIdle?: (sessionId: string) => void;
  runSerializedModelWrite: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>;
  serializeProviderHandover: <T>(sessionId: string, s: LiveSession, task: () => Promise<T>) => Promise<T>;
  onProviderHandoverChange?: (sessionId: string, active: boolean) => void;
  setModelDirect: (sessionId: string, modelId: string, expectedProviderEpoch?: number) => Promise<unknown>;
  setEffortDirect?: (sessionId: string, effort: string | null, expectedProviderEpoch?: number) => void;
}

function assertProviderSwitchIdle(host: ProviderSwitchHost, s: LiveSession, sessionId: string): void {
  if (host.undoingSessions.has(sessionId)) {
    throw new Error(L('当前对话正在回退，请稍后再切换 Provider', 'Cannot switch provider while undoing'));
  }
  const busy =
    host.hasPendingWork?.(sessionId, true, true) === true ||
    host.compactingSessions?.has(sessionId) === true ||
    s.meta.status === 'running' ||
    s.meta.status === 'awaiting' ||
    s.meta.status === 'starting';
  if (busy) {
    throw new Error(
      L(
        '当前对话有回合或任务正在进行中，请等待结束或停止后再切换 Provider',
        'A turn or task is active in this conversation. Wait for it to finish or stop it before switching providers',
      ),
    );
  }
}

const latestSwitchReqSeq = new Map<string, number>();

function nextSwitchReqSeq(sessionId: string): number {
  const next = (latestSwitchReqSeq.get(sessionId) ?? 0) + 1;
  latestSwitchReqSeq.set(sessionId, next);
  return next;
}

function isLatestSwitchReq(sessionId: string, seq: number): boolean {
  return latestSwitchReqSeq.get(sessionId) === seq;
}

function providerDefaultSignature(
  parsed: ReturnType<typeof readCodexProvidersSummary>['parsed'],
  customEntry: ReturnType<typeof readCodexProvidersSummary>['parsed']['providers'][number] | undefined,
  providerId: string,
): string {
  const isDefault = providerId === parsed.activeProvider;
  const defModel = customEntry?.profileModel ?? (isDefault ? parsed.topModel : undefined) ?? '';
  const defEffort = customEntry?.profileEffort ?? (isDefault ? parsed.topEffort : undefined) ?? '';
  return JSON.stringify([defModel, defEffort]);
}

function validateCodexProviderTarget(codexHome: string | undefined, providerId: string): {
  home: string;
  parsed: ReturnType<typeof readCodexProvidersSummary>['parsed'];
  customEntry: ReturnType<typeof readCodexProvidersSummary>['parsed']['providers'][number] | undefined;
  providerLabel: string;
} {
  const { home, authMode, parsed, parseError } = readCodexProvidersSummary(codexHome);
  if (parseError) {
    throw new Error(
      L(
        `~/.codex/config.toml 解析失败，无法切换 Provider：${parseError}`,
        `Failed to parse ~/.codex/config.toml: ${parseError}`,
      ),
    );
  }
  if (parsed.providerConfigIssue) {
    throw new Error(
      L(
        `~/.codex/config.toml 存在异常 Provider 配置（${parsed.providerConfigIssue}），请修复后再切换`,
        `~/.codex/config.toml has an invalid provider configuration (${parsed.providerConfigIssue}). Fix it before switching.`,
      ),
    );
  }

  const customEntry = parsed.providers.find((p) => p.id === providerId);
  const isBuiltinOpenAi = !customEntry && providerId === DEFAULT_CODEX_PROVIDER_ID;
  const isBuiltinLocal = !customEntry && CODEX_BUILTIN_NON_OPENAI_PROVIDERS.has(providerId);
  if (!customEntry && !isBuiltinOpenAi && !isBuiltinLocal) {
    throw new Error(
      L(
        `~/.codex/config.toml 中未定义 Provider「${providerId}」`,
        `Provider "${providerId}" is not defined in ~/.codex/config.toml`,
      ),
    );
  }
  if (customEntry?.invalidReason) {
    throw new Error(
      L(
        `Provider「${providerId}」配置无效：${customEntry.invalidReason}`,
        `Provider "${providerId}" configuration is invalid: ${customEntry.invalidReason}`,
      ),
    );
  }

  const providerLabel = codexProviderDisplayLabel(providerId, parsed.providers);
  const ready = customEntry
    ? (customEntry.ready ?? customEntry.hasKey)
    : isBuiltinLocal
      ? true
      : isCodexAuthed(authMode);
  if (!ready) {
    throw new Error(
      L(
        `Provider「${providerLabel}」当前缺少可用凭据，请先检查 ~/.codex/config.toml 或登录状态`,
        `Provider "${providerLabel}" has no usable credentials configured. Check ~/.codex/config.toml or login status.`,
      ),
    );
  }
  return { home, parsed, customEntry, providerLabel };
}

async function resolveTargetProviderAndModel(
  host: ProviderSwitchHost,
  req: SwitchProviderRequest,
): Promise<{
  providerId: string;
  providerLabel: string;
  activeConfigProvider: string;
  modelId: string;
  effort: string | undefined;
  defaultSig?: string;
}> {
  const providerId = req.providerId.trim();
  if (!providerId) {
    throw new Error(L('目标 Provider 不能为空', 'Target provider must not be empty'));
  }
  const { home, parsed, customEntry, providerLabel } = validateCodexProviderTarget(host.codexHome, providerId);
  const defaultSig = req.useProviderDefault
    ? providerDefaultSignature(parsed, customEntry, providerId)
    : undefined;

  let modelId = req.modelId?.trim() ?? '';
  let effort = req.effort === null ? undefined : req.effort?.trim() || undefined;
  if (!modelId && req.useProviderDefault) {
    const isDefaultProvider = providerId === parsed.activeProvider;
    modelId =
      customEntry?.profileModel ??
      (isDefaultProvider ? parsed.topModel : undefined) ??
      '';
    if (!modelId) {
      const discovered = await discoverCodexProviderCatalog(providerId, { home });
      modelId = discovered.defaultModel ?? discovered.models[0]?.slug ?? '';
      if (effort === undefined && req.effort === undefined) {
        effort = discovered.defaultEffort;
      }
    }
  }
  if (!modelId) {
    throw new Error(
      L(
        `切换为 Provider「${providerLabel}」时必须指定目标模型`,
        `A target model must be specified when switching to provider "${providerLabel}"`,
      ),
    );
  }
  if (req.useProviderDefault && effort === undefined && req.effort === undefined) {
    effort =
      customEntry?.profileEffort ??
      (providerId === parsed.activeProvider ? parsed.topEffort : undefined);
  }

  return {
    providerId,
    providerLabel,
    activeConfigProvider: parsed.activeProvider,
    modelId,
    effort,
    ...(defaultSig !== undefined ? { defaultSig } : {}),
  };
}

export async function switchCodexSessionProvider(
  host: ProviderSwitchHost,
  req: SwitchProviderRequest,
): Promise<SwitchProviderResult> {
  const sessionId = req.sessionId;
  const initial = host.require(sessionId);
  if (!engineSupportsSessionProviderSwitch(initial.meta.engine)) {
    throw new Error(
      L(
        '仅 Codex 对话支持按会话切换 Provider',
        'Per-session provider switching is only supported for Codex conversations',
      ),
    );
  }
  assertSessionWriteControlAllowed(initial.meta, 'switchProvider');
  assertProviderSwitchIdle(host, initial, sessionId);
  const requestSeq = nextSwitchReqSeq(sessionId);
  const requestProviderEpoch = host.providerSwitchEpochOf?.(sessionId);
  const assertRequestCurrent = (): void => {
    if (
      !isLatestSwitchReq(sessionId, requestSeq) ||
      (requestProviderEpoch !== undefined && host.providerSwitchEpochOf?.(sessionId) !== requestProviderEpoch)
    ) {
      throw new Error(
        L('已存在更新的 Provider 切换请求，本次旧请求已取消', 'A newer provider switch superseded this request'),
      );
    }
  };
  const assertDefaultSnapshotStable = (
    validated: ReturnType<typeof validateCodexProviderTarget>,
    expectedSig: string | undefined,
  ): void => {
    if (expectedSig === undefined) return;
    if (providerDefaultSignature(validated.parsed, validated.customEntry, validated.customEntry?.id ?? req.providerId.trim()) !== expectedSig) {
      throw new Error(
        L('目标 Provider 默认配置已变化，请重新选择后切换', 'Target provider defaults changed; please retry the switch'),
      );
    }
  };

  const resolved = await resolveTargetProviderAndModel(host, req);
  const rechecked = host.require(sessionId);
  if (!engineSupportsSessionProviderSwitch(rechecked.meta.engine)) {
    throw new Error(
      L(
        '仅 Codex 对话支持按会话切换 Provider',
        'Per-session provider switching is only supported for Codex conversations',
      ),
    );
  }
  if (host.closingSessions.has(sessionId) || host.isShuttingDown()) {
    throw new Error(L('会话正在关闭，无法切换 Provider', 'Session is closing — cannot switch provider'));
  }
  assertRequestCurrent();
  assertSessionWriteControlAllowed(rechecked.meta, 'switchProvider');
  assertProviderSwitchIdle(host, rechecked, sessionId);

  const initialEffectiveProvider = resolveCodexEffectiveProviderId(
    rechecked.meta.codexProviderId,
    resolved.activeConfigProvider,
  );
  const desiredEffortPatch: string | null | undefined =
    req.effort !== undefined
      ? req.effort
      : req.useProviderDefault && resolved.effort !== undefined
        ? resolved.effort
        : undefined;
  // 同 Provider 仅切模型：直接走普通切模型，不重建线程；用单调请求序号 + 显式 Provider 切换代次双重守卫。
  if (initialEffectiveProvider === resolved.providerId) {
    assertRequestCurrent();
    if (rechecked.meta.modelId !== resolved.modelId) {
      await host.setModelDirect(sessionId, resolved.modelId, requestProviderEpoch);
    }
    assertRequestCurrent();
    const afterModel = host.sessions.get(sessionId) ?? rechecked;
    if (desiredEffortPatch !== undefined && host.setEffortDirect) {
      host.setEffortDirect(sessionId, desiredEffortPatch, requestProviderEpoch);
    }
    const latest = host.sessions.get(sessionId) ?? afterModel;
    const latestEffective = resolveCodexEffectiveProviderId(
      latest.meta.codexProviderId,
      resolved.activeConfigProvider,
    );
    return {
      sessionId,
      providerId: latestEffective,
      providerLabel: latestEffective === resolved.providerId ? resolved.providerLabel : latestEffective,
      modelId: latest.meta.modelId || resolved.modelId,
      ...(latest.meta.effort ? { effort: latest.meta.effort } : {}),
      rebuiltThread: false,
      pinned: Boolean(latest.meta.codexProviderId?.trim()),
    };
  }

  let rebuiltThread = false;
  let sameProviderFastPath = false;
  let sameProviderExpectedEpoch: number | undefined;
  let closeFailed = false;
  let committedEffort: string | undefined;
  let committedPinned = true;

  const executeSwitch = async (): Promise<void> => {
    const s = host.require(sessionId);
    if (host.sessions.get(sessionId) !== s || host.isShuttingDown() || host.closingSessions.has(sessionId)) {
      throw new Error(L('会话正在关闭，无法切换 Provider', 'Session is closing — cannot switch provider'));
    }
    if (!engineSupportsSessionProviderSwitch(s.meta.engine)) {
      throw new Error(
        L(
          '仅 Codex 对话支持按会话切换 Provider',
          'Per-session provider switching is only supported for Codex conversations',
        ),
      );
    }
    assertSessionWriteControlAllowed(s.meta, 'switchProvider');
    assertProviderSwitchIdle(host, s, sessionId);
    assertRequestCurrent();
    // 锁内重读配置，防等待目录发现/交接锁期间外部删改目标 Provider 或默认模型/档位漂移（TOCTOU）。
    const validatedBefore = validateCodexProviderTarget(host.codexHome, resolved.providerId);
    assertDefaultSnapshotStable(validatedBefore, resolved.defaultSig);
    const activeConfigProviderNow = validatedBefore.parsed.activeProvider;
    const providerLabelNow = validatedBefore.providerLabel;

    const currentEffective = resolveCodexEffectiveProviderId(
      s.meta.codexProviderId,
      activeConfigProviderNow,
    );
    if (currentEffective === resolved.providerId) {
      sameProviderFastPath = true;
      sameProviderExpectedEpoch = requestProviderEpoch;
      committedEffort = s.meta.effort;
      committedPinned = Boolean(s.meta.codexProviderId?.trim());
      return;
    }

    // 新建空会话在预热期即会分配 engineSessionId，不能把预热线程 ID 当作对话历史；
    // 仅当存在非系统对话消息或待续接的 fork 上下文时才走重建公告与上下文种子流程（空会话仍照常清 engineSessionId 并关闭旧进程）。
    const hadHistory =
      Boolean(s.meta.forkPendingFromId) || host.getMessages(sessionId).some((m) => m.kind !== 'system');
    if (hadHistory && req.confirmRebuild === false) {
      throw new ProviderSwitchConfirmRequiredError(providerLabelNow, resolved.modelId);
    }

    host.onProviderHandoverChange?.(sessionId, true);
    try {
      const prev: Pick<
        SessionMeta,
        | 'codexProviderId'
        | 'modelId'
        | 'effort'
        | 'engineSessionId'
        | 'engineSessionCwd'
        | 'forkPendingFromId'
        | 'forkPendingLastTurnId'
        | 'towerRetainFromEngineSessionId'
        | 'contextWindow'
        | 'codexMultiAgentVersion'
        | 'contextSeed'
        | 'contextSeedIsHandover'
        | 'branchSeedTokens'
        | 'raceHandoverReceipt'
      > = {
        codexProviderId: s.meta.codexProviderId,
        modelId: s.meta.modelId,
        effort: s.meta.effort,
        engineSessionId: s.meta.engineSessionId,
        engineSessionCwd: s.meta.engineSessionCwd,
        forkPendingFromId: s.meta.forkPendingFromId,
        forkPendingLastTurnId: s.meta.forkPendingLastTurnId,
        towerRetainFromEngineSessionId: s.meta.towerRetainFromEngineSessionId,
        contextWindow: s.meta.contextWindow,
        codexMultiAgentVersion: s.meta.codexMultiAgentVersion,
        contextSeed: s.meta.contextSeed,
        contextSeedIsHandover: s.meta.contextSeedIsHandover,
        branchSeedTokens: s.meta.branchSeedTokens,
        raceHandoverReceipt: s.meta.raceHandoverReceipt,
      };

      const restoreSeedFields = async (): Promise<void> => {
        const seedChanged = s.meta.contextSeed !== prev.contextSeed;
        const receiptChanged = s.meta.raceHandoverReceipt !== prev.raceHandoverReceipt;
        Object.assign(s.meta, {
          contextSeed: prev.contextSeed,
          contextSeedIsHandover: prev.contextSeedIsHandover,
          branchSeedTokens: prev.branchSeedTokens,
          raceHandoverReceipt: prev.raceHandoverReceipt,
        });
        if (seedChanged) {
          if (!prev.contextSeed) {
            host.removeSeedFile?.(sessionId);
          } else if (host.restoreSeedFile) {
            try {
              await host.restoreSeedFile(sessionId, prev.contextSeed);
            } catch (restoreErr) {
              log.warn(
                'session',
                'restore previous contextSeed file failed during provider switch rollback',
                { sessionId },
                restoreErr instanceof Error ? restoreErr : undefined,
              );
            }
          }
        }
        if (receiptChanged) {
          host.forward(sessionId, {
            type: 'session.meta',
            patch: { raceHandoverReceipt: prev.raceHandoverReceipt },
          });
        }
      };

      // 必须在改写目标字段之前准备上下文种子：种子失败或二次复检失败时均回滚种子字段与外置文件。
      if (hadHistory) {
        host.messageStore.flush(sessionId);
        try {
          await host.seedHistoryFor(sessionId, { replayOriginal: false });
          if (host.sessions.get(sessionId) !== s || host.isShuttingDown() || host.closingSessions.has(sessionId)) {
            await restoreSeedFields();
            throw new Error(L('会话正在关闭，无法切换 Provider', 'Session is closing — cannot switch provider'));
          }
          assertProviderSwitchIdle(host, s, sessionId);
          assertRequestCurrent();
          const validatedAfterSeed = validateCodexProviderTarget(host.codexHome, resolved.providerId);
          assertDefaultSnapshotStable(validatedAfterSeed, resolved.defaultSig);
        } catch (seedErr) {
          await restoreSeedFields();
          throw seedErr;
        }
      }

      const nextEffort = req.effort === null ? undefined : (resolved.effort ?? undefined);
      s.meta.codexProviderId = resolved.providerId;
      s.meta.modelId = resolved.modelId;
      s.meta.effort = nextEffort;
      s.meta.engineSessionId = undefined;
      s.meta.engineSessionCwd = undefined;
      s.meta.forkPendingFromId = undefined;
      s.meta.forkPendingLastTurnId = undefined;
      s.meta.towerRetainFromEngineSessionId = undefined;
      s.meta.contextWindow = undefined;
      s.meta.codexMultiAgentVersion = undefined;

      try {
        await host.persistMetasOrThrow();
      } catch (err) {
        await restoreSeedFields();
        Object.assign(s.meta, prev);
        throw err;
      }

      // 仅在严格落盘成功后再推进 Provider 切换代次、清理运行时模型快照与失败计数，避免回滚时留空模型列表或误废旧请求。
      host.bumpProviderSwitchEpoch?.(sessionId);
      s.modelFailureCount?.clear();
      host.clearSessionRuntimeModels?.(sessionId);
      rebuiltThread = hadHistory;
      committedEffort = s.meta.effort;
      committedPinned = true;

      const emitCommittedMeta = (): void => {
        host.forward(sessionId, {
          type: 'session.meta',
          patch: {
            codexProviderId: resolved.providerId,
            modelId: resolved.modelId,
            effort: s.meta.effort,
            engineSessionId: '',
            engineSessionCwd: '',
            forkPendingFromId: undefined,
            forkPendingLastTurnId: undefined,
            contextWindow: undefined,
            codexMultiAgentVersion: undefined,
            status: s.meta.status,
          },
        });
        host.notifyMetasChanged?.();
      };

      // 在 handovering 保护态下关闭旧 Codex 进程：保留队列与后台任务、不广播 destroyed；
      // 若 close() 抛错且旧 adapter 仍活着，强制摘引用并置 closed 防串线，随后广播已落盘的新 meta。
      const prevStarting = s.starting;
      try {
        await host.close(sessionId);
      } catch (closeErr) {
        closeFailed = true;
        if (s.adapter || s.meta.status !== 'closed') {
          host.retireOrForceDisposeAdapter?.(s);
        }
        throw closeErr;
      } finally {
        if (s.starting === prevStarting) s.starting = undefined;
        if (!host.isShuttingDown() && !host.closingSessions.has(sessionId)) {
          s.closedByUser = false;
        }
        emitCommittedMeta();
      }

      if (hadHistory) {
        try {
          await host.appendSystemText?.(
            sessionId,
            L(
              `⇄ 已将本会话 Provider 切换为 ${resolved.providerLabel}（模型：${resolved.modelId}），已重建 Codex 线程并将携带本地上下文继续。`,
              `⇄ Switched this session's provider to ${resolved.providerLabel} (model: ${resolved.modelId}). Rebuilt the Codex thread and will continue with local context.`,
            ),
          );
        } catch (err) {
          log.warn(
            'session',
            'codex provider switch system notice failed after commit',
            { sessionId, providerId: resolved.providerId },
            err instanceof Error ? err : undefined,
          );
        }
      }

      log.info('session', 'codex session provider switched', {
        sessionId,
        fromProvider: currentEffective,
        toProvider: resolved.providerId,
        modelId: resolved.modelId,
        rebuiltThread,
      });
    } finally {
      host.onProviderHandoverChange?.(sessionId, false);
    }
  };

  try {
    await host.serializeProviderHandover(sessionId, initial, () =>
      host.runSerializedModelWrite(sessionId, executeSwitch),
    );
  } catch (err) {
    if (!closeFailed && host.sessions.has(sessionId) && !host.closingSessions.has(sessionId) && !host.isShuttingDown()) {
      host.onRuntimeIdle?.(sessionId);
    }
    throw err;
  }

  // 锁内发现另一并发请求已先切到目标 Provider：锁外补跑普通切模型（带 expectedProvider 守卫），杜绝同锁重入死锁与串写。
  let finalProviderId = resolved.providerId;
  let finalProviderLabel = resolved.providerLabel;
  let finalModelId = resolved.modelId;
  if (sameProviderFastPath) {
    assertRequestCurrent();
    const before = host.sessions.get(sessionId);
    if (!before || host.closingSessions.has(sessionId) || host.isShuttingDown()) {
      throw new Error(L('会话正在关闭，无法切换 Provider', 'Session is closing — cannot switch provider'));
    }
    if (before.meta.modelId !== resolved.modelId) {
      await host.setModelDirect(sessionId, resolved.modelId, sameProviderExpectedEpoch);
    }
    assertRequestCurrent();
    if (desiredEffortPatch !== undefined && host.setEffortDirect) {
      host.setEffortDirect(sessionId, desiredEffortPatch, sameProviderExpectedEpoch);
    }
    const latest = host.sessions.get(sessionId) ?? before;
    finalProviderId = resolveCodexEffectiveProviderId(latest.meta.codexProviderId, resolved.activeConfigProvider);
    finalProviderLabel = finalProviderId === resolved.providerId ? resolved.providerLabel : finalProviderId;
    finalModelId = latest.meta.modelId || resolved.modelId;
    committedEffort = latest.meta.effort;
    committedPinned = Boolean(latest.meta.codexProviderId?.trim());
  }

  if (!closeFailed && host.sessions.has(sessionId) && !host.closingSessions.has(sessionId) && !host.isShuttingDown()) {
    host.onRuntimeIdle?.(sessionId);
  }

  return {
    sessionId,
    providerId: finalProviderId,
    providerLabel: finalProviderLabel,
    modelId: finalModelId,
    ...(committedEffort ? { effort: committedEffort } : {}),
    rebuiltThread,
    pinned: committedPinned,
  };
}
