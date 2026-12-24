/**
 * EverydayBrowserHost —— 「日常浏览器」宿主：附加正在运行的 Chrome/Edge，
 * 未在运行时以其真实 profile 启动并带 CDP 调试端口。与受管宿主的本质区别：
 * - 复用用户真实 profile（登录态/扩展/历史标签），不另建隔离实例；
 * - stop() 只断开，绝不 kill 用户浏览器（即使由本类拉起，也留给用户继续用）；
 * - 启动撞 profile 单实例锁时给出可操作提示（chrome://inspect 授权或关闭浏览器），
 *   不做盲目杀进程。
 *
 * 附加路径：Chrome 144+ 在 chrome://inspect/#remote-debugging 打开远程调试后，
 * 会在 profile 根目录写 DevToolsActivePort（首行端口）—— 读到且端口活着即附加。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { BrowserUseMode } from '@shared/types';
import { L } from '../i18n';
import { killEngineTree } from '../engine/killTree';
import { log } from '../log/logger';
import { sleep } from '../util/async';
import { findFreePort, isCdpReady, isLoopbackPortOpen, parseDevToolsActivePort } from './browserHostUtils';
import { BrowserExecutableNotFoundError, everydayBrowserTargets, profileMtimeMs, type BrowserSpec } from './chromePaths';
import {
  DevToolsAuthTokenStore,
  type ClosableSocket,
  type EverydayAttachCandidate,
} from './connection/devtoolsAuth';
import type { BrowserHostLike } from './hostTypes';

const READY_TIMEOUT_MS = 30_000;
/** 启动期间收到 stop 的拒绝文案（ensure 调用方据此识别「已作废」而非真失败）。 */
const stoppedDuringStart = (): string =>
  L(
    '日常浏览器宿主已停止（启动期间收到 stop）',
    'Everyday browser host stopped (stop called during startup)',
  );

export class EverydayBrowserHost implements BrowserHostLike {
  readonly mode: BrowserUseMode = 'everyday';
  private child: ChildProcess | undefined;
  private starting: Promise<number> | undefined;
  private debugPort = 0;
  /** 宿主代次：`stop()` 自增。attach/launch 在每个 await 之后复读它 ——
   *  不符则绝不写 debugPort、绝不 spawn，避免「stop 期间在途启动」把新连接挂回来。 */
  private lifecycle = 0;
  private exitHook: (() => void) | undefined;
  private attachedCandidate: EverydayAttachCandidate | undefined;
  private readonly tokenStore = new DevToolsAuthTokenStore();
  private readonly activeSockets = new Set<ClosableSocket>();

  setExitHook(fn: () => void): void {
    this.exitHook = fn;
  }

  getAttachCandidate(): EverydayAttachCandidate | undefined {
    return this.attachedCandidate;
  }

  getTokenStore(): DevToolsAuthTokenStore {
    return this.tokenStore;
  }

  getLifecycleGeneration(): number {
    return this.lifecycle;
  }

  registerActiveSocket(socket: ClosableSocket): () => void {
    this.activeSockets.add(socket);
    return () => {
      this.activeSockets.delete(socket);
    };
  }

  /** 在 BrowserService.stop() 同步前置段立即作废在途握手，保留已 OPEN 连接供异步优雅清场（host.stop() 统一全关）。 */
  cancelPendingAttach(): void {
    this.lifecycle++;
    for (const socket of [...this.activeSockets]) {
      if (socket.readyState === 1 /* WebSocket.OPEN */) continue;
      this.activeSockets.delete(socket);
      try {
        socket.terminate ? socket.terminate() : socket.close();
      } catch {
        try {
          socket.close();
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** 调试端口（0 = 未就绪）。 */
  get port(): number {
    return this.debugPort;
  }

  get running(): boolean {
    return this.debugPort > 0;
  }

  /** 懒启动 + 并发去重：先附加已开远程调试的日常浏览器，未找到再以真实 profile 拉起。 */
  ensure(): Promise<number> {
    if (this.debugPort) {
      // 附加模式下没有子进程 exit 事件：用户手关 Chrome 后端口会静默失效。
      // Chrome 144+/147+ 附着路径的 /json/version 可能返回 404，改走轻量 TCP 探活，避免误判 stale 跌进 launch()。
      const gen = this.lifecycle;
      const port = this.debugPort;
      const probe = this.attachedCandidate?.wsPath ? isLoopbackPortOpen(port) : isCdpReady(port);
      return probe.then((alive) => {
        // stop() 在探活期间发生：不得回写 0（会踩掉新一代刚拿到的端口）。
        if (gen !== this.lifecycle) throw new Error(stoppedDuringStart());
        if (alive) return port;
        if (this.debugPort !== port) return this.ensure();
        log.warn('browser.host', 'everyday cdp endpoint stale, re-ensuring', { port });
        this.debugPort = 0;
        this.attachedCandidate = undefined;
        return this.ensure();
      });
    }
    if (this.starting) return this.starting;
    const starting = this.start().finally(() => {
      // 身份比较：stop() 作废 starting 后新一代可能已启动，旧 finally 不得清新代。
      if (this.starting === starting) this.starting = undefined;
    });
    this.starting = starting;
    return starting;
  }

  private async start(): Promise<number> {
    const gen = this.lifecycle;
    const attached = await this.attachRunning(gen);
    if (gen !== this.lifecycle) throw new Error(stoppedDuringStart());
    if (attached !== undefined) return attached;
    return this.launch(this.pickLaunchTarget(), gen);
  }

  /** 逐候选读 DevToolsActivePort（Chrome/Edge 双装都会探测），端口活着即附加。 */
  private async attachRunning(gen: number): Promise<number | undefined> {
    for (const target of everydayBrowserTargets()) {
      if (gen !== this.lifecycle) throw new Error(stoppedDuringStart());
      const entry = readDevToolsEntry(target.profileDir);
      if (!entry) continue;
      // 带合法 wsPath（Chrome 144+/147+）只做 TCP 探测，避免 /json/version 404 跌进 launch()，
      // 也不先开探测 WS（避免触发两次 Chrome 授权窗）。
      const alive = entry.wsPath ? await isLoopbackPortOpen(entry.port) : await isCdpReady(entry.port);
      if (alive) {
        // stop() 在探活期间发生：不得写 debugPort / 不得留这条新连接。
        if (gen !== this.lifecycle) throw new Error(stoppedDuringStart());
        this.debugPort = entry.port;
        this.attachedCandidate = {
          port: entry.port,
          wsPath: entry.wsPath,
          profileDir: target.profileDir,
          label: target.label,
        };
        log.info('browser.host', 'everyday chrome attached', {
          label: target.label,
          port: entry.port,
          profileDir: target.profileDir,
        });
        return entry.port;
      }
      log.debug('browser.host', 'DevToolsActivePort stale, skip', {
        label: target.label,
        port: entry.port,
        profileDir: target.profileDir,
      });
    }
    return undefined;
  }

  /** 挑选启动目标：profile 根目录最近更新者优先（Chrome/Edge 双装时猜「日常」）。 */
  private pickLaunchTarget(): BrowserSpec {
    const targets = everydayBrowserTargets();
    if (!targets.length) {
      throw new BrowserExecutableNotFoundError(
        L(
          '未找到可用的日常浏览器。请安装 Chrome/Edge 后重试，或改用「受管浏览器」模式（独立 profile）。',
          'No supported everyday browser found. Install Chrome/Edge and retry, or switch to Managed Browser mode (isolated profile).',
        ),
      );
    }
    return targets.reduce((best, t) => (profileMtimeMs(t.profileDir) > profileMtimeMs(best.profileDir) ? t : best));
  }

  private async launch(target: BrowserSpec, gen: number): Promise<number> {
    const port = await findFreePort();
    if (gen !== this.lifecycle) {
      // stop() 在取端口期间发生：返回后不得再 spawn。
      log.info('browser.host', 'everyday start abandoned before spawn', { port });
      throw new Error(stoppedDuringStart());
    }
    const args = [
      `--remote-debugging-port=${port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${target.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      // 与受管宿主一致的自动化可靠性参数：日常浏览器被最小化/遮挡时
      // CDP 动作、定时器照常工作（进程级参数，不写回 profile）。
      // 最小化窗口截图挂起由 BrowserService.captureJpeg 的离屏兜底覆盖
      //（启动参数无解，2026-08-13 探针实测）。
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
    ];
    const child = spawn(target.exe, args, {
      windowsHide: false, // 日常浏览器必须可见 —— 用户要看到引擎在操作什么
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.child = child;
    log.info('browser.host', 'everyday chrome launching', {
      exe: target.exe,
      port,
      pid: child.pid,
      profileDir: target.profileDir,
    });

    let stderrTail = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      stderrTail = (stderrTail + d).slice(-2000);
    });
    child.once('exit', (code) => {
      log.warn('browser.host', 'everyday chrome exited', { code, port: this.debugPort });
      // 与受管宿主同一纪律：exitHook 只在「仍是当前子进程」时触发，旧代迟到事件
      // 不得清掉新宿主的连接/会话桶（syncHost 换宿主后旧进程才死是常态）。
      if (this.child === child) {
        this.child = undefined;
        this.debugPort = 0;
        this.attachedCandidate = undefined;
        this.exitHook?.();
      }
    });
    child.once('error', (err) => {
      log.error('browser.host', 'everyday chrome spawn failed', { exe: target.exe }, err);
    });

    try {
      // 就绪前若子进程先退出（最常见 = profile 单实例锁），给出可操作提示。
      const deadline = Date.now() + READY_TIMEOUT_MS;
      for (;;) {
        if (await isCdpReady(port)) {
          // stop() 在就绪等待期间发生：日常宿主不 kill 用户浏览器，但绝不能
          // 写 debugPort —— 那会把一条「宿主已停」的连接重新挂回来。
          if (gen !== this.lifecycle) {
            if (this.child === child) this.child = undefined;
            log.info('browser.host', 'everyday start abandoned after spawn', { port, pid: child.pid });
            throw new Error(stoppedDuringStart());
          }
          this.debugPort = port;
          log.info('browser.host', 'everyday devtools ready', { port });
          return port;
        }
        if (gen !== this.lifecycle) {
          if (this.child === child) this.child = undefined;
          log.info('browser.host', 'everyday start abandoned while waiting', { port, pid: child.pid });
          throw new Error(stoppedDuringStart());
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          if (this.child === child) this.child = undefined;
          throw new Error(launchHint(target, stderrTail));
        }
        if (Date.now() > deadline) {
          killEngineTree(child);
          if (this.child === child) this.child = undefined;
          throw new Error(
            L(
              `日常浏览器调试端口 ${port} ${READY_TIMEOUT_MS}ms 内未就绪`,
              `Everyday browser debugging port ${port} was not ready within ${READY_TIMEOUT_MS}ms`,
            ),
          );
        }
        await sleep(250);
      }
    } catch (err) {
      if (this.child === child) this.child = undefined;
      throw err;
    }
  }

  /** 只断开：不 kill 用户日常浏览器（即使由本类拉起）。下次 ensure 会经
   *  DevToolsActivePort 重新附加到仍开着的浏览器。 */
  stop(): void {
    this.lifecycle++;
    // 作废在途启动：stop 后立即 ensure 必须建立新代，而不是复用即将抛错的旧 promise。
    this.starting = undefined;
    this.attachedCandidate = undefined;
    for (const socket of this.activeSockets) {
      try {
        socket.terminate ? socket.terminate() : socket.close();
      } catch {
        try {
          socket.close();
        } catch {
          /* ignore */
        }
      }
    }
    this.activeSockets.clear();
    const launched = this.child !== undefined;
    this.child = undefined;
    this.debugPort = 0;
    if (launched) log.info('browser.host', 'everyday chrome detached (left running for user)');
  }
}

/** 读 profile 根目录 DevToolsActivePort（Chrome 144+ 远程调试开关产物）。 */
function readDevToolsEntry(profileDir: string): { port: number; wsPath?: string } | undefined {
  const file = join(profileDir, 'DevToolsActivePort');
  if (!existsSync(file)) return undefined;
  try {
    return parseDevToolsActivePort(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** 启动失败（通常是单实例锁）的可操作提示。 */
function launchHint(target: BrowserSpec, stderrTail: string): string {
  const base = L(
    `无法启动日常浏览器（${target.label}）：${target.profileDir} 可能已被正在运行的浏览器占用。` +
      '请二选一：① 关闭该浏览器的所有窗口（含托盘/后台进程）后重试；' +
      '② 浏览器保持运行，在 chrome://inspect/#remote-debugging 打开「允许远程调试」（Chrome 144+）后重试。',
    `Unable to launch everyday browser (${target.label}): ${target.profileDir} may already be in use by a running browser. ` +
      'Choose one: (1) close all windows/background processes of that browser and retry; or ' +
      '(2) keep it running, enable "Allow remote debugging" at chrome://inspect/#remote-debugging (Chrome 144+), and retry.',
  );
  const tail = stderrTail.trim().slice(-300);
  return tail ? L(`${base} 浏览器 stderr 尾部：${tail}`, `${base} Browser stderr tail: ${tail}`) : base;
}

/** sleep 已下沉 util/async（browser ×3 / computer / remote 共用唯一实现）。 */
