/**
 * Antigravity (agy) 周限额自动预热调度服务 — 监听额度快照与定期/到期唤醒时钟，
 * 按「用户开启通道 ∩ 账号实际拥有通道」交集在周限额刷新后触发一次预热（使 7d 滚动作数计时开始），
 * 台账原子落盘防重复触发，并支持手动立即预热与双端实时状态订阅。
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  antigravityAccountAvailableChannels,
  antigravityMultiAccountSupported,
  isAntigravityAccountSlot,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityQuotaChannel,
} from '@shared/antigravity';
import {
  ANTIGRAVITY_WARMUP_CHANNELS,
  ANTIGRAVITY_WARMUP_INTERVAL_MS,
  effectiveWarmupPrompt,
  evaluateChannelWarmupNeed,
  isWarmupModelCompatibleWithChannel,
  resolveWarmupChannelSelection,
  sanitizeAntigravityWarmup,
  type AntigravityWarmupAccountStatus,
  type AntigravityWarmupChannelLedger,
  type AntigravityWarmupChannelResult,
  type AntigravityWarmupSettings,
  type AntigravityWarmupStatus,
} from '@shared/antigravityWarmup';

import { log } from '../../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { getAntigravityCatalog } from './antigravityCatalog';
import { warmAntigravityCatalog } from './antigravityCatalogProbe';
import type { AntigravityAccountPool } from '../../providers/antigravity/accountPool';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import {
  runAntigravityWarmupPrompt,
  type AntigravityWarmupExecuteOptions,
  type AntigravityWarmupExecuteResult,
} from './antigravityWarmupExecutor';

const MIN_WAKE_DELAY_MS = 60_000;
const RESET_WAKE_JITTER_MS = 5_000;
const STALE_QUOTA_MS = 6 * 3_600_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

interface AccountLedger {
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  channels: Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelLedger>>;
}

interface PersistedWarmupLedger {
  version: 1;
  lastRunAt?: number;
  accounts: Partial<Record<AntigravityAccountSlotId, AccountLedger>>;
}

export interface AntigravityWarmupServiceDeps {
  rootDir: string;
  getSettings: () => AntigravityWarmupSettings;
  getCliPath: () => string | undefined;
  getPool: () => AntigravityAccountPool;
  now?: () => number;
  intervalMs?: number;
  executePrompt?: (options: AntigravityWarmupExecuteOptions) => Promise<AntigravityWarmupExecuteResult>;
  warmCatalog?: typeof warmAntigravityCatalog;
  /** 只读账号错误分类端口（provider 层注入，解耦具体账号池实现）。 */
  quota?: AntigravityQuotaClassifier;
}

function emptyLedger(): PersistedWarmupLedger {
  return { version: 1, accounts: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function restoreChannelLedger(raw: unknown): AntigravityWarmupChannelLedger | undefined {
  if (!isRecord(raw)) return undefined;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  let lastResult: AntigravityWarmupChannelResult | undefined;
  if (isRecord(raw.lastResult)) {
    const ch = str(raw.lastResult.channel);
    const outcome = str(raw.lastResult.outcome);
    const at = num(raw.lastResult.at);
    if (
      (ch === 'thirdParty' || ch === 'gemini' || ch === 'argon') &&
      (outcome === 'ok' || outcome === 'skipped-tier' || outcome === 'skipped-cooldown' || outcome === 'skipped-no-model' || outcome === 'error') &&
      at !== undefined
    ) {
      lastResult = {
        channel: ch,
        outcome,
        at,
        ...(str(raw.lastResult.modelId) ? { modelId: str(raw.lastResult.modelId) } : {}),
        ...(str(raw.lastResult.effort) ? { effort: str(raw.lastResult.effort) } : {}),
        ...(num(raw.lastResult.weeklyResetsAt) !== undefined ? { weeklyResetsAt: num(raw.lastResult.weeklyResetsAt) } : {}),
        ...(str(raw.lastResult.error) ? { error: str(raw.lastResult.error) } : {}),
      };
    }
  }
  return {
    ...(num(raw.lastWarmedAt) !== undefined ? { lastWarmedAt: num(raw.lastWarmedAt) } : {}),
    ...(num(raw.lastWarmedResetsAt) !== undefined ? { lastWarmedResetsAt: num(raw.lastWarmedResetsAt) } : {}),
    ...(num(raw.lastObservedResetsAt) !== undefined ? { lastObservedResetsAt: num(raw.lastObservedResetsAt) } : {}),
    ...(num(raw.lastObservedRemaining) !== undefined ? { lastObservedRemaining: num(raw.lastObservedRemaining) } : {}),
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
  private lastSettingsSig: string | undefined;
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

  private ledgerFile(): string {
    return join(this.deps.rootDir, 'warmup-state.json');
  }

  private loadLedger(): void {
    const file = this.ledgerFile();
    if (!existsSync(file)) return;
    try {
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.accounts)) throw new Error('unsupported warmup ledger');
      const accounts: PersistedWarmupLedger['accounts'] = {};
      for (const [key, value] of Object.entries(raw.accounts)) {
        const slot = Number(key);
        if (!isAntigravityAccountSlot(slot) || !isRecord(value)) continue;
        const channels: AccountLedger['channels'] = {};
        if (isRecord(value.channels)) {
          for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
            const restored = restoreChannelLedger(value.channels[ch]);
            if (restored) channels[ch] = restored;
          }
        }
        accounts[slot] = {
          ...(typeof value.lastAttemptAt === 'number' && Number.isFinite(value.lastAttemptAt) ? { lastAttemptAt: value.lastAttemptAt } : {}),
          ...(typeof value.lastSuccessAt === 'number' && Number.isFinite(value.lastSuccessAt) ? { lastSuccessAt: value.lastSuccessAt } : {}),
          channels,
        };
      }
      this.ledger = {
        version: 1,
        ...(typeof raw.lastRunAt === 'number' && Number.isFinite(raw.lastRunAt) ? { lastRunAt: raw.lastRunAt } : {}),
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
      if (!settings.enabled) return;
      const snap = pool.snapshot();
      const targetSlots = this.targetSlots(settings, snap);
      if (!targetSlots.includes(slot) || view.status !== 'ready' || !view.quota) return;
      void this.enqueueSlotTask(slot, false).then(() => this.reschedule());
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
      this.clearTimer();
      this.nextCheckAt = undefined;
      this.notifyStatus();
      return;
    }
    this.reschedule(5_000);
    void this.tickAuto(false);
  }

  async runNow(onlySlots?: AntigravityAccountSlotId[]): Promise<AntigravityWarmupStatus> {
    if (this.disposed) return this.status();
    const settings = sanitizeAntigravityWarmup(this.deps.getSettings());
    const pool = this.deps.getPool();
    const snap = pool.snapshot();
    const requested = onlySlots !== undefined ? onlySlots : this.targetSlots(settings, snap);
    const slots = [...new Set(requested.filter((s) => isAntigravityAccountSlot(s)))];
    for (const slot of slots) {
      await this.enqueueSlotTask(slot, true);
    }
    this.reschedule();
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
      for (const slot of slots) {
        if (this.disposed) break;
        try {
          await this.enqueueSlotTask(slot, false, forceQuotaRefresh);
        } catch (error) {
          log.warn('engine.antigravity', 'warmup tick slot failed', {
            slot,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.reschedule();
    }
  }

  private managedSlots(): Set<AntigravityAccountSlotId> {
    return new Set(this.deps.getPool().getSlots());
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
    this.pendingAutoSlots.delete(slot);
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
    if (!antigravityMultiAccountSupported(snap)) return [1];
    return settings.slots.filter((slot) => {
      const account = snap.accounts.find((item) => item.slot === slot);
      return (
        account !== undefined &&
        account.configured !== false &&
        account.status !== 'unverified' &&
        account.status !== 'restricted'
      );
    });
  }

  private warmupCwd(): string {
    const dir = join(this.deps.rootDir, 'warmup-scratch');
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

    const now = this.now();
    let view: AntigravityAccountView;
    if (manual) {
      view = await this.querySlotAccount(pool, slot, true);
    } else if (cachedView.status === 'auth-required') {
      // 严守 accountPool 粘性暂停（不强行 force 弹登录页），仍可在外部 CLI 重登时自动恢复。
      view = await this.querySlotAccount(pool, slot, false);
    } else {
      const dueReset = cachedView.status === 'ready' && this.hasDueReset(slot, cachedView, now);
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
    if (!this.managedSlots().has(slot)) return;
    await this.processSlot(slot, view, settings, manual);
  }

  /** 所有已启用通道要么该账号无此桶，要么已有明确的未来 `weekly.resetsAt` 且本周期无需预热：直接休眠到 `resetsAt`，不再周期拉起 `/usage`。 */
  private allEnabledChannelsRollingUntilFutureReset(
    slot: AntigravityAccountSlotId,
    view: AntigravityAccountView,
    settings: AntigravityWarmupSettings,
    now: number,
  ): boolean {
    const enabledChannels = ANTIGRAVITY_WARMUP_CHANNELS.filter((ch) => settings.channels[ch]?.enabled !== false);
    if (enabledChannels.length === 0) return true;
    const ledger = this.ledger.accounts[slot];
    if (view.quota && view.quota.windows.length > 0) {
      for (const ch of enabledChannels) {
        const res = evaluateChannelWarmupNeed(ch, view.quota, ledger?.channels[ch], now);
        if (res.action === 'warm') return false;
        if (res.outcome === 'skipped-tier') continue;
        const weekly = view.quota.windows.find((w) => w.channel === ch && w.window === 'weekly');
        if (!weekly?.resetsAt || weekly.resetsAt <= now) return false;
      }
      return true;
    }
    if (!ledger) return false;
    for (const ch of enabledChannels) {
      const chLedger = ledger.channels[ch];
      if (!chLedger) return false;
      if (chLedger.lastResult?.outcome === 'skipped-tier') continue;
      const knownReset = chLedger.lastObservedResetsAt ?? chLedger.lastWarmedResetsAt;
      if (knownReset === undefined || knownReset <= now) return false;
      const rolling =
        chLedger.lastWarmedResetsAt === knownReset ||
        (chLedger.lastObservedResetsAt === knownReset &&
          chLedger.lastObservedRemaining !== undefined &&
          chLedger.lastObservedRemaining < 0.999);
      if (!rolling) return false;
    }
    return true;
  }

  private hasDueReset(slot: AntigravityAccountSlotId, view: AntigravityAccountView, now: number): boolean {
    const entry = this.ledger.accounts[slot];
    for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
      const chLedger = entry?.channels[ch];
      const weekly = view.quota?.windows.find((w) => w.channel === ch && w.window === 'weekly');
      const resetAt = weekly?.resetsAt ?? chLedger?.lastObservedResetsAt;
      if (resetAt !== undefined && resetAt <= now) {
        if (chLedger?.lastWarmedAt !== undefined && chLedger.lastWarmedAt >= resetAt) continue;
        return true;
      }
    }
    return false;
  }

  private async processSlot(
    slot: AntigravityAccountSlotId,
    view: AntigravityAccountView,
    settings: AntigravityWarmupSettings,
    manual: boolean,
  ): Promise<void> {
    if (this.disposed || !view.quota) return;
    // 槽位已失效时绝不能 ensureAccountLedger：那会把刚清掉的台账重新写回（残迹复活）。
    if (!this.managedSlots().has(slot)) return;
    const pool = this.deps.getPool();
    const accountEnv = pool.account(slot);
    if (!accountEnv.credentialIsolated) return;

    const now = this.now();
    const enabledChannels = ANTIGRAVITY_WARMUP_CHANNELS.filter((ch) => settings.channels[ch]?.enabled !== false);
    if (enabledChannels.length === 0) return;

    const availableChannels = antigravityAccountAvailableChannels(view);
    const entry = this.ensureAccountLedger(slot);

    const toRun: AntigravityQuotaChannel[] = [];
    let ledgerChanged = false;
    for (const ch of enabledChannels) {
      const chCfg = settings.channels[ch];
      const hasChannel = availableChannels?.has(ch) ?? false;
      const weekly = view.quota.windows.find((w) => w.channel === ch && w.window === 'weekly');
      const chLedger = entry.channels[ch] ?? {};
      if (weekly) {
        if (chLedger.lastObservedResetsAt !== weekly.resetsAt || chLedger.lastObservedRemaining !== weekly.remainingFraction) {
          entry.channels[ch] = {
            ...chLedger,
            lastObservedResetsAt: weekly.resetsAt,
            lastObservedRemaining: weekly.remainingFraction,
          };
          ledgerChanged = true;
        }
      }
      if (!hasChannel || !weekly) {
        entry.channels[ch] = {
          ...entry.channels[ch],
          lastResult: { channel: ch, outcome: 'skipped-tier', at: now },
        };
        ledgerChanged = true;
        continue;
      }
      if (manual) {
        // 手动触发也受「账号无此桶」或「5h/weekly 窗口正硬耗尽」保护（避免明知无权或 0 额度仍硬发请求）
        const evalResult = evaluateChannelWarmupNeed(ch, view.quota, entry.channels[ch], now);
        const blockedByQuota =
          evalResult.action === 'skip' &&
          (evalResult.outcome === 'skipped-tier' ||
            (evalResult.outcome === 'skipped-cooldown' &&
              view.quota.windows.some(
                (w) => w.channel === ch && w.remainingFraction <= 0 && (w.resetsAt === undefined || w.resetsAt > now),
              )));
        if (blockedByQuota) {
          entry.channels[ch] = {
            ...entry.channels[ch],
            lastResult: { channel: ch, outcome: evalResult.outcome, at: now },
          };
          ledgerChanged = true;
          continue;
        }
        toRun.push(ch);
      } else {
        const evalResult = evaluateChannelWarmupNeed(ch, view.quota, entry.channels[ch], now);
        if (evalResult.action === 'warm') {
          toRun.push(ch);
        } else if (
          chCfg?.enabled &&
          (!entry.channels[ch]?.lastResult || entry.channels[ch]!.lastResult!.outcome !== evalResult.outcome)
        ) {
          entry.channels[ch] = {
            ...entry.channels[ch],
            lastResult: { channel: ch, outcome: evalResult.outcome, ...(weekly.resetsAt ? { weeklyResetsAt: weekly.resetsAt } : {}), at: now },
          };
          ledgerChanged = true;
        }
      }
    }

    if (ledgerChanged) this.persistLedger();
    if (toRun.length === 0) {
      if (manual) this.notifyStatus();
      return;
    }

    this.runningSlots.add(slot);
    this.notifyStatus();

    const execute = this.deps.executePrompt ?? runAntigravityWarmupPrompt;
    const warmCatalogFn = this.deps.warmCatalog ?? warmAntigravityCatalog;
    const cliPath = this.deps.getCliPath();
    const promptText = effectiveWarmupPrompt(settings);
    let anySuccess = false;

    try {
      const cwd = this.warmupCwd();
      let catalogModels = getAntigravityCatalog(accountEnv.catalogKey)?.models ?? [];
      if (toRun.some((ch) => !resolveWarmupChannelSelection(settings.channels[ch], catalogModels, ch))) {
        await warmCatalogFn({ cliPath, account: accountEnv, cwd });
        catalogModels = getAntigravityCatalog(accountEnv.catalogKey)?.models ?? catalogModels;
      }

      for (const ch of toRun) {
        if (this.disposed || !this.managedSlots().has(slot)) break;
        const selection = resolveWarmupChannelSelection(settings.channels[ch], catalogModels, ch);
        const chCfg = settings.channels[ch];
        const compatibleModel =
          chCfg?.modelId && isWarmupModelCompatibleWithChannel(chCfg.modelId, ch) ? chCfg.modelId : undefined;
        const requestedModel = selection?.modelId ?? compatibleModel;
        const requestedEffort = selection ? selection.effort : chCfg?.effort;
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
            requestedModelId: requestedModel,
            requestedEffort,
            signal: abortCtrl.signal,
            ...(this.deps.quota ? { quota: this.deps.quota } : {}),
          });
        } finally {
          this.activeAborts.delete(abortCtrl);
        }

        const finishAt = this.now();
        if (outcome.outcome === 'ok') {
          anySuccess = true;
          entry.lastSuccessAt = finishAt;
          const prevResetsAt = view.quota.windows.find((w) => w.channel === ch && w.window === 'weekly')?.resetsAt;
          const nextChLedger: AntigravityWarmupChannelLedger = {
            ...entry.channels[ch],
            lastWarmedAt: finishAt,
            lastResult: {
              channel: ch,
              outcome: 'ok',
              modelId: outcome.modelId,
              ...(outcome.effort ? { effort: outcome.effort } : {}),
              at: finishAt,
            },
          };
          if (prevResetsAt && prevResetsAt > finishAt) nextChLedger.lastWarmedResetsAt = prevResetsAt;
          else delete nextChLedger.lastWarmedResetsAt;
          entry.channels[ch] = nextChLedger;
        } else if (outcome.outcome === 'skipped-no-model') {
          entry.channels[ch] = {
            ...entry.channels[ch],
            lastResult: { channel: ch, outcome: 'skipped-no-model', at: finishAt },
          };
        } else {
          if (outcome.authRequired) pool.noteAuthRequired?.(slot);
          if (outcome.restricted) pool.markRestricted?.(slot);
          entry.channels[ch] = {
            ...entry.channels[ch],
            lastResult: {
              channel: ch,
              outcome: 'error',
              ...(requestedModel ? { modelId: requestedModel } : {}),
              ...(requestedEffort ? { effort: requestedEffort } : {}),
              at: finishAt,
              error: outcome.error,
            },
          };
          if (outcome.restricted) {
            this.persistLedger();
            this.notifyStatus();
            break;
          }
        }
        this.persistLedger();
        this.notifyStatus();
      }

      if (anySuccess && !this.disposed) {
        // 预热完成后立即查一次 /usage：拿回最新 started 的 7d resetsAt 并写进台账，防止同周期再误触发
        const refreshed = await this.querySlotAccount(pool, slot, true);
        if (refreshed.status === 'ready' && refreshed.quota) {
          const checkNow = this.now();
          for (const ch of toRun) {
            const chEntry = entry.channels[ch];
            if (!chEntry || chEntry.lastResult?.outcome !== 'ok') continue;
            const weekly = refreshed.quota.windows.find((w) => w.channel === ch && w.window === 'weekly');
            if (!weekly) continue;
            const updated: AntigravityWarmupChannelLedger = {
              ...chEntry,
              lastObservedResetsAt: weekly.resetsAt,
              lastObservedRemaining: weekly.remainingFraction,
              lastResult: {
                ...chEntry.lastResult,
                ...(weekly.resetsAt && weekly.resetsAt > checkNow ? { weeklyResetsAt: weekly.resetsAt } : {}),
              },
            };
            if (weekly.resetsAt && weekly.resetsAt > checkNow) updated.lastWarmedResetsAt = weekly.resetsAt;
            else delete updated.lastWarmedResetsAt;
            entry.channels[ch] = updated;
          }
          this.persistLedger();
        }
      }
    } finally {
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
      const slots = this.targetSlots(settings, snap);
      for (const slot of slots) {
        const view = snap.accounts.find((a) => a.slot === slot);
        if (!view?.quota) {
          const entry = this.ledger.accounts[slot];
          if (!entry) continue;
          for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
            if (settings.channels[ch]?.enabled === false) continue;
            const chLedger = entry.channels[ch];
            const knownReset = chLedger?.lastObservedResetsAt ?? chLedger?.lastWarmedResetsAt;
            if (knownReset !== undefined && knownReset > now) {
              const wake = Math.max(now + MIN_WAKE_DELAY_MS, knownReset + RESET_WAKE_JITTER_MS);
              if (wake < targetAt) targetAt = wake;
            }
          }
          continue;
        }
        for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
          if (settings.channels[ch]?.enabled === false) continue;
          const res = evaluateChannelWarmupNeed(ch, view.quota, this.ledger.accounts[slot]?.channels[ch], now);
          if (res.nextWakeAt !== undefined) {
            const wake = Math.max(now + MIN_WAKE_DELAY_MS, res.nextWakeAt + RESET_WAKE_JITTER_MS);
            if (wake < targetAt) targetAt = wake;
          }
        }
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
