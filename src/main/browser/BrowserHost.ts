/**
 * BrowserHost —— 受管宿主：托管带 CDP 调试端口的独立 Chrome 子进程。
 * 生命周期照抄 OpencodeServerHost：懒启动单例（starting 去重）→ 自由端口
 * → spawn → 就绪探测（轮询 /json/version）→ stop() 树杀。
 *
 * 硬性要求（方案 Phase 1 验收项）：
 * - 强制独立 user-data-dir（userData/browser-profile），与用户日常 Chrome
 *   profile 完全隔离（也规避「已开 Chrome 占用调试端口」冲突）；
 * - 崩溃残留由 orphanSweep 兜底：user-data-dir 路径含 cyberslots 标识，
 *   已在 orphanSweep.ts 的匹配模式里登记（父进程死亡才被清杀，不伤及
 *   用户自己开的 Chrome）。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

import { app } from 'electron';

import type { BrowserUseMode } from '@shared/types';
import { L } from '../i18n';
import { killEngineTree } from '../engine/killTree';
import { log } from '../log/logger';
import {
  getManagedChildrenRegistryPath,
  initManagedChildrenRegistry,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../platform/processOwnership';
import { isolateLinuxChildProcess } from '../platform/linuxChildIsolation';
import { findFreePort, waitForDevtools } from './browserHostUtils';
import { resolveChromePath } from './chromePaths';
import type { BrowserHostLike } from './hostTypes';

const READY_TIMEOUT_MS = 30_000;
/** 启动期间收到 stop 的拒绝文案（ensure 调用方据此识别「已作废」而非真失败）。 */
const stoppedDuringStart = (): string =>
  L(
    '受管浏览器宿主已停止（启动期间收到 stop）',
    'Managed browser host stopped (stop called during startup)',
  );
/** 受管页固定视口（兼作截图降分辨率手段，见 policy.BUDGET）。 */
const WINDOW_SIZE = '--window-size=1280,800';

export class BrowserHost implements BrowserHostLike {
  readonly mode: BrowserUseMode = 'managed';
  private child: ChildProcess | undefined;
  private starting: Promise<number> | undefined;
  private debugPort = 0;
  /** 宿主代次：`stop()` 自增。start 在每个 await（取端口 / 就绪探测）之后复读它 ——
   *  不符则绝不 spawn、绝不写 debugPort，已 spawn 的子进程一律杀掉，避免「stop 期间
   *  在途启动」留下孤儿 Chrome（agent 侧也会连到已停的端口）。 */
  private lifecycle = 0;
  /** 进程退出钩子（BrowserService 注入：同步 off + 会话桶清场，下次调用自动重拉）。 */
  private exitHook: (() => void) | undefined;

  setExitHook(fn: () => void): void {
    this.exitHook = fn;
  }

  /** 调试端口（0 = 未运行）。 */
  get port(): number {
    return this.debugPort;
  }

  get running(): boolean {
    return !!this.child && this.debugPort > 0;
  }

  /** 懒启动 + 并发去重（ensure 语义同 OpencodeServerHost.ensure）。 */
  ensure(): Promise<number> {
    if (this.child && this.debugPort) return Promise.resolve(this.debugPort);
    if (this.starting) return this.starting;
    const starting = this.start().finally(() => {
      // 身份比较：stop() 会作废 starting 并允许新一代立刻启动 —— 旧 finally
      // 不得把新代的 starting 清掉（否则并发 ensure 会重复 spawn Chrome）。
      if (this.starting === starting) this.starting = undefined;
    });
    this.starting = starting;
    return starting;
  }

  private async start(): Promise<number> {
    const gen = this.lifecycle;
    const exe = resolveChromePath();
    const port = await findFreePort();
    if (gen !== this.lifecycle) {
      // stop() 在取端口期间发生：返回后不得再 spawn（否则就是 stop 杀不到的孤儿）。
      log.info('browser.host', 'chrome start abandoned before spawn', { port });
      throw new Error(stoppedDuringStart());
    }
    const profileDir = join(app.getPath('userData'), 'browser-profile');
    const args = [
      `--remote-debugging-port=${port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      // 后台/最小化运行保障：受管 Chrome 经常被用户最小化或压在后台 ——
      // 关掉遮挡/后台节流，保证 CDP 动作、定时器在后台照常工作。
      // 注：最小化窗口的截图挂起无法靠启动参数解决（2026-08-13 探针实测
      // --disable-features=CalculateNativeWinOcclusion 对最小化无效），
      // 由 BrowserService.captureJpeg 的 fromSurface:false 离屏兜底覆盖。
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      WINDOW_SIZE,
      'about:blank',
    ];
    const child = spawn(exe, args, {
      windowsHide: false, // 受管浏览器必须可见 —— 用户要能看到引擎在操作什么
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.child = child;
    if (child.pid && process.platform === 'darwin') {
      if (!getManagedChildrenRegistryPath()) initManagedChildrenRegistry(app.getPath('userData'));
      registerDarwinManagedChild({ pid: child.pid, pathHint: 'browser-profile', kind: 'browser-chrome' });
    }
    if (child.pid) {
      void isolateLinuxChildProcess({ pid: child.pid, kind: 'browser', tag: 'browser' });
    }
    log.info('browser.host', 'chrome spawned', { exe, port, pid: child.pid, profileDir });

    let stderrTail = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      stderrTail = (stderrTail + d).slice(-2000);
    });
    child.once('exit', (code) => {
      if (child.pid) unregisterDarwinManagedChild(child.pid);
      log.warn('browser.host', 'chrome exited', { code, port: this.debugPort });
      // exitHook 必须在身份判断**内**：旧子进程迟到的 exit 事件不得清掉新一代宿主
      // 的连接/会话桶（syncHost 换宿主后旧进程才死是常态，红队 B2/A7）。
      if (this.child === child) {
        this.child = undefined;
        this.debugPort = 0;
        this.exitHook?.();
      }
    });
    child.once('error', (err) => {
      if (child.pid) unregisterDarwinManagedChild(child.pid);
      log.error('browser.host', 'chrome spawn failed', { exe }, err);
    });

    try {
      await waitForDevtools(port, READY_TIMEOUT_MS);
    } catch (err) {
      if (this.child === child) {
        this.child = undefined;
        this.debugPort = 0;
      }
      killEngineTree(child);
      log.error('browser.host', 'devtools port not ready', { port, stderrTail: stderrTail.slice(-500) }, err);
      throw err;
    }
    if (gen !== this.lifecycle) {
      // stop() 在就绪等待期间发生：子进程已 spawn 但宿主已换代 —— 必须杀掉，
      // 且绝不能写 debugPort（否则 running=true 却指向被停的端口）。
      if (this.child === child) this.child = undefined;
      killEngineTree(child);
      log.info('browser.host', 'chrome start abandoned after spawn', { port, pid: child.pid });
      throw new Error(stoppedDuringStart());
    }
    this.debugPort = port;
    log.info('browser.host', 'devtools ready', { port });
    return port;
  }

  /** 关停受管 Chrome（幂等）。 */
  stop(): void {
    this.lifecycle++;
    // 作废在途启动：stop 后立即 ensure 必须建立新代，而不是复用即将抛错的旧 promise。
    this.starting = undefined;
    const child = this.child;
    this.child = undefined;
    this.debugPort = 0;
    if (child) {
      log.info('browser.host', 'stopping chrome', { pid: child.pid });
      killEngineTree(child);
    }
  }
}
