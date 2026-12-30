/**
 * AntigravityAcpStandbyPool — 严格 1:1 归属的 Antigravity ACP 温备与健康回收池。
 *
 * 设计核心（基于 agy 1.6.3 真机探针实证）：
 * - 首次 `session/list`（纯只读，零 `brain/` 目录、零 SQLite trajectory 污染、零额度消耗）
 *   会触发 `boot.go:65` 嵌入式 language server 启动与 Google OAuth/`loadCodeAssist`/`fetchAvailableModels`
 *   全链路冷启（~2.3–3.4s）；完成后的同进程 `session/new` 仅需 ~38–152ms、`session/resume` 仅需 ~17ms。
 * - 领取后移交完整 1:1 PID 所有权给单个 `AntigravityAdapter`：绝不在活跃会话间共享 PID，
 *   彻底避免 `errorreport.go` 按 PID 归因串号、并发 prompt 互扰、只读沙箱污染与单点崩溃波及。
 * - 严格准入：仅非只读、无 `--add-dir` 额外目录、凭据已隔离、无录制 tap 的常规会话可入池；
 *   槽位失效/登出、CLI 路径变更、应用退出时立即作废并销毁池内全部进程。
 */

import { stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AntigravityAccountSlotId } from '@shared/antigravity';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { ACP_METHOD, sdkChannelFromConnection } from '../acp/acpChannel';
import { acpInitialize } from '../acp/acpHandshake';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpClientHandlers,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import {
  antigravitySpawnEnv,
  antigravityVersionAtLeast,
  onAntigravityCliPresenceInvalidated,
  probeAntigravityVersionAsync,
  type AntigravitySpawnSpec,
} from './resolveAntigravity';

const STANDBY_IDLE_TTL_MS = 8 * 60_000;
const STANDBY_MAX_AGE_MS = 20 * 60_000;
const STANDBY_MAX_REUSES = 8;
const STANDBY_MAX_GLOBAL_ENTRIES = 2;
const STANDBY_REPLENISH_DELAY_MS = 1_500;
const STANDBY_BOOT_TIMEOUT_MS = 30_000;

const ENV_IDENTITY_KEYS = [
  'HOME',
  'USERPROFILE',
  'GEMINI_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'APPDATA',
  'LOCALAPPDATA',
] as const;

const PARKED_HANDLERS: AntigravityAcpClientHandlers = {
  sessionUpdate: async () => undefined,
  requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  createElicitation: async () => ({ action: 'cancel' }),
};

export interface AntigravityStandbyGenerationToken {
  readonly generation: number;
  readonly slotGeneration: number;
}

export interface AntigravityStandbyDescriptor {
  readonly spec: Pick<AntigravitySpawnSpec, 'command' | 'args' | 'shell' | 'label'>;
  readonly accountSlot?: AntigravityAccountSlotId;
  readonly env?: NodeJS.ProcessEnv;
  readonly cliVersion?: string;
  readonly credFingerprint?: string;
  readonly token?: AntigravityStandbyGenerationToken;
}

export interface AntigravityStandbyClaimRequest extends AntigravityStandbyDescriptor {
  readonly handlers: AntigravityAcpClientHandlers;
  readonly onExit: AntigravityAcpProcessOptions['onExit'];
  readonly tap?: AntigravityAcpProcessOptions['tap'];
}

export interface AntigravityStandbyLease {
  readonly key: string;
  readonly process: AntigravityAcpProcess;
  readonly initializeRaw: unknown;
  readonly createdAt: number;
  readonly reuseCount: number;
  readonly generation: number;
  readonly slotGeneration: number;
  readonly credFingerprint: string;
  readonly source: 'ready' | 'inflight';
}

export interface AntigravityStandbyRecycleInput {
  readonly key: string;
  readonly accountSlot?: AntigravityAccountSlotId;
  readonly env?: NodeJS.ProcessEnv;
  readonly process: AntigravityAcpProcess;
  readonly initializeRaw: unknown;
  readonly createdAt: number;
  readonly reuseCount: number;
  readonly generation: number;
  readonly slotGeneration: number;
  readonly credFingerprint: string;
}

interface ReadyStandbyEntry {
  readonly key: string;
  readonly slot?: AntigravityAccountSlotId;
  readonly generation: number;
  readonly slotGeneration: number;
  readonly credFingerprint: string;
  readonly process: AntigravityAcpProcess;
  readonly initializeRaw: unknown;
  readonly createdAt: number;
  lastUsedAt: number;
  readonly reuseCount: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface ReplenishTimerEntry {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly slot: AntigravityAccountSlotId;
}

interface InFlightWarmEntry {
  readonly key: string;
  readonly slot?: AntigravityAccountSlotId;
  readonly generation: number;
  readonly slotGeneration: number;
  claimed: boolean;
  aborted: boolean;
  promise: Promise<ReadyStandbyEntry | undefined>;
}

export interface AntigravityStandbyPoolOptions {
  readonly idleTtlMs?: number;
  readonly maxAgeMs?: number;
  readonly maxReuses?: number;
  readonly maxGlobalEntries?: number;
  readonly replenishDelayMs?: number;
  readonly bootTimeoutMs?: number;
  readonly now?: () => number;
  readonly createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
}

/** 异步读取目标 env 对应 `antigravity-oauth-token` 文件指纹（覆盖槽位 1 及所有外部 `agy` 换号/刷新，零同步 FS 阻塞）。 */
export async function readAntigravityCredentialFingerprint(env?: NodeJS.ProcessEnv): Promise<string> {
  const geminiHome =
    env?.GEMINI_HOME ||
    process.env.GEMINI_HOME ||
    join(env?.HOME || process.env.HOME || homedir(), '.gemini');
  const tokenFile = join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token');
  try {
    const st = await stat(tokenFile);
    return `${Math.floor(st.mtimeMs)}:${st.size}:${st.ino}`;
  } catch {
    return '';
  }
}

export function buildAntigravityStandbyKey(desc: AntigravityStandbyDescriptor): string {
  const env = desc.env;
  const envSig: Record<string, string> = {};
  if (env) {
    for (const k of ENV_IDENTITY_KEYS) {
      const v = env[k];
      if (typeof v === 'string' && v.length > 0) envSig[k] = v;
    }
  }
  return JSON.stringify({
    command: desc.spec.command,
    args: desc.spec.args,
    shell: desc.spec.shell === true,
    slot: desc.accountSlot ?? 1,
    version: desc.cliVersion ?? '',
    cred: desc.credFingerprint ?? '',
    env: envSig,
  });
}

export class AntigravityAcpStandbyPool {
  private readonly idleTtlMs: number;
  private readonly maxAgeMs: number;
  private readonly maxReuses: number;
  private readonly maxGlobalEntries: number;
  private readonly replenishDelayMs: number;
  private readonly bootTimeoutMs: number;
  private readonly now: () => number;
  private readonly createProcess: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;

  private readonly ready = new Map<string, ReadyStandbyEntry>();
  private readonly inflight = new Map<string, InFlightWarmEntry>();
  private readonly replenishTimers = new Map<string, ReplenishTimerEntry>();
  private readonly slotGenerations = new Map<number, number>();
  private generation = 0;
  private disposed = false;

  constructor(options: AntigravityStandbyPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? STANDBY_IDLE_TTL_MS;
    this.maxAgeMs = options.maxAgeMs ?? STANDBY_MAX_AGE_MS;
    this.maxReuses = options.maxReuses ?? STANDBY_MAX_REUSES;
    this.maxGlobalEntries = options.maxGlobalEntries ?? STANDBY_MAX_GLOBAL_ENTRIES;
    this.replenishDelayMs = options.replenishDelayMs ?? STANDBY_REPLENISH_DELAY_MS;
    this.bootTimeoutMs = options.bootTimeoutMs ?? STANDBY_BOOT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.createProcess = options.createProcess ?? createAntigravityAcpProcess;
  }

  size(): number {
    return this.ready.size;
  }

  inflightCount(): number {
    return this.inflight.size;
  }

  captureGenerationToken(slot?: AntigravityAccountSlotId): AntigravityStandbyGenerationToken {
    return {
      generation: this.generation,
      slotGeneration: this.slotGenOf(slot),
    };
  }

  isTokenCurrent(
    token: AntigravityStandbyGenerationToken,
    slot?: AntigravityAccountSlotId,
  ): boolean {
    return token.generation === this.generation && token.slotGeneration === this.slotGenOf(slot);
  }

  private clearReplenishTimer(key: string): void {
    const entry = this.replenishTimers.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.replenishTimers.delete(key);
  }

  private slotGenOf(slot?: AntigravityAccountSlotId): number {
    return this.slotGenerations.get(slot ?? 1) ?? 0;
  }

  private isEntryFresh(entry: Pick<ReadyStandbyEntry, 'process' | 'createdAt' | 'reuseCount'>): boolean {
    if (entry.process.exited) return false;
    if (entry.reuseCount >= this.maxReuses) return false;
    if (this.now() - entry.createdAt >= this.maxAgeMs) return false;
    return true;
  }

  private clearIdleTimer(entry: ReadyStandbyEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  private removeReady(key: string): ReadyStandbyEntry | undefined {
    const entry = this.ready.get(key);
    if (!entry) return undefined;
    this.ready.delete(key);
    this.clearIdleTimer(entry);
    return entry;
  }

  private parkEntry(entry: ReadyStandbyEntry): void {
    const existing = this.removeReady(entry.key);
    if (existing && existing.process !== entry.process) {
      void existing.process.dispose().catch(() => undefined);
    }
    entry.lastUsedAt = this.now();
    entry.process.setTap?.(undefined);
    entry.process.clearStderrTail?.();
    entry.process.rebindHandlers?.(PARKED_HANDLERS, () => {
      if (this.ready.get(entry.key) === entry) {
        this.removeReady(entry.key);
      }
    });
    if (this.idleTtlMs > 0) {
      entry.idleTimer = setTimeout(() => {
        if (this.ready.get(entry.key) !== entry) return;
        this.removeReady(entry.key);
        void entry.process.dispose().catch(() => undefined);
      }, this.idleTtlMs);
      entry.idleTimer.unref?.();
    }
    this.ready.set(entry.key, entry);
    this.enforceGlobalCap();
  }

  private enforceGlobalCap(): void {
    while (this.ready.size > this.maxGlobalEntries) {
      let oldest: ReadyStandbyEntry | undefined;
      for (const entry of this.ready.values()) {
        if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
      }
      if (!oldest) break;
      this.removeReady(oldest.key);
      void oldest.process.dispose().catch(() => undefined);
    }
  }

  /**
   * 尝试领取一个已完成 `initialize + session/list` 冷启的 1:1 温备进程；
   * 命中就绪条目立即返回；若同 key 正在后台预热则无缝汇合等待其就绪。
   */
  async claim(req: AntigravityStandbyClaimRequest): Promise<AntigravityStandbyLease | undefined> {
    if (this.disposed) return undefined;
    const credFingerprint = req.credFingerprint ?? (await readAntigravityCredentialFingerprint(req.env));
    if (this.disposed) return undefined;
    const reqWithCred: AntigravityStandbyClaimRequest = { ...req, credFingerprint };
    const key = buildAntigravityStandbyKey(reqWithCred);
    this.clearReplenishTimer(key);

    const readyEntry = this.removeReady(key);
    if (readyEntry) {
      if (
        this.isTokenCurrent(readyEntry, req.accountSlot) &&
        readyEntry.credFingerprint === credFingerprint &&
        this.isEntryFresh(readyEntry)
      ) {
        readyEntry.process.clearStderrTail?.();
        readyEntry.process.rebindHandlers?.(req.handlers, req.onExit);
        readyEntry.process.setTap?.(req.tap);
        return {
          key,
          process: readyEntry.process,
          initializeRaw: readyEntry.initializeRaw,
          createdAt: readyEntry.createdAt,
          reuseCount: readyEntry.reuseCount,
          generation: readyEntry.generation,
          slotGeneration: readyEntry.slotGeneration,
          credFingerprint: readyEntry.credFingerprint,
          source: 'ready',
        };
      }
      void readyEntry.process.dispose().catch(() => undefined);
    }

    const flight = this.inflight.get(key);
    if (flight && !flight.claimed) {
      flight.claimed = true;
      this.inflight.delete(key);
      const warmed = await flight.promise.catch(() => undefined);
      const latestCred = await readAntigravityCredentialFingerprint(req.env);
      if (
        warmed &&
        !this.disposed &&
        this.isTokenCurrent(flight, req.accountSlot) &&
        warmed.credFingerprint === credFingerprint &&
        latestCred === credFingerprint &&
        this.isEntryFresh(warmed)
      ) {
        warmed.process.clearStderrTail?.();
        warmed.process.rebindHandlers?.(req.handlers, req.onExit);
        warmed.process.setTap?.(req.tap);
        return {
          key,
          process: warmed.process,
          initializeRaw: warmed.initializeRaw,
          createdAt: warmed.createdAt,
          reuseCount: warmed.reuseCount,
          generation: flight.generation,
          slotGeneration: flight.slotGeneration,
          credFingerprint: warmed.credFingerprint,
          source: 'inflight',
        };
      }
      if (warmed) void warmed.process.dispose().catch(() => undefined);
    }
    return undefined;
  }

  /**
   * 将已完成 `session/close` 且健康的空闲 ACP 进程回收到温备池供下一次对话复用；
   * 若池已满/代际作废/凭据指纹变化/超龄超次，立即销毁进程确保零泄漏。
   */
  async recycle(input: AntigravityStandbyRecycleInput): Promise<boolean> {
    input.process.setTap?.(undefined);
    const nextReuseCount = input.reuseCount + 1;
    const currentCred = await readAntigravityCredentialFingerprint(input.env);
    const eligible =
      !this.disposed &&
      this.isTokenCurrent(input, input.accountSlot) &&
      input.credFingerprint === currentCred &&
      !input.process.exited &&
      nextReuseCount < this.maxReuses &&
      this.now() - input.createdAt < this.maxAgeMs &&
      !this.ready.has(input.key);
    if (!eligible) {
      await input.process.dispose().catch(() => undefined);
      return false;
    }
    this.clearReplenishTimer(input.key);
    this.parkEntry({
      key: input.key,
      slot: input.accountSlot,
      generation: input.generation,
      slotGeneration: input.slotGeneration,
      credFingerprint: input.credFingerprint,
      process: input.process,
      initializeRaw: input.initializeRaw,
      createdAt: input.createdAt,
      lastUsedAt: this.now(),
      reuseCount: nextReuseCount,
    });
    log.debug('engine.antigravity', 'recycled healthy ACP process into standby pool', {
      pid: input.process.pid,
      slot: input.accountSlot ?? 1,
      reuseCount: nextReuseCount,
    });
    return true;
  }

  /** 延迟在后台补充 1 个同配置温备进程（已有就绪/在途预热/代际已失效则跳过）。 */
  scheduleReplenish(desc: AntigravityStandbyDescriptor): void {
    if (this.disposed) return;
    if (desc.token && !this.isTokenCurrent(desc.token, desc.accountSlot)) return;
    const key = buildAntigravityStandbyKey(desc);
    if (this.ready.has(key) || this.inflight.has(key) || this.replenishTimers.has(key)) return;
    const tokenAtSchedule = desc.token ?? this.captureGenerationToken(desc.accountSlot);
    const descWithToken: AntigravityStandbyDescriptor = { ...desc, token: tokenAtSchedule };
    if (this.replenishDelayMs <= 0) {
      void this.warmNow(descWithToken);
      return;
    }
    const timer = setTimeout(() => {
      this.replenishTimers.delete(key);
      if (this.disposed || !this.isTokenCurrent(tokenAtSchedule, desc.accountSlot)) return;
      void this.warmNow(descWithToken);
    }, this.replenishDelayMs);
    timer.unref?.();
    this.replenishTimers.set(key, { timer, slot: desc.accountSlot ?? 1 });
  }

  /** 立即预热 1 个温备进程（单飞去重；始终校验磁盘最新凭据指纹，绝不信任过期传入值）。 */
  async warmNow(desc: AntigravityStandbyDescriptor): Promise<boolean> {
    if (this.disposed) return false;
    if (desc.token && !this.isTokenCurrent(desc.token, desc.accountSlot)) return false;
    const tokenAtStart = desc.token ?? this.captureGenerationToken(desc.accountSlot);
    const latestCred = await readAntigravityCredentialFingerprint(desc.env);
    if (this.disposed || !this.isTokenCurrent(tokenAtStart, desc.accountSlot)) return false;
    if (desc.credFingerprint !== undefined && desc.credFingerprint !== latestCred) return false;
    const descWithCred: AntigravityStandbyDescriptor = { ...desc, credFingerprint: latestCred };
    const key = buildAntigravityStandbyKey(descWithCred);
    if (this.ready.has(key)) return true;
    return (await this.warmOne(descWithCred, key, tokenAtStart)) !== undefined;
  }

  private warmOne(
    desc: AntigravityStandbyDescriptor,
    key: string,
    tokenAtStart: AntigravityStandbyGenerationToken,
  ): Promise<ReadyStandbyEntry | undefined> {
    if (this.disposed || this.ready.has(key) || !this.isTokenCurrent(tokenAtStart, desc.accountSlot)) {
      return Promise.resolve(this.ready.get(key));
    }
    const existing = this.inflight.get(key);
    if (existing) return existing.promise;

    const genAtStart = tokenAtStart.generation;
    const slotGenAtStart = tokenAtStart.slotGeneration;
    const credFingerprint = desc.credFingerprint ?? '';
    const createdAt = this.now();
    const t0 = Date.now();
    let proc: AntigravityAcpProcess | undefined;

    const entry: InFlightWarmEntry = {
      key,
      slot: desc.accountSlot,
      generation: genAtStart,
      slotGeneration: slotGenAtStart,
      claimed: false,
      aborted: false,
      promise: Promise.resolve(undefined),
    };
    this.inflight.set(key, entry);
    // 先写入 inflight 再异步启动执行体，防止 createProcess 同步抛错时 finally 早于 set 造成条目永久残留。
    entry.promise = Promise.resolve().then(async (): Promise<ReadyStandbyEntry | undefined> => {
      try {
        // 异步体真正执行前复核代际与 disposed/aborted，防止调度微任务期间失效后仍拉起旧槽位/旧 CLI ACP 进程。
        if (this.disposed || entry.aborted || !this.isTokenCurrent(tokenAtStart, desc.accountSlot)) {
          return undefined;
        }
        proc = this.createProcess({
          command: desc.spec.command,
          args: desc.spec.args,
          cwd: tmpdir(),
          env: antigravitySpawnEnv(desc.spec, desc.env),
          shell: desc.spec.shell === true,
          handlers: PARKED_HANDLERS,
          onExit: () => undefined,
        });
        const channel = proc.channel ?? sdkChannelFromConnection(proc.connection);
        const init = await acpInitialize(channel, {
          clientInfo: { name: 'CyberSlots', version: '0.1.0' },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: true,
          },
          timeoutMs: this.bootTimeoutMs,
          timeoutError: () => new Error('Antigravity standby initialize timed out'),
          expectedProtocolVersion: 1,
        });
        if (
          this.disposed ||
          entry.aborted ||
          this.generation !== genAtStart ||
          this.slotGenOf(desc.accountSlot) !== slotGenAtStart ||
          proc.exited
        ) {
          await proc.dispose().catch(() => undefined);
          return undefined;
        }
        // 纯只读 `session/list` 触发后端冷启（boot.go:65 OAuth + loadCodeAssist + fetchAvailableModels），
        // 不创建任何 trajectory 或 brain/ 目录、不消耗对话额度。
        await channel.request(ACP_METHOD.sessionList, {}, this.bootTimeoutMs);
        const latestCred = await readAntigravityCredentialFingerprint(desc.env);
        if (
          this.disposed ||
          entry.aborted ||
          this.generation !== genAtStart ||
          this.slotGenOf(desc.accountSlot) !== slotGenAtStart ||
          latestCred !== credFingerprint ||
          proc.exited
        ) {
          await proc.dispose().catch(() => undefined);
          return undefined;
        }
        const warmed: ReadyStandbyEntry = {
          key,
          slot: desc.accountSlot,
          generation: genAtStart,
          slotGeneration: slotGenAtStart,
          credFingerprint,
          process: proc,
          initializeRaw: init.raw,
          createdAt,
          lastUsedAt: this.now(),
          reuseCount: 0,
        };
        log.info('engine.antigravity', 'ACP standby process warmed', {
          pid: proc.pid,
          slot: desc.accountSlot ?? 1,
          ms: Date.now() - t0,
          claimed: entry.claimed,
        });
        if (!entry.claimed) {
          this.parkEntry(warmed);
        }
        return warmed;
      } catch (err) {
        log.warn('engine.antigravity', 'ACP standby warm skipped', {
          slot: desc.accountSlot ?? 1,
          ms: Date.now() - t0,
          detail: err instanceof Error ? err.message : String(err),
        });
        if (proc) await proc.dispose().catch(() => undefined);
        return undefined;
      } finally {
        if (this.inflight.get(key) === entry) {
          this.inflight.delete(key);
        }
      }
    });
    return entry.promise;
  }

  /** 指定账号槽登出/移除/重登换号时立即作废并销毁该槽全部温备进程。 */
  async invalidateSlot(slot: AntigravityAccountSlotId): Promise<void> {
    const nextSlotGen = (this.slotGenerations.get(slot) ?? 0) + 1;
    this.slotGenerations.set(slot, nextSlotGen);
    log.info('engine.antigravity', 'ACP standby slot invalidated', {
      slot,
      slotGeneration: nextSlotGen,
      ready: this.ready.size,
      inflight: this.inflight.size,
    });
    const disposals: Promise<void>[] = [];
    for (const [key, timerEntry] of [...this.replenishTimers.entries()]) {
      if (timerEntry.slot === slot) {
        clearTimeout(timerEntry.timer);
        this.replenishTimers.delete(key);
      }
    }
    for (const [key, entry] of [...this.ready.entries()]) {
      if ((entry.slot ?? 1) === slot) {
        this.removeReady(key);
        disposals.push(entry.process.dispose().catch(() => undefined));
      }
    }
    for (const [key, flight] of [...this.inflight.entries()]) {
      if ((flight.slot ?? 1) === slot) {
        this.inflight.delete(key);
        disposals.push(
          flight.promise
            .then((warmed) => (warmed && !flight.claimed ? warmed.process.dispose().catch(() => undefined) : undefined))
            .catch(() => undefined),
        );
      }
    }
    await Promise.allSettled(disposals);
  }

  /** 压力泄压专用排空：销毁全部 ready 并标记在途 inflight aborted，绝不自增 this.generation 以免误杀并发启动。 */
  async drain(): Promise<void> {
    for (const timerEntry of this.replenishTimers.values()) clearTimeout(timerEntry.timer);
    this.replenishTimers.clear();
    const disposals: Promise<void>[] = [];
    for (const key of [...this.ready.keys()]) {
      const entry = this.removeReady(key);
      if (entry) disposals.push(entry.process.dispose().catch(() => undefined));
    }
    for (const [key, flight] of [...this.inflight.entries()]) {
      flight.aborted = true;
      this.inflight.delete(key);
      disposals.push(
        flight.promise
          .then((warmed) => (warmed && !flight.claimed ? warmed.process.dispose().catch(() => undefined) : undefined))
          .catch(() => undefined),
      );
    }
    await Promise.allSettled(disposals);
  }

  /** CLI 路径变更/更新时清空并销毁全部温备进程（池仍可用）。 */
  async invalidateAll(reason?: string): Promise<void> {
    this.generation += 1;
    log.info('engine.antigravity', 'ACP standby pool invalidated', {
      reason: reason ?? 'unspecified',
      generation: this.generation,
      ready: this.ready.size,
      inflight: this.inflight.size,
    });
    for (const timerEntry of this.replenishTimers.values()) clearTimeout(timerEntry.timer);
    this.replenishTimers.clear();
    const disposals: Promise<void>[] = [];
    for (const key of [...this.ready.keys()]) {
      const entry = this.removeReady(key);
      if (entry) disposals.push(entry.process.dispose().catch(() => undefined));
    }
    for (const [key, flight] of [...this.inflight.entries()]) {
      this.inflight.delete(key);
      disposals.push(
        flight.promise
          .then((warmed) => (warmed && !flight.claimed ? warmed.process.dispose().catch(() => undefined) : undefined))
          .catch(() => undefined),
      );
    }
    await Promise.allSettled(disposals);
  }

  /** 应用退出：永久关闭并销毁全部温备进程。 */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    await this.invalidateAll('dispose');
  }
}

let defaultPool: AntigravityAcpStandbyPool | undefined;
let unsubPresenceInvalidator: (() => void) | undefined;

export function defaultAntigravityStandbyPool(): AntigravityAcpStandbyPool {
  if (!defaultPool) {
    defaultPool = new AntigravityAcpStandbyPool();
    unsubPresenceInvalidator = onAntigravityCliPresenceInvalidated((reason) => {
      void defaultPool?.invalidateAll(reason ?? 'cli-presence-invalidated');
    });
  }
  return defaultPool;
}

export async function invalidateDefaultAntigravityStandbySlot(slot: AntigravityAccountSlotId): Promise<void> {
  await defaultPool?.invalidateSlot(slot);
}

export async function disposeDefaultAntigravityStandbyPool(): Promise<void> {
  unsubPresenceInvalidator?.();
  unsubPresenceInvalidator = undefined;
  const pool = defaultPool;
  defaultPool = undefined;
  if (pool) await pool.disposeAll();
}

export interface AntigravityLeaseMeta {
  readonly key: string;
  readonly initializeRaw: unknown;
  readonly createdAt: number;
  readonly reuseCount: number;
  readonly generation: number;
  readonly slotGeneration: number;
  readonly credFingerprint: string;
}

/** 启动入口在任何 await 前捕获温备池代际令牌（供适配器零额外分支调用）。 */
export function captureAntigravityStandbyToken(
  pool: AntigravityAcpStandbyPool | undefined,
  accountSlot?: AntigravityAccountSlotId,
): AntigravityStandbyGenerationToken | undefined {
  return pool?.captureGenerationToken(accountSlot);
}

export interface AcquireAntigravityProcessInput {
  readonly spec: AntigravitySpawnSpec;
  readonly standbyPool?: AntigravityAcpStandbyPool;
  readonly standbyEligible: boolean;
  readonly accountSlot?: AntigravityAccountSlotId;
  readonly env?: NodeJS.ProcessEnv;
  readonly cliVersion?: string;
  readonly preCapturedToken?: AntigravityStandbyGenerationToken;
  readonly handlers: AntigravityAcpClientHandlers;
  readonly onExit: AntigravityAcpProcessOptions['onExit'];
  readonly tap?: AntigravityAcpProcessOptions['tap'];
  readonly isDisposed: () => boolean;
  readonly spawnFresh: (spec: AntigravitySpawnSpec) => AntigravityAcpProcess;
}

export interface AcquireAntigravityProcessResult {
  readonly process: AntigravityAcpProcess;
  readonly standbyHit: 'ready' | 'inflight' | 'miss';
  readonly claimedInitRaw?: unknown;
  readonly leaseMeta?: AntigravityLeaseMeta;
  readonly freshToken?: AntigravityStandbyGenerationToken;
  readonly credFingerprint?: string;
}

/** 适配器启动入口统一领用：在 await claim 之前锁定代际令牌与凭据指纹，失效后绝不赋予新代际。 */
export async function acquireAntigravityProcess(
  input: AcquireAntigravityProcessInput,
): Promise<AcquireAntigravityProcessResult> {
  const preToken =
    input.preCapturedToken ??
    (input.standbyEligible && input.standbyPool
      ? input.standbyPool.captureGenerationToken(input.accountSlot)
      : undefined);
  const credFingerprint = await readAntigravityCredentialFingerprint(input.env);
  if (input.isDisposed()) {
    throw new Error(L('Antigravity 适配器已释放', 'Antigravity adapter has been disposed'));
  }
  const assertTokenStillCurrent = (): void => {
    if (
      input.standbyEligible &&
      input.standbyPool &&
      preToken &&
      !input.standbyPool.isTokenCurrent(preToken, input.accountSlot)
    ) {
      const currentToken = input.standbyPool.captureGenerationToken(input.accountSlot);
      log.warn('engine.antigravity', 'aborted stale ACP launch due to standby generation drift', {
        slot: input.accountSlot ?? 1,
        preGeneration: preToken.generation,
        currentGeneration: currentToken.generation,
        preSlotGeneration: preToken.slotGeneration,
        currentSlotGeneration: currentToken.slotGeneration,
      });
      throw new Error(
        L(
          'Antigravity 配置或账号状态在启动期间已变更，已中止旧规格启动',
          'Antigravity CLI or account changed during startup; aborted stale launch',
        ),
      );
    }
  };
  assertTokenStillCurrent();
  if (input.standbyEligible && input.standbyPool) {
    const lease = await input.standbyPool.claim({
      spec: input.spec,
      accountSlot: input.accountSlot,
      env: input.env,
      cliVersion: input.cliVersion,
      credFingerprint,
      handlers: input.handlers,
      onExit: input.onExit,
      ...(input.tap ? { tap: input.tap } : {}),
    });
    if (input.isDisposed()) {
      if (lease) await lease.process.dispose().catch(() => undefined);
      throw new Error(L('Antigravity 适配器已释放', 'Antigravity adapter has been disposed'));
    }
    if (lease) {
      return {
        process: lease.process,
        standbyHit: lease.source,
        claimedInitRaw: lease.initializeRaw,
        leaseMeta: {
          key: lease.key,
          initializeRaw: lease.initializeRaw,
          createdAt: lease.createdAt,
          reuseCount: lease.reuseCount,
          generation: lease.generation,
          slotGeneration: lease.slotGeneration,
          credFingerprint: lease.credFingerprint,
        },
        credFingerprint: lease.credFingerprint,
      };
    }
    assertTokenStillCurrent();
  }
  return {
    process: input.spawnFresh(input.spec),
    standbyHit: 'miss',
    ...(preToken ? { freshToken: preToken } : {}),
    credFingerprint,
  };
}

export interface ReleaseAntigravityProcessInput {
  readonly process: AntigravityAcpProcess | undefined;
  readonly sessionId: string;
  readonly nativeCloseSessions: boolean;
  readonly canRecycleBase: boolean;
  readonly standbyPool?: AntigravityAcpStandbyPool;
  readonly leaseMeta?: AntigravityLeaseMeta;
  readonly accountSlot?: AntigravityAccountSlotId;
  readonly env?: NodeJS.ProcessEnv;
}

/** 适配器释放收口：先优雅 `session/close`，健康且允许回收时归还温备池，否则销毁进程树。 */
export async function releaseOrRecycleAntigravityProcess(
  input: ReleaseAntigravityProcessInput,
): Promise<void> {
  const { process } = input;
  if (!process) return;
  process.setTap?.(undefined);
  let closeSessionOk = false;
  if (input.nativeCloseSessions && input.sessionId && typeof process.connection.closeSession === 'function') {
    try {
      await withDeadline(
        process.connection.closeSession({ sessionId: input.sessionId }),
        1_000,
        () => new Error('Antigravity session/close timed out'),
      );
      closeSessionOk = true;
    } catch (error) {
      log.debug('engine.antigravity', 'session close skipped', {
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (closeSessionOk && input.canRecycleBase && !process.exited && input.standbyPool && input.leaseMeta) {
    await input.standbyPool.recycle({
      key: input.leaseMeta.key,
      accountSlot: input.accountSlot,
      env: input.env,
      process,
      initializeRaw: input.leaseMeta.initializeRaw,
      createdAt: input.leaseMeta.createdAt,
      reuseCount: input.leaseMeta.reuseCount,
      generation: input.leaseMeta.generation,
      slotGeneration: input.leaseMeta.slotGeneration,
      credFingerprint: input.leaseMeta.credFingerprint,
    });
    return;
  }
  await process.dispose();
}

/** 异步解析并校验 Antigravity CLI 版本（经 cliProbe.versionAsync 校准 key 与磁盘指纹，命中缓存零额外 spawn）。 */
export async function resolveAndCheckAntigravityVersion(opts: {
  readonly cliPath?: string;
  readonly minVersion: string;
  readonly probeVersion?: (cliPath?: string) => string | undefined;
}): Promise<{ readonly version: string | undefined; readonly ok: boolean; readonly versionMs: number }> {
  const t0 = Date.now();
  const version = opts.probeVersion
    ? opts.probeVersion(opts.cliPath)
    : await probeAntigravityVersionAsync(opts.cliPath);
  return {
    version,
    ok: antigravityVersionAtLeast(version, opts.minVersion),
    versionMs: Date.now() - t0,
  };
}

/** 冷启动完成 initialize 后构造温备回收元数据（必须使用 start 入口前捕获的代际令牌与凭据指纹）。 */
export function buildFreshAntigravityLeaseMeta(opts: {
  readonly standbyEligible: boolean;
  readonly spec: AntigravitySpawnSpec | undefined;
  readonly accountSlot?: AntigravityAccountSlotId;
  readonly env?: NodeJS.ProcessEnv;
  readonly cliVersion?: string;
  readonly credFingerprint?: string;
  readonly token?: AntigravityStandbyGenerationToken;
  readonly initializeRaw: unknown;
}): AntigravityLeaseMeta | undefined {
  if (!opts.standbyEligible || !opts.spec || !opts.token) return undefined;
  const credFingerprint = opts.credFingerprint ?? '';
  return {
    key: buildAntigravityStandbyKey({
      spec: opts.spec,
      accountSlot: opts.accountSlot,
      env: opts.env,
      cliVersion: opts.cliVersion,
      credFingerprint,
    }),
    initializeRaw: opts.initializeRaw,
    createdAt: Date.now(),
    reuseCount: 0,
    generation: opts.token.generation,
    slotGeneration: opts.token.slotGeneration,
    credFingerprint,
  };
}

/** 会话启动完成后按条件与代际令牌预约补池。 */
export function maybeScheduleAntigravityStandbyReplenish(opts: {
  readonly standbyEligible: boolean;
  readonly standbyPool?: AntigravityAcpStandbyPool;
  readonly spec: AntigravitySpawnSpec | undefined;
  readonly accountSlot?: AntigravityAccountSlotId;
  readonly env?: NodeJS.ProcessEnv;
  readonly cliVersion?: string;
  readonly credFingerprint?: string;
  readonly leaseMeta?: AntigravityLeaseMeta;
  readonly freshToken?: AntigravityStandbyGenerationToken;
  readonly token?: AntigravityStandbyGenerationToken;
}): void {
  if (!opts.standbyEligible || !opts.spec || !opts.standbyPool) return;
  const token =
    opts.token ??
    (opts.leaseMeta
      ? { generation: opts.leaseMeta.generation, slotGeneration: opts.leaseMeta.slotGeneration }
      : opts.freshToken);
  opts.standbyPool.scheduleReplenish({
    spec: opts.spec,
    accountSlot: opts.accountSlot,
    env: opts.env,
    cliVersion: opts.cliVersion,
    credFingerprint: opts.credFingerprint ?? opts.leaseMeta?.credFingerprint,
    token,
  });
}
