/**
 * OpencodeCatalogWatcher — OpenCode v2 全局 SSE 目录刷新与外部凭据漂移守护。
 *
 * 职责：
 *   1. `host.onReady()` 后即使尚未打开 opencode 会话，也挂一条轻量目录级 SSE 订阅，
 *      捕获 `model.updated` / `provider.updated` / `models-dev.refreshed` 异步发现事件，
 *      去抖重拉并向渲染层/聚合目录推送最新目录（绝不传 `force=true` 误杀在途回合）；
 *   2. 订阅 `integration.updated` / `credential.updated` / `credential.switched`：
 *      进程内登录/切号同步刷新基线并重载目录，不误判成外部漂移；
 *   3. 窗口聚焦或设置页打开时通过 `GET /api/integration` 对比持久化凭据顺序指纹：
 *      检测到终端 `opencode auth login/switch/logout` 改过 SQLite 凭据且引擎空闲时，
 *      自动温和重启 `serve` 让内存插件闭包重新绑定；若引擎正忙则标记 `credentialsStale`
 *      并延后到回合空闲时自动执行。
 */

import { existsSync, statSync } from 'node:fs';
import type { OpencodeCatalog, OpencodeIntegrationsSnapshot } from '@shared/types';
import { log } from '../../log/logger';
import { pathKeyOf } from '../../util/pathFlavor';
import { opencodeCredentialFingerprint } from './dialect/wireParse';
import type { OpencodeEventHub, OpencodeSseEvent } from './OpencodeEventHub';
import type { OpencodeServerHost } from './OpencodeServerHost';

export interface RecentProjectSessionLike {
  engine?: string;
  cwd?: string;
  archived?: boolean;
  chatMode?: string;
  updatedAt?: number;
}

function defaultIsDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 为目录与集成探测挑选最近活跃的真实项目工作目录，优先匹配指定引擎。
 * 跳过归档、chat 模式或磁盘上已不存在的目录。
 */
export function pickRecentProjectDirectory(
  metas: ReadonlyArray<RecentProjectSessionLike>,
  preferredEngine?: string,
  isDir: (p: string) => boolean = defaultIsDir,
): string | undefined {
  const candidates = metas
    .filter(
      (m): m is RecentProjectSessionLike & { cwd: string } =>
        !m.archived &&
        m.chatMode === 'work' &&
        typeof m.cwd === 'string' &&
        m.cwd.trim().length > 0,
    )
    .sort((a, b) => {
      const aPref = preferredEngine && a.engine === preferredEngine ? 0 : 1;
      const bPref = preferredEngine && b.engine === preferredEngine ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });
  for (const candidate of candidates) {
    if (isDir(candidate.cwd)) return candidate.cwd;
  }
  return undefined;
}

export interface OpencodeCatalogWatcherOptions {
  isEngineIdle: () => boolean;
  onCatalogUpdated: (catalog: OpencodeCatalog) => void;
  onIntegrationsUpdated: (snapshot: OpencodeIntegrationsSnapshot) => void;
  onMaintenanceCleared?: () => void;
  signalDebounceMs?: number;
  driftThrottleMs?: number;
}

function normalizeDirKey(dir?: string): string {
  const trimmed = dir?.trim();
  return trimmed ? pathKeyOf(trimmed) : '';
}

function integrationCredsKey(entry: OpencodeIntegrationsSnapshot['integrations'][number]): string {
  return entry.connections
    .filter((c) => c.type === 'credential')
    .map((c) => `${c.id}:${c.method}`)
    .join(',');
}

function activeCredOfKey(key: string): string {
  const comma = key.indexOf(',');
  return comma >= 0 ? key.slice(0, comma) : key;
}

function catalogSignature(catalog: OpencodeCatalog): string {
  const rows = [...catalog.models]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((m) => `${m.slug}:${(m.efforts ?? []).join(',')}:${m.contextWindow ?? ''}:${m.costInput ?? ''}:${m.costOutput ?? ''}`)
    .join(';');
  const defaults = Object.entries(catalog.defaults ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return `${catalog.settled ?? ''}|${catalog.defaultModel ?? ''}|${defaults}|${rows}`;
}

function integrationsSignature(snapshot: OpencodeIntegrationsSnapshot): string {
  return JSON.stringify({
    credentialsStale: snapshot.credentialsStale === true,
    error: snapshot.error ?? '',
    integrations: snapshot.integrations,
  });
}

export type OpencodeCatalogWatcherHostPort = Pick<
  OpencodeServerHost,
  | 'running'
  | 'gen'
  | 'onReady'
  | 'onExit'
  | 'catalogDirectory'
  | 'invalidateCatalogCache'
  | 'getCatalog'
  | 'fetchIntegrations'
>;

export type OpencodeCatalogWatcherHubPort = Pick<OpencodeEventHub, 'subscribeDirectory'>;

export class OpencodeCatalogWatcher {
  private readonly readyUnsub: () => void;
  private readonly exitUnsub: () => void;
  private dirUnsub: (() => void) | undefined;
  private catalogTimer: NodeJS.Timeout | undefined;
  private integrationTimer: NodeJS.Timeout | undefined;
  private pendingIntegrationSwitch = false;
  private pendingFullSwitch = false;
  private readonly pendingSwitchedIds = new Set<string>();
  private readonly pendingCredentialUpdatedIds = new Set<string>();
  /** Global SQLite credential selection baseline keyed by integration ID (never overwritten by unrelated integration.updated). */
  private readonly baselineByIntegration = new Map<string, string>();
  /** Known integration IDs seen per workspace directory (separates same-dir external logout/login from cross-dir MCP differences). */
  private readonly baselineIdsByDir = new Map<string, Set<string>>();
  private lastCatalogSig: string | undefined;
  private lastIntegrations: OpencodeIntegrationsSnapshot | undefined;
  private lastDriftCheckAt = 0;
  private driftInFlight: { gen: number; dirKey: string; promise: Promise<OpencodeIntegrationsSnapshot> } | undefined;
  private idleSyncInFlight = false;
  private credentialsStale = false;
  private disposed = false;

  private readonly signalDebounceMs: number;
  private readonly driftThrottleMs: number;

  constructor(
    private readonly host: OpencodeCatalogWatcherHostPort,
    private readonly hub: OpencodeCatalogWatcherHubPort,
    private readonly opts: OpencodeCatalogWatcherOptions,
  ) {
    this.signalDebounceMs = opts.signalDebounceMs ?? 300;
    this.driftThrottleMs = opts.driftThrottleMs ?? 3_000;
    this.readyUnsub = this.host.onReady(() => this.attachToCurrentServer());
    this.exitUnsub = this.host.onExit(() => this.resetForServerExit());
    if (this.host.running) this.attachToCurrentServer();
  }

  private attachToCurrentServer(): void {
    if (this.disposed) return;
    const gen = this.host.gen;
    this.dirUnsub?.();
    const dir = this.host.catalogDirectory() ?? '';
    this.dirUnsub = this.hub.subscribeDirectory(dir, (evt) => this.onSseEvent(evt));
    void this.seedBaseline(gen);
  }

  private resetForServerExit(): void {
    this.dirUnsub?.();
    this.dirUnsub = undefined;
    this.clearTimers();
    this.baselineByIntegration.clear();
    this.baselineIdsByDir.clear();
    this.lastCatalogSig = undefined;
    if (!this.idleSyncInFlight && this.credentialsStale) {
      this.credentialsStale = false;
      this.opts.onMaintenanceCleared?.();
    }
  }

  private clearTimers(): void {
    if (this.catalogTimer) {
      clearTimeout(this.catalogTimer);
      this.catalogTimer = undefined;
    }
    if (this.integrationTimer) {
      clearTimeout(this.integrationTimer);
      this.integrationTimer = undefined;
    }
    this.pendingIntegrationSwitch = false;
    this.pendingFullSwitch = false;
    this.pendingSwitchedIds.clear();
    this.pendingCredentialUpdatedIds.clear();
  }

  private hasBaselineDrift(snap: OpencodeIntegrationsSnapshot, dirKey: string): boolean {
    const nextById = new Map<string, string>();
    for (const entry of snap.integrations) {
      nextById.set(entry.id, integrationCredsKey(entry));
      const prev = this.baselineByIntegration.get(entry.id);
      if (prev !== undefined && prev !== nextById.get(entry.id)) {
        return true;
      }
    }
    const dirIds = this.baselineIdsByDir.get(dirKey);
    if (dirIds && dirIds.size > 0) {
      for (const id of dirIds) {
        if (!nextById.has(id)) return true;
      }
      for (const id of nextById.keys()) {
        if (!dirIds.has(id)) return true;
      }
    }
    return false;
  }

  private seedMissingIntegrations(snap: OpencodeIntegrationsSnapshot, dirKey: string): void {
    let dirIds = this.baselineIdsByDir.get(dirKey);
    if (!dirIds && snap.integrations.length > 0) {
      dirIds = new Set<string>();
      this.baselineIdsByDir.set(dirKey, dirIds);
    }
    for (const entry of snap.integrations) {
      if (!this.baselineByIntegration.has(entry.id)) {
        this.baselineByIntegration.set(entry.id, integrationCredsKey(entry));
      }
      dirIds?.add(entry.id);
    }
  }

  private async seedBaseline(gen: number): Promise<void> {
    const activeDir = this.host.catalogDirectory() ?? '';
    const dirKey = normalizeDirKey(activeDir);
    const snap = await this.host.fetchIntegrations({
      ...(activeDir ? { directory: activeDir } : {}),
      startIfStopped: false,
    });
    if (this.disposed || this.host.gen !== gen || snap.error) return;
    const wasStale = this.credentialsStale;
    this.credentialsStale = false;
    this.emitIntegrationsIfChanged(snap);
    if (wasStale && !this.idleSyncInFlight) this.opts.onMaintenanceCleared?.();
    // 插件尚未完成激活时列表为空：不记基线，避免丢失 integration.updated 后下次聚焦误判漂移重启。
    if (snap.integrations.length === 0) return;
    const dirIds = new Set<string>();
    for (const entry of snap.integrations) {
      this.baselineByIntegration.set(entry.id, integrationCredsKey(entry));
      dirIds.add(entry.id);
    }
    this.baselineIdsByDir.set(dirKey, dirIds);
  }

  private emitIntegrationsIfChanged(snapshot: OpencodeIntegrationsSnapshot): void {
    const prev = this.lastIntegrations;
    this.lastIntegrations = snapshot;
    if (!prev || integrationsSignature(prev) !== integrationsSignature(snapshot)) {
      this.opts.onIntegrationsUpdated(snapshot);
    }
  }

  private onSseEvent(evt: OpencodeSseEvent): void {
    if (this.disposed) return;
    if (evt.type === 'model.updated' || evt.type === 'provider.updated' || evt.type === 'models-dev.refreshed') {
      const evtDir = evt.location?.directory;
      if (evtDir && normalizeDirKey(evtDir) !== normalizeDirKey(this.host.catalogDirectory())) {
        this.host.invalidateCatalogCache(evtDir);
      }
      this.scheduleCatalogRefresh();
      return;
    }
    if (evt.type === 'integration.updated' || evt.type === 'credential.updated' || evt.type === 'credential.switched') {
      const iid = typeof evt.data?.integrationID === 'string' && evt.data.integrationID ? evt.data.integrationID : undefined;
      if (evt.type === 'credential.switched') {
        if (iid) this.pendingSwitchedIds.add(iid);
        else this.pendingFullSwitch = true;
      } else if (evt.type === 'credential.updated' && iid) {
        this.pendingCredentialUpdatedIds.add(iid);
      }
      this.scheduleIntegrationsRefresh(evt.type === 'credential.switched');
    }
  }

  private scheduleCatalogRefresh(): void {
    if (this.catalogTimer) clearTimeout(this.catalogTimer);
    const gen = this.host.gen;
    this.catalogTimer = setTimeout(() => {
      this.catalogTimer = undefined;
      void this.refreshCatalog(gen);
    }, this.signalDebounceMs);
    this.catalogTimer.unref?.();
  }

  private async refreshCatalog(gen: number): Promise<void> {
    if (this.disposed || !this.host.running || this.host.gen !== gen) return;
    try {
      const catalog = await this.host.getCatalog(false, true);
      if (this.disposed || this.host.gen !== gen || catalog.error || catalog.models.length === 0) return;
      const sig = catalogSignature(catalog);
      if (sig === this.lastCatalogSig) return;
      this.lastCatalogSig = sig;
      this.opts.onCatalogUpdated(catalog);
    } catch {
      /* best effort */
    }
  }

  private scheduleIntegrationsRefresh(switched: boolean): void {
    if (switched) this.pendingIntegrationSwitch = true;
    if (this.integrationTimer) clearTimeout(this.integrationTimer);
    const gen = this.host.gen;
    this.integrationTimer = setTimeout(() => {
      this.integrationTimer = undefined;
      const shouldRefreshCatalog = this.pendingIntegrationSwitch;
      const fullSwitch = this.pendingFullSwitch;
      const switchedIds = new Set(this.pendingSwitchedIds);
      const credUpdatedIds = new Set(this.pendingCredentialUpdatedIds);
      this.pendingIntegrationSwitch = false;
      this.pendingFullSwitch = false;
      this.pendingSwitchedIds.clear();
      this.pendingCredentialUpdatedIds.clear();
      void this.refreshIntegrationsFromSse(gen, shouldRefreshCatalog, fullSwitch, switchedIds, credUpdatedIds);
    }, this.signalDebounceMs);
    this.integrationTimer.unref?.();
  }

  private async refreshIntegrationsFromSse(
    gen: number,
    refreshCatalogAfter: boolean,
    fullSwitch: boolean,
    switchedIds: ReadonlySet<string>,
    credUpdatedIds: ReadonlySet<string>,
  ): Promise<void> {
    if (this.disposed || !this.host.running || this.host.gen !== gen) return;
    const activeDir = this.host.catalogDirectory() ?? '';
    const dirKey = normalizeDirKey(activeDir);
    const snap = await this.host.fetchIntegrations({
      ...(activeDir ? { directory: activeDir } : {}),
      startIfStopped: false,
    });
    if (this.disposed || this.host.gen !== gen || snap.error) return;
    if (refreshCatalogAfter) {
      // 仅 credential.switched（进程内激活凭据切换）更新对应集成基线；
      // 仅当其余已记录集成不再存在漂移时才清 credentialsStale。
      if (fullSwitch || switchedIds.size === 0) {
        this.baselineByIntegration.clear();
        this.baselineIdsByDir.clear();
        const dirIds = new Set<string>();
        for (const entry of snap.integrations) {
          this.baselineByIntegration.set(entry.id, integrationCredsKey(entry));
          dirIds.add(entry.id);
        }
        if (dirIds.size > 0) this.baselineIdsByDir.set(dirKey, dirIds);
      } else {
        const dirIds = this.baselineIdsByDir.get(dirKey) ?? new Set<string>();
        for (const entry of snap.integrations) {
          if (switchedIds.has(entry.id) || !this.baselineByIntegration.has(entry.id)) {
            this.baselineByIntegration.set(entry.id, integrationCredsKey(entry));
            dirIds.add(entry.id);
          }
        }
        if (dirIds.size > 0) this.baselineIdsByDir.set(dirKey, dirIds);
      }
      const stillDrifted = this.hasBaselineDrift(snap, dirKey);
      const cleared = this.credentialsStale && !stillDrifted;
      this.credentialsStale = stillDrifted;
      this.emitIntegrationsIfChanged(stillDrifted ? { ...snap, credentialsStale: true } : snap);
      if (cleared && !this.idleSyncInFlight) this.opts.onMaintenanceCleared?.();
      this.scheduleCatalogRefresh();
      return;
    }
    // integration.updated / credential.updated 也会因运行期 needs_auth 状态或标签变更触发：
    // 若已挂起外部漂移重启，保留 credentialsStale 并保持原基线，绝不吞掉空闲后重启。
    if (this.credentialsStale) {
      this.emitIntegrationsIfChanged({ ...snap, credentialsStale: true });
      return;
    }
    // integration.updated 绝不覆盖已有集成的凭据基线，仅补充首次出现的集成；
    // credential.updated 仅当事件指名集成且激活凭据（index 0）未变时才更新次级凭据清单。
    if (snap.integrations.length > 0) {
      const dirIds = this.baselineIdsByDir.get(dirKey) ?? new Set<string>();
      for (const entry of snap.integrations) {
        const nextKey = integrationCredsKey(entry);
        const prevKey = this.baselineByIntegration.get(entry.id);
        if (prevKey === undefined) {
          this.baselineByIntegration.set(entry.id, nextKey);
        } else if (credUpdatedIds.has(entry.id) && activeCredOfKey(prevKey) === activeCredOfKey(nextKey)) {
          this.baselineByIntegration.set(entry.id, nextKey);
        }
        dirIds.add(entry.id);
      }
      this.baselineIdsByDir.set(dirKey, dirIds);
    }
    this.emitIntegrationsIfChanged(snap);
  }

  hasPendingCredentialSync(): boolean {
    return !this.disposed && (this.idleSyncInFlight || (this.host.running && this.credentialsStale));
  }

  /**
   * 检测外部 CLI 是否在服务端不知情的情况下更改了 SQLite 凭据（login/switch/logout）。
   * 空闲时温和重启 serve 使其重新绑定，忙时延迟到引擎空闲后执行。
   */
  async checkExternalCredentialDrift(opts?: { force?: boolean }): Promise<OpencodeIntegrationsSnapshot> {
    while (true) {
      if (this.disposed || !this.host.running) {
        return { integrations: [], serverStopped: true };
      }
      const gen = this.host.gen;
      const dirKey = normalizeDirKey(this.host.catalogDirectory());
      if (this.driftInFlight) {
        if (this.driftInFlight.gen === gen && this.driftInFlight.dirKey === dirKey) {
          return this.driftInFlight.promise;
        }
        await this.driftInFlight.promise.catch(() => undefined);
        continue;
      }
      if (!opts?.force && Date.now() - this.lastDriftCheckAt < this.driftThrottleMs) {
        const base = this.lastIntegrations ?? { integrations: [] };
        return this.credentialsStale ? { ...base, credentialsStale: true } : base;
      }

      const promise = this.runDriftCheck();
      const entry = { gen, dirKey, promise };
      this.driftInFlight = entry;
      try {
        return await promise;
      } finally {
        if (this.driftInFlight === entry) this.driftInFlight = undefined;
      }
    }
  }

  private async runDriftCheck(): Promise<OpencodeIntegrationsSnapshot> {
    this.lastDriftCheckAt = Date.now();
    const gen = this.host.gen;
    const activeDir = this.host.catalogDirectory() ?? '';
    const dirKey = normalizeDirKey(activeDir);
    const snap = await this.host.fetchIntegrations({
      ...(activeDir ? { directory: activeDir } : {}),
      startIfStopped: false,
    });
    if (this.disposed || this.host.gen !== gen) {
      return this.lastIntegrations ?? { integrations: [] };
    }
    if (snap.error) {
      if (this.lastIntegrations) {
        return this.credentialsStale ? { ...this.lastIntegrations, credentialsStale: true } : this.lastIntegrations;
      }
      return snap;
    }

    const drifted = this.hasBaselineDrift(snap, dirKey);
    if (!this.credentialsStale && !drifted) {
      if (snap.integrations.length > 0) this.seedMissingIntegrations(snap, dirKey);
      this.emitIntegrationsIfChanged(snap);
      return snap;
    }

    if (this.opts.isEngineIdle()) {
      log.info('host.opencode', 'external credential change detected — restarting serve to reload credentials');
      this.credentialsStale = false;
      this.baselineByIntegration.clear();
      this.baselineIdsByDir.clear();
      const catalog = await this.host.getCatalog(true);
      if (this.disposed) return this.lastIntegrations ?? { integrations: [] };
      if (catalog.models.length > 0 && !catalog.error) {
        this.lastCatalogSig = catalogSignature(catalog);
        this.opts.onCatalogUpdated(catalog);
      }
      const freshDir = this.host.catalogDirectory() ?? '';
      const freshDirKey = normalizeDirKey(freshDir);
      const fresh = await this.host.fetchIntegrations({
        ...(freshDir ? { directory: freshDir } : {}),
        startIfStopped: false,
      });
      if (this.disposed) return this.lastIntegrations ?? { integrations: [] };
      if (!fresh.error) {
        if (fresh.integrations.length > 0) this.seedMissingIntegrations(fresh, freshDirKey);
        this.emitIntegrationsIfChanged(fresh);
        if (!this.idleSyncInFlight) this.opts.onMaintenanceCleared?.();
        return fresh;
      }
      const cleanSnap: OpencodeIntegrationsSnapshot = { ...snap, credentialsStale: false };
      this.emitIntegrationsIfChanged(cleanSnap);
      if (!this.idleSyncInFlight) this.opts.onMaintenanceCleared?.();
      return cleanSnap;
    }

    log.info('host.opencode', 'external credential change detected while opencode busy — deferring restart until idle');
    this.credentialsStale = true;
    const staleSnap: OpencodeIntegrationsSnapshot = { ...snap, credentialsStale: true };
    this.emitIntegrationsIfChanged(staleSnap);
    return staleSnap;
  }

  /** 回合空闲后若存在延迟中的外部凭据同步，立即触发温和重启。 */
  async onEngineIdle(): Promise<void> {
    if (this.disposed || !this.credentialsStale || !this.host.running || !this.opts.isEngineIdle()) return;
    if (this.idleSyncInFlight) return;
    this.idleSyncInFlight = true;
    try {
      await this.checkExternalCredentialDrift({ force: true });
    } finally {
      this.idleSyncInFlight = false;
      if (!this.hasPendingCredentialSync()) {
        this.opts.onMaintenanceCleared?.();
      }
    }
  }

  /** 读取当前集成连接快照，并在服务运行中强制执行一次轻量凭据漂移探测。 */
  async getIntegrationsSnapshot(refresh?: boolean): Promise<OpencodeIntegrationsSnapshot> {
    if (!this.host.running) return { integrations: [], serverStopped: true };
    return this.checkExternalCredentialDrift({ force: Boolean(refresh) });
  }

  dispose(): void {
    this.disposed = true;
    this.readyUnsub();
    this.exitUnsub();
    this.dirUnsub?.();
    this.dirUnsub = undefined;
    this.clearTimers();
  }
}
