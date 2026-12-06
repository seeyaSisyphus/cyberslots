/**
 * AppUpdateService — 「应用自身新版本」检测的传输无关应用服务。
 *
 * 权威在主进程：定时 / 失焦后回焦 / 手动三种方式检查 GitHub `releases/latest`，
 * 持久态落 `userData/app-update.json`（用户偏好 `autoCheck` + 检查缓存），每次变更
 * 把派生状态交给 `onState` 端口推给渲染层。本模块不依赖传输层（D9 门禁）：网络、
 * 当前版本、宿主平台、外部打开、落盘路径全部经端口注入，Electron 侧接线在
 * `src/main/ipc/appUpdate.ipc.ts`。
 *
 * 关键不变量：
 *  · ETag 与快照同源 —— 快照被替换而没有新 ETag 时必须清空 ETag，否则下一次条件
 *    请求命中 304 会把「旧快照」当成「最新」；
 *  · 304 只在本地确有快照时才算成功 —— 没有快照就不发 `If-None-Match`；
 *  · 后台失败静默（只记日志），只有手动检查才把结构化错误码交给界面。
 */

import { existsSync, readFileSync } from 'node:fs';

import {
  APP_UPDATE_SNOOZE_MS,
  degradedRelease,
  deriveAppUpdateState,
  defaultAppUpdatePersisted,
  isTrustedReleaseUrl,
  normalizeVersion,
  parseGitHubRelease,
  sanitizeAppUpdatePersisted,
  type AppUpdateErrorCode,
  type AppUpdateHost,
  type AppUpdatePersisted,
  type AppUpdateRelease,
  type AppUpdateState,
  type AppUpdateTransient,
} from '@shared/appUpdate';
import { reportPersistError, retainCorruptCopy, writeJsonAtomicSync } from '../util/atomicFile';

export const APP_UPDATE_SCOPE = 'appUpdate';
/** 主窗就绪后的首次自动检查延迟（避开启动竞争）。 */
export const APP_UPDATE_FIRST_CHECK_DELAY_MS = 8_000;
/** 自动检查周期。 */
export const APP_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 失焦至少这么久再回焦才补查；两次聚焦补查之间也至少隔这么久（防聚焦抖动打接口）。 */
export const APP_UPDATE_FOCUS_MIN_GAP_MS = 30 * 60 * 1000;
/** 单次请求超时。 */
export const APP_UPDATE_REQUEST_TIMEOUT_MS = 10_000;

export interface AppUpdateFetchInit {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  redirect?: 'follow';
  cache?: 'no-store';
  signal?: AbortSignal;
}

export interface AppUpdateFetchResponse {
  status: number;
  /** 最终 URL（跟随重定向后）。 */
  url: string;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type AppUpdateFetch = (url: string, init: AppUpdateFetchInit) => Promise<AppUpdateFetchResponse>;

export type AppUpdateLogLevel = 'debug' | 'info' | 'warn';
export type AppUpdateLog = (
  level: AppUpdateLogLevel,
  msg: string,
  data?: Record<string, unknown>,
  err?: unknown,
) => void;

export interface AppUpdatePorts {
  /** `owner/name`；空串 = 未配置仓库（自动检查不启动，手动检查回错误）。 */
  repo: string;
  /** 持久态文件路径（`userData/app-update.json`）。 */
  filePath: string;
  /** 当前应用版本（`app.getVersion()`）。 */
  currentVersion: () => string;
  /** 宿主平台与架构（资产归类用）。 */
  host: () => AppUpdateHost;
  /** 是否允许自动检查（仅打包版为 true；开发态只允许手动检查）。 */
  canAutoCheck: () => boolean;
  fetch: AppUpdateFetch;
  /** 解析 `releases/latest` 的 302 目标 tag。生产由 `electron.net.request` 提供，
   * 不能用 `net.fetch` 的 `Response.url`（Electron 官方声明该值不正确）。 */
  resolveLatestTag: (repo: string) => Promise<string | null>;
  openExternal: (url: string) => void | Promise<void>;
  /** 状态变更出口（推渲染层）。 */
  onState: (state: AppUpdateState) => void;
  log?: AppUpdateLog;
}

type FetchResult =
  | { kind: 'notModified' }
  | { kind: 'release'; release: AppUpdateRelease; etag: string | null; degraded: boolean };

class AppUpdateFetchError extends Error {
  constructor(
    readonly code: AppUpdateErrorCode,
    readonly detail?: unknown,
  ) {
    super(`app update check failed: ${code}`);
    this.name = 'AppUpdateFetchError';
  }
}

export class AppUpdateService {
  private persisted: AppUpdatePersisted;
  private readonly transient: AppUpdateTransient = { checking: false, manual: false, error: null };
  private started = false;
  private firstTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private blurredAt: number | null = null;
  private lastAutoCheckAt: number | null = null;
  /** 在途检查（单飞）：并发调用并入同一次请求。 */
  private inFlight: Promise<AppUpdateState> | null = null;

  constructor(private readonly ports: AppUpdatePorts) {
    this.persisted = this.load();
  }

  /** 当前派生状态（纯读，无副作用）。 */
  state(): AppUpdateState {
    return deriveAppUpdateState(
      this.persisted,
      this.transient,
      this.ports.currentVersion(),
      this.ports.host(),
      Date.now(),
    );
  }

  /** 渲染层首帧拉取入口：同时启动自动检查计时（幂等）。 */
  getState(): AppUpdateState {
    this.start();
    return this.state();
  }

  /** 启动自动检查计时（仅打包版 + 用户开启时真正排程）。 */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.syncTimers();
  }

  /** 停止计时（单测 / 退出前清理）。 */
  dispose(): void {
    this.started = false;
    this.clearTimers();
  }

  /**
   * 检查一次更新。单飞：并发调用并入在途的那一次（拿同一份终态）。
   * 自动检查受「打包版 + 用户开启」门控；手动检查随时可触发。
   */
  async check(manual: boolean): Promise<AppUpdateState> {
    const running = this.inFlight;
    if (running) {
      // 手动请求并入后台检查时，这次结果按手动口径呈现 —— 否则用户点了「检查更新」
      // 却因为搭了后台检查的便车而拿不到失败原因。
      if (manual) this.transient.manual = true;
      return running;
    }
    if (!manual && (!this.persisted.autoCheck || !this.ports.canAutoCheck())) return this.state();
    const run = this.runCheck(manual);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async runCheck(manual: boolean): Promise<AppUpdateState> {
    if (!manual) this.lastAutoCheckAt = Date.now();
    this.transient.checking = true;
    this.transient.manual = manual;
    this.transient.error = null;
    this.emit();
    const startedAt = Date.now();
    try {
      const result = await this.fetchLatest();
      this.applyResult(result);
    } catch (err) {
      this.transient.error = err instanceof AppUpdateFetchError ? err.code : 'unknown';
      this.log(manual ? 'warn' : 'debug', 'update check failed', { code: this.transient.error, ms: Date.now() - startedAt }, err);
    } finally {
      this.transient.checking = false;
      this.persist();
      this.emit();
    }
    // 成功日志记**终态**（finally 之后 checking 已翻 false，否则会记成 checking）。
    if (this.transient.error === null) {
      const next = this.state();
      this.log(manual ? 'info' : 'debug', manual ? 'manual update check done' : 'auto update check done', {
        status: next.status,
        version: next.release?.version ?? null,
        degraded: next.degraded,
        ms: Date.now() - startedAt,
      });
    }
    return this.state();
  }

  /** 稍后提醒：24 小时内不再弹公告卡（徽标保留）。 */
  snooze(): AppUpdateState {
    this.persisted.snoozedUntil = Date.now() + APP_UPDATE_SNOOZE_MS;
    this.commit();
    return this.state();
  }

  /** 收起公告卡（30 秒自动收起 / 点关闭）：本版本不再弹，徽标保留。 */
  hideCard(): AppUpdateState {
    const version = this.persisted.snapshot?.version;
    if (version) this.persisted.cardHiddenVersion = version;
    this.commit();
    return this.state();
  }

  /** 跳过某个版本（传 null 恢复提醒）。 */
  skip(version: string | null): AppUpdateState {
    const v = typeof version === 'string' ? normalizeVersion(version) : '';
    this.persisted.skippedVersion = v && v.length <= 64 ? v : null;
    this.commit();
    return this.state();
  }

  /** 自动检查开关（持久化；开启时立即排程）。 */
  setAutoCheck(enabled: boolean): AppUpdateState {
    this.persisted.autoCheck = enabled === true;
    this.commit();
    this.syncTimers();
    return this.state();
  }

  /** 用系统浏览器打开下载链接；只放行 https + GitHub 域。 */
  async openDownload(url: unknown): Promise<boolean> {
    if (!isTrustedReleaseUrl(url)) {
      this.log('warn', 'refused to open untrusted download url');
      return false;
    }
    try {
      await this.ports.openExternal(url);
      return true;
    } catch (err) {
      this.log('warn', 'open download url failed', undefined, err);
      return false;
    }
  }

  /** 用系统浏览器打开发布页（优先已知快照的地址，回落仓库 latest）。 */
  async openRelease(): Promise<boolean> {
    const url = this.persisted.snapshot?.htmlUrl || (this.ports.repo ? `https://github.com/${this.ports.repo}/releases/latest` : '');
    return this.openDownload(url);
  }

  /** 窗口失焦（记时间戳；不触发检查）。 */
  noteBlur(): void {
    this.blurredAt = Date.now();
  }

  /** 窗口回焦：失焦 ≥30 分钟且距上次自动检查 ≥30 分钟才补查一次。 */
  noteFocus(): void {
    const now = Date.now();
    if (this.blurredAt === null) return;
    if (now - this.blurredAt < APP_UPDATE_FOCUS_MIN_GAP_MS) return;
    if (this.lastAutoCheckAt !== null && now - this.lastAutoCheckAt < APP_UPDATE_FOCUS_MIN_GAP_MS) return;
    void this.check(false).catch(() => undefined);
  }

  // ------------------------------------------------------------ 内部

  private commit(): void {
    this.persist();
    this.emit();
  }

  private syncTimers(): void {
    this.clearTimers();
    if (!this.started || !this.persisted.autoCheck || !this.ports.canAutoCheck()) return;
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      void this.check(false).catch(() => undefined);
    }, APP_UPDATE_FIRST_CHECK_DELAY_MS);
    this.intervalTimer = setInterval(() => {
      void this.check(false).catch(() => undefined);
    }, APP_UPDATE_CHECK_INTERVAL_MS);
  }

  private clearTimers(): void {
    if (this.firstTimer !== undefined) clearTimeout(this.firstTimer);
    if (this.intervalTimer !== undefined) clearInterval(this.intervalTimer);
    this.firstTimer = undefined;
    this.intervalTimer = undefined;
  }

  private async fetchLatest(): Promise<FetchResult> {
    const repo = this.ports.repo;
    if (!repo) throw new AppUpdateFetchError('unknown');
    const snapshot = this.persisted.snapshot;
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'user-agent': `CyberSlots/${this.ports.currentVersion()}`,
      'x-github-api-version': '2022-11-28',
    };
    // 304 的响应体是空的：没有本地快照就绝不发条件请求（否则命中 304 会丢光版本信息）。
    if (snapshot && this.persisted.etag) headers['if-none-match'] = this.persisted.etag;
    let res: AppUpdateFetchResponse;
    try {
      res = await this.ports.fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(APP_UPDATE_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new AppUpdateFetchError('offline', err);
    }
    if (res.status === 304 && snapshot) return { kind: 'notModified' };
    if (res.status === 200) {
      let json: unknown;
      try {
        json = await res.json();
      } catch (err) {
        throw new AppUpdateFetchError('invalidResponse', err);
      }
      const release = parseGitHubRelease(json, repo);
      if (!release) throw new AppUpdateFetchError('invalidResponse');
      return { kind: 'release', release, etag: res.headers.get('etag'), degraded: false };
    }
    // 403 / 429（限流）与 5xx：API 不可用时回退 github.com 的 302 取 tag（无说明 / 无资产）。
    const tag = await this.resolveLatestTagByRedirect(repo);
    if (tag) return { kind: 'release', release: degradedRelease(repo, tag), etag: null, degraded: true };
    throw new AppUpdateFetchError(res.status === 403 || res.status === 429 ? 'rateLimited' : 'http');
  }

  private async resolveLatestTagByRedirect(repo: string): Promise<string | null> {
    try {
      return await this.ports.resolveLatestTag(repo);
    } catch (err) {
      this.log('debug', 'latest tag fallback failed', undefined, err);
      return null;
    }
  }

  private applyResult(result: FetchResult): void {
    this.persisted.lastCheckedAt = Date.now();
    if (result.kind === 'notModified') return;
    const prev = this.persisted.snapshot;
    if (result.degraded && prev && prev.version === result.release.version) {
      // 回退只拿到版本号：同版本保留既有快照与 degraded 事实（完整快照不丢，
      // 本来就缺说明/资产的降级快照也不能被错标成完整）。
      return;
    }
    this.persisted.snapshot = result.release;
    this.persisted.degraded = result.degraded;
    // 快照换了却没有新 ETag（回退路径）→ 必须清空，否则下次 304 会把新版本当旧快照。
    this.persisted.etag = result.degraded ? null : result.etag;
  }

  private load(): AppUpdatePersisted {
    const file = this.ports.filePath;
    if (!existsSync(file)) return defaultAppUpdatePersisted();
    try {
      return sanitizeAppUpdatePersisted(JSON.parse(readFileSync(file, 'utf8')) as unknown);
    } catch (err) {
      const kept = retainCorruptCopy(file);
      this.log('warn', 'app update state load failed, starting fresh', { kept }, err);
      return defaultAppUpdatePersisted();
    }
  }

  private persist(): void {
    try {
      writeJsonAtomicSync(this.ports.filePath, { schema: 1, ...this.persisted });
    } catch (err) {
      reportPersistError(APP_UPDATE_SCOPE, this.ports.filePath, err);
    }
  }

  private emit(): void {
    try {
      this.ports.onState(this.state());
    } catch (err) {
      this.log('warn', 'push app update state failed', undefined, err);
    }
  }

  private log(level: AppUpdateLogLevel, msg: string, data?: Record<string, unknown>, err?: unknown): void {
    try {
      this.ports.log?.(level, msg, data, err);
    } catch {
      /* 日志端口异常不影响主流程 */
    }
  }
}
