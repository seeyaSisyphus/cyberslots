/**
 * TailscaleRelayService — 基于 Tailscale Serve 的零 VPS 免费加密远程通道。
 *
 * 开关 settings.remote.providers.tailscale.enabled（兼容 tailscaleRelayEnabled）打开后：
 *  1. 探测本机 `tailscale` CLI 并执行 `tailscale status --json`，校验：
 *     - Tailscale 客户端已安装且 `BackendState === 'Running'`；
 *     - Tailnet 已开启 MagicDNS 并拿回本机 `Self.DNSName`（如 `my-pc.tailxxxx.ts.net`）。
 *  2. 拉起仅监听 `127.0.0.1:9191` 的无 TLS 内置 relay.js（`RELAY_HOST=127.0.0.1` +
 *     `RELAY_TRUST_PROXY_IP=1`），等待本地端口开始监听。
 *  3. 执行 `tailscale serve --bg --https=9191 http://127.0.0.1:9191`（使用独立端口 9191，
 *     不冲突用户占用的 443 端口；若 Tailnet 未开通 Serve/HTTPS，流式提取 CLI 吐出的
 *     `https://login.tailscale.com/...` 激活链接透传到设置页，并继续等待用户网页确认后自动就绪）。
 *  4. 桌面端 RelayLeg 走 `ws://127.0.0.1:9191`（免 TLS、免 DNS 劫持）；手机端走
 *     `https://<dnsName>:9191` 打开 PWA、`wss://<dnsName>:9191` 建连（WireGuard E2EE +
 *     Tailscale 自动签发的正规 Let's Encrypt 证书，无需自签证书安装）。
 *
 * 停用/退出时执行 `tailscale serve --https=9191 off` 精准回收该端口映射，绝不调用 reset 误伤其他服务。
 * 日志 scope remote.tailscale：只记生命周期/状态迁移/错误摘要；hostSecret 绝不落盘或入日志。
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

import {
  TAILSCALE_RELAY_PORT as DEFAULT_TAILSCALE_RELAY_PORT,
  isRemoteProviderEnabled,
  type RemoteRelayProviderView,
  type TailscaleRelayState,
  type TailscaleRelayView,
} from '@shared/remote';
import { cutTail, cutText } from '@shared/text';
import type { SettingsStore } from '../config/settings';
import { L } from '../i18n';
import { log } from '../log/logger';
import { reclaimOrphanedRelay } from './lanRelayReclaim';
import { ManagedRelayProcess, waitForTcpListen } from './managedRelayProcess';
import type { RelayLegSpec, RelayTransportProvider } from './relayProvider';
import { decryptSecret, isSecretStorageAvailable } from './secretStore';
import { resolveHarnessRemotePort } from '../devHarness';

const SCOPE = 'remote.tailscale';
export const TAILSCALE_RELAY_PORT = resolveHarnessRemotePort('tailscale', DEFAULT_TAILSCALE_RELAY_PORT);
export const TAILSCALE_LOCAL_HOST = '127.0.0.1';
const TAILSCALE_ADMIN_DNS_URL = 'https://login.tailscale.com/admin/dns';
const STATUS_TIMEOUT_MS = 10_000;
const SERVE_DEFAULT_TIMEOUT_MS = 20_000;
const SERVE_APPROVAL_TIMEOUT_MS = 120_000;
const SERVE_OFF_TIMEOUT_MS = 8_000;

export interface TailscaleStatusSnapshot {
  backendState?: string;
  dnsName?: string;
  certDomains: string[];
}

export interface TailscaleCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
  timedOut?: boolean;
}

export interface TailscaleServeRunHandle {
  promise: Promise<TailscaleCommandResult>;
  cancel: () => void;
}

export interface TailscaleCliRunner {
  findBinary(): string | null;
  runStatus(bin: string): Promise<TailscaleCommandResult>;
  startServe(
    bin: string,
    port: number,
    targetUrl: string,
    onActionUrl: (url: string) => void,
  ): TailscaleServeRunHandle;
  stopServe(bin: string, port: number, fireAndForget: boolean): Promise<void>;
}

export interface TailscaleRelayRuntime {
  spawnRelay(opts: {
    port: number;
    secret: string;
    isRestart?: boolean;
    shouldRestart: () => boolean;
    onSpawned: () => void;
    onSpawnError: (err: Error) => void;
    onExit: (info: { code: number | null; signal: NodeJS.Signals | null; detail?: string; stderrTail: string; delayMs?: number; exhausted: boolean }) => void;
    onRestartTick: () => void;
  }): void;
  stopRelay(): void;
  isRelayRunning(): boolean;
  waitListening(host: string, port: number, isCancelled: () => boolean): Promise<boolean>;
  reclaimPort(port: number): Promise<unknown>;
}

export interface TailscaleRelayDeps {
  settings: SettingsStore;
  onStateChange: () => void;
  cli?: TailscaleCliRunner;
  runtime?: TailscaleRelayRuntime;
  platform?: NodeJS.Platform;
}

const LOGIN_URL_RE = /https:\/\/login\.tailscale\.com\/[^\s)\]"'<>]+/i;
const DNS_NAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function sanitizeTailscaleDnsName(raw: string): string | undefined {
  const dnsName = raw.trim().replace(/\.+$/, '');
  return DNS_NAME_RE.test(dnsName) ? dnsName : undefined;
}

/** 从 CLI 输出提取 Tailscale 控制台授权链接（仅放行 login.tailscale.com https 链接）。 */
export function extractTailscaleActionUrl(text: string): string | undefined {
  const m = LOGIN_URL_RE.exec(text);
  if (!m) return undefined;
  return m[0].replace(/[.,;!?]+$/, '');
}

/** 解析 `tailscale status --json` 输出；JSON 非法返回 undefined。 */
export function parseTailscaleStatusJson(stdout: string): TailscaleStatusSnapshot | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as {
      BackendState?: unknown;
      Self?: { DNSName?: unknown } | null;
      CertDomains?: unknown;
    };
    const dnsName = typeof parsed.Self?.DNSName === 'string' ? sanitizeTailscaleDnsName(parsed.Self.DNSName) : undefined;
    const certDomains = Array.isArray(parsed.CertDomains)
      ? parsed.CertDomains.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map((d) =>
          d.trim().replace(/\.+$/, ''),
        )
      : [];
    return {
      backendState: typeof parsed.BackendState === 'string' ? parsed.BackendState : undefined,
      dnsName,
      certDomains,
    };
  } catch {
    return undefined;
  }
}

/** 构造各平台可能存在的 `tailscale` 可执行候选路径（PATH 之外的兜底）。 */
export function platformTailscaleCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return ['tailscale.exe', win32.join(pf, 'Tailscale', 'tailscale.exe'), win32.join(pf86, 'Tailscale', 'tailscale.exe')];
  }
  if (platform === 'darwin') {
    return [
      'tailscale',
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
    ];
  }
  return ['tailscale', '/usr/bin/tailscale', '/usr/local/bin/tailscale'];
}

function isPermissionDeniedOutput(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('access denied') ||
    lower.includes('permission denied') ||
    lower.includes('serve config denied') ||
    lower.includes('--operator')
  );
}

function isServeDisabledOutput(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('serve is not enabled') ||
    lower.includes('https is not enabled') ||
    lower.includes('https cert') ||
    lower.includes('enable https') ||
    LOGIN_URL_RE.test(text)
  );
}

function firstErrorLine(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return cutText(lines[0] ?? '', 160);
}

function createDefaultCliRunner(): TailscaleCliRunner {
  let cachedBin: string | null = null;
  const execPromise = (bin: string, args: string[], timeout: number): Promise<TailscaleCommandResult> =>
    new Promise((resolve) => {
      execFile(bin, args, { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const e = err as NodeJS.ErrnoException & { code?: unknown; killed?: boolean };
        resolve({
          code: typeof e.code === 'number' ? e.code : null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || err.message,
          errorCode: typeof e.code === 'string' ? e.code : undefined,
          timedOut: e.killed === true,
        });
      });
    });

  return {
    findBinary(): string | null {
      if (cachedBin && (cachedBin === 'tailscale' || cachedBin === 'tailscale.exe' || existsSync(cachedBin))) {
        return cachedBin;
      }
      for (const cand of platformTailscaleCandidates()) {
        if (cand === 'tailscale' || cand === 'tailscale.exe') continue;
        if (existsSync(cand)) {
          cachedBin = cand;
          return cand;
        }
      }
      return process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
    },

    async runStatus(bin: string): Promise<TailscaleCommandResult> {
      const res = await execPromise(bin, ['status', '--json'], STATUS_TIMEOUT_MS);
      if (res.errorCode === 'ENOENT') {
        for (const cand of platformTailscaleCandidates()) {
          if (cand === bin) continue;
          if ((cand.includes('/') || cand.includes('\\')) && !existsSync(cand)) continue;
          const retry = await execPromise(cand, ['status', '--json'], STATUS_TIMEOUT_MS);
          if (retry.errorCode !== 'ENOENT') {
            cachedBin = cand;
            return retry;
          }
        }
        cachedBin = null;
      } else {
        cachedBin = bin;
      }
      return res;
    },

    startServe(bin, port, targetUrl, onActionUrl): TailscaleServeRunHandle {
      let child: ChildProcess | undefined;
      let timer: NodeJS.Timeout | undefined;
      let cancelled = false;
      let emittedActionUrl = false;
      const args = ['serve', '--bg', `--https=${port}`, targetUrl];

      const resetTimeout = (ms: number): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (!child || cancelled) return;
          try {
            child.kill();
          } catch {
            /* ignore */
          }
        }, ms);
      };

      const promise = new Promise<TailscaleCommandResult>((resolve) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (result: TailscaleCommandResult): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          timer = undefined;
          resolve(result);
        };
        try {
          child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          finish({
            code: null,
            stdout: '',
            stderr: e.message,
            errorCode: typeof e.code === 'string' ? e.code : undefined,
          });
          return;
        }
        resetTimeout(SERVE_DEFAULT_TIMEOUT_MS);
        const inspectChunk = (chunk: string): void => {
          if (cancelled || emittedActionUrl) return;
          const url = extractTailscaleActionUrl(chunk);
          if (url) {
            emittedActionUrl = true;
            // Tailscale CLI 打印激活链接后会阻塞等待用户在网页批准（最多留 120s 窗口）。
            resetTimeout(SERVE_APPROVAL_TIMEOUT_MS);
            onActionUrl(url);
          }
        };
        child.stdout?.on('data', (d: Buffer) => {
          const text = d.toString('utf8');
          stdout = cutTail(stdout + text, 8192);
          inspectChunk(stdout);
        });
        child.stderr?.on('data', (d: Buffer) => {
          const text = d.toString('utf8');
          stderr = cutTail(stderr + text, 8192);
          inspectChunk(stderr);
        });
        child.on('error', (err) => {
          const e = err as NodeJS.ErrnoException;
          finish({
            code: null,
            stdout,
            stderr: stderr || err.message,
            errorCode: typeof e.code === 'string' ? e.code : undefined,
          });
        });
        child.on('exit', (code, _signal) => {
          finish({ code, stdout, stderr, timedOut: cancelled ? false : undefined });
        });
      });

      return {
        promise,
        cancel: () => {
          cancelled = true;
          if (timer) clearTimeout(timer);
          timer = undefined;
          if (child) {
            try {
              child.kill();
            } catch {
              /* ignore */
            }
          }
        },
      };
    },

    async stopServe(bin: string, port: number, fireAndForget: boolean): Promise<void> {
      const args = ['serve', `--https=${port}`, 'off'];
      if (fireAndForget) {
        try {
          const child = spawn(bin, args, { stdio: 'ignore', windowsHide: true });
          child.on('error', () => undefined);
          child.unref();
        } catch {
          /* ignore */
        }
        return;
      }
      const res = await execPromise(bin, args, SERVE_OFF_TIMEOUT_MS);
      if (res.code !== 0 || res.errorCode || res.timedOut) {
        throw new Error(firstErrorLine(`${res.stderr}\n${res.stdout}`) || 'tailscale serve off failed');
      }
    },
  };
}

function createDefaultRuntime(): TailscaleRelayRuntime {
  const proc = new ManagedRelayProcess();
  return {
    spawnRelay(opts) {
      const launchOpts = {
        port: opts.port,
        secret: opts.secret,
        extraEnv: {
          RELAY_HOST: TAILSCALE_LOCAL_HOST,
          RELAY_TRUST_PROXY_IP: '1',
          RELAY_PARENT_PID: String(process.pid),
        },
        shouldRestart: opts.shouldRestart,
        onSpawned: opts.onSpawned,
        onSpawnError: opts.onSpawnError,
        onExit: opts.onExit,
        onRestartTick: opts.onRestartTick,
      };
      if (opts.isRestart) proc.restart(launchOpts);
      else proc.start(launchOpts);
    },
    stopRelay() {
      proc.stop();
    },
    isRelayRunning() {
      return proc.isRunning();
    },
    waitListening(host, port, isCancelled) {
      return waitForTcpListen(host, port, { timeoutMs: 4_000, isCancelled });
    },
    reclaimPort(port) {
      return reclaimOrphanedRelay(port);
    },
  };
}

export class TailscaleRelayService implements RelayTransportProvider {
  readonly id = 'tailscale';
  readonly kind = 'tailscale' as const;
  readonly priority = 10;

  private readonly cli: TailscaleCliRunner;
  private readonly runtime: TailscaleRelayRuntime;
  private readonly platform: NodeJS.Platform;

  private disposed = false;
  private syncGen = 0;
  private state: TailscaleRelayState = 'disabled';
  private localUrl: string | null = null;
  private dnsName?: string;
  private actionUrl?: string;
  private lastError?: string;
  private activeSecret?: string;
  private activeBin?: string;
  private serveConfigured = false;
  private serveOffPromise?: Promise<void>;
  private activeServeHandle?: TailscaleServeRunHandle;
  private lastReclaimAt = 0;

  constructor(private readonly deps: TailscaleRelayDeps) {
    this.cli = deps.cli ?? createDefaultCliRunner();
    this.runtime = deps.runtime ?? createDefaultRuntime();
    this.platform = deps.platform ?? process.platform;
  }

  // ------------------------------------------------------------ public API

  /** RelayTransportProvider：桌面腿连接规格（走本机回环 ws://127.0.0.1:9191）。 */
  legSpecs(): RelayLegSpec[] {
    return this.localUrl ? [{ url: this.localUrl, kind: this.kind }] : [];
  }

  /** RelayTransportProvider：手机端候选接入地址。 */
  advertisedUrls(): string[] {
    return this.phoneUrls();
  }

  /** RemoteService 生效中继列表注入点：桌面腿走回环 ws://127.0.0.1:9191。 */
  activeUrl(): string | null {
    return this.localUrl;
  }

  /** 手机端候选 wss 地址（wss://<dnsName>:9191）；仅 running 时返回。 */
  phoneUrls(): string[] {
    if (this.state !== 'running' || !this.localUrl || !this.dnsName) return [];
    return [`wss://${this.dnsName}:${TAILSCALE_RELAY_PORT}`];
  }

  /** 手机端打开 PWA 的 https 地址（https://<dnsName>:9191）；仅 running 时返回。 */
  pwaUrl(): string | null {
    if (this.state !== 'running' || !this.localUrl || !this.dnsName) return null;
    return `https://${this.dnsName}:${TAILSCALE_RELAY_PORT}`;
  }

  view(): TailscaleRelayView {
    const enabled = this.enabled();
    const running = enabled && this.state === 'running' && this.localUrl !== null;
    return {
      enabled,
      running,
      state: enabled ? this.state : 'disabled',
      url: running && this.dnsName ? `wss://${this.dnsName}:${TAILSCALE_RELAY_PORT}` : null,
      pwaUrl: running && this.dnsName ? `https://${this.dnsName}:${TAILSCALE_RELAY_PORT}` : null,
      ...(this.dnsName ? { dnsName: this.dnsName } : {}),
      ...(this.actionUrl ? { actionUrl: this.actionUrl } : {}),
      ...(enabled && this.state === 'serve_disabled' && this.activeServeHandle ? { awaitingApproval: true } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  statusView(): TailscaleRelayView {
    return this.view();
  }

  statusSummary(): RemoteRelayProviderView {
    const v = this.view();
    return {
      id: this.id,
      kind: this.kind,
      enabled: v.enabled,
      running: v.running,
      state: v.state,
      url: v.url,
      pwaUrl: v.pwaUrl,
      ...(v.actionUrl ? { actionUrl: v.actionUrl } : {}),
      ...(v.error ? { error: v.error } : {}),
    };
  }

  /** 设置变更/启动/重试时调用：按远程总开关、Provider 开关与当前密钥对账。 */
  sync(opts?: { force?: boolean }): void {
    if (this.disposed) return;
    if (!this.enabled()) {
      this.syncGen += 1;
      this.stop(false);
      return;
    }

    let secret: string;
    try {
      secret = decryptSecret(this.deps.settings.get().remote!.hostSecretEncrypted);
    } catch (err) {
      this.syncGen += 1;
      this.stop(false);
      this.setStateError('error', 'host secret unavailable');
      log.warn(SCOPE, 'host secret decrypt failed; tailscale relay stays offline', undefined, err);
      return;
    }

    // 已经健康运行且密钥未轮换：幂等保活。
    if (!opts?.force && this.state === 'running' && this.runtime.isRelayRunning() && this.activeSecret === secret) {
      return;
    }
    // 正在检查/拉起同一组密钥：避免重复并发探测。
    if (!opts?.force && this.state === 'checking' && this.activeSecret === secret) {
      return;
    }
    // 正在 120s 网页授权窗口等待批准：普通配置保存不得打断在途 CLI 进程。
    if (!opts?.force && this.state === 'serve_disabled' && this.activeServeHandle && this.activeSecret === secret) {
      return;
    }

    const gen = ++this.syncGen;
    this.activeSecret = secret;
    this.activeServeHandle?.cancel();
    this.activeServeHandle = undefined;
    this.runtime.stopRelay();
    this.localUrl = null;
    this.dnsName = undefined;
    this.actionUrl = undefined;
    this.lastError = undefined;
    this.state = 'checking';
    this.deps.onStateChange();

    void this.startFlow(gen, secret).catch((err) => this.handleAsyncError(gen, err));
  }

  dispose(): void {
    this.disposed = true;
    this.syncGen += 1;
    this.stop(true);
  }

  async disposeAsync(): Promise<void> {
    this.disposed = true;
    this.syncGen += 1;
    this.stop(false);
    await this.serveOffPromise;
  }

  // ------------------------------------------------------------ internals

  private enabled(): boolean {
    const r = this.deps.settings.get().remote;
    return !!r?.enabled && isRemoteProviderEnabled(r, this.id) && !!r.hostSecretEncrypted && isSecretStorageAvailable();
  }

  private isStale(gen: number): boolean {
    return gen !== this.syncGen || this.disposed || !this.enabled();
  }

  private async startFlow(gen: number, secret: string): Promise<void> {
    const bin = this.cli.findBinary();
    if (!bin) {
      if (this.isStale(gen)) return;
      this.setStateError(
        'not_installed',
        L(
          '未检测到 Tailscale，请先安装并登录 Tailscale 客户端。',
          'Tailscale CLI not found. Install and sign in to Tailscale first.',
        ),
      );
      return;
    }

    const statusRes = await this.cli.runStatus(bin);
    if (this.isStale(gen)) return;
    if (statusRes.errorCode === 'ENOENT') {
      this.setStateError(
        'not_installed',
        L(
          '未检测到 Tailscale，请先安装并登录 Tailscale 客户端。',
          'Tailscale CLI not found. Install and sign in to Tailscale first.',
        ),
      );
      return;
    }

    const parsed = parseTailscaleStatusJson(statusRes.stdout);
    const combinedStatusText = `${statusRes.stderr}\n${statusRes.stdout}`;
    if (!parsed) {
      if (isPermissionDeniedOutput(combinedStatusText)) {
        this.setStateError('permission_denied', this.permissionErrorText());
      } else {
        const detail = firstErrorLine(combinedStatusText);
        this.setStateError(
          'not_running',
          detail
            ? L(`Tailscale 未连接（${detail}）`, `Tailscale is not running (${detail})`)
            : L('Tailscale 服务未运行，请先启动并登录。', 'Tailscale daemon is not running. Start and sign in first.'),
        );
      }
      return;
    }

    if (parsed.backendState && parsed.backendState !== 'Running') {
      const needsLogin = parsed.backendState === 'NeedsLogin' || parsed.backendState === 'NeedsMachineAuth';
      this.setStateError(
        'not_running',
        needsLogin
          ? L('Tailscale 尚未登录或需要设备授权，请在 Tailscale 客户端完成登录。', 'Tailscale needs login or machine approval. Sign in via the Tailscale app.')
          : L(`Tailscale 当前状态为 ${parsed.backendState}，请先开启连接。`, `Tailscale state is ${parsed.backendState}. Connect Tailscale first.`),
      );
      return;
    }

    if (!parsed.dnsName) {
      this.setStateError(
        'magicdns_disabled',
        L(
          '未检测到本机 MagicDNS 域名，请在 Tailscale 控制台开启 MagicDNS。',
          'No MagicDNS hostname found for this device. Enable MagicDNS in the Tailscale Admin Console.',
        ),
        TAILSCALE_ADMIN_DNS_URL,
      );
      return;
    }

    const dnsName = parsed.dnsName;
    this.activeBin = bin;
    this.dnsName = dnsName;

    // 先拉起本地 127.0.0.1:9191 中继，再配置 tailscale serve（tailscale serve 会探测上游端口是否可达）。
    const relayOk = await this.startLocalRelayAndWait(gen, secret);
    if (!relayOk || this.isStale(gen)) return;

    const pendingOff = this.serveOffPromise;
    if (pendingOff) await pendingOff;
    if (this.isStale(gen)) return;

    const targetUrl = `http://${TAILSCALE_LOCAL_HOST}:${TAILSCALE_RELAY_PORT}`;
    // 从发起配置起就承担回收责任：CLI 在结果返回前被取消，也可能已经写入持久映射。
    this.serveConfigured = true;
    const handle = this.cli.startServe(bin, TAILSCALE_RELAY_PORT, targetUrl, (url) => {
      if (this.isStale(gen)) return;
      this.state = 'serve_disabled';
      this.actionUrl = url;
      this.lastError = L(
        'Tailnet 尚未启用 Serve / HTTPS，请点击下方链接授权后等待自动生效。',
        'Serve / HTTPS is not enabled on your tailnet yet. Open the link below to approve, then wait for activation.',
      );
      log.info(SCOPE, 'tailscale serve requires tailnet approval');
      this.deps.onStateChange();
    });
    this.activeServeHandle = handle;

    const serveRes = await handle.promise;
    if (this.activeServeHandle === handle) this.activeServeHandle = undefined;
    if (this.isStale(gen)) return;

    if (serveRes.code === 0) {
      this.serveConfigured = true;
      if (!this.runtime.isRelayRunning()) {
        this.setStateError(
          'error',
          L('本机回环中继在 Tailscale Serve 配置期间退出，请点击「重新检测」。', 'The local relay exited while Tailscale Serve was being configured. Retry.'),
        );
        return;
      }
      this.state = 'running';
      this.localUrl = `ws://${TAILSCALE_LOCAL_HOST}:${TAILSCALE_RELAY_PORT}`;
      this.actionUrl = undefined;
      this.lastError = undefined;
      log.info(SCOPE, 'tailscale serve ready', { port: TAILSCALE_RELAY_PORT, dnsName });
      this.deps.onStateChange();
      return;
    }

    // Serve 配置失败：回收本地中继端口，避免处于报错态时继续占着 9191。
    this.runtime.stopRelay();
    this.localUrl = null;
    const output = `${serveRes.stderr}\n${serveRes.stdout}`;
    if (isPermissionDeniedOutput(output)) {
      this.setStateError('permission_denied', this.permissionErrorText());
      return;
    }
    const url = extractTailscaleActionUrl(output);
    if (url || isServeDisabledOutput(output) || parsed.certDomains.length === 0) {
      this.setStateError(
        'serve_disabled',
        L(
          '请在 Tailscale 控制台开启 HTTPS Certificates / Serve 后点击「重新检测」。',
          'Enable HTTPS Certificates / Serve in the Tailscale Admin Console, then click Retry.',
        ),
        url ?? TAILSCALE_ADMIN_DNS_URL,
      );
      return;
    }
    const detail = firstErrorLine(output);
    this.setStateError(
      'error',
      detail
        ? L(`Tailscale Serve 启动失败：${detail}`, `Tailscale Serve failed: ${detail}`)
        : L('Tailscale Serve 启动失败，请检查 Tailscale 状态后重试。', 'Tailscale Serve failed. Check Tailscale status and retry.'),
    );
  }

  private async startLocalRelayAndWait(gen: number, secret: string, isRestart = false): Promise<boolean> {
    let spawnErr: string | undefined;
    let exitedDetail: string | undefined;
    let exited = false;

    this.runtime.spawnRelay({
      port: TAILSCALE_RELAY_PORT,
      secret,
      isRestart,
      shouldRestart: () => !this.isStale(gen) && this.state === 'running',
      onSpawned: () => {
        if (this.isStale(gen)) return;
        // 若此前处于运行中、因异常退出后由退避器拉起：等待端口监听就绪后自动恢复在线腿。
        if (this.state === 'running') {
          void this.runtime
            .waitListening(TAILSCALE_LOCAL_HOST, TAILSCALE_RELAY_PORT, () => exited || this.isStale(gen))
            .then((ok) => {
              if (!ok || exited || !this.runtime.isRelayRunning() || this.isStale(gen)) return;
              this.localUrl = `ws://${TAILSCALE_LOCAL_HOST}:${TAILSCALE_RELAY_PORT}`;
              this.lastError = undefined;
              log.info(SCOPE, 'tailscale local relay restarted', { port: TAILSCALE_RELAY_PORT });
              this.deps.onStateChange();
            })
            .catch((err) => this.handleAsyncError(gen, err));
        }
      },
      onSpawnError: (err) => {
        spawnErr = err.message;
        exited = true;
        if (this.state === 'running') {
          this.setStateError('error', `spawn failed: ${err.message}`);
        }
      },
      onExit: ({ code, signal, detail, stderrTail, delayMs }) => {
        exited = true;
        exitedDetail = detail;
        this.localUrl = null;
        log.warn(SCOPE, 'tailscale local relay exited', { code, signal, detail });
        if (stderrTail.includes('EADDRINUSE')) this.maybeReclaimPort();
        if (this.isStale(gen)) return;
        if (this.state === 'running' && delayMs !== undefined) {
          this.lastError = L(
            `本机中继已退出（${code}），${Math.round(delayMs / 1000)}s 后自动重试`,
            `local relay exited (code ${code}); retrying in ${Math.round(delayMs / 1000)}s`,
          );
          this.deps.onStateChange();
        }
      },
      onRestartTick: () => {
        if (!this.isStale(gen) && this.state === 'running') {
          void this.startLocalRelayAndWait(gen, secret, true).catch((err) => this.handleAsyncError(gen, err));
        }
      },
    });

    if (isRestart) return true;
    const ok = await this.runtime.waitListening(
      TAILSCALE_LOCAL_HOST,
      TAILSCALE_RELAY_PORT,
      () => exited || this.isStale(gen),
    );
    if (!ok || exited || !this.runtime.isRelayRunning()) {
      this.runtime.stopRelay();
      if (!this.isStale(gen)) {
        const reason = spawnErr ?? exitedDetail ?? 'local relay failed to listen on 127.0.0.1:9191';
        this.setStateError(
          'error',
          L(`本机回环中继启动失败：${reason}`, `Local loopback relay failed: ${reason}`),
        );
      }
      return false;
    }
    return true;
  }

  private handleAsyncError(gen: number, err: unknown): void {
    if (this.isStale(gen)) return;
    this.runtime.stopRelay();
    this.localUrl = null;
    const detail = cutText(err instanceof Error ? err.message : String(err), 160);
    this.setStateError(
      'error',
      L(`Tailscale 通道启动失败：${detail}`, `Tailscale relay startup failed: ${detail}`),
    );
  }

  private maybeReclaimPort(): void {
    const now = Date.now();
    if (now - this.lastReclaimAt < 60_000) return;
    this.lastReclaimAt = now;
    void this.runtime.reclaimPort(TAILSCALE_RELAY_PORT).catch((err) => {
      log.warn(SCOPE, 'tailscale local relay reclaim failed', { port: TAILSCALE_RELAY_PORT }, err);
    });
  }

  private permissionErrorText(): string {
    if (this.platform === 'linux') {
      return L(
        '没有权限操作 Tailscale Serve，请在终端运行一次：sudo tailscale set --operator=$USER',
        'Permission denied for Tailscale Serve. Run once in terminal: sudo tailscale set --operator=$USER',
      );
    }
    return L(
      '没有权限配置 Tailscale Serve，请确认以当前登录用户的 Tailscale 权限运行。',
      'Permission denied for Tailscale Serve. Check Tailscale daemon permissions.',
    );
  }

  private stop(fireAndForgetOff: boolean): void {
    const hadAnything =
      this.localUrl !== null ||
      this.state !== 'disabled' ||
      this.lastError !== undefined ||
      this.serveConfigured ||
      this.activeServeHandle !== undefined;
    this.activeServeHandle?.cancel();
    this.activeServeHandle = undefined;
    this.runtime.stopRelay();
    this.localUrl = null;
    this.activeSecret = undefined;
    this.dnsName = undefined;
    this.actionUrl = undefined;
    this.lastError = undefined;
    this.state = 'disabled';

    if (this.serveConfigured && !this.serveOffPromise) {
      const bin = this.activeBin ?? this.cli.findBinary();
      if (bin) {
        const off = (() => {
          try {
            return this.cli.stopServe(bin, TAILSCALE_RELAY_PORT, fireAndForgetOff);
          } catch (err) {
            return Promise.reject(err);
          }
        })()
          .then(() => {
            this.serveConfigured = false;
          })
          .catch((err) => {
            log.warn(SCOPE, 'tailscale serve off failed', { port: TAILSCALE_RELAY_PORT, fireAndForget: fireAndForgetOff }, err);
          });
        this.serveOffPromise = off;
        void off.finally(() => {
          if (this.serveOffPromise === off) this.serveOffPromise = undefined;
        });
      }
    }
    if (hadAnything && !this.disposed) this.deps.onStateChange();
  }

  private setStateError(state: TailscaleRelayState, msg: string, actionUrl?: string): void {
    this.state = state;
    this.localUrl = null;
    this.lastError = msg;
    this.actionUrl = actionUrl;
    log.warn(SCOPE, 'tailscale relay unavailable', { state, error: msg });
    this.deps.onStateChange();
  }
}
