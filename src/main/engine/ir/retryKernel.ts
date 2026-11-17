import type { EngineEvent } from '@shared/types';
import { L } from '../../i18n';
import type { RetrySignalEvidence } from './evidenceTypes';
import type { RetryKernelProfile } from './protocolProfile';
import type { ShadowDualRunComparator } from './shadowComparator';
import type { CanonicalFrame } from './types';

/**
 * RetryKernel (K5) — 跨 8 引擎与客户端重试链统一的纯重试状态机与公告去重内核。
 *
 * 收编目标（K5）：
 *  - `engineRetry.ts` / `ompTurnLifecycle` / `PiAdapter` 的 `auto_retry_*` 单链与看门狗配合状态机；
 *  - `kapTranscriptIngressTasks` / `StepRetryLedger` 的多步级多链并发重试波收敛；
 *  - `dsh` / `claude` / `codex` 按链首次或连续失败阈值发射的 `system.notice` 去重策略；
 *  - `antigravity` / client-chain 基于 `retryableStopReasons` 的终态重跑判定；
 *  - `turn-ended` 统一兜底结清在途重试链（绝不留跨回合游离 retry）。
 *
 * 硬规则 R2 / R3：零引擎 id 字面量、零 wall clock / 定时器副作用，所有时钟以 `clockMs` / `atMs` 注入。
 */

export const DEFAULT_RETRY_KERNEL_PROFILE: RetryKernelProfile = {
  ownership: 'engine-frames',
  maxEngineAttempts: 3,
  supportsCancelRetry: false,
  retryableStopReasons: ['error'],
  emitsRetryFrames: true,
  noticeMode: 'none',
  noticeThreshold: 3,
  settleOpenOnTurnEnd: false,
  defaultMaxAttempts: 3,
  requireActiveOnEnd: true,
  emitsCancelOnAbort: true,
};

export interface ActiveRetryRecord {
  readonly retryId: string;
  readonly turnId: number;
  readonly stepId?: string;
  readonly wireTurnId?: string;
  readonly correlationId?: string;
  readonly attempt: number;
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly nextAt?: number;
  readonly message: string;
  readonly source: 'client' | 'engine' | 'provider';
  readonly phase: 'scheduled' | 'started' | 'recovered' | 'exhausted' | 'cancelled';
}

export interface RetryKernelState {
  readonly active: ActiveRetryRecord | undefined;
  readonly chainsById: Readonly<Record<string, ActiveRetryRecord>>;
  readonly activeByStep: Readonly<Record<string, string>>;
  readonly announcedKeys: readonly string[];
  readonly consecutiveFailures: number;
  readonly thresholdNoticed: boolean;
  readonly lastTransitionAtMs: number;
}

export type RetrySignal = RetrySignalEvidence & {
  /** 步级并发重试键（Kimi step retry 等场景）。 */
  readonly stepId?: string;
  /** 引擎原生 wire 回合号（用于按波集体恢复/取消/耗尽）。 */
  readonly wireTurnId?: string;
  /** 关联消息/步骤 id（用于校验 recovered 是否仍属当前链路）。 */
  readonly correlationId?: string;
  /** 可选覆盖通知文本（`first-per-chain` / `threshold` 模式使用）。 */
  readonly noticeText?: string;
  /** 可选通知归属 turnId（如 Codex 全局通知传 `-1`）。 */
  readonly noticeTurnId?: number;
  /** 自定义通知去重键（缺省使用 `retryId` 或 `${stepId}:${attempt}`）。 */
  readonly noticeKey?: string;
  /** 仅发去重通知，不影响单链 `active` 登记（如 summarization/sub-retry）。 */
  readonly noticeOnly?: boolean;
  /** 跳过本次 `system.notice` 发出（即使满足公告模式）。 */
  readonly skipNotice?: boolean;
  /** 同 `turnId` 下继续同一链而不清空既有 `announcedKeys`（如 opencode continuing retry）。 */
  readonly preserveSameTurnChain?: boolean;
  /** 当帧自身未提供 maxAttempts 时使用的保底上限。 */
  readonly fallbackMaxAttempts?: number;
};

export type RetryControlSignal =
  | {
      readonly kind: 'retry.control';
      readonly op: 'progress';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'retry.control';
      readonly op: 'turn-started';
      readonly clearActive?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'retry.control';
      readonly op: 'turn-ended';
      readonly turnId: number;
      readonly turnStatus: 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'canceled';
      readonly wireTurnId?: string;
      readonly exhaustedMessage?: string;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'retry.control';
      readonly op: 'cancel';
      readonly turnId?: number;
      readonly retryId?: string;
      readonly wireTurnId?: string;
      readonly emitFrame?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'retry.control';
      readonly op: 'reset';
      readonly atMs?: number;
    };

export type RetryKernelSignal = RetrySignal | RetryControlSignal;

export interface RetryKernelStepResult {
  readonly state: RetryKernelState;
  readonly frames: readonly CanonicalFrame[];
  readonly retryId?: string;
  readonly attempt?: number;
  readonly noticeEmitted: boolean;
  readonly settled: boolean;
  readonly duplicateIgnored: boolean;
}

export function createInitialRetryState(): RetryKernelState {
  return {
    active: undefined,
    chainsById: {},
    activeByStep: {},
    announcedKeys: [],
    consecutiveFailures: 0,
    thresholdNoticed: false,
    lastTransitionAtMs: 0,
  };
}

export function isStopReasonRetryable(
  stopReason: string,
  profile: Pick<RetryKernelProfile, 'retryableStopReasons'>,
): boolean {
  return profile.retryableStopReasons.includes(stopReason);
}

interface ResolvedRetryProfile {
  readonly ownership: RetryKernelProfile['ownership'];
  readonly maxEngineAttempts: number;
  readonly supportsCancelRetry: boolean;
  readonly emitsRetryFrames: boolean;
  readonly noticeMode: 'none' | 'first-per-chain' | 'threshold';
  readonly noticeThreshold: number;
  readonly settleOpenOnTurnEnd: boolean;
  readonly defaultMaxAttempts: number;
  readonly requireActiveOnEnd: boolean;
  readonly emitsCancelOnAbort: boolean;
}

function resolveRetryProfile(profile: RetryKernelProfile): ResolvedRetryProfile {
  return {
    ownership: profile.ownership,
    maxEngineAttempts: profile.maxEngineAttempts,
    supportsCancelRetry: profile.supportsCancelRetry,
    emitsRetryFrames: profile.emitsRetryFrames ?? profile.ownership === 'engine-frames',
    noticeMode: profile.noticeMode ?? 'none',
    noticeThreshold: Math.max(1, profile.noticeThreshold ?? 3),
    settleOpenOnTurnEnd: profile.settleOpenOnTurnEnd === true,
    defaultMaxAttempts: Math.max(1, profile.defaultMaxAttempts ?? (profile.maxEngineAttempts || 3)),
    requireActiveOnEnd: profile.requireActiveOnEnd !== false,
    emitsCancelOnAbort: profile.emitsCancelOnAbort !== false,
  };
}

function noopRetryResult(
  state: RetryKernelState,
  extra?: Partial<Omit<RetryKernelStepResult, 'state'>>,
): RetryKernelStepResult {
  return {
    state,
    frames: [],
    noticeEmitted: false,
    settled: false,
    duplicateIgnored: false,
    ...extra,
  };
}

function pushUniqueKey(list: readonly string[], key: string, cap = 64): readonly string[] {
  if (list.includes(key)) return list;
  const next = [...list, key];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

function withoutKey(list: readonly string[], key: string): readonly string[] {
  return list.includes(key) ? list.filter((x) => x !== key) : list;
}

export function reduceRetryKernel(
  state: RetryKernelState,
  signal: RetryKernelSignal,
  profile: RetryKernelProfile,
  clockMs: number,
): RetryKernelStepResult {
  const p = resolveRetryProfile(profile);
  const atMs = signal.atMs ?? clockMs;

  if (signal.kind === 'retry.control') {
    switch (signal.op) {
      case 'reset':
        return noopRetryResult({
          ...createInitialRetryState(),
          lastTransitionAtMs: atMs,
        });

      case 'progress':
        return noopRetryResult({
          ...state,
          consecutiveFailures: 0,
          lastTransitionAtMs: atMs,
        });

      case 'turn-started':
        return noopRetryResult({
          ...state,
          ...(signal.clearActive ? { active: undefined } : {}),
          announcedKeys: [],
          consecutiveFailures: 0,
          thresholdNoticed: false,
          lastTransitionAtMs: atMs,
        });

      case 'cancel': {
        const frames: CanonicalFrame[] = [];
        let settled = false;
        let settledId: string | undefined;
        let nextChains = state.chainsById;
        let nextByStep = state.activeByStep;

        if (Object.keys(state.chainsById).length > 0 && (signal.wireTurnId !== undefined || !state.active)) {
          const settledIds = new Set<string>();
          let notified: ActiveRetryRecord | undefined;
          const updated: Record<string, ActiveRetryRecord> = { ...state.chainsById };
          for (const [id, rec] of Object.entries(state.chainsById)) {
            if (signal.wireTurnId !== undefined && rec.wireTurnId !== signal.wireTurnId) continue;
            if (signal.retryId !== undefined && rec.retryId !== signal.retryId) continue;
            if (rec.phase !== 'scheduled' && rec.phase !== 'started') continue;
            updated[id] = { ...rec, phase: 'cancelled' };
            settledIds.add(id);
            if (!notified) notified = rec;
          }
          if (settledIds.size > 0) {
            nextChains = updated;
            const filteredSteps: Record<string, string> = {};
            for (const [stepId, rid] of Object.entries(state.activeByStep)) {
              if (!settledIds.has(rid)) filteredSteps[stepId] = rid;
            }
            nextByStep = filteredSteps;
            settled = true;
            if (notified) {
              settledId = notified.retryId;
              if (p.emitsRetryFrames && signal.emitFrame !== false && p.emitsCancelOnAbort) {
                frames.push({
                  kind: 'turn.retry.cancelled',
                  turnId: signal.turnId ?? notified.turnId,
                  retryId: notified.retryId,
                });
              }
            }
          }
        }

        let nextActive = state.active;
        let nextAnnounced = state.announcedKeys;
        if (nextActive && (signal.retryId === undefined || nextActive.retryId === signal.retryId)) {
          settled = true;
          settledId = nextActive.retryId;
          nextAnnounced = withoutKey(nextAnnounced, nextActive.retryId);
          if (p.emitsRetryFrames && signal.emitFrame !== false && p.emitsCancelOnAbort) {
            frames.push({
              kind: 'turn.retry.cancelled',
              turnId: signal.turnId ?? nextActive.turnId,
              retryId: nextActive.retryId,
            });
          }
          nextActive = undefined;
        }

        if (!settled) return noopRetryResult(state);
        return {
          state: {
            ...state,
            active: nextActive,
            chainsById: nextChains,
            activeByStep: nextByStep,
            announcedKeys: nextAnnounced,
            lastTransitionAtMs: atMs,
          },
          frames,
          ...(settledId !== undefined ? { retryId: settledId } : {}),
          noticeEmitted: false,
          settled: true,
          duplicateIgnored: false,
        };
      }

      case 'turn-ended': {
        const frames: CanonicalFrame[] = [];
        let settled = false;
        let settledId: string | undefined;
        let nextChains = state.chainsById;
        let nextByStep = state.activeByStep;

        if (signal.wireTurnId !== undefined && Object.keys(state.chainsById).length > 0) {
          const updated: Record<string, ActiveRetryRecord> = { ...state.chainsById };
          const stepCleanup = new Set<string>();
          const isCancelled = signal.turnStatus === 'cancelled' || signal.turnStatus === 'canceled' || signal.turnStatus === 'interrupted';
          const isFailed = signal.turnStatus === 'failed';
          let firstNotified: ActiveRetryRecord | undefined;
          const exhaustedList: ActiveRetryRecord[] = [];

          for (const [id, rec] of Object.entries(state.chainsById)) {
            if (rec.wireTurnId !== signal.wireTurnId) continue;
            if (isCancelled) {
              if (rec.phase !== 'scheduled' && rec.phase !== 'started') continue;
              updated[id] = { ...rec, phase: 'cancelled' };
              stepCleanup.add(id);
              if (!firstNotified) firstNotified = rec;
            } else if (isFailed) {
              if (rec.phase === 'recovered' || rec.phase === 'exhausted') continue;
              updated[id] = { ...rec, phase: 'exhausted' };
              stepCleanup.add(id);
              exhaustedList.push(rec);
            } else {
              if (rec.phase !== 'scheduled' && rec.phase !== 'started') continue;
              updated[id] = { ...rec, phase: 'recovered' };
              stepCleanup.add(id);
              if (!firstNotified && rec.stepId && state.activeByStep[rec.stepId] === rec.retryId) {
                firstNotified = rec;
              }
            }
          }

          if (stepCleanup.size > 0) {
            settled = true;
            nextChains = updated;
            const filteredSteps: Record<string, string> = {};
            for (const [stepId, rid] of Object.entries(state.activeByStep)) {
              if (!stepCleanup.has(rid)) filteredSteps[stepId] = rid;
            }
            nextByStep = filteredSteps;
            if (p.emitsRetryFrames) {
              if (isCancelled && firstNotified) {
                settledId = firstNotified.retryId;
                frames.push({
                  kind: 'turn.retry.cancelled',
                  turnId: signal.turnId,
                  retryId: firstNotified.retryId,
                });
              } else if (isFailed) {
                for (const rec of exhaustedList) {
                  settledId ??= rec.retryId;
                  frames.push({
                    kind: 'turn.retry.exhausted',
                    turnId: signal.turnId,
                    retryId: rec.retryId,
                    attempts: rec.maxAttempts ?? rec.attempt,
                    ...(rec.message ? { message: rec.message } : {}),
                    source: rec.source,
                  });
                }
              } else if (firstNotified) {
                settledId = firstNotified.retryId;
                frames.push({
                  kind: 'turn.retry.recovered',
                  turnId: signal.turnId,
                  retryId: firstNotified.retryId,
                  attempts: firstNotified.attempt,
                  source: firstNotified.source,
                });
              }
            }
          }
        }

        let nextActive = state.active;
        let nextAnnounced = state.announcedKeys;
        if (p.settleOpenOnTurnEnd && nextActive) {
          settled = true;
          settledId = nextActive.retryId;
          nextAnnounced = withoutKey(nextAnnounced, nextActive.retryId);
          if (p.emitsRetryFrames) {
            const turnId = signal.turnId || nextActive.turnId;
            if (signal.turnStatus === 'cancelled' || signal.turnStatus === 'canceled' || signal.turnStatus === 'interrupted') {
              frames.push({ kind: 'turn.retry.cancelled', turnId, retryId: nextActive.retryId });
            } else if (signal.turnStatus === 'failed') {
              frames.push({
                kind: 'turn.retry.exhausted',
                turnId,
                retryId: nextActive.retryId,
                attempts: Math.max(1, nextActive.attempt),
                message: signal.exhaustedMessage ?? L('引擎自动重试未能完成', 'Engine auto-retry did not complete'),
                source: 'engine',
              });
            } else {
              frames.push({
                kind: 'turn.retry.recovered',
                turnId,
                retryId: nextActive.retryId,
                attempts: Math.max(1, nextActive.attempt),
                source: 'engine',
              });
            }
          }
          nextActive = undefined;
        }

        const clearNoticeState = p.noticeMode !== 'none';
        return {
          state: {
            ...state,
            active: nextActive,
            chainsById: nextChains,
            activeByStep: nextByStep,
            announcedKeys: clearNoticeState ? [] : nextAnnounced,
            consecutiveFailures: clearNoticeState ? 0 : state.consecutiveFailures,
            thresholdNoticed: clearNoticeState ? false : state.thresholdNoticed,
            lastTransitionAtMs: atMs,
          },
          frames,
          ...(settledId !== undefined ? { retryId: settledId } : {}),
          noticeEmitted: false,
          settled,
          duplicateIgnored: false,
        };
      }
    }
  }

  // `retry.signal` 处理
  const turnId = signal.turnId ?? state.active?.turnId ?? 0;

  if (signal.noticeOnly) {
    const key = signal.noticeKey ?? signal.retryId ?? `notice:${turnId}`;
    if (state.announcedKeys.includes(key)) {
      return noopRetryResult(state, { duplicateIgnored: true });
    }
    const frames: CanonicalFrame[] = signal.noticeText
      ? [{ kind: 'system.notice', turnId: signal.noticeTurnId ?? turnId, text: signal.noticeText }]
      : [];
    return {
      state: {
        ...state,
        announcedKeys: pushUniqueKey(state.announcedKeys, key),
        lastTransitionAtMs: atMs,
      },
      frames,
      noticeEmitted: frames.length > 0,
      settled: false,
      duplicateIgnored: false,
    };
  }

  switch (signal.phase) {
    case 'scheduled': {
      if (p.noticeMode === 'threshold' && !p.emitsRetryFrames) {
        const nextCount =
          signal.attempt !== undefined && signal.attempt > 0
            ? Math.max(state.consecutiveFailures + 1, signal.attempt)
            : state.consecutiveFailures + 1;
        const shouldEmitNotice = !state.thresholdNoticed && nextCount >= p.noticeThreshold;
        const frames: CanonicalFrame[] = shouldEmitNotice
          ? [
              {
                kind: 'system.notice',
                turnId: signal.noticeTurnId ?? turnId,
                text:
                  signal.noticeText ??
                  L('引擎连续请求失败，正在自动重试…', 'The engine is retrying after repeated request failures…'),
              },
            ]
          : [];
        return {
          state: {
            ...state,
            consecutiveFailures: nextCount,
            thresholdNoticed: state.thresholdNoticed || shouldEmitNotice,
            lastTransitionAtMs: atMs,
          },
          frames,
          attempt: nextCount,
          noticeEmitted: shouldEmitNotice,
          settled: false,
          duplicateIgnored: false,
        };
      }

      const attempt = Math.max(1, Math.trunc(signal.attempt ?? 1));
      const maxAttempts = Math.max(
        attempt,
        signal.maxAttempts !== undefined
          ? Math.trunc(signal.maxAttempts)
          : (signal.fallbackMaxAttempts ?? p.defaultMaxAttempts),
      );

      if (signal.stepId !== undefined) {
        const retryId = signal.retryId ?? `${signal.stepId}:${attempt}`;
        if (state.chainsById[retryId] !== undefined) {
          return noopRetryResult(state, { retryId, attempt, duplicateIgnored: true });
        }
        const record: ActiveRetryRecord = {
          retryId,
          turnId,
          stepId: signal.stepId,
          ...(signal.wireTurnId !== undefined ? { wireTurnId: signal.wireTurnId } : {}),
          ...(signal.correlationId !== undefined ? { correlationId: signal.correlationId } : {}),
          attempt,
          ...(signal.maxAttempts !== undefined || signal.fallbackMaxAttempts !== undefined ? { maxAttempts } : {}),
          ...(signal.delayMs !== undefined ? { delayMs: signal.delayMs } : {}),
          ...(signal.nextAt !== undefined ? { nextAt: signal.nextAt } : signal.delayMs !== undefined ? { nextAt: atMs + signal.delayMs } : {}),
          message: signal.message ?? '',
          source: signal.source ?? 'provider',
          phase: 'scheduled',
        };
        const frames: CanonicalFrame[] = [];
        if (p.emitsRetryFrames) {
          frames.push({
            kind: 'turn.retry.scheduled',
            turnId,
            retryId,
            attempt,
            maxAttempts,
            delayMs: record.delayMs ?? 0,
            nextAt: record.nextAt ?? atMs + (record.delayMs ?? 0),
            message: record.message,
          });
        }
        const noticeKey = signal.noticeKey ?? retryId;
        let nextAnnounced = state.announcedKeys;
        let noticeEmitted = false;
        if (!signal.skipNotice && signal.noticeText && !nextAnnounced.includes(noticeKey)) {
          nextAnnounced = pushUniqueKey(nextAnnounced, noticeKey);
          noticeEmitted = true;
          frames.push({
            kind: 'system.notice',
            turnId: signal.noticeTurnId ?? turnId,
            text: signal.noticeText,
          });
        }
        return {
          state: {
            ...state,
            chainsById: { ...state.chainsById, [retryId]: record },
            activeByStep: { ...state.activeByStep, [signal.stepId]: retryId },
            announcedKeys: nextAnnounced,
            lastTransitionAtMs: atMs,
          },
          frames,
          retryId,
          attempt,
          noticeEmitted,
          settled: false,
          duplicateIgnored: false,
        };
      }

      const continuingSameTurn =
        signal.preserveSameTurnChain && state.active !== undefined && state.active.turnId === turnId;
      const retryId = signal.retryId ?? (continuingSameTurn ? state.active!.retryId : `retry-${turnId}`);
      const delayMs =
        signal.delayMs !== undefined
          ? Math.max(0, signal.delayMs)
          : signal.nextAt !== undefined
            ? Math.max(0, signal.nextAt - atMs)
            : 0;
      const nextAt = signal.nextAt !== undefined && signal.nextAt > 0 ? signal.nextAt : atMs + delayMs;
      const correlationId = signal.correlationId ?? (continuingSameTurn ? state.active?.correlationId : undefined);
      const record: ActiveRetryRecord = {
        retryId,
        turnId,
        ...(correlationId !== undefined ? { correlationId } : {}),
        attempt,
        maxAttempts,
        delayMs,
        nextAt,
        message: signal.message ?? '',
        source: signal.source ?? 'engine',
        phase: 'scheduled',
      };

      const frames: CanonicalFrame[] = [];
      if (p.emitsRetryFrames) {
        frames.push({
          kind: 'turn.retry.scheduled',
          turnId,
          retryId,
          attempt,
          maxAttempts,
          delayMs,
          nextAt,
          message: record.message,
        });
      }

      const noticeKey = signal.noticeKey ?? retryId;
      let nextAnnounced = continuingSameTurn ? state.announcedKeys : state.announcedKeys;
      let noticeEmitted = false;
      if (
        p.noticeMode === 'first-per-chain' &&
        !signal.skipNotice &&
        signal.noticeText &&
        !nextAnnounced.includes(noticeKey)
      ) {
        nextAnnounced = pushUniqueKey(nextAnnounced, noticeKey);
        noticeEmitted = true;
        frames.push({
          kind: 'system.notice',
          turnId: signal.noticeTurnId ?? turnId,
          text: signal.noticeText,
        });
      }

      return {
        state: {
          ...state,
          active: record,
          announcedKeys: nextAnnounced,
          lastTransitionAtMs: atMs,
        },
        frames,
        retryId,
        attempt,
        noticeEmitted,
        settled: false,
        duplicateIgnored: false,
      };
    }

    case 'attempt-started': {
      if (signal.stepId !== undefined) {
        const rid = state.activeByStep[signal.stepId];
        const rec = rid ? state.chainsById[rid] : undefined;
        if (!rec || rec.phase !== 'scheduled') {
          return noopRetryResult(state);
        }
        const updated: ActiveRetryRecord = { ...rec, phase: 'started' };
        const frames: CanonicalFrame[] = p.emitsRetryFrames
          ? [
              {
                kind: 'turn.retry.started',
                turnId: signal.turnId ?? rec.turnId,
                retryId: rec.retryId,
                attempt: rec.attempt,
                ...(rec.maxAttempts !== undefined ? { maxAttempts: rec.maxAttempts } : {}),
                ...(rec.message ? { message: rec.message } : {}),
                source: rec.source,
              },
            ]
          : [];
        return {
          state: {
            ...state,
            chainsById: { ...state.chainsById, [rec.retryId]: updated },
            lastTransitionAtMs: atMs,
          },
          frames,
          retryId: rec.retryId,
          attempt: rec.attempt,
          noticeEmitted: false,
          settled: false,
          duplicateIgnored: false,
        };
      }

      const active = state.active;
      if (!active) return noopRetryResult(state);
      const updated: ActiveRetryRecord = { ...active, phase: 'started' };
      const frames: CanonicalFrame[] = p.emitsRetryFrames
        ? [
            {
              kind: 'turn.retry.started',
              turnId: signal.turnId ?? active.turnId,
              retryId: active.retryId,
              attempt: signal.attempt ?? active.attempt,
              ...(active.maxAttempts !== undefined ? { maxAttempts: active.maxAttempts } : {}),
              ...(active.message ? { message: active.message } : {}),
              source: active.source,
            },
          ]
        : [];
      return {
        state: {
          ...state,
          active: updated,
          lastTransitionAtMs: atMs,
        },
        frames,
        retryId: active.retryId,
        attempt: updated.attempt,
        noticeEmitted: false,
        settled: false,
        duplicateIgnored: false,
      };
    }

    case 'recovered':
    case 'exhausted':
    case 'cancelled': {
      if (signal.stepId !== undefined) {
        const rid = state.activeByStep[signal.stepId];
        const rec = rid ? state.chainsById[rid] : undefined;
        if (!rec || rec.phase === 'recovered' || rec.phase === 'exhausted') {
          return noopRetryResult(state);
        }
        const nextPhase = signal.phase;
        const updated: ActiveRetryRecord = { ...rec, phase: nextPhase };
        const nextSteps = { ...state.activeByStep };
        delete nextSteps[signal.stepId];
        const frames: CanonicalFrame[] = [];
        if (p.emitsRetryFrames) {
          const emitTurnId = signal.turnId ?? rec.turnId;
          if (nextPhase === 'recovered') {
            frames.push({
              kind: 'turn.retry.recovered',
              turnId: emitTurnId,
              retryId: rec.retryId,
              attempts: signal.attempt ?? rec.attempt,
              source: signal.source ?? rec.source,
            });
          } else if (nextPhase === 'exhausted') {
            frames.push({
              kind: 'turn.retry.exhausted',
              turnId: emitTurnId,
              retryId: rec.retryId,
              attempts: signal.attempt ?? rec.maxAttempts ?? rec.attempt,
              ...(signal.message ?? rec.message ? { message: signal.message ?? rec.message } : {}),
              source: signal.source ?? rec.source,
            });
          } else {
            frames.push({
              kind: 'turn.retry.cancelled',
              turnId: emitTurnId,
              retryId: rec.retryId,
            });
          }
        }
        return {
          state: {
            ...state,
            chainsById: { ...state.chainsById, [rec.retryId]: updated },
            activeByStep: nextSteps,
            announcedKeys: withoutKey(state.announcedKeys, rec.retryId),
            lastTransitionAtMs: atMs,
          },
          frames,
          retryId: rec.retryId,
          attempt: rec.attempt,
          noticeEmitted: false,
          settled: true,
          duplicateIgnored: false,
        };
      }

      const active = state.active;
      if (!active && p.requireActiveOnEnd) {
        return noopRetryResult(state);
      }
      if (!active && !signal.retryId) {
        return noopRetryResult(state);
      }
      if (
        active?.correlationId &&
        signal.correlationId &&
        active.correlationId !== signal.correlationId
      ) {
        return noopRetryResult(state);
      }

      const retryId = signal.retryId ?? active!.retryId;
      const emitTurnId = signal.turnId ?? active?.turnId ?? 0;
      const attempts = signal.attempt ?? active?.attempt ?? 1;
      const source = signal.source ?? active?.source ?? 'engine';
      const frames: CanonicalFrame[] = [];
      if (p.emitsRetryFrames) {
        if (signal.phase === 'recovered') {
          frames.push({
            kind: 'turn.retry.recovered',
            turnId: emitTurnId,
            retryId,
            attempts,
            source,
          });
        } else if (signal.phase === 'exhausted') {
          const message = signal.message ?? active?.message;
          frames.push({
            kind: 'turn.retry.exhausted',
            turnId: emitTurnId,
            retryId,
            attempts,
            ...(message ? { message } : {}),
            source,
          });
        } else {
          frames.push({
            kind: 'turn.retry.cancelled',
            turnId: emitTurnId,
            retryId,
          });
        }
      }

      return {
        state: {
          ...state,
          active: undefined,
          announcedKeys: withoutKey(state.announcedKeys, retryId),
          lastTransitionAtMs: atMs,
        },
        frames,
        retryId,
        attempt: attempts,
        noticeEmitted: false,
        settled: true,
        duplicateIgnored: false,
      };
    }
  }
}

export interface RetryKernelControllerOptions {
  readonly clock?: { now: () => number };
  readonly shadow?: ShadowDualRunComparator;
}

export class RetryKernelController {
  private state: RetryKernelState = createInitialRetryState();
  private readonly emitFrame: (frame: CanonicalFrame) => void;
  private readonly clock: { now: () => number };
  private readonly shadow?: ShadowDualRunComparator;

  constructor(
    private readonly profile: RetryKernelProfile = DEFAULT_RETRY_KERNEL_PROFILE,
    emitOrKernel?: ((frame: CanonicalFrame) => void) | { ingest(frame: CanonicalFrame): void },
    opts?: RetryKernelControllerOptions,
  ) {
    this.emitFrame =
      emitOrKernel === undefined
        ? () => undefined
        : typeof emitOrKernel === 'function'
          ? emitOrKernel
          : (frame) => emitOrKernel.ingest(frame);
    this.clock = opts?.clock ?? { now: () => Date.now() };
    this.shadow = opts?.shadow;
  }

  get currentState(): RetryKernelState {
    return this.state;
  }

  get currentProfile(): RetryKernelProfile {
    return this.profile;
  }

  get activeChain(): ActiveRetryRecord | undefined {
    return this.state.active;
  }

  hasAnnounced(key: string): boolean {
    return this.state.announcedKeys.includes(key);
  }

  getByRetryId(retryId: string): ActiveRetryRecord | undefined {
    return this.state.chainsById[retryId];
  }

  getByStep(stepId: string): ActiveRetryRecord | undefined {
    const rid = this.state.activeByStep[stepId];
    return rid ? this.state.chainsById[rid] : undefined;
  }

  submit(signal: RetryKernelSignal): RetryKernelStepResult {
    const res = reduceRetryKernel(this.state, signal, this.profile, this.clock.now());
    this.state = res.state;
    for (const frame of res.frames) {
      if (this.shadow && frame.kind.startsWith('turn.retry.')) {
        const { kind, ...rest } = frame;
        this.shadow.recordKernel({ ...rest, type: kind } as EngineEvent);
      }
      this.emitFrame(frame);
    }
    return res;
  }
}
