/**
 * Antigravity (agy) 周限额自动预热调度服务 — 采用「单槽随机错峰 + 全局跨槽冷却 + 真实对话抵扣 + 单进程复用」：
 * - 7d 重置/休眠到期后按 30 分钟 ~ 3 小时随机错峰延迟触发，每次自动唤醒至多处理 1 个随机候选槽，
 *   相邻不同账号间隔 20 ~ 40 分钟，冷启动静默 2 ~ 8 分钟，避免同机多号同步探测；
 * - 同槽多通道复用单个 `agy acp` 进程并顺带刷新目录缓存，且不再在预热后立即强刷 `/usage`；
 * - 真实对话回合完成时自动抵扣对应额度通道本周期预热，台账原子落盘防重复触发。
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  optNum as num,
  optStr as str,
} from '@shared/jsonNarrow';
import {
  antigravityAccountAvailableChannels,
  antigravityChannelForModel,
  antigravityMultiAccountSupported,
  isAntigravityAccountSlot,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityQuotaChannel,
} from '@shared/antigravity';
import {
  ANTIGRAVITY_WARMUP_CHANNELS,
  ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MAX_MS,
  ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MIN_MS,
  ANTIGRAVITY_WARMUP_DORMANT_COOLDOWN_MS,
  ANTIGRAVITY_WARMUP_INTERVAL_MS,
  ANTIGRAVITY_WARMUP_STAGGER_MAX_MS,
  ANTIGRAVITY_WARMUP_STAGGER_MIN_MS,
  ANTIGRAVITY_WARMUP_STARTUP_DELAY_MAX_MS,
  ANTIGRAVITY_WARMUP_STARTUP_DELAY_MIN_MS,
  DEFAULT_ANTIGRAVITY_WARMUP_PROMPT,
  areAllEnabledWarmupChannelsRolling,
  computeWarmupSlotAutoWakeAt,
  effectiveWarmupPrompt,
  evaluateChannelWarmupNeed,
  hasDueWarmupChannelReset,
  isWarmedInObservedCycle,
  isWarmupModelCompatibleWithChannel,
  planAntigravityChannelWake,
  resolveWarmupChannelSelection,
  sanitizeAntigravityWarmup,
  type AntigravityWarmupAccountStatus,
  type AntigravityWarmupChannelLedger,
  type AntigravityWarmupChannelResult,
  type AntigravityWarmupSettings,
  type AntigravityWarmupStatus,
} from '@shared/antigravityWarmup';

import { log } from '../../log/logger';
import { reportPersistError, retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { agyRecord, parseAgyJsonUnknown } from './dialect/wireParse';
import { getAntigravityCatalog } from './antigravityCatalog';
import { warmAntigravityCatalog } from './antigravityCatalogProbe';
import type { AntigravityAccountPool } from '../../providers/antigravity/accountPool';
import { parseAntigravityQuotaResetMs } from '../../providers/antigravity/antigravityQuota';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import {
  runAntigravityWarmupBatch,
  type AntigravityWarmupBatchExecuteOptions,
  type AntigravityWarmupBatchExecuteResult,
  type AntigravityWarmupChannelRequest,
  type AntigravityWarmupExecuteOptions,
  type AntigravityWarmupExecuteResult,
} from './antigravityWarmupExecutor';

const MIN_WAKE_DELAY_MS = 60_000;
const STALE_QUOTA_MS = 6 * 3_600_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DORMANT_PLAN_STALE_MS = 24 * 3_600_000;
const DEFAULT_INTER_CHANNEL_DELAY_RANGE_MS: readonly [number, number] = [1_500, 4_000];
const DEFAULT_WARMUP_PROMPT_VARIANTS = ['hi', 'hello', 'hey', 'hi there', 'ok'] as const;

interface AccountLedger {
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  nextAutoAt?: number;
  channels: Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelLedger>>;
}

interface PersistedWarmupLedger {
  version: 1;
  lastRunAt?: number;
  nextGlobalAutoAt?: number;
  accounts: Partial<Record<AntigravityAccountSlotId, AccountLedger>>;
}

export interface AntigravityWarmupServiceDeps {
  rootDir: string;
  getSettings: () => AntigravityWarmupSettings;
  getHiddenSlugs?: () => readonly string[];
  getCliPath: () => string | undefined;
  getPool: () => AntigravityAccountPool;
  now?: () => number;
  intervalMs?: number;
  random?: () => number;
  staggerRangeMs?: readonly [number, number];
  crossSlotGapRangeMs?: readonly [number, number];
  startupDelayRangeMs?: readonly [number, number];
  interChannelDelayRangeMs?: readonly [number, number];
  executePrompt?: (options: AntigravityWarmupExecuteOptions) => Promise<AntigravityWarmupExecuteResult>;
  executeBatch?: (options: AntigravityWarmupBatchExecuteOptions) => Promise<AntigravityWarmupBatchExecuteResult>;
  warmCatalog?: typeof warmAntigravityCatalog;
  /** 只读账号错误分类端口（provider 层注入，解耦具体账号池实现）。 */
  quota?: AntigravityQuotaClassifier;
}

function emptyLedger(): PersistedWarmupLedger {
  return { version: 1, accounts: {} };
}

function restoreChannelLedger(rawValue: unknown): AntigravityWarmupChannelLedger | undefined {
  const raw = agyRecord(rawValue);
  if (!raw) return undefined;
  let lastResult: AntigravityWarmupChannelResult | undefined;
  const lastResultRec = agyRecord(raw.lastResult);
  if (lastResultRec) {
    const ch = str(lastResultRec.channel);
    const outcome = str(lastResultRec.outcome);
    const at = num(lastResultRec.at);
    if (
      (ch === 'thirdParty' || ch === 'gemini') &&
      (outcome === 'ok' || outcome === 'skipped-tier' || outcome === 'skipped-cooldown' || outcome === 'skipped-no-model' || outcome === 'error') &&
      at !== undefined
    ) {
      lastResult = {
        channel: ch,
        outcome,
        at,
        ...(str(lastResultRec.modelId) ? { modelId: str(lastResultRec.modelId) } : {}),
        ...(str(lastResultRec.effort) ? { effort: str(lastResultRec.effort) } : {}),
        ...(num(lastResultRec.weeklyResetsAt) !== undefined ? { weeklyResetsAt: num(lastResultRec.weeklyResetsAt) } : {}),
        ...(str(lastResultRec.error) ? { error: str(lastResultRec.error) } : {}),
      };
    }
  }
  return {
    ...(num(raw.lastWarmedAt) !== undefined ? { lastWarmedAt: num(raw.lastWarmedAt) } : {}),
    ...(num(raw.lastWarmedResetsAt) !== undefined ? { lastWarmedResetsAt: num(raw.lastWarmedResetsAt) } : {}),
    ...(num(raw.lastObservedResetsAt) !== undefined ? { lastObservedResetsAt: num(raw.lastObservedResetsAt) } : {}),
    ...(num(raw.lastObservedRemaining) !== undefined ? { lastObservedRemaining: num(raw.lastObservedRemaining) } : {}),
    ...(num(raw.plannedResetAt) !== undefined ? { plannedResetAt: num(raw.plannedResetAt) } : {}),
    ...(num(raw.plannedWakeAt) !== undefined ? { plannedWakeAt: num(raw.plannedWakeAt) } : {}),
    ...(lastResult ? { lastResult } : {}),
  };
}

export class AntigravityWarmupService {
  private ledger: PersistedWarmupLedger = emptyLedger();
  private runningSlots = new Set<AntigravityAccountSlotId>();
  private queueBySlot = new Map<AntigravityAccountSlotId, Promise<void>>();
  private pendingAutoSlots = new Set<AntigravityAccountSlotId>();
  private queryingSlots = new Set<AntigravityAccountSlotId>();
  /** 在途预热的 AbortController → 所属槽位（槽位被移除/退出登录时要按槽中止）。 */
  private activeAborts = new Map<AbortController, AntigravityAccountSlotId>();
  private slotGenerations = new Map<AntigravityAccountSlotId, number>();
  private lastSettingsSig: string | undefined;
  private wasEnabled = false;
  private startupEarliestAt: number | undefined;
  private authRecheckAt = new Map<AntigravityAccountSlotId, number>();
  private listeners = new Set<(status: AntigravityWarmupStatus) => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextCheckAt: number | undefined;
  private unsubQuota: (() => void) | undefined;
  private unsubSlotInvalidated: (() => void) | undefined;
  private started = false;
  private disposed = false;

  constructor(private readonly deps: AntigravityWarmupServiceDeps) {
    this.loadLedger();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private intervalMs(): number {
    return this.deps.intervalMs ?? ANTIGRAVITY_WARMUP_INTERVAL_MS;
  }

  private rand(): number {
    const raw = this.deps.random ? this.deps.random() : Math.random();
    if (!Number.isFinite(raw)) return 0;
    return Math.min(0.999999999, Math.max(0, raw));
  }

  private randomBetween(range: readonly [number, number]): number {
    const min = Math.max(0, Math.min(range[0], range[1]));
    const max = Math.max(min, range[1]);
    if (min === max) return min;
    return min + Math.floor(this.rand() * (max - min + 1));
  }

  private rollStaggerMs(): number {
    return this.randomBetween(
      this.deps.staggerRangeMs ?? [ANTIGRAVITY_WARMUP_STAGGER_MIN_MS, ANTIGRAVITY_WARMUP_STAGGER_MAX_MS],
    );
  }

  private rollCrossSlotGapMs(): number {
    return this.randomBetween(
      this.deps.crossSlotGapRangeMs ?? [
        ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MIN_MS,
        ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MAX_MS,
      ],
    );
  }

  private rollStartupDelayMs(): number {
    return this.randomBetween(
      this.deps.startupDelayRangeMs ?? [
        ANTIGRAVITY_WARMUP_STARTUP_DELAY_MIN_MS,
        ANTIGRAVITY_WARMUP_STARTUP_DELAY_MAX_MS,
      ],
    );
  }

  private rollInterChannelDelayMs(): number {
    return this.randomBetween(this.deps.interChannelDelayRangeMs ?? DEFAULT_INTER_CHANNEL_DELAY_RANGE_MS);
  }

  private resolveWarmupPrompt(settings: AntigravityWarmupSettings): string {
    const trimmed = settings.prompt.trim();
    if (!trimmed || trimmed === DEFAULT_ANTIGRAVITY_WARMUP_PROMPT) {
      const idx = Math.floor(this.rand() * DEFAULT_WARMUP_PROMPT_VARIANTS.length);
      return DEFAULT_WARMUP_PROMPT_VARIANTS[idx] ?? DEFAULT_ANTIGRAVITY_WARMUP_PROMPT;
    }
    return effectiveWarmupPrompt(settings);
  }

  private ledgerFile(): string {
    return join(this.deps.rootDir, 'warmup-state.json');
  }

  private loadLedger(): void {
    const file = this.ledgerFile();
    if (!existsSync(file)) return;
    try {
      const raw = agyRecord(parseAgyJsonUnknown(readFileSync(file, 'utf8')));
      const rawAccounts = raw ? agyRecord(raw.accounts) : undefined;
      if (!raw || raw.version !== 1 || !rawAccounts) throw new Error('unsupported warmup ledger');
      const accounts: PersistedWarmupLedger['accounts'] = {};
      for (const [key, rawValue] of Object.entries(rawAccounts)) {
        const slot = Number(key);
        const value = agyRecord(rawValue);
        if (!isAntigravityAccountSlot(slot) || !value) continue;
        const channels: AccountLedger['channels'] = {};
        const valueChannels = agyRecord(value.channels);
        if (valueChannels) {
          for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
            const restored = restoreChannelLedger(valueChannels[ch]);
            if (restored) channels[ch] = restored;
          }
        }
        accounts[slot] = {
          ...(typeof value.lastAttemptAt === 'number' && Number.isFinite(value.lastAttemptAt) ? { lastAttemptAt: value.lastAttemptAt } : {}),
          ...(typeof value.lastSuccessAt === 'number' && Number.isFinite(value.lastSuccessAt) ? { lastSuccessAt: value.lastSuccessAt } : {}),
          ...(typeof value.nextAutoAt === 'number' && Number.isFinite(value.nextAutoAt) ? { nextAutoAt: value.nextAutoAt } : {}),
          channels,
        };
      }
      this.ledger = {
        version: 1,
        ...(typeof raw.lastRunAt === 'number' && Number.isFinite(raw.lastRunAt) ? { lastRunAt: raw.lastRunAt } : {}),
        ...(typeof raw.nextGlobalAutoAt === 'number' && Number.isFinite(raw.nextGlobalAutoAt)
          ? { nextGlobalAutoAt: raw.nextGlobalAutoAt }
          : {}),
        accounts,
      };
    } catch (error) {
      retainCorruptCopy(file);
      log.warn('engine.antigravity', 'warmup ledger ignored', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private persistLedger(): void {
    try {
      mkdirSync(this.deps.rootDir, { recursive: true, mode: 0o700 });
      writeJsonAtomicSync(this.ledgerFile(), this.ledger);
    } catch (error) {
      reportPersistError('engine.antigravity', this.ledgerFile(), error);
      log.warn('engine.antigravity', 'warmup ledger write failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private ensureAccountLedger(slot: AntigravityAccountSlotId): AccountLedger {
    let entry = this.ledger.accounts[slot];
    if (!entry) {
      entry = { channels: {} };
      this.ledger.accounts[slot] = entry;
    }
    return entry;
  }

  onStatusChange(listener: (status: AntigravityWarmupStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyStatus(): void {
    if (this.disposed) return;
    const snap = this.status();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // 订阅方异常不影响后台调度
      }
    }
  }

  status(): AntigravityWarmupStatus {
    const accounts: AntigravityWarmupAccountStatus[] = [];
    const slotSet = new Set<AntigravityAccountSlotId>();
    for (const key of Object.keys(this.ledger.accounts)) {
      const parsed = Number(key);
      if (isAntigravityAccountSlot(parsed)) slotSet.add(parsed);
    }
    for (const slot of this.runningSlots) slotSet.add(slot);
    // 只报告账号池仍管理的槽位：已删除的槽位即便台账里还有残迹，也不能出现在
    // 预热历史里（否则双端弹窗会回落成「账号 N」这种指向不存在账号的行）。
    const managed = this.managedSlots();
    for (const slot of [...slotSet].sort((a, b) => a - b)) {
      if (!managed.has(slot)) continue;
      const entry = this.ledger.accounts[slot];
      const running = this.runningSlots.has(slot);
      if (!entry && !running) continue;
      const results: Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelResult>> = {};
      if (entry) {
        for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
          const r = entry.channels[ch]?.lastResult;
          if (r) results[ch] = { ...r };
        }
      }
      const hasVisibleState =
        running ||
        entry?.lastAttemptAt !== undefined ||
        entry?.lastSuccessAt !== undefined ||
        Object.keys(results).length > 0;
      if (!hasVisibleState) continue;
      accounts.push({
        slot,
        ...(entry?.lastAttemptAt !== undefined ? { lastAttemptAt: entry.lastAttemptAt } : {}),
        ...(entry?.lastSuccessAt !== undefined ? { lastSuccessAt: entry.lastSuccessAt } : {}),
        ...(running ? { running: true } : {}),
        ...(Object.keys(results).length > 0 ? { results } : {}),
      });
    }
    return {
      running: this.runningSlots.size > 0,
      activeSlots: [...this.runningSlots].sort((a, b) => a - b),
      ...(this.ledger.lastRunAt !== undefined ? { lastRunAt: this.ledger.lastRunAt } : {}),
      ...(this.nextCheckAt !== undefined ? { nextCheckAt: this.nextCheckAt } : {}),
      accounts,
    };
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    const pool = this.deps.getPool();
    this.pruneOrphanAccounts();
    this.unsubSlotInvalidated = pool.onSlotInvalidated((slot, reason) => {
      this.handleSlotInvalidated(slot, reason);
    });
    this.unsubQuota = pool.onQuotaUpdated((slot, view) => {
      if (this.disposed || this.queryingSlots.has(slot)) return;
      const settings = sanitizeAntigravityWarmup(this.deps.getSettings());
      const changed = this.reconcileSlotQuota(slot, view, settings, this.now(), settings.enabled);
      if (changed) {
        this.persistLedger();
        this.notifyStatus();
      }
      if (settings.enabled) this.reschedule();
    });
    this.onSettingsUpdated();
  }

  onSettingsUpdated(): void {
    if (this.disposed || !this.started) return;
    const settings = sanitizeAntigravityWarmup(this.deps.getSettings());
    const sig = JSON.stringify({ warmup: settings, cliPath: this.deps.getCliPath() ?? '' });
    if (sig === this.lastSettingsSig) return;
    this.lastSettingsSig = sig;
    if (!settings.enabled) {
      this.wasEnabled = false;
      this.startupEarliestAt = undefined;
      this.clearTimer();
      this.nextCheckAt = undefined;
      this.notifyStatus();
      return;
    }
    const now = this.now();
    if (!this.wasEnabled) {
      this.wasEnabled = true;
      this.startupEarliestAt = now + this.rollStartupDelayMs();
    }
    this.ensurePlansForSnapshot(settings, this.deps.getPool().snapshot(), now);
    this.reschedule();
  }

  /**
   * 真实对话（主会话 / 赛马 / 定时任务 / XAgent）成功完成一回合后调用：
   * 将对应账号通道记为本周期已启动，避免闲置预热再对已用通道发多余提示词。
   */
  noteSlotModelUsed(slot: AntigravityAccountSlotId, modelId?: string, at?: number): void {
    if (this.disposed || !isAntigravityAccountSlot(slot) || !modelId || !this.managedSlots().has(slot)) return;
    const channel = antigravityChannelForModel(modelId);
    if (channel === 'unknown') return;
    const snap = this.deps.getPool().snapshot();
    const view = snap.accounts.find((a) => a.slot === slot);
    if (!view || view.configured === false || view.status === 'unverified' || view.status === 'restricted') return;

    const entry = this.ensureAccountLedger(slot);
    const ts = at ?? this.now();
    const prev = entry.channels[channel] ?? {};
    const weekly = view.quota?.windows.find((w) => w.channel === channel && w.window === 'weekly');
    const persistedReset = [prev.plannedResetAt, prev.lastObservedResetsAt, prev.lastWarmedResetsAt].find(
      (t): t is number => t !== undefined && t > ts,
    );
    const futureReset = weekly
      ? (weekly.resetsAt !== undefined && weekly.resetsAt > ts ? weekly.resetsAt : undefined)
      : persistedReset;

    const next: AntigravityWarmupChannelLedger = {
      ...prev,
      lastWarmedAt: ts,
    };
    if (futureReset !== undefined) {
      next.lastWarmedResetsAt = futureReset;
      next.plannedResetAt = futureReset;
      next.plannedWakeAt =
        prev.plannedResetAt === futureReset && prev.plannedWakeAt !== undefined && prev.plannedWakeAt >= futureReset
          ? prev.plannedWakeAt
          : futureReset + this.rollStaggerMs();
    } else {
      delete next.lastWarmedResetsAt;
      delete next.plannedResetAt;
      next.plannedWakeAt = ts + ANTIGRAVITY_WARMUP_DORMANT_COOLDOWN_MS + this.rollStaggerMs();
    }
    entry.channels[channel] = next;

    const settings = sanitizeAntigravityWarmup(this.deps.getSettings());
    const enabledChannels = ANTIGRAVITY_WARMUP_CHANNELS.filter((ch) => settings.channels[ch]?.enabled !== false);
    if (
      entry.nextAutoAt !== undefined &&
      enabledChannels.length > 0 &&
      enabledChannels.every((ch) => {
        const wake = entry.channels[ch]?.plannedWakeAt;
        return wake !== undefined && wake > ts;
      })
    ) {
      delete entry.nextAutoAt;
    }

    this.persistLedger();
    if (settings.enabled && this.started) this.reschedule();
  }

  async runNow(onlySlots?: AntigravityAccountSlotId[]): Promise<AntigravityWarmupStatus> {
    if (this.disposed) return this.status();
    const settings = sanitizeAntigravityWarmup(this.deps.getSettings());
    const pool = this.deps.getPool();
    const snap = pool.snapshot();
    const validTargets = new Set(this.targetSlots(settings, snap));
    const requested = onlySlots !== undefined ? onlySlots : [...validTargets];
    const slots = [...new Set(requested.filter((s) => isAntigravityAccountSlot(s)))];
    if (settings.enabled && slots.some((s) => validTargets.has(s))) {
      this.ledger.nextGlobalAutoAt = this.now() + this.rollCrossSlotGapMs();
      this.persistLedger();
    }
    try {
      for (const slot of slots) {
        await this.enqueueSlotTask(slot, true);
      }
    } finally {
      this.reschedule();
    }
    return this.status();
  }

  async tickAuto(forceQuotaRefresh = false): Promise<void> {
    if (this.disposed) return;
    const settings = sanitizeAntigravityWarmup(this.deps.getSettings());
    if (!settings.enabled) {
      this.clearTimer();
      this.nextCheckAt = undefined;
      return;
    }
    try {
      const pool = this.deps.getPool();
      const snap = pool.snapshot();
      const slots = this.targetSlots(settings, snap);
      if (forceQuotaRefresh) {
        for (const slot of slots) {
          if (this.disposed) break;
          try {
            await this.enqueueSlotTask(slot, false, true);
          } catch (error) {
            log.warn('engine.antigravity', 'warmup tick slot failed', {
              slot,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return;
      }

      const now = this.now();
      if (
        this.ledger.nextGlobalAutoAt !== undefined &&
        this.ledger.nextGlobalAutoAt > now + ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MAX_MS * 2
      ) {
        this.ledger.nextGlobalAutoAt = now + this.rollCrossSlotGapMs();
        this.persistLedger();
      }
      this.ensurePlansForSnapshot(settings, snap, now);
      if (
        (this.startupEarliestAt !== undefined && now < this.startupEarliestAt) ||
        (this.ledger.nextGlobalAutoAt !== undefined && now < this.ledger.nextGlobalAutoAt)
      ) {
        return;
      }

      const dueSlots = slots.filter((slot) => {
        const view = snap.accounts.find((a) => a.slot === slot);
        const wakeAt = this.slotAutoWakeAt(slot, view, settings, now);
        return wakeAt !== undefined && wakeAt <= now;
      });
      if (dueSlots.length === 0) return;

      // 错峰单槽滴灌：每次唤醒随机抽 1 个到期槽位执行，并立下全局跨槽冷却期
      const chosen = dueSlots[Math.floor(this.rand() * dueSlots.length)]!;
      this.ledger.nextGlobalAutoAt = now + this.rollCrossSlotGapMs();
      this.persistLedger();

      try {
        await this.enqueueSlotTask(chosen, false, false);
      } catch (error) {
        log.warn('engine.antigravity', 'warmup tick slot failed', {
          slot: chosen,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.bumpSlotIfStillDue(chosen, settings, this.now());
    } finally {
      this.reschedule();
    }
  }

  private managedSlots(): Set<AntigravityAccountSlotId> {
    return new Set(this.deps.getPool().getSlots());
  }

  private isSlotGenerationCurrent(slot: AntigravityAccountSlotId, expectedGen: number, abortCtrl?: AbortController): boolean {
    return (
      !this.disposed &&
      this.managedSlots().has(slot) &&
      (this.slotGenerations.get(slot) ?? 0) === expectedGen &&
      !abortCtrl?.signal.aborted
    );
  }

  /**
   * 槽位被移除 / 退出登录：立刻清掉该槽的预热台账与在途执行。
   *
   * 台账按槽位号而非账号身份记账，槽位号会被回收复用（`addSlot` 取编号空间隙），
   * 留着旧账号的 `lastWarmedResetsAt` 会让新入住的账号继承上一任的同周期去重状态
   * （既显示不存在的历史，又可能被误判「本周期已预热」而跳过）。退出登录同样换了
   * 账号身份（额度缓存与模型可用性都会清空），一并以清理为准。
   */
  private handleSlotInvalidated(slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out'): void {
    if (this.disposed) return;
    this.slotGenerations.set(slot, (this.slotGenerations.get(slot) ?? 0) + 1);
    this.pendingAutoSlots.delete(slot);
    this.authRecheckAt.delete(slot);
    for (const [ctrl, owner] of this.activeAborts) {
      if (owner === slot) ctrl.abort();
    }
    const hadLedger = slot in this.ledger.accounts;
    if (hadLedger) {
      delete this.ledger.accounts[slot];
      this.persistLedger();
    }
    log.info('engine.antigravity', 'warmup ledger cleared for invalidated account slot', {
      slot,
      reason,
      hadLedger,
    });
    this.notifyStatus();
  }

  /** 清理已不在账号池里的槽位台账（旧版本删除账号后留下的残迹，启动时自愈一次）。 */
  private pruneOrphanAccounts(): void {
    const managed = this.managedSlots();
    let changed = false;
    for (const key of Object.keys(this.ledger.accounts)) {
      const slot = Number(key);
      if (!isAntigravityAccountSlot(slot) || managed.has(slot)) continue;
      delete this.ledger.accounts[slot];
      changed = true;
    }
    if (changed) this.persistLedger();
  }

  private targetSlots(settings: AntigravityWarmupSettings, snap: AntigravityAccountPoolSnapshot): AntigravityAccountSlotId[] {
    const candidates: readonly AntigravityAccountSlotId[] = antigravityMultiAccountSupported(snap) ? settings.slots : [1];
    return candidates.filter((slot) => {
      const account = snap.accounts.find((item) => item.slot === slot);
      return (
        account !== undefined &&
        account.configured !== false &&
        account.status !== 'unverified' &&
        account.status !== 'restricted'
      );
    });
  }

  private warmupCwd(slot: AntigravityAccountSlotId): string {
    const safeSlot = isAntigravityAccountSlot(slot) ? slot : 1;
    const dir = join(this.deps.rootDir, 'warmup-scratch', `slot-${safeSlot}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private async querySlotAccount(
    pool: AntigravityAccountPool,
    slot: AntigravityAccountSlotId,
    force: boolean,
  ): Promise<AntigravityAccountView> {
    this.queryingSlots.add(slot);
    try {
      return await pool.queryAccount(slot, force);
    } finally {
      this.queryingSlots.delete(slot);
    }
  }

  private enqueueSlotTask(
    slot: AntigravityAccountSlotId,
    manual: boolean,
    forceQuotaRefresh = false,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!manual) {
      if (this.pendingAutoSlots.has(slot)) {
        return this.queueBySlot.get(slot) ?? Promise.resolve();
      }
      this.pendingAutoSlots.add(slot);
    }
    const prev = this.queueBySlot.get(slot) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        if (!manual) this.pendingAutoSlots.delete(slot);
        if (this.disposed) return;
        const latestSettings = sanitizeAntigravityWarmup(this.deps.getSettings());
        if (!manual && !latestSettings.enabled) return;
        await this.evaluateAndRunSlot(slot, latestSettings, manual, forceQuotaRefresh);
      })
      .finally(() => {
        if (this.queueBySlot.get(slot) === run) this.queueBySlot.delete(slot);
      });
    this.queueBySlot.set(slot, run);
    return run;
  }

  private async evaluateAndRunSlot(
    slot: AntigravityAccountSlotId,
    settings: AntigravityWarmupSettings,
    manual: boolean,
    forceQuotaRefresh = false,
  ): Promise<void> {
    if (this.disposed) return;
    const pool = this.deps.getPool();
    const snap = pool.snapshot();
    const cachedView = snap.accounts.find((a) => a.slot === slot);
    if (
      !cachedView ||
      cachedView.configured === false ||
      cachedView.status === 'unverified' ||
      cachedView.status === 'restricted'
    ) {
      return;
    }

    const slotGen = this.slotGenerations.get(slot) ?? 0;
    const now = this.now();
    let view: AntigravityAccountView;
    if (manual) {
      view = await this.querySlotAccount(pool, slot, true);
    } else if (cachedView.status === 'auth-required') {
      // 严守 accountPool 粘性暂停（不强行 force 弹登录页），仍可在外部 CLI 重登时自动恢复。
      view = await this.querySlotAccount(pool, slot, false);
    } else {
      const dueReset = cachedView.status === 'ready' && this.hasDueReset(slot, cachedView, settings, now);
      const settledUntilFutureReset =
        !dueReset &&
        !forceQuotaRefresh &&
        cachedView.status === 'ready' &&
        this.allEnabledChannelsRollingUntilFutureReset(slot, cachedView, settings, now);
      if (settledUntilFutureReset && !cachedView.quota) {
        return;
      }
      const stale =
        !settledUntilFutureReset &&
        (!cachedView.quota || cachedView.status !== 'ready' || now - cachedView.quota.queriedAt >= STALE_QUOTA_MS);
      if (forceQuotaRefresh || dueReset) {
        view = await this.querySlotAccount(pool, slot, true);
      } else if (stale) {
        view = await this.querySlotAccount(pool, slot, false);
      } else {
        view = cachedView;
      }
    }
    if (this.disposed || view.status !== 'ready' || !view.quota) return;
    // 额度查询是异步的：期间槽位可能已被移除/退出登录，回来时不能再用旧账号继续预热
    if (!this.isSlotGenerationCurrent(slot, slotGen)) return;
    await this.processSlot(slot, view, settings, manual, slotGen);
  }

  /** 所有已启用通道要么该账号无此桶，要么已有明确的未来 `weekly.resetsAt` 且本周期无需预热：直接休眠到 `resetsAt`，不再周期拉起 `/usage`。 */
  private allEnabledChannelsRollingUntilFutureReset(
    slot: AntigravityAccountSlotId,
    view: AntigravityAccountView,
    settings: AntigravityWarmupSettings,
    now: number,
  ): boolean {
    return areAllEnabledWarmupChannelsRolling(this.ledger.accounts[slot]?.channels, view.quota, settings, now);
  }

  private hasDueReset(
    slot: AntigravityAccountSlotId,
    view: AntigravityAccountView,
    settings: AntigravityWarmupSettings,
    now: number,
  ): boolean {
    return hasDueWarmupChannelReset(this.ledger.accounts[slot]?.channels, view.quota, settings, now);
  }

  private reconcileSlotQuota(
    slot: AntigravityAccountSlotId,
    view: AntigravityAccountView,
    settings: AntigravityWarmupSettings,
    now: number,
    assignPlan: boolean,
  ): boolean {
    if (this.disposed || !this.managedSlots().has(slot)) return false;
    if (view.status !== 'ready' || !view.quota) return false;
    const snap = this.deps.getPool().snapshot();
    const isTarget = this.targetSlots(settings, snap).includes(slot);
    let entry = this.ledger.accounts[slot];
    if (!entry) {
      if (!assignPlan || !isTarget) return false;
      entry = this.ensureAccountLedger(slot);
    }

    let changed = false;
    const availableChannels = antigravityAccountAvailableChannels(view);
    for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
      const weekly = view.quota.windows.find((w) => w.channel === ch && w.window === 'weekly');
      const prev = entry.channels[ch];
      let cur = prev ? { ...prev } : undefined;
      if (!weekly || !(availableChannels?.has(ch) ?? false)) {
        if (cur && (cur.plannedResetAt !== undefined || cur.plannedWakeAt !== undefined)) {
          delete cur.plannedResetAt;
          delete cur.plannedWakeAt;
          entry.channels[ch] = cur;
          changed = true;
        }
        continue;
      }
      if (!cur) cur = {};
      if (cur.lastObservedResetsAt !== weekly.resetsAt || cur.lastObservedRemaining !== weekly.remainingFraction) {
        cur.lastObservedResetsAt = weekly.resetsAt;
        cur.lastObservedRemaining = weekly.remainingFraction;
        changed = true;
      }
      if (weekly.resetsAt !== undefined && weekly.resetsAt > now && isWarmedInObservedCycle(cur, weekly.resetsAt)) {
        if (cur.lastWarmedResetsAt !== weekly.resetsAt) {
          cur.lastWarmedResetsAt = weekly.resetsAt;
          changed = true;
        }
        if (cur.lastResult?.outcome === 'ok' && cur.lastResult.weeklyResetsAt !== weekly.resetsAt) {
          cur.lastResult = { ...cur.lastResult, weeklyResetsAt: weekly.resetsAt };
          changed = true;
        }
      }
      if (assignPlan && isTarget && settings.channels[ch]?.enabled !== false) {
        const evalResult = evaluateChannelWarmupNeed(ch, view.quota, cur, now);
        const keepErrorCooldown =
          evalResult.action === 'warm' &&
          cur.lastResult?.outcome === 'error' &&
          cur.plannedWakeAt !== undefined &&
          cur.plannedWakeAt > now;
        const effectiveWeeklyReset = weekly.resetsAt !== undefined && weekly.resetsAt > now ? weekly.resetsAt : undefined;
        if (!keepErrorCooldown && this.planChannelWake(cur, evalResult, effectiveWeeklyReset, now)) {
          changed = true;
        }
      }
      if (changed || prev) entry.channels[ch] = cur;
    }

    if (assignPlan && isTarget && entry.nextAutoAt !== undefined) {
      delete entry.nextAutoAt;
      changed = true;
    }
    return changed;
  }

  private planChannelWake(
    chLedger: AntigravityWarmupChannelLedger,
    evalResult: ReturnType<typeof evaluateChannelWarmupNeed>,
    weeklyResetsAt: number | undefined,
    now: number,
  ): boolean {
    return planAntigravityChannelWake(chLedger, evalResult, weeklyResetsAt, now, () => this.rollStaggerMs());
  }

  private ensurePlansForSnapshot(
    settings: AntigravityWarmupSettings,
    snap: AntigravityAccountPoolSnapshot,
    now: number,
  ): void {
    const slots = this.targetSlots(settings, snap);
    let changed = false;
    for (const slot of slots) {
      const view = snap.accounts.find((a) => a.slot === slot);
      if (view?.status === 'auth-required') {
        if (!this.authRecheckAt.has(slot)) this.authRecheckAt.set(slot, now + this.intervalMs());
        continue;
      }
      this.authRecheckAt.delete(slot);
      if (view?.status === 'ready' && view.quota) {
        if (this.reconcileSlotQuota(slot, view, settings, now, true)) changed = true;
        continue;
      }
      const entry = this.ensureAccountLedger(slot);
      if (entry.nextAutoAt !== undefined && entry.nextAutoAt > now + ANTIGRAVITY_WARMUP_STAGGER_MAX_MS * 2) {
        entry.nextAutoAt = now + this.rollStaggerMs();
        changed = true;
      }
      const enabledChannels = ANTIGRAVITY_WARMUP_CHANNELS.filter((ch) => settings.channels[ch]?.enabled !== false);
      if (enabledChannels.length === 0) continue;
      for (const ch of enabledChannels) {
        const chLedger = entry.channels[ch];
        if (!chLedger || chLedger.lastResult?.outcome === 'skipped-tier') continue;
        const resetAt = chLedger.lastObservedResetsAt ?? chLedger.lastWarmedResetsAt;
        const hasFutureResetPlan =
          resetAt !== undefined && resetAt > now && chLedger.plannedResetAt === resetAt && chLedger.plannedWakeAt !== undefined;
        if (!hasFutureResetPlan && chLedger.plannedWakeAt !== undefined && chLedger.plannedWakeAt <= now - DORMANT_PLAN_STALE_MS) {
          delete chLedger.plannedResetAt;
          delete chLedger.plannedWakeAt;
          changed = true;
        }
      }
      const hasChannelPlan = enabledChannels.every((ch) => {
        const chLedger = entry.channels[ch];
        if (!chLedger) return false;
        if (chLedger.lastResult?.outcome === 'skipped-tier') return true;
        const resetAt = chLedger.lastObservedResetsAt ?? chLedger.lastWarmedResetsAt;
        if (resetAt !== undefined && resetAt > now && chLedger.plannedResetAt === resetAt && chLedger.plannedWakeAt !== undefined) {
          return true;
        }
        return (
          chLedger.plannedWakeAt !== undefined &&
          chLedger.plannedWakeAt > now - DORMANT_PLAN_STALE_MS &&
          (chLedger.lastWarmedAt === undefined || chLedger.lastWarmedAt < chLedger.plannedWakeAt)
        );
      });
      if (!hasChannelPlan && entry.nextAutoAt === undefined) {
        entry.nextAutoAt = now + this.rollStaggerMs();
        changed = true;
      }
    }
    if (changed) this.persistLedger();
  }

  private slotAutoWakeAt(
    slot: AntigravityAccountSlotId,
    view: AntigravityAccountView | undefined,
    settings: AntigravityWarmupSettings,
    now: number,
  ): number | undefined {
    const entry = this.ledger.accounts[slot];
    return computeWarmupSlotAutoWakeAt(
      entry?.channels,
      entry?.nextAutoAt,
      view,
      settings,
      now,
      this.authRecheckAt.get(slot),
      this.intervalMs(),
    );
  }

  private bumpSlotIfStillDue(slot: AntigravityAccountSlotId, settings: AntigravityWarmupSettings, now: number): void {
    if (this.disposed || !this.managedSlots().has(slot)) return;
    const snap = this.deps.getPool().snapshot();
    const view = snap.accounts.find((a) => a.slot === slot);
    if (view?.status === 'auth-required') {
      this.authRecheckAt.set(slot, now + this.intervalMs());
      return;
    }
    const entry = this.ledger.accounts[slot];
    if (!entry) return;
    let changed = false;
    for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
      if (settings.channels[ch]?.enabled === false) continue;
      const chLedger = entry.channels[ch];
      if (chLedger?.plannedWakeAt !== undefined && chLedger.plannedWakeAt <= now) {
        chLedger.plannedWakeAt = now + this.rollStaggerMs();
        changed = true;
      }
    }
    if (entry.nextAutoAt !== undefined && entry.nextAutoAt <= now) {
      entry.nextAutoAt = now + this.rollStaggerMs();
      changed = true;
    }
    if (changed) this.persistLedger();
  }

  private recordChannelOutcome(
    pool: AntigravityAccountPool,
    slot: AntigravityAccountSlotId,
    entry: AccountLedger,
    ch: AntigravityQuotaChannel,
    quota: NonNullable<AntigravityAccountView['quota']>,
    requestedModel: string | undefined,
    requestedEffort: string | undefined,
    outcome: AntigravityWarmupExecuteResult,
    finishAt: number,
  ): void {
    const weekly = quota.windows.find((w) => w.channel === ch && w.window === 'weekly');
    const prevResetsAt = weekly?.resetsAt;
    if (outcome.outcome === 'ok') {
      pool.markSlotChannelHealthy(slot, outcome.modelId);
      entry.lastSuccessAt = finishAt;
      const nextChLedger: AntigravityWarmupChannelLedger = {
        ...entry.channels[ch],
        lastWarmedAt: finishAt,
        lastResult: {
          channel: ch,
          outcome: 'ok',
          modelId: outcome.modelId,
          ...(outcome.effort ? { effort: outcome.effort } : {}),
          ...(prevResetsAt && prevResetsAt > finishAt ? { weeklyResetsAt: prevResetsAt } : {}),
          at: finishAt,
        },
      };
      if (prevResetsAt && prevResetsAt > finishAt) {
        nextChLedger.lastWarmedResetsAt = prevResetsAt;
        nextChLedger.plannedResetAt = prevResetsAt;
        nextChLedger.plannedWakeAt = prevResetsAt + this.rollStaggerMs();
      } else {
        delete nextChLedger.lastWarmedResetsAt;
        delete nextChLedger.plannedResetAt;
        nextChLedger.plannedWakeAt = finishAt + ANTIGRAVITY_WARMUP_DORMANT_COOLDOWN_MS + this.rollStaggerMs();
      }
      entry.channels[ch] = nextChLedger;
    } else if (outcome.outcome === 'skipped-no-model') {
      const nextSkipped: AntigravityWarmupChannelLedger = {
        ...entry.channels[ch],
        lastResult: { channel: ch, outcome: 'skipped-no-model', at: finishAt },
        plannedWakeAt: finishAt + this.rollStaggerMs(),
      };
      delete nextSkipped.plannedResetAt;
      entry.channels[ch] = nextSkipped;
    } else {
      if (outcome.authRequired) pool.noteAuthRequired?.(slot);
      if (outcome.restricted) pool.markRestricted?.(slot);
      const prevFutureReset = prevResetsAt !== undefined && prevResetsAt > finishAt ? prevResetsAt : undefined;
      const explicitResetMs = outcome.quotaResetMs ?? parseAntigravityQuotaResetMs(outcome.error);
      const explicitResetAt =
        outcome.quotaExhausted && explicitResetMs !== undefined && explicitResetMs >= 0
          ? finishAt + explicitResetMs
          : undefined;
      const baseCooldown = outcome.quotaExhausted
        ? (explicitResetAt ?? prevFutureReset ?? finishAt + ANTIGRAVITY_WARMUP_DORMANT_COOLDOWN_MS)
        : finishAt;
      const nextResetPlan = outcome.quotaExhausted
        ? (explicitResetAt !== undefined
            ? (explicitResetAt > finishAt ? explicitResetAt : undefined)
            : prevFutureReset)
        : undefined;
      const nextErrorLedger: AntigravityWarmupChannelLedger = {
        ...entry.channels[ch],
        lastResult: {
          channel: ch,
          outcome: 'error',
          ...(requestedModel ? { modelId: requestedModel } : {}),
          ...(requestedEffort ? { effort: requestedEffort } : {}),
          at: finishAt,
          error: outcome.error,
        },
        plannedWakeAt: baseCooldown + this.rollStaggerMs(),
      };
      if (nextResetPlan !== undefined) nextErrorLedger.plannedResetAt = nextResetPlan;
      else delete nextErrorLedger.plannedResetAt;
      entry.channels[ch] = nextErrorLedger;
    }
    this.persistLedger();
    this.notifyStatus();
  }

  private async processSlot(
    slot: AntigravityAccountSlotId,
    view: AntigravityAccountView,
    settings: AntigravityWarmupSettings,
    manual: boolean,
    slotGen = this.slotGenerations.get(slot) ?? 0,
  ): Promise<void> {
    if (this.disposed || !view.quota) return;
    // 槽位已失效时绝不能 ensureAccountLedger：那会把刚清掉的台账重新写回（残迹复活）。
    if (!this.isSlotGenerationCurrent(slot, slotGen)) return;
    const pool = this.deps.getPool();
    const accountEnv = pool.account(slot);
    if (!accountEnv.credentialIsolated) return;

    const now = this.now();
    const enabledChannels = ANTIGRAVITY_WARMUP_CHANNELS.filter((ch) => settings.channels[ch]?.enabled !== false);
    if (enabledChannels.length === 0) return;

    const availableChannels = antigravityAccountAvailableChannels(view);
    const entry = this.ensureAccountLedger(slot);

    const toRun: AntigravityQuotaChannel[] = [];
    let ledgerChanged = this.reconcileSlotQuota(slot, view, settings, now, !manual);
    for (const ch of enabledChannels) {
      const chCfg = settings.channels[ch];
      const hasChannel = availableChannels?.has(ch) ?? false;
      const weekly = view.quota.windows.find((w) => w.channel === ch && w.window === 'weekly');
      if (!hasChannel || !weekly) {
        entry.channels[ch] = {
          ...entry.channels[ch],
          lastResult: { channel: ch, outcome: 'skipped-tier', at: now },
        };
        ledgerChanged = true;
        continue;
      }
      const chLedger = entry.channels[ch];
      const evalResult = evaluateChannelWarmupNeed(ch, view.quota, chLedger, now);
      const errorCooldownActive =
        !manual &&
        chLedger?.lastResult?.outcome === 'error' &&
        chLedger.plannedWakeAt !== undefined &&
        chLedger.plannedWakeAt > now;
      if (evalResult.action === 'warm') {
        if (errorCooldownActive) continue;
        toRun.push(ch);
      } else if (
        manual ||
        (chCfg?.enabled &&
          (!chLedger?.lastResult || chLedger.lastResult.outcome !== evalResult.outcome))
      ) {
        entry.channels[ch] = {
          ...chLedger,
          lastResult: {
            channel: ch,
            outcome: evalResult.outcome,
            ...(weekly.resetsAt ? { weeklyResetsAt: weekly.resetsAt } : {}),
            at: now,
          },
        };
        ledgerChanged = true;
      }
    }

    if (toRun.length === 0) {
      if (manual) {
        entry.lastAttemptAt = now;
        this.ledger.lastRunAt = now;
        ledgerChanged = true;
      }
      if (ledgerChanged) this.persistLedger();
      if (manual) this.notifyStatus();
      return;
    }
    if (ledgerChanged) this.persistLedger();

    this.runningSlots.add(slot);
    this.notifyStatus();

    const useBatch = this.deps.executeBatch !== undefined || this.deps.executePrompt === undefined;
    const warmCatalogFn = this.deps.warmCatalog ?? warmAntigravityCatalog;
    const cliPath = this.deps.getCliPath();
    const promptText = this.resolveWarmupPrompt(settings);

    try {
      const cwd = this.warmupCwd(slot);
      let catalogModels = getAntigravityCatalog(accountEnv.catalogKey)?.models ?? [];
      if (!useBatch && toRun.some((ch) => !resolveWarmupChannelSelection(settings.channels[ch], catalogModels, ch, this.deps.getHiddenSlugs?.()))) {
        await warmCatalogFn({ cliPath, account: accountEnv, cwd });
        catalogModels = getAntigravityCatalog(accountEnv.catalogKey)?.models ?? catalogModels;
      }

      const resolvedByChannel = new Map<
        AntigravityQuotaChannel,
        { requestedModel?: string; requestedEffort?: string }
      >();
      for (const ch of toRun) {
        const selection = resolveWarmupChannelSelection(settings.channels[ch], catalogModels, ch, this.deps.getHiddenSlugs?.());
        const chCfg = settings.channels[ch];
        const compatibleModel =
          chCfg?.modelId && isWarmupModelCompatibleWithChannel(chCfg.modelId, ch) ? chCfg.modelId : undefined;
        resolvedByChannel.set(ch, {
          requestedModel: selection?.modelId ?? compatibleModel,
          requestedEffort: selection ? selection.effort : chCfg?.effort,
        });
      }

      if (useBatch) {
        const requests: AntigravityWarmupChannelRequest[] = toRun.map((ch) => {
          const resolved = resolvedByChannel.get(ch)!;
          return {
            channel: ch,
            ...(resolved.requestedModel ? { requestedModelId: resolved.requestedModel } : {}),
            ...(resolved.requestedEffort ? { requestedEffort: resolved.requestedEffort } : {}),
          };
        });
        const execAt = this.now();
        entry.lastAttemptAt = execAt;
        this.ledger.lastRunAt = execAt;
        const abortCtrl = new AbortController();
        this.activeAborts.set(abortCtrl, slot);
        const recorded = new Set<AntigravityQuotaChannel>();
        const recordIfValid = (ch: AntigravityQuotaChannel, outcome: AntigravityWarmupExecuteResult): void => {
          if (!this.isSlotGenerationCurrent(slot, slotGen, abortCtrl) || recorded.has(ch)) return;
          recorded.add(ch);
          const resolved = resolvedByChannel.get(ch);
          this.recordChannelOutcome(
            pool,
            slot,
            entry,
            ch,
            view.quota!,
            resolved?.requestedModel,
            resolved?.requestedEffort,
            outcome,
            this.now(),
          );
        };
        const executeBatch = this.deps.executeBatch ?? runAntigravityWarmupBatch;
        let batchRes: AntigravityWarmupBatchExecuteResult;
        try {
          batchRes = await executeBatch({
            account: accountEnv,
            cliPath,
            cwd,
            prompt: promptText,
            channels: requests,
            hiddenSlugs: this.deps.getHiddenSlugs?.() ?? [],
            interChannelDelayMs: () => this.rollInterChannelDelayMs(),
            signal: abortCtrl.signal,
            ...(this.deps.quota ? { quota: this.deps.quota } : {}),
            onChannelComplete: recordIfValid,
          });
        } finally {
          this.activeAborts.delete(abortCtrl);
        }
        for (const ch of toRun) {
          const outcome = batchRes[ch];
          if (outcome) recordIfValid(ch, outcome);
        }
      } else {
        const execute = this.deps.executePrompt!;
        for (const ch of toRun) {
          if (!this.isSlotGenerationCurrent(slot, slotGen)) break;
          const resolved = resolvedByChannel.get(ch)!;
          const execAt = this.now();
          entry.lastAttemptAt = execAt;
          this.ledger.lastRunAt = execAt;

          const abortCtrl = new AbortController();
          this.activeAborts.set(abortCtrl, slot);
          let outcome: AntigravityWarmupExecuteResult;
          try {
            outcome = await execute({
              account: accountEnv,
              cliPath,
              cwd,
              prompt: promptText,
              channel: ch,
              requestedModelId: resolved.requestedModel,
              requestedEffort: resolved.requestedEffort,
              hiddenSlugs: this.deps.getHiddenSlugs?.() ?? [],
              signal: abortCtrl.signal,
              ...(this.deps.quota ? { quota: this.deps.quota } : {}),
            });
          } finally {
            this.activeAborts.delete(abortCtrl);
          }

          if (!this.isSlotGenerationCurrent(slot, slotGen, abortCtrl)) break;
          this.recordChannelOutcome(
            pool,
            slot,
            entry,
            ch,
            view.quota,
            resolved.requestedModel,
            resolved.requestedEffort,
            outcome,
            this.now(),
          );
          if (outcome.outcome === 'error' && (outcome.restricted || outcome.authRequired)) {
            break;
          }
        }
      }
    } finally {
      pool.markSlotDirty?.(slot);
      this.runningSlots.delete(slot);
      this.notifyStatus();
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private reschedule(explicitDelayMs?: number): void {
    this.clearTimer();
    if (this.disposed) return;
    const settings = sanitizeAntigravityWarmup(this.deps.getSettings());
    if (!settings.enabled) {
      this.nextCheckAt = undefined;
      return;
    }
    const now = this.now();
    const interval = this.intervalMs();
    let targetAt = now + (explicitDelayMs ?? interval);

    if (explicitDelayMs === undefined) {
      const pool = this.deps.getPool();
      const snap = pool.snapshot();
      this.ensurePlansForSnapshot(settings, snap, now);
      const slots = this.targetSlots(settings, snap);
      let earliestSlotAt: number | undefined;
      for (const slot of slots) {
        const view = snap.accounts.find((a) => a.slot === slot);
        const wake = this.slotAutoWakeAt(slot, view, settings, now);
        if (wake !== undefined && (earliestSlotAt === undefined || wake < earliestSlotAt)) {
          earliestSlotAt = wake;
        }
      }
      if (earliestSlotAt !== undefined) {
        const gatedWake = Math.max(
          earliestSlotAt,
          this.startupEarliestAt ?? 0,
          this.ledger.nextGlobalAutoAt ?? 0,
        );
        const clamped = Math.max(now + MIN_WAKE_DELAY_MS, gatedWake);
        if (clamped < targetAt) targetAt = clamped;
      }
    }

    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(1_000, targetAt - now));
    this.nextCheckAt = now + delay;
    this.timer = setTimeout(() => {
      void this.tickAuto(false);
    }, delay);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.unsubQuota?.();
    this.unsubQuota = undefined;
    this.unsubSlotInvalidated?.();
    this.unsubSlotInvalidated = undefined;
    for (const ctrl of this.activeAborts.keys()) ctrl.abort();
    this.activeAborts.clear();
    this.pendingAutoSlots.clear();
    this.authRecheckAt.clear();
    this.queryingSlots.clear();
    this.queueBySlot.clear();
    this.listeners.clear();
  }
}

let warmupSingleton: AntigravityWarmupService | undefined;

export function initAntigravityWarmupService(deps: AntigravityWarmupServiceDeps): AntigravityWarmupService {
  if (warmupSingleton) {
    warmupSingleton.dispose();
  }
  warmupSingleton = new AntigravityWarmupService(deps);
  return warmupSingleton;
}

export function getAntigravityWarmupService(): AntigravityWarmupService | undefined {
  return warmupSingleton;
}

export function disposeAntigravityWarmupService(): void {
  warmupSingleton?.dispose();
  warmupSingleton = undefined;
}
