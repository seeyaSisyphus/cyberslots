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
  signalDebounceMs?: number;
  driftThrottleMs?: number;
}

function normalizeDirKey(dir?: string): string {
  const trimmed = dir?.trim();
  return trimmed ? pathKeyOf(trimmed) : '';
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
  private readonly baselineByDir = new Map<string, string>();
  private lastCatalogSig: string | undefined;
  private lastIntegrations: OpencodeIntegrationsSnapshot | undefined;
  private lastDriftCheckAt = 0;
  private driftInFlight: Promise<OpencodeIntegrationsSnapshot> | undefined;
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
    this.baselineByDir.clear();
    this.lastCatalogSig = undefined;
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
  }

  private async seedBaseline(gen: number): Promise<void> {
    const activeDir = this.host.catalogDirectory() ?? '';
    const snap = await this.host.fetchIntegrations({
      ...(activeDir ? { directory: activeDir } : {}),
      startIfStopped: false,
    });
    if (this.disposed || this.host.gen !== gen || snap.error) return;
    this.credentialsStale = false;
    this.emitIntegrationsIfChanged(snap);
    // 插件尚未完成激活时列表为空：不记基线，避免丢失 integration.updated 后下次聚焦误判漂移重启。
    if (snap.integrations.length === 0) return;
    this.baselineByDir.set(normalizeDirKey(activeDir), opencodeCredentialFingerprint(snap.integrations));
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
      this.pendingIntegrationSwitch = false;
      void this.refreshIntegrationsFromSse(gen, shouldRefreshCatalog);
    }, this.signalDebounceMs);
    this.integrationTimer.unref?.();
  }

  private async refreshIntegrationsFromSse(gen: number, refreshCatalogAfter: boolean): Promise<void> {
    if (this.disposed || !this.host.running || this.host.gen !== gen) return;
    const activeDir = this.host.catalogDirectory() ?? '';
    const snap = await this.host.fetchIntegrations({
      ...(activeDir ? { directory: activeDir } : {}),
      startIfStopped: false,
    });
    if (this.disposed || this.host.gen !== gen || snap.error) return;
    const dirKey = normalizeDirKey(activeDir);
    const fp = opencodeCredentialFingerprint(snap.integrations);
    if (refreshCatalogAfter) {
      // 仅 credential.switched（进程内激活凭据切换）清掉延迟重启并全量重建基线。
      this.baselineByDir.clear();
      if (snap.integrations.length > 0) this.baselineByDir.set(dirKey, fp);
      this.credentialsStale = false;
      this.emitIntegrationsIfChanged(snap);
      this.scheduleCatalogRefresh();
      return;
    }
    // integration.updated / credential.updated 也会因运行期 needs_auth 状态或标签变更触发：
    // 若已挂起外部漂移重启，保留 credentialsStale 并保持原基线，绝不吞掉空闲后重启。
    if (this.credentialsStale) {
      this.emitIntegrationsIfChanged({ ...snap, credentialsStale: true });
      return;
    }
    const prevFp = this.baselineByDir.get(dirKey);
    if (snap.integrations.length > 0 && prevFp !== fp) {
      this.baselineByDir.clear();
      this.baselineByDir.set(dirKey, fp);
    }
    this.emitIntegrationsIfChanged(snap);
  }

  /**
   * 检测外部 CLI 是否在服务端不知情的情况下更改了 SQLite 凭据（login/switch/logout）。
   * 空闲时温和重启 serve 使其重新绑定，忙时延迟到引擎空闲后执行。
   */
  async checkExternalCredentialDrift(opts?: { force?: boolean }): Promise<OpencodeIntegrationsSnapshot> {
    if (this.disposed || !this.host.running) {
      return { integrations: [], serverStopped: true };
    }
    if (this.driftInFlight) return this.driftInFlight;
    if (!opts?.force && Date.now() - this.lastDriftCheckAt < this.driftThrottleMs) {
      const base = this.lastIntegrations ?? { integrations: [] };
      return this.credentialsStale ? { ...base, credentialsStale: true } : base;
    }

    const run = this.runDriftCheck().finally(() => {
      if (this.driftInFlight === run) this.driftInFlight = undefined;
    });
    this.driftInFlight = run;
    return run;
  }

  private async runDriftCheck(): Promise<OpencodeIntegrationsSnapshot> {
    this.lastDriftCheckAt = Date.now();
    const gen = this.host.gen;
    const activeDir = this.host.catalogDirectory() ?? '';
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

    const dirKey = normalizeDirKey(activeDir);
    const fp = opencodeCredentialFingerprint(snap.integrations);
    const prevFp = this.baselineByDir.get(dirKey);
    if (prevFp === undefined && !this.credentialsStale) {
      if (snap.integrations.length > 0) this.baselineByDir.set(dirKey, fp);
      this.emitIntegrationsIfChanged(snap);
      return snap;
    }

    if (!this.credentialsStale && fp === prevFp) {
      this.emitIntegrationsIfChanged(snap);
      return snap;
    }

    if (this.opts.isEngineIdle()) {
      log.info('host.opencode', 'external credential change detected — restarting serve to reload credentials');
      this.credentialsStale = false;
      this.baselineByDir.clear();
      const catalog = await this.host.getCatalog(true);
      if (this.disposed) return this.lastIntegrations ?? { integrations: [] };
      if (catalog.models.length > 0 && !catalog.error) {
        this.lastCatalogSig = catalogSignature(catalog);
        this.opts.onCatalogUpdated(catalog);
      }
      const freshDir = this.host.catalogDirectory() ?? '';
      const fresh = await this.host.fetchIntegrations({
        ...(freshDir ? { directory: freshDir } : {}),
        startIfStopped: false,
      });
      if (this.disposed) return this.lastIntegrations ?? { integrations: [] };
      if (!fresh.error) {
        if (fresh.integrations.length > 0) {
          this.baselineByDir.set(normalizeDirKey(freshDir), opencodeCredentialFingerprint(fresh.integrations));
        }
        this.emitIntegrationsIfChanged(fresh);
        return fresh;
      }
      const cleanSnap: OpencodeIntegrationsSnapshot = { ...snap, credentialsStale: false };
      this.emitIntegrationsIfChanged(cleanSnap);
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
    await this.checkExternalCredentialDrift({ force: true });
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
