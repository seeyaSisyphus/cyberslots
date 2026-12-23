/**
 * KapServerHost — 懒启动的单例 `kimi web`（kap-server）宿主。
 *
 * 全部 kimi KAP 会话共享一个 server 进程（kap-server 本身即一 server
 * 多 session 设计）。生命周期模式沿用 OpencodeServerHost：starting
 * promise 去重、exit 自清理、退出树杀。
 *
 * 发现优先于 spawn：用户自己跑着的 `kimi web` 实例（实例注册表
 * <home>/server/instances/*.json + <home>/server.token）直接复用，
 * 不重复起进程；外来实例退出时按「error 态 + 下次操作懒重连」处理。
 *
 * 鉴权：REST 走 Authorization: Bearer；WS 走 Sec-WebSocket-Protocol
 * 子协议 `kimi-code.bearer.<token>`（token 来自 <home>/server.token）。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { KapDetection, KimiCatalogModel } from '@shared/types';
import { L } from '../../i18n';
import { killEngineTree } from '../killTree';
import { log } from '../../log/logger';
import { spawnParentWatchdog } from '../../platform/parentWatchdog';
import { alive, identity } from '../../platform/processIdentity';
import { app } from 'electron';
import {
  getManagedChildrenRegistryPath,
  initManagedChildrenRegistry,
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import { newestNpmPackage } from '../npmGlobal';
import { kimiSpawnEnv, resolveKimiCli } from './resolveKimi';
import { kimiEffortDomain } from '@shared/kimiEfforts';
import { kapRecord, parseKapJsonRecord } from './dialect/wireParse';

const READY_TIMEOUT_MS = 30_000;
/** 看门狗异常退出后的退避重建档位（最多 3 次；健康运行 ≥30s 后计数归零）。 */
const WATCHDOG_RESPAWN_BACKOFF_MS = [1_000, 3_000, 10_000] as const;
const WATCHDOG_HEALTHY_UPTIME_MS = 30_000;

/** `GET /models` 目录缓存保鲜期。目录只随 CLI 升级/供应商切换而变，
 *  一次会话内不必反复拉；换代（reset）时另行作废。 */
const CATALOG_TTL_MS = 60_000;

/** `GET /api/v1/meta` 身份探测：短超时；成功缓存 60s，失败缓存 15s
 *  （失败恢复通常比版本切换频繁，但不能每个调用都打服务端）。 */
const META_TTL_MS = 60_000;
const META_FAILURE_TTL_MS = 15_000;
const META_TIMEOUT_MS = 3_000;

/** 已就绪 server 的连接信息 — adapter 据此建 REST/WS 客户端。 */
export interface KapServerInfo {
  /** http://127.0.0.1:PORT（无尾斜杠）。 */
  origin: string;
  token: string;
  /** server 代次 — 进程更替 +1，adapter 据此判断连接失效。 */
  gen: number;
}

/** meta 探测失败类型：超时 / 非 2xx / 401 / 响应不成形。 */
type KapServerMetaFailure = 'timeout' | 'http' | 'unauthorized' | 'bad-json';

/** `GET /api/v1/meta` 的 server 身份面 —— 版本选路与「同端口换进程」识别共用。
 *  失败也返回该形状（`failure` 非空）：调用方不得把「没探测到」当成旧版本。 */
export interface KapServerMeta {
  /** `data.server_version` 原文（不做 semver 归一）。 */
  serverVersion?: string;
  /** `data.server_id`：同端口换进程时变化（host gen 不变也要换代）。 */
  serverId?: string;
  /** `data.started_at`：与 serverId 一起构成进程指纹。 */
  startedAt?: string;
  capabilities: Readonly<Record<string, unknown>>;
  fetchedAt: number;
  failure?: KapServerMetaFailure;
  httpStatus?: number;
  errorCode?: number;
}

function kimiHomeOf(explicit?: string): string {
  return explicit ?? process.env.KIMI_CODE_HOME ?? join(homedir(), '.kimi-code');
}

/** 实例注册表扫描：<home>/server/instances/<serverId>.json（snake_case:
 *  server_id/pid/host/port/started_at/heartbeat_at），token 不在注册表里
 *  （只在 <home>/server.token）。返回第一个 pid 存活的实例。 */
function scanLiveInstance(home: string): { host: string; port: number; pid: number } | undefined {
  const dir = join(home, 'server', 'instances');
  if (!existsSync(dir)) return undefined;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const doc = parseKapJsonRecord(readFileSync(join(dir, name), 'utf8'));
        const pid = Number(doc.pid ?? 0);
        const port = Number(doc.port ?? 0);
        if (pid > 0 && port > 0 && alive(pid)) {
          return { host: String(doc.host ?? '127.0.0.1'), port, pid };
        }
      } catch {
        /* 单个坏文件不阻断扫描 */
      }
    }
  } catch {
    /* 目录不可读 = 视为无实例 */
  }
  return undefined;
}

function readServerToken(home: string): string | undefined {
  try {
    const token = readFileSync(join(home, 'server.token'), 'utf8').trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/**
 * KAP 静态探测（同步、不 spawn）— engineConfigs 快照 / 启动检测共用。
 * installed = npm 全局 kimi 入口存在；running = 注册表有存活实例。
 */
export function detectKap(explicitHome?: string): KapDetection {
  const home = kimiHomeOf(explicitHome);
  const managed = newestNpmPackage('@moonshot-ai/kimi-code');
  const entry = managed ? join(managed.packageRoot, 'dist', 'main.mjs') : undefined;
  const installed = !!entry && existsSync(entry);
  return { installed, version: installed ? managed?.version : undefined, running: !!scanLiveInstance(home) };
}

/** KapServerHost 构造选项（仅生命周期策略，不改变协议语义）。 */
export interface KapServerHostOptions {
  /** 是否允许复用用户已在跑的 `kimi web` 实例。
   *  默认 true = 生产行为（发现优先，外部实例只断开引用、不杀）；
   *  false = 跳过 tryAdopt，始终自行 spawn 并负责 stop（录制器等隔离场景）。 */
  adoptExternal?: boolean;
}

export class KapServerHost {
  /** 外部实例复用开关（构造时定格；诊断/测试可读）。 */
  private readonly adoptExternal: boolean;
  private child: ChildProcess | undefined;
  private info: KapServerInfo | undefined;
  /** 本次 info 对应的 home（切换后需换 server）。 */
  private homeKey = '';
  /** 复用的外来实例（用户自己跑的 kimi web）— 不归我们杀。 */
  private external = false;
  /** 外来实例的 pid（`external` 只有布尔会 ghost block：真外部实例退出后闸门仍为
   *  true，升级被永久挡住）。存活期由 `adoptedExternal` 叠加 `alive` 判定。 */
  private externalPid: number | undefined;
  /** 父死看门狗（自有 server 才有）：应用硬死时由它收掉 server（契约 133）。 */
  private watchdog: ChildProcess | undefined;
  private watchdogRespawnTimer: NodeJS.Timeout | undefined;
  private generation = 0;
  private starting: Promise<KapServerInfo> | undefined;
  private adopting: Promise<KapServerInfo | undefined> | undefined;
  private adoptGen = -1;
  private adoptAttempt = 0;
  private adoptCommittedAttempt = 0;
  private lifecycleGen = 0;
  private readonly stderrTail: string[] = [];
  /** kimi 统一子代理模型配置（全局作用域）。 */
  private secondaryModel: { key: string; payload: Record<string, unknown> } | undefined;

  /** `GET /models` 目录缓存（server 级、与会话无关；见 fetchModelCatalog）。 */
  private catalogCache: { at: number; entries: KimiCatalogModel[] } | undefined;
  private catalogEpoch = 0;
  private readonly catalogRevisionByEntries = new WeakMap<readonly KimiCatalogModel[], number>();
  /** 目录请求 single-flight：N 个适配器同时收到 __global__ 事件时只发一次 GET。 */
  private catalogInFlight: Promise<KimiCatalogModel[]> | undefined;
  private catalogForceInFlight: Promise<KimiCatalogModel[]> | undefined;
  /** 目录请求启动序号：只允许最新启动的请求写缓存（reset 与换代都递增）。 */
  private catalogFetchSeq = 0;

  /** `GET /api/v1/meta` 身份缓存（server 级；见 fetchServerMeta）。 */
  private serverMeta: KapServerMeta | undefined;
  private serverMetaInFlight: Promise<KapServerMeta> | undefined;
  private serverMetaForceInFlight: Promise<KapServerMeta> | undefined;

  /** server 侧**实际生效**的 [secondary_model]（每次 ensure/PATCH 后回读）。
   *  与 secondaryModel（本应用想要的）分开：两者不一致时正是「显示≠实际」的现场。 */
  private liveSecondary: { model?: string; hasPool: boolean; force: boolean } | undefined;

  /** 本应用想要「跟随引擎默认」（未配统一模型），但引擎侧**仍残留**统一模型配置。
   *
   *  成因是引擎硬限制：POST /config 是 deepMerge（只覆盖不删除），实测任何 payload
   *  （{}/null/空表）都删不掉已存在的 `[secondary_model]`，而 `default_model` 单独存在
   *  即构成隐式单条目池 → 子代理仍绑定它。即「跟随引擎默认」一旦写过就回不去。
   *  这种情况必须**如实上报**（UI 不能显示「跟随引擎默认」而实际仍绑着模型）。 */
  get hasResidualSecondary(): boolean {
    return !this.secondaryModel && !!this.liveSecondary?.model;
  }

  /** server 侧实际生效的统一子代理模型（未配置/未知时 undefined）。 */
  get liveSecondaryModel(): string | undefined {
    return this.liveSecondary?.model;
  }

  /** 配置实时来源（SessionManager 注入）：每次 spawn/PATCH 现取，避免 host
   *  长期持有旧快照；也让「改设置 → 空闲重启」这条链路无需显式传参。 */
  private secondaryModelProvider: (() => { key: string; payload: Record<string, unknown> } | undefined) | undefined;

  setSecondaryModelProvider(fn: () => { key: string; payload: Record<string, unknown> } | undefined): void {
    this.secondaryModelProvider = fn;
  }

  /** 启动检测缓存（app ready 后跑一次；设置页/日志展示）。 */
  private detection: KapDetection | undefined;

  constructor(options: KapServerHostOptions = {}) {
    this.adoptExternal = options.adoptExternal !== false;
  }

  /** 诊断/测试：本 host 是否允许复用外部实例（默认 true，生产行为不变）。 */
  get allowsExternalAdoption(): boolean {
    return this.adoptExternal;
  }

  get running(): boolean {
    return !!this.info;
  }

  get catalogEntries(): readonly KimiCatalogModel[] | undefined {
    return this.catalogCache?.entries;
  }

  get catalogRevision(): number {
    return this.catalogEpoch;
  }

  async fetchModelCatalogSnapshot(
    force = false,
    throwOnError = false,
    allowStart = true,
  ): Promise<{ models: KimiCatalogModel[]; revision: number }> {
    const models = await this.fetchModelCatalog(force, throwOnError, allowStart);
    return { models, revision: this.catalogRevisionByEntries.get(models) ?? 0 };
  }

  /** 当前 server 是否为复用用户自跑的实例（外部实例：不归我们杀，
   *  也写不了它的子代理配置 —— 调用方据此避免谎报「已生效」）。
   *
   *  **必须叠加存活期**：`external` 是采纳那一刻的布尔，真外部实例被用户 Ctrl+C
   *  之后它仍为 true → 升级闸门永久误挡（ghost block）。这里以最初采纳的 pid
   *  探活，进程没了就如实回到「不是外部实例」。 */
  get adoptedExternal(): boolean {
    return this.external && this.externalPid !== undefined && alive(this.externalPid);
  }

  /** server 归属变化（复用外部实例 ↔ 自有进程）时的观察者。
   *  子代理配置「能不能写进去」随归属翻转（用户可能先改设置、之后才开 kimi
   *  会话触发 adopt），调用方据此实时刷新展示，而不是只在改设置那一刻判一次。 */
  private readonly ownershipListeners = new Set<() => void>();
  private readonly catalogListeners = new Set<() => void>();

  onCatalogChanged(fn: () => void): () => void {
    this.catalogListeners.add(fn);
    return () => this.catalogListeners.delete(fn);
  }

  private notifyCatalogChanged(): void {
    for (const fn of [...this.catalogListeners]) {
      try {
        fn();
      } catch {
        /* 目录观察者不得影响生命周期 */
      }
    }
  }

  onServerOwnershipChange(fn: () => void): () => void {
    this.ownershipListeners.add(fn);
    return () => this.ownershipListeners.delete(fn);
  }

  private notifyOwnershipChange(): void {
    for (const fn of [...this.ownershipListeners]) {
      try {
        fn();
      } catch {
        /* 观察者异常不得影响 host 生命周期 */
      }
    }
  }

  /** app 启动时的能力检测：静态探测 + 若有活实例做一次 healthz 确认。
   *  只发现不拉起 — spawn 留到第一个 kimi KAP 会话按需进行。 */
  async detectAtStartup(): Promise<KapDetection> {
    const det = detectKap();
    if (det.running && this.adoptExternal) {
      // 注册表说活着 ≠ 真能服务（心跳文件可能滞后）— healthz 双确认。
      const adopted = await this.tryAdopt(kimiHomeOf()).catch(() => undefined);
      det.running = !!adopted;
    } else if (det.running) {
      det.running = false;
    }
    this.detection = det;
    log.info('host.kap', 'startup detect', { installed: det.installed, version: det.version, running: det.running });
    return det;
  }

  lastDetection(): KapDetection | undefined {
    return this.detection;
  }

  /** `GET /api/v1/models` 的权威目录（server 级、与会话无关，含引擎的
   *  display_name / 思考档位 / 上下文窗口 / 退役迁移元数据）。
   *
   *  两处消费共用这一份缓存，避免每会话各拉一次：
   *   ① 适配器 `refreshCatalog`（会话内 `models.update` 事件的 catalog 载荷）；
   *   ② 远端目录水合（`rpcHandler` 的 `models.labels` 与思考档位兜底 ——
   *      手机端不持引擎目录，见契约 260）。
   *  失败返回上一次成功值（无则空表）：调用方按「引擎未声明」处理，绝不猜值。
   *  `throwOnError=true` 时改为上抛，供设置管理面进入失败重试而非误判真实空目录。
   *  force = true 绕过 60s TTL（全局目录变更/重连），并发请求 single-flight。 */
  async fetchModelCatalog(force = false, throwOnError = false, allowStart = true): Promise<KimiCatalogModel[]> {
    const lifecycleAtRequest = this.lifecycleGen;
    // force = 全局目录变更/重连：绕过 60s TTL。并发 force 调用（N 个适配器收到
    // 同一 __global__ 帧）由 single-flight 合并成一次 GET。
    if (!force && this.catalogCache && Date.now() - this.catalogCache.at < CATALOG_TTL_MS) {
      return this.catalogCache.entries;
    }
    if (force) {
      if (this.catalogForceInFlight) return this.settleCatalogRequest(this.catalogForceInFlight, throwOnError);
      // 更早的非 force TTL 刷新可能仍在途：先等它落地，再发一次真正的新请求，
      // 否则 catalog-change 事件会拿回变更前的缓存。等待期间可能发生 reset 并
      // 启动新请求，故循环复查而非只查一次。
      while (this.catalogInFlight) {
        await this.catalogInFlight.catch(() => undefined);
        if (this.catalogForceInFlight) return this.settleCatalogRequest(this.catalogForceInFlight, throwOnError);
      }
    } else if (this.catalogInFlight) {
      return this.settleCatalogRequest(this.catalogInFlight, throwOnError);
    }
    if (lifecycleAtRequest !== this.lifecycleGen) {
      if (throwOnError) throw new Error('Kimi model catalog request superseded by host reset');
      return this.catalogCache?.entries ?? [];
    }
    const request = this.fetchModelCatalogInner(allowStart, lifecycleAtRequest);
    this.catalogInFlight = request;
    if (force) this.catalogForceInFlight = request;
    try {
      return await this.settleCatalogRequest(request, throwOnError);
    } finally {
      if (this.catalogInFlight === request) this.catalogInFlight = undefined;
      if (this.catalogForceInFlight === request) this.catalogForceInFlight = undefined;
    }
  }

  private async settleCatalogRequest(
    request: Promise<KimiCatalogModel[]>,
    throwOnError: boolean,
  ): Promise<KimiCatalogModel[]> {
    try {
      return await request;
    } catch (err) {
      if (throwOnError) throw err;
      return this.catalogCache?.entries ?? [];
    }
  }

  private async serverInfoForRead(lifecycleAtRequest: number): Promise<KapServerInfo | undefined> {
    if (this.starting) {
      const started = await this.starting.catch(() => undefined);
      if (lifecycleAtRequest !== this.lifecycleGen) return this.info ?? this.starting;
      if (started) return this.info === started ? started : this.info ?? this.starting;
    }
    if (lifecycleAtRequest !== this.lifecycleGen) return this.info ?? this.starting;
    const seen = this.info;
    if (seen) {
      const alive = await this.confirmAlive().catch(() => false);
      if (lifecycleAtRequest !== this.lifecycleGen) return this.info ?? this.starting;
      if (alive && this.info === seen) return seen;
      if (this.info !== seen) {
        if (this.info) return this.info;
        if (this.starting) return this.starting.catch(() => undefined);
      }
      if (this.info === seen) {
        this.clearServerScopedState();
        this.notifyOwnershipChange();
      }
    }
    const adopted = await this.tryAdopt(kimiHomeOf(), this.lifecycleGen);
    if (lifecycleAtRequest !== this.lifecycleGen) return this.info ?? this.starting;
    return adopted ?? this.info;
  }

  private async fetchModelCatalogInner(allowStart: boolean, lifecycleAtRequest: number): Promise<KimiCatalogModel[]> {
    try {
      if (lifecycleAtRequest !== this.lifecycleGen) throw new Error('Kimi model catalog request superseded by host reset');
      // 设置页/远端目录只读不允许拉起新 server；无活实例时按不可用处理，
      // 真会话启动（adapter ensure）才走完整 ensure/spawn 路径。
      const info = allowStart ? await this.ensure() : await this.serverInfoForRead(lifecycleAtRequest);
      if (!info) throw new Error('Kimi KAP server unavailable');
      const requestSeq = ++this.catalogFetchSeq;
      const res = await fetch(`${info.origin}/api/v1/models`, {
        headers: { Authorization: `Bearer ${info.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Kimi model catalog request failed (${res.status})`);
      const body = (await res.json()) as unknown;
      if (!body || typeof body !== 'object') throw new Error('Kimi model catalog returned malformed payload');
      const envelope = Array.isArray(body) ? null : (body as { code?: unknown; data?: unknown });
      if (envelope && envelope.code !== 0) {
        throw new Error(`Kimi model catalog returned code ${String(envelope.code)}`);
      }
      const payload = Array.isArray(body) ? body : envelope?.data;
      const holder = kapRecord(payload);
      const rawItems = Array.isArray(payload)
        ? payload
        : holder && Array.isArray(holder.items)
          ? holder.items
          : null;
      if (!rawItems) throw new Error('Kimi model catalog returned malformed items payload');
      const entries = parseCatalogItems(payload);
      if (rawItems.length > 0 && entries.length === 0) {
        throw new Error('Kimi model catalog returned no valid model entries');
      }
      // 代次守卫：在途期间 host 换代后，旧 server 的目录不得写进新代次缓存；
      // 同代次内只允许最新启动的请求写缓存，防 reset 后并发旧响应覆盖新结果。
      if (info !== this.info || requestSeq !== this.catalogFetchSeq) {
        throw new Error('Kimi model catalog request superseded by host restart');
      }
      const changed = JSON.stringify(this.catalogCache?.entries) !== JSON.stringify(entries);
      if (changed) this.catalogEpoch += 1;
      this.catalogRevisionByEntries.set(entries, this.catalogEpoch);
      this.catalogCache = { at: Date.now(), entries };
      if (changed) this.notifyCatalogChanged();
      return entries;
    } catch (err) {
      log.warn('host.kap', 'model catalog fetch failed', { detail: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  private clearServerScopedState(): void {
    this.info = undefined;
    this.homeKey = '';
    this.external = false;
    this.externalPid = undefined;
    this.liveSecondary = undefined;
    this.catalogCache = undefined;
    this.catalogEpoch += 1;
    this.serverMeta = undefined;
    this.serverMetaInFlight = undefined;
    this.serverMetaForceInFlight = undefined;
    this.notifyCatalogChanged();
  }

  /** `GET /api/v1/meta` 的 server 身份（版本 / 实例 id / 启动时刻 / 能力面）。
   *
   *  成功缓存 60s、失败缓存 15s（失败也返回对象，调用方不必区分 undefined 与
   *  「未探测」）；force=true 绕过 TTL（重连时比较 serverId/startedAt 识别同端口
   *  换进程）。并发请求 single-flight 合并，写回前校验 info 代次：换代后迟到的
   *  响应只返回失败对象，绝不把旧 server 的版本写进新代次缓存。 */
  async fetchServerMeta(force = false): Promise<KapServerMeta> {
    if (!force && this.serverMeta && Date.now() - this.serverMeta.fetchedAt < this.serverMetaTtl()) {
      return this.serverMeta;
    }
    if (force) {
      if (this.serverMetaForceInFlight) return this.serverMetaForceInFlight;
      // 与目录同一口径：更早的非 force 刷新若仍在途，先等它落地再发一次真正的新
      // 请求，否则重连拿到的可能还是换代前的缓存。
      if (this.serverMetaInFlight) await this.serverMetaInFlight.catch(() => undefined);
      if (this.serverMetaForceInFlight) return this.serverMetaForceInFlight;
    } else if (this.serverMetaInFlight) {
      return this.serverMetaInFlight;
    }
    const request = this.fetchServerMetaInner();
    this.serverMetaInFlight = request;
    if (force) this.serverMetaForceInFlight = request;
    try {
      return await request;
    } finally {
      if (this.serverMetaInFlight === request) this.serverMetaInFlight = undefined;
      if (this.serverMetaForceInFlight === request) this.serverMetaForceInFlight = undefined;
    }
  }

  private serverMetaTtl(): number {
    return this.serverMeta?.failure ? META_FAILURE_TTL_MS : META_TTL_MS;
  }

  private async fetchServerMetaInner(): Promise<KapServerMeta> {
    let info: KapServerInfo | undefined;
    try {
      info = await this.ensure();
      const res = await fetch(`${info.origin}/api/v1/meta`, {
        headers: { Authorization: `Bearer ${info.token}` },
        signal: AbortSignal.timeout(META_TIMEOUT_MS),
      });
      if (!res.ok) {
        const errorCode = await readResponseErrorCode(res);
        const failure: KapServerMetaFailure = res.status === 401 ? 'unauthorized' : 'http';
        return this.commitServerMeta(info, failedServerMeta(Date.now(), failure, res.status, errorCode));
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return this.commitServerMeta(info, failedServerMeta(Date.now(), 'bad-json', res.status));
      }
      const envelope = kapRecord(body);
      const errorCode = typeof envelope?.code === 'number' ? envelope.code : undefined;
      if (!envelope || envelope.code !== 0) {
        return this.commitServerMeta(info, failedServerMeta(Date.now(), 'bad-json', res.status, errorCode));
      }
      const data = kapRecord(envelope.data);
      const meta: KapServerMeta = {
        ...(typeof data?.server_version === 'string' ? { serverVersion: data.server_version } : {}),
        ...(typeof data?.server_id === 'string' ? { serverId: data.server_id } : {}),
        ...(typeof data?.started_at === 'string' ? { startedAt: data.started_at } : {}),
        capabilities: kapRecord(data?.capabilities) ?? {},
        fetchedAt: Date.now(),
      };
      return this.commitServerMeta(info, meta);
    } catch (err) {
      const failure: KapServerMetaFailure = isTimeoutError(err) ? 'timeout' : 'http';
      const meta = failedServerMeta(Date.now(), failure);
      if (!info) {
        log.warn('host.kap', 'server meta probe failed', { gen: undefined, failure });
        return meta;
      }
      return this.commitServerMeta(info, meta);
    }
  }

  /** 写回缓存前的代次守卫（同 fetchModelCatalogInner）：旧 server 的身份面
   *  不得挂到新代次上。失败对象不含任何版本字段，避免调用方误用迟到的旧版本。 */
  private commitServerMeta(info: KapServerInfo, meta: KapServerMeta): KapServerMeta {
    if (info !== this.info) {
      log.warn('host.kap', 'server meta probe failed', { gen: info.gen, status: meta.httpStatus, failure: 'http' });
      return failedServerMeta(Date.now(), 'http', meta.httpStatus, meta.errorCode);
    }
    this.serverMeta = meta;
    if (meta.failure) {
      log.warn('host.kap', 'server meta probe failed', {
        gen: info.gen,
        status: meta.httpStatus,
        code: meta.errorCode,
        failure: meta.failure,
      });
    } else {
      log.info('host.kap', 'server meta', { gen: info.gen, version: meta.serverVersion, serverId: meta.serverId });
    }
    return meta;
  }

  /** 确保 server 可用（幂等；并发汇合）。home 变化时换代重启。
   *  子代理配置指纹变化**不在此处硬杀**：那会打断正在执行的回合。由
   *  SessionManager 等到该引擎全部空闲再 stop()，随后按新配置 spawn/PATCH。 */
  ensure(explicitHome?: string, secondaryModel?: { key: string; payload: Record<string, unknown> }): Promise<KapServerInfo> {
    const home = kimiHomeOf(explicitHome);
    // provider 注册后即唯一真源；返回 undefined = 显式清除（跟随主模型）。
    // 清除靠「最小合法形态 + 回读对账」，无 env 通道（见下方 spawn env 注释）。
    const next = this.secondaryModelProvider ? this.secondaryModelProvider() : secondaryModel;
    this.secondaryModel = next;
    // 启动在途时即使 info 已写入也必须合流，等待 PATCH/回读全部完成。
    if (this.starting) return this.starting;
    if (this.info && this.homeKey === home) {
      if (this.external && this.secondaryModel) {
        log.warn('host.kap', 'external kimi web adopted — unified subagent model config NOT applied');
      }
      // 外来实例可能随时被用户 Ctrl+C — 轻量确认后返回。
      const seen = this.info;
      const seenLifecycle = this.lifecycleGen;
      return this.confirmAlive().then((ok) => {
        if (this.lifecycleGen !== seenLifecycle) {
          // stop/reset 是显式终止语义：没有新代次在途时不得借回调重新 spawn。
          if (this.starting) return this.starting;
          if (this.info && this.info !== seen) return this.info;
          throw new Error('kimi web start cancelled');
        }
        if (ok && this.info === seen) return seen;
        // 并发 ensure 已换代/正在重启时，不得再次 reset 把新启动取消掉。
        if (this.info !== seen) return this.ensure(explicitHome);
        this.reset();
        return this.ensure(explicitHome);
      });
    }
    if (this.info && this.homeKey !== home) this.stop();
    if (this.starting) return this.starting;
    const request = this.start(home).finally(() => {
      if (this.starting === request) this.starting = undefined;
    });
    this.starting = request;
    return request;
  }

  private async confirmAlive(): Promise<boolean> {
    if (!this.info) return false;
    // 自有子进程：进程活着即可（exit 回调已负责清理）。
    if (!this.external) return !!this.child;
    try {
      const res = await fetch(`${this.info.origin}/api/v1/healthz`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async start(home: string): Promise<KapServerInfo> {
    const startGen = this.lifecycleGen;
    const assertCurrent = (): void => {
      if (startGen !== this.lifecycleGen) throw new Error('kimi web start cancelled');
    };
    // 1) 先发现：复用已在跑的实例（含用户自己起的）。
    const adopted = await this.tryAdopt(home, startGen);
    assertCurrent();
    if (adopted) return adopted;
    if (this.info && this.homeKey === home) return this.info;

    // 2) spawn `kimi web`：--no-open 免弹浏览器；--log-level error 让就绪
    //    输出退化为单行 "Kimi server: <url>#token=..."（比多行 banner 好解析）。
    //    端口不显式指定 — kap-server 自己从默认端口起找空闲位并写实例注册表。
    const spec = resolveKimiCli(['web', '--no-open', '--log-level', 'error']);
    const child = spawn(spec.command, spec.args, {
      cwd: home,
      detached: process.platform === 'darwin',
      shell: spec.shell ?? false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: (() => {
        const env = kimiSpawnEnv(explicitOrUndefined(home), spec.command);
        // 这里**刻意不写** KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL：该实验开关已随
        // kimi-code 0.42.0（PR #3634）连同「池始终开启」一起删除，全包内零读取点，
        // 写它对本窗口的 CLI 是空操作（契约 334 已认定）。「跟随主模型」现在只靠
        // ① POST /api/v1/config 的最小合法形态 ② 回读对账（`hasResidualSecondary`
        // → `degradedReason: 'residual'`）如实上报残留，不靠 env 压过任何东西。
        // 继承环境里的同名变量也不动 —— 那是用户自己的环境，不属于本程序。
        return env;
      })(),
    });
    this.child = child;
    this.external = false;
    this.externalPid = undefined;
    this.stderrTail.length = 0;
    if (child.pid && process.platform === 'darwin') {
      if (!getManagedChildrenRegistryPath()) initManagedChildrenRegistry(app.getPath('userData'));
      registerDarwinManagedChild({
        pid: child.pid,
        pathHint: managedChildPathHint(spec.command, spec.args, 'kimi'),
        kind: 'kap-server',
      });
    }
    if (child.pid) {
      void isolateLinuxChildProcess({ pid: child.pid, kind: 'engine-host', tag: 'kimi' });
    }
    log.info('host.kap', 'kimi web spawned', { command: spec.command, home, pid: child.pid });
    this.attachWatchdog(child);

    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    });
    child.once('exit', (code) => {
      if (child.pid) unregisterDarwinManagedChild(child.pid);
      log.warn('host.kap', 'kimi web exited', { code, external: this.external, stderrTail: this.stderrTail.slice(-6).join(' | ') });
      if (this.child === child) this.reset();
    });

    // 就绪 = stdout 出现 "Kimi server: http://…"（run.ts formatReadyLine）。
    const readyUrl = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(
        () => reject(new Error(`${L('kimi web 启动超时', 'kimi web startup timed out')}\n${this.stderrTail.slice(-6).join('\n')}`)),
        READY_TIMEOUT_MS,
      );
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (d: string) => {
        buf += d;
        // 剥 ANSI 色码再匹配 — banner 分支（默认 log-level）的 URL 带 chalk
        // 着色，不剥会把转义序列吸进 origin。
        const plain = buf.replace(/\u001b\[[0-9;]*m/g, '');
        const m = plain.match(/Kimi server(?: ready)?:?\s+(https?:\/\/\S+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`${L('kimi web 提前退出', 'kimi web exited early')} (code=${code})\n${this.stderrTail.slice(-6).join('\n')}`));
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(new Error(L(`无法启动 kimi CLI: ${err.message}（未安装？运行 npm i -g @moonshot-ai/kimi-code）`, `Failed to launch the kimi CLI: ${err.message} (not installed? run npm i -g @moonshot-ai/kimi-code)`)));
      });
    }).catch((err) => {
      // 就绪行失败也必须成对清理（server + 看门狗），否则残留看门狗会把下一次
      // 正常启动的 server 当成孤儿收掉。
      this.disposeChild(child, 'ready-failed');
      throw err;
    });

    // URL 形如 http://127.0.0.1:58627/#token=xxx — token 在 fragment；
    // 缺 fragment 时兜底读 <home>/server.token（首启已落盘）。
    const [base, frag] = readyUrl.split('#');
    const origin = base!.replace(/\/+$/, '');
    const token = /token=([^&\s]+)/.exec(frag ?? '')?.[1] ?? readServerToken(home);
    if (!token) {
      this.disposeChild(child, 'token-missing');
      throw new Error(L('kimi web 已启动但拿不到 bearer token（server.token 缺失）', 'kimi web started but no bearer token (server.token missing)'));
    }

    // 就绪段的健康检查/回读失败必须走同一出口 dispose：`this.child` 若仍指向活进程，
    // 下一次 ensure() 会经实例注册表把自家 child 采纳成 external —— 那正是「升级被
    // 外部实例永久挡住」的复发路径（R-03）。PATCH 自带 try/catch（只降级、不杀
    // server；child 保留使自采纳守卫继续生效），不在此 catch 内。
    let ready: KapServerInfo;
    try {
      assertCurrent();
      await this.waitHealthy(origin);
      assertCurrent();
      this.generation++;
      this.catalogEpoch += 1;
      this.notifyCatalogChanged();
      ready = { origin, token, gen: this.generation };
      this.info = ready;
      this.homeKey = home;
      this.external = false;
      this.externalPid = undefined;
      this.child = child;
      assertCurrent();
      // 先回读现状（也是 hasResidualSecondary 的判据来源），再按形态自适应下发。
      await this.refreshLiveSecondary(ready);
      assertCurrent();
      if (this.secondaryModel) await this.patchSecondaryModel(ready);
      assertCurrent();
    } catch (err) {
      this.disposeChild(child, 'start-failed');
      throw err;
    }
    this.notifyOwnershipChange(); // 自有进程（配置可写）+ 残留态变化

    log.info('host.kap', 'kimi web ready', { origin, external: this.external });
    return ready;
  }

  /** 发现并验证一个已在跑的实例；成功则采纳（external，不归我们杀）。
   *  `adoptExternal:false` 时直接跳过 —— 录制器/隔离场景必须有自己的进程所有权。 */
  private async tryAdopt(home: string, startGen = this.lifecycleGen): Promise<KapServerInfo | undefined> {
    if (this.adopting && this.adoptGen === startGen) {
      return this.adopting;
    }
    const request = this.tryAdoptInner(home, startGen);
    this.adopting = request;
    this.adoptGen = startGen;
    try {
      return await request;
    } finally {
      if (this.adopting === request) this.adopting = undefined;
    }
  }

  private async tryAdoptInner(home: string, startGen = this.lifecycleGen): Promise<KapServerInfo | undefined> {
    if (!this.adoptExternal) return undefined;
    const attempt = this.adoptAttempt + 1;
    this.adoptAttempt = attempt;
    const inst = scanLiveInstance(home);
    if (!inst) return undefined;
    // 自家 child 不得被采纳为 external：start() 在途（或历史失败残留）时注册表里
    // 必然有它自己的记录，采纳它会把「自有进程」伪装成外部实例 —— 于是升级闸门
    // 永久误挡，且配置写不进去（R-03）。
    if (this.child && inst.pid === this.child.pid) return undefined;
    const token = readServerToken(home);
    if (!token) return undefined;
    const host = inst.host === '0.0.0.0' ? '127.0.0.1' : inst.host;
    const origin = `http://${host}:${inst.port}`;
    try {
      const res = await fetch(`${origin}/api/v1/healthz`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return undefined;
    } catch {
      return undefined;
    }
    if (startGen !== this.lifecycleGen) return undefined;
    if (this.adoptCommittedAttempt > attempt && this.info) return this.info;
    if (
      this.info?.origin === origin &&
      this.info.token === token &&
      this.externalPid === inst.pid &&
      alive(inst.pid)
    ) return this.info;
    if (this.child) return undefined;
    this.clearServerScopedState();
    this.generation++;
    this.info = { origin, token, gen: this.generation };
    this.adoptCommittedAttempt = attempt;
    this.homeKey = home;
    this.external = true;
    // 记录采纳时的 pid：ghost block 的判据（见 adoptedExternal）。
    this.externalPid = inst.pid;

    if (this.secondaryModel) {
      log.warn('host.kap', 'adopted external kimi web — secondary model config NOT applied', { origin });
    }

    // 外部实例也要回读：它可能带着残留的 [secondary_model]（用户此前自跑时设的），
    // 而本应用已改回「跟随引擎默认」—— 那种情况同样要如实上报（写不进 ≠ 无事发生）。
    await this.refreshLiveSecondary(this.info);
    if (startGen !== this.lifecycleGen) return undefined;
    this.notifyOwnershipChange(); // 外部实例（配置写不进去）
    log.info('host.kap', 'adopted external kimi web', { origin });
    return this.info;
  }

  /** POST /api/v1/config 写 [secondary_model]；外部实例不写。
   *
   *  **引擎的 POST /config 是 deepMerge 语义（只覆盖、不删除）**，且校验规则要求
   *  `force` 与 `models` **互斥**（force=true 时带 models → CONFIG_INVALID
   *  FORCE_EXCLUDES_MODELS；见 CLI 的 assertValidSubagentModelConfig）。
   *  实测（2026-10-04，沙箱 KIMI_CODE_HOME + 真 CLI）确认两条硬约束：
   *    1. 任何 payload 都**删不掉**已存在的 `[secondary_model.models]` 池
   *       （{} / null / 空表全试过，均被 merge 忽略）；
   *    2. 池子存在时 `default_model` 必须是池键，否则 default_model not a pool key。
   *  于是 wire 形态必须**按 server 现状自适应**：
   *    · 无池子 → {default_model, force}：保住 force 可达（这是「强制覆盖」唯一合法形态）；
   *    · 有池子 → {default_model, force:false, models:{…, [model]:''}}：把池键补齐，
   *      且 force 强制降级为 false（真发 force:true 会与残留池组成非法配置，
   *      子代理派发时直接抛 CONFIG_INVALID）。
   *  force 一律**显式**下发 true/false —— 缺键等于「不动旧值」，会让关掉的开关
   *  在引擎侧残留为 true（实测确认的显示≠实际）。 */
  private async patchSecondaryModel(info: KapServerInfo): Promise<void> {
    if (this.external || !this.secondaryModel) return;
    const cfg = this.secondaryModel;
    const model = typeof cfg.payload.default_model === 'string' ? cfg.payload.default_model : '';
    if (!model) return;
    const wantForce = cfg.payload.force === true;
    try {
      // 先读现状：池子是否存在决定了唯一合法的 wire 形态（且池子删不掉，只能顺从）。
      const current = await this.readSecondaryModel(info);
      if (info !== this.info) return;
      const pool = current?.models;
      const hasPool = !!pool && Object.keys(pool).length > 0;
      const body: Record<string, unknown> = hasPool
        // 有池子：force 必须为 false（与池互斥），并把目标别名补进池键。
        ? { default_model: model, force: false, models: { ...pool, [model]: pool[model] ?? '' } }
        : { default_model: model, force: wantForce };
      if (hasPool && wantForce) {
        log.warn('host.kap', 'secondary model force requested but pool exists — force downgraded to false', {
          model,
          poolKeys: Object.keys(pool!).length,
        });
      }
      const rejected = await this.postSecondaryModel(info, body);
      if (info !== this.info) return;
      if (rejected) {
        log.warn('host.kap', 'secondary model PATCH rejected', { status: rejected.status, code: rejected.code, msg: rejected.msg });
      } else {
        log.info('host.kap', 'secondary model PATCH applied', { key: cfg.key, pool: hasPool, force: body.force === true });
      }
      // 无论成败都回读：被拒时 liveSecondary 保留真实（旧的）状态，UI 才不会谎报已生效。
      let live = await this.refreshLiveSecondary(info);
      if (info !== this.info) return;
      // **写后自愈**：读-改-写之间存在窗口 —— 引擎可能在此期间重载 config.toml
      //（用户手改文件 / 别处写入），于是刚 POST 的 force 落进了「此刻才出现」的池子，
      // 组成引擎明令禁止的 force+models（子代理派发时抛 CONFIG_INVALID）。
      // 实测可复现（2026-10-04）。这里**只纠正一次**：把 force 降级并把池键补齐，
      // 不做循环重试（真正的持续竞争应由用户停手，不是无限打服务端）。
      if (live?.force === true && live.hasPool) {
        log.warn('host.kap', 'secondary model became force+pool after write — correcting once', { model });
        const fixPool = await this.readSecondaryModel(info);
        const fixModels = fixPool?.models ?? {};
        const corrected = await this.postSecondaryModel(info, {
          default_model: model,
          force: false,
          models: { ...fixModels, [model]: fixModels[model] ?? '' },
        });
        if (info !== this.info) return;
        if (corrected) {
          log.warn('host.kap', 'secondary model correction rejected', { code: corrected.code, msg: corrected.msg });
        }
        live = await this.refreshLiveSecondary(info);
        if (info !== this.info) return;
      }
    } catch (err) {
      log.warn('host.kap', 'secondary model PATCH failed', { detail: err instanceof Error ? err.message : String(err) });
    }
  }

  /** 单次 POST [secondary_model]。成功返回 undefined；被拒返回状态码与消息。 */
  private async postSecondaryModel(
    info: KapServerInfo,
    body: Record<string, unknown>,
  ): Promise<{ status: number; code?: number; msg?: string } | undefined> {
    const res = await fetch(`${info.origin}/api/v1/config`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ secondary_model: body }),
      signal: AbortSignal.timeout(10_000),
    });
    const resBody = (await res.json()) as { code?: number; msg?: string };
    if (!res.ok || resBody.code !== 0) return { status: res.status, code: resBody.code, msg: resBody.msg };
    return undefined;
  }

  /** 读 server 当前的 [secondary_model]（PATCH 前判形态用）。失败返回 undefined。 */
  private async readSecondaryModel(info: KapServerInfo): Promise<{ defaultModel?: string; models?: Record<string, string>; force?: boolean } | undefined> {
    try {
      const res = await fetch(`${info.origin}/api/v1/config`, {
        headers: { Authorization: `Bearer ${info.token}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { data?: { secondary_model?: unknown }; secondary_model?: unknown };
      const sec = (body.data?.secondary_model ?? body.secondary_model) as
        | { defaultModel?: string; models?: Record<string, string>; force?: boolean }
        | undefined;
      return sec && typeof sec === 'object' ? sec : undefined;
    } catch {
      return undefined;
    }
  }

  /** 回读并记录 server 侧实际生效的统一子代理模型（残留在场时 UI 据此如实展示）。
   *  返回本次读到的实况；读不到时返回上一次已知值（undefined = 从未读到）。 */
  private async refreshLiveSecondary(info: KapServerInfo): Promise<{ model?: string; hasPool: boolean; force: boolean } | undefined> {
    const sec = await this.readSecondaryModel(info);
    if (!sec) {
      // 读不到 ≠ 没有：保持上一次已知值（避免网络抖动把残留误报成「已清空」）。
      return this.liveSecondary;
    }
    const pool = sec.models;
    // 引擎的语义：defaultModel 单独存在即隐式单条目池（见 resolveSubagentModelPool）。
    const effective = sec.defaultModel ?? (sec as { model?: string }).model;
    // 配置回读期间发生 reset/换代时，旧 server 的结果不得覆盖新代次，也不得触发旧 origin 自愈。
    if (info !== this.info) return undefined;
    this.liveSecondary = {
      ...(effective ? { model: effective } : {}),
      hasPool: !!pool && Object.keys(pool).length > 0,
      force: sec.force === true,
    };
    return this.liveSecondary;
  }

  private async waitHealthy(origin: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const res = await fetch(`${origin}/api/v1/healthz`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) return;
      } catch {
        /* retry */
      }
      if (Date.now() > deadline) throw new Error(L('kimi web 健康检查超时', 'kimi web health check timed out'));
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /**
   * 起父死看门狗（崩溃保护）：应用硬死 → stdin 断链立即触发，5s 轮询兜底。
   *
   * **fail-open**：身份读不到 / spawn 抛错 / 看门狗自己挂掉，一律只降级日志，
   * 绝不影响 server（照抄 dsh 的「看门狗失败即 stop」会让引擎整体不可用，R-07）；
   * 异常退出时按有界退避重建。
   */
  private attachWatchdog(child: ChildProcess, retryCount = 0): void {
    const serverPid = child.pid;
    if (!serverPid) return;
    if (this.watchdogRespawnTimer) {
      clearTimeout(this.watchdogRespawnTimer);
      this.watchdogRespawnTimer = undefined;
    }
    const resolveWatchdogIdentity = async (): Promise<string | undefined> => {
      const first = await identity(serverPid);
      if (first) return first;
      if (process.platform === 'darwin') {
        await new Promise((r) => setTimeout(r, 40));
        return identity(serverPid);
      }
      return undefined;
    };
    void resolveWatchdogIdentity()
      .then((id) => {
        // 期间已换代/失败清理：不要再为旧 child 起看门狗（否则它会把下一个
        // server 当成孤儿，或干脆看护一个已经死掉的目标）。
        if (this.child !== child || !child.pid) return;
        if (!id && process.platform === 'darwin') {
          log.warn('host.kap', 'parent watchdog skipped on darwin: server identity unavailable', { pid: serverPid });
          return;
        }
        let wd: ChildProcess;
        try {
          wd = spawnParentWatchdog(child.pid, process.pid, id ? { serverIdentity: id } : undefined);
        } catch {
          log.error('host.kap', 'parent watchdog unavailable; crash protection degraded');
          return;
        }
        this.watchdog = wd;
        const startedAt = Date.now();
        let stderrTail = '';
        wd.stderr?.on?.('data', (chunk: Buffer | string) => {
          stderrTail = (stderrTail + String(chunk)).slice(-512);
        });
        wd.once('error', () => {
          if (this.watchdog !== wd) return; // 已主动收尾/换代：不是「保护失效」
          this.watchdog = undefined;
          log.error('host.kap', 'parent watchdog unavailable; crash protection degraded');
        });
        wd.once('exit', (code, signal) => {
          if (this.watchdog !== wd) return; // 正常 EOF 收尾（endWatchdog 主动放行）
          this.watchdog = undefined;
          if (this.child !== child || !child.pid) return;
          const nextAttempt = Date.now() - startedAt >= WATCHDOG_HEALTHY_UPTIME_MS ? 0 : retryCount;
          const delayMs = WATCHDOG_RESPAWN_BACKOFF_MS[nextAttempt];
          log.warn('host.kap', 'parent watchdog exited; crash protection lost', {
            code: code ?? undefined,
            signal: signal ?? undefined,
            stderr: stderrTail.trim() || undefined,
            attempt: nextAttempt + 1,
            willRetry: delayMs !== undefined,
          });
          if (delayMs === undefined) return;
          this.watchdogRespawnTimer = setTimeout(() => {
            this.watchdogRespawnTimer = undefined;
            if (this.child !== child || !child.pid || this.watchdog) return;
            this.attachWatchdog(child, nextAttempt + 1);
          }, delayMs);
          this.watchdogRespawnTimer.unref?.();
        });
      })
      .catch(() => {
        log.error('host.kap', 'parent watchdog unavailable; crash protection degraded');
      });
  }

  /**
   * 放走看门狗：**只** EOF stdin，让它自己收尾（必要时自行升级 SIGKILL）并退出。
   *
   * 绝不主动 SIGTERM/SIGKILL 看门狗 —— 那会在 server 之后立刻新造孤儿（R-06）。
   * 幂等：重复调用无副作用。
   */
  private endWatchdog(reason: string): void {
    if (this.watchdogRespawnTimer) {
      clearTimeout(this.watchdogRespawnTimer);
      this.watchdogRespawnTimer = undefined;
    }
    const wd = this.watchdog;
    this.watchdog = undefined;
    if (!wd) return;
    try {
      wd.stdin?.end();
    } catch (err) {
      log.debug('host.kap', 'watchdog shutdown failed', {
        reason,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 启动失败 / 主动停机的**唯一出口**（R-06）：先派发 server 停止，再让看门狗 EOF
   * 收尾。顺序不可交换 —— 先收看门狗会让 server 失去最后的监护人。
   *
   * 幂等：同一个 child 重复调用只是再发一次树杀 + 重复 EOF（无副作用）。
   */
  private disposeChild(child: ChildProcess, reason: string): void {
    if (child.pid && (child.exitCode !== null || child.signalCode !== null)) {
      unregisterDarwinManagedChild(child.pid);
    }
    killEngineTree(child, { group: process.platform === 'darwin' });
    // 只有它仍是当前 child 时才动当前看门狗；旧 child 的看门狗已随换代收尾，
    // 这里再 EOF 会误关新 child 的监护人（W5-A2-07）。
    if (this.child === child) this.reset(reason);
  }

  private reset(reason = 'reset'): void {
    this.child = undefined;
    this.clearServerScopedState();
    this.catalogFetchSeq += 1;
    this.catalogInFlight = undefined;
    this.catalogForceInFlight = undefined;
    // 启动在途被取消后，新 ensure 不得复用旧 starting；旧 finally 用身份守卫收口。
    this.starting = undefined;
    this.generation++;
    this.lifecycleGen++;
    // 看门狗最后收尾（reset 也由 disposeChild 调用，那里已先派发 server 停止）。
    this.endWatchdog(reason);
  }

  stop(): void {
    const child = this.child;
    const external = this.external;
    // 顺序：先停自有 server（外来实例是用户的 — 只断开引用，绝不杀），再 reset
    // 放走看门狗。反过来会先让看门狗失去目标后又自己退出，留下没人管的 server。
    if (child && !external) {
      if (child.pid && (child.exitCode !== null || child.signalCode !== null)) {
        unregisterDarwinManagedChild(child.pid);
      }
      killEngineTree(child, { group: process.platform === 'darwin' });
    }
    this.reset();
  }
}

/** kimiSpawnEnv 语义：仅显式 home 才设 KIMI_CODE_HOME；
 *  home 等于默认 ~/.kimi-code 时传 undefined 让 kimi 用自己的解析。 */
function explicitOrUndefined(home: string): string | undefined {
  const def = join(homedir(), '.kimi-code');
  return home === def && !process.env.KIMI_CODE_HOME ? undefined : home;
}

/** 非 2xx 的 `/meta` 错误体可能带业务码；不是 JSON 就只留 HTTP 状态。 */
async function readResponseErrorCode(res: { json: () => Promise<unknown> }): Promise<number | undefined> {
  try {
    const body = kapRecord(await res.json());
    return typeof body?.code === 'number' ? body.code : undefined;
  } catch {
    return undefined;
  }
}

/** AbortSignal.timeout 在 Node fetch 里以 DOMException(TimeoutError) 拒绝；
 *  兼容测试/旧运行时抛出的 AbortError。 */
function isTimeoutError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function failedServerMeta(
  fetchedAt: number,
  failure: KapServerMetaFailure,
  httpStatus?: number,
  errorCode?: number,
): KapServerMeta {
  return {
    capabilities: {},
    fetchedAt,
    failure,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

/** `GET /api/v1/models` 的 `items[]` → 目录条目。
 *
 *  字段名是引擎 wire 的 snake_case（`display_name` / `max_context_size` /
 *  `support_efforts` / `default_effort` / `upgrade.*`）；缺失一律缺省，**不猜值**。
 *  思考档位在此合成（`@shared/kimiEfforts`，与 config.toml 侧同一份规则），
 *  故消费端拿到的是可直接渲染/下发的面板值域。
 *  回包两种形态都收：裸数组与 `{ items: [...] }`。 */
function parseCatalogItems(data: unknown): KimiCatalogModel[] {
  const holder = kapRecord(data);
  const raw = Array.isArray(data) ? data : Array.isArray(holder?.items) ? holder.items : [];
  const out: KimiCatalogModel[] = [];
  for (const item of raw) {
    const rec = kapRecord(item);
    const model = typeof rec?.model === 'string' ? rec.model : '';
    if (!model) continue;
    const strings = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((e): e is string => typeof e === 'string' && e.length > 0) : undefined;
    const up = kapRecord(rec?.upgrade);
    const upgradeModel = typeof up?.model === 'string' ? up.model : '';
    const domain = kimiEffortDomain({
      capabilities: strings(rec?.capabilities),
      supportEfforts: strings(rec?.support_efforts),
      defaultEffort: typeof rec?.default_effort === 'string' ? rec.default_effort : undefined,
    });
    out.push({
      model,
      // provider 是 wire 上的权威分组键（`modelCatalogItemSchema.provider`）：
      // `model` 可能是 config.toml 的用户别名键（`GLM 5.3` 无 `/`），前缀不可推导。
      ...(typeof rec?.provider === 'string' && rec.provider ? { provider: rec.provider } : {}),
      ...(typeof rec?.display_name === 'string' && rec.display_name ? { displayName: rec.display_name } : {}),
      ...(typeof rec?.max_context_size === 'number' && rec.max_context_size > 0
        ? { maxContextSize: rec.max_context_size }
        : {}),
      ...(domain ? { efforts: domain.efforts, defaultEffort: domain.defaultEffort } : {}),
      ...(upgradeModel
        ? {
            upgrade: {
              model: upgradeModel,
              migrationMarkdown: typeof up?.migration_markdown === 'string' ? up.migration_markdown : '',
              ...(typeof up?.retirement_at === 'string' ? { retirementAt: up.retirement_at } : {}),
            },
          }
        : {}),
    });
  }
  return out;
}
