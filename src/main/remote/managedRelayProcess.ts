/**
 * managedRelayProcess — 内置 relay.js 子进程生命周期共享底座。
 *
 * LanRelayService（局域网自签 wss）与 TailscaleRelayService（回环 ws + tailscale serve）
 * 共用同一套 ELECTRON_RUN_AS_NODE 拉起、stderr 尾摘要解析、健康运行期重置、
 * 指数退避重拉与 clean stop 逻辑，消除双份进程管理代码。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { join } from 'node:path';

import { app } from 'electron';
import { cutTail, cutText } from '@shared/text';

export const RELAY_RESTART_DELAY_MS = 3_000;
export const RELAY_RESTART_BACKOFF_MAX_MS = 60_000;
export const RELAY_HEALTHY_RUN_MS = 60_000;

export interface RelayServerPaths {
  script: string;
  staticDir: string;
}

/** 解析内置 relay.js 脚本与移动端静态目录（打包态取 resourcesPath，开发态取 appPath）。 */
export function resolveRelayServerPaths(): RelayServerPaths {
  return {
    script: app.isPackaged
      ? join(process.resourcesPath, 'relay-server', 'relay.js')
      : join(app.getAppPath(), 'resources', 'relay-server', 'relay.js'),
    staticDir: app.isPackaged
      ? join(process.resourcesPath, 'relay-server', 'mobile')
      : join(app.getAppPath(), 'mobile', 'dist'),
  };
}

/**
 * Node 崩溃转储的尾行只是版本号（"Node.js vX.Y.Z"）；优先取首个 Error 行
 * 作为真实原因（如 Cannot find module / EADDRINUSE），兜底 node: 行或尾行。
 */
export function parseRelayExitDetail(stderrTail: string): string | undefined {
  const lines = stderrTail
    .trim()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const detail = lines.find((l) => /^[A-Za-z]*Error\b/.test(l)) ?? lines.find((l) => l.startsWith('node:')) ?? lines[lines.length - 1];
  return detail ? cutText(detail, 120) : undefined;
}

/** 探活本机 TCP 端口是否已开始监听（最多等待 timeoutMs；进程提前退出则立即失败）。 */
export function waitForTcpListen(
  host: string,
  port: number,
  opts: { timeoutMs?: number; isCancelled?: () => boolean } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 4_000;
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = (): void => {
      if (opts.isCancelled?.()) {
        resolve(false);
        return;
      }
      const socket = createConnection({ host, port });
      let done = false;
      const finish = (ok: boolean): void => {
        if (done) return;
        done = true;
        socket.removeAllListeners();
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
        if (ok) {
          resolve(true);
          return;
        }
        if (opts.isCancelled?.() || Date.now() >= deadline) {
          resolve(false);
          return;
        }
        setTimeout(attempt, 60);
      };
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.setTimeout(300, () => finish(false));
    };
    attempt();
  });
}

export interface ManagedRelayLaunchOptions {
  port: number;
  secret: string;
  extraEnv?: Record<string, string>;
  maxRestarts?: number;
  shouldRestart: () => boolean;
  onSpawned: () => void;
  onSpawnError: (err: Error) => void;
  onExit: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    detail?: string;
    stderrTail: string;
    delayMs?: number;
    exhausted: boolean;
  }) => void;
  onRestartTick: () => void;
}

/** 管理单个内置 relay.js 子进程及其指数退避自愈定时器。 */
export class ManagedRelayProcess {
  private child?: ChildProcess;
  private restarts = 0;
  private childStartedAt = 0;
  private restartTimer?: NodeJS.Timeout;

  isRunning(): boolean {
    return !!this.child;
  }

  /** 全新启动（清零退避计数）。 */
  start(opts: ManagedRelayLaunchOptions): void {
    this.launch(opts, true);
  }

  /** 退避重拉启动（保留既有退避计数，避免连续崩溃被归零成紧循环）。 */
  restart(opts: ManagedRelayLaunchOptions): void {
    this.launch(opts, false);
  }

  private launch(opts: ManagedRelayLaunchOptions, resetRestarts: boolean): void {
    this.stop({ resetRestarts });
    const { script, staticDir } = resolveRelayServerPaths();
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        RELAY_HOST_SECRET: opts.secret,
        RELAY_PORT: String(opts.port),
        RELAY_STATIC_DIR: staticDir,
        RELAY_PARENT_PID: String(process.pid),
        ...(opts.extraEnv ?? {}),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.childStartedAt = Date.now();
    let stderrTail = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = cutTail(stderrTail + d.toString('utf8'), 2048);
    });
    child.on('error', (err) => {
      if (this.child !== child) return;
      opts.onSpawnError(err);
    });
    // spawn 失败时 Node 保证发 close，但不保证发 exit；只在 close 收口可避免卡在假运行态。
    child.on('close', (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      const detail = parseRelayExitDetail(stderrTail);
      if (!opts.shouldRestart()) {
        opts.onExit({ code, signal, detail, stderrTail, exhausted: false });
        return;
      }
      const maxRestarts = opts.maxRestarts ?? Number.POSITIVE_INFINITY;
      if (this.restarts >= maxRestarts) {
        opts.onExit({ code, signal, detail, stderrTail, exhausted: true });
        return;
      }
      if (Date.now() - this.childStartedAt > RELAY_HEALTHY_RUN_MS) this.restarts = 0;
      const backoff = Math.min(RELAY_RESTART_BACKOFF_MAX_MS, RELAY_RESTART_DELAY_MS * 2 ** Math.min(this.restarts, 5));
      const delayMs = Math.round(backoff * (0.8 + Math.random() * 0.4));
      this.restarts += 1;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        if (opts.shouldRestart()) opts.onRestartTick();
      }, delayMs);
      opts.onExit({ code, signal, detail, stderrTail, delayMs, exhausted: false });
    });
    opts.onSpawned();
  }

  stop(opts?: { resetRestarts?: boolean }): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const child = this.child;
    this.child = undefined;
    if (child) {
      child.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.on('error', () => undefined);
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    if (opts?.resetRestarts !== false) this.restarts = 0;
  }
}
