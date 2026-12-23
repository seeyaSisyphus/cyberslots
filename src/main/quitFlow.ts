import { harnessEnabled } from './devHarness/isolationPolicy';

export interface BeforeQuitEvent {
  preventDefault(): void;
}

export interface MainWindowCloseFacts {
  quitting: boolean;
  osSessionEnding: boolean;
  platform: NodeJS.Platform;
  closeBehavior: 'tray' | 'quit';
}

export type MainWindowCloseAction = 'allow' | 'hide-to-tray' | 'hide-window' | 'request-quit';

/** 直接退出先经过确认，不能先销毁窗口文档再靠重建恢复现场；macOS 点红灯关窗仅隐藏窗口保留 Dock 实例。 */
export function mainWindowCloseAction(facts: MainWindowCloseFacts): MainWindowCloseAction {
  if (facts.quitting || facts.osSessionEnding) return 'allow';
  if (facts.platform === 'win32' && facts.closeBehavior === 'tray') return 'hide-to-tray';
  if (facts.platform === 'darwin') return 'hide-window';
  return 'request-quit';
}

export interface QuitFlowHooks {
  hasSessions(): boolean;
  confirm(): Promise<boolean> | undefined;
  disposeConfirmation(): void;
  setQuitting(): void;
  /** 执行同步停止，并返回按环境选择的异步清理入口。 */
  cleanup(): {
    detached: () => Promise<unknown>;
    awaited: () => Promise<unknown>;
  };
  isDev(): boolean;
  osSessionEnding(): boolean;
  requestQuit(): void;
  restoreWindow(): void;
  warn(message: string): void;
  error(message: string, error: unknown): void;
  /** 生产环境异步清理的总墙钟上限，超时必须允许最终退出。 */
  cleanupTimeoutMs?: number;
}

/** Electron before-quit 的可测试编排：确认 → 清理 → 最终退出，取消不产生清理副作用。 */
export class QuitFlow {
  private approved = false;
  private cleaning = false;
  private cleanedUp = false;

  constructor(private readonly hooks: QuitFlowHooks) {}

  private finishCleanup(): void {
    if (this.cleanedUp) return;
    this.cleaning = false;
    this.cleanedUp = true;
    this.hooks.requestQuit();
  }

  /** 应用重启免二次确认，但仍走同一套引擎与服务清理。 */
  restart(): void {
    if (this.cleanedUp || this.cleaning) return;
    this.approved = true;
    this.hooks.requestQuit();
  }

  beforeQuit(event: BeforeQuitEvent): void {
    if (this.cleanedUp) return;
    if (this.cleaning) {
      // 异步清理仍在途时，再次 Cmd+Q / 托盘退出必须继续拦截，防止绕过未完成的清理直接退出。
      event.preventDefault();
      return;
    }
    if (!this.hooks.hasSessions()) {
      this.hooks.setQuitting();
      return;
    }

    if (!this.approved && !this.hooks.osSessionEnding()) {
      const confirmation = this.hooks.confirm();
      if (confirmation === undefined) {
        this.hooks.warn('quit confirmation unavailable; proceeding without task inspection');
      } else {
        event.preventDefault();
        void confirmation
          .then((approved) => {
            if (!approved) {
              if (!this.cleanedUp && !this.cleaning) this.hooks.restoreWindow();
              return;
            }
            if (this.cleanedUp || this.cleaning || this.approved) return;
            this.approved = true;
            this.hooks.requestQuit();
          })
          .catch((error: unknown) => {
            this.hooks.error('quit confirmation failed', error);
            if (!this.cleanedUp && !this.cleaning) this.hooks.restoreWindow();
          });
        return;
      }
    }

    this.hooks.disposeConfirmation();
    this.hooks.setQuitting();
    const cleanup = this.hooks.cleanup();
    if (this.hooks.isDev() && !harnessEnabled()) {
      this.cleanedUp = true;
      void cleanup.detached();
      return;
    }
    this.cleaning = true;
    event.preventDefault();
    const timeoutMs = this.hooks.cleanupTimeoutMs ?? 15_000;
    const timer = setTimeout(() => {
      if (harnessEnabled()) process.exitCode = 1;
      this.hooks.warn(`quit cleanup exceeded ${timeoutMs}ms; exiting with best-effort process cleanup`);
      this.finishCleanup();
    }, timeoutMs);
    timer.unref?.();
    let awaited: Promise<unknown>;
    try {
      awaited = cleanup.awaited();
    } catch (error) {
      awaited = Promise.reject(error);
    }
    void awaited
      .catch((error: unknown) => {
        if (harnessEnabled()) process.exitCode = 1;
        this.hooks.error('quit cleanup failed', error);
      })
      .finally(() => {
        clearTimeout(timer);
        this.finishCleanup();
      });
  }
}

export type PosixTerminationSignal = 'SIGTERM' | 'SIGINT';

export const POSIX_TERMINATION_SIGNALS: readonly PosixTerminationSignal[] = ['SIGTERM', 'SIGINT'];

export interface PosixSignalTarget {
  on(signal: PosixTerminationSignal, listener: () => void): unknown;
  removeListener(signal: PosixTerminationSignal, listener: () => void): unknown;
}

export interface PosixTerminationSignalsOptions {
  platform?: NodeJS.Platform;
  target?: PosixSignalTarget;
  onSignal: (signal: PosixTerminationSignal) => void;
  onDuplicate?: (signal: PosixTerminationSignal) => void;
}

export interface PosixTerminationSignalsHandle {
  /**
   * 在 Electron `app.whenReady()` 之后重绑信号处理器：
   * Chromium 的 `BrowserMainPartsPosix::PostMainMessageLoopStart()` 会以 C++ `sigaction`
   * 覆盖 `whenReady` 之前通过 Node/libuv 注册的 SIGTERM/SIGINT，导致外部终止信号直接触发
   * `app.quit()` 而绕过 JS 回调（`osSessionEnding` 仍为 false，卡在退出确认弹窗直至
   * systemd 90s SIGKILL）。先 `removeListener` 触发 `uv_signal_stop` 再 `on` 触发
   * `uv_signal_start`，即可在 Chromium 初始化后夺回信号控制权。
   */
  rebindAfterReady(): void;
  dispose(): void;
}

/**
 * 安装 POSIX 外部终止信号处理器（SIGTERM / SIGINT）。
 *
 * 使用持久 `on` + 幂等守卫而非 `once`：异步退出清理（`markInterruptedOnQuit` / `disposeAll`）
 * 在途期间若再次收到 SIGTERM/SIGINT，`once` 已解绑会退回 SIG_DFL 直接打断清理；持久监听可
 * 吸收重复信号并让受限时限保护的清理顺利收口。
 */
export function installPosixTerminationSignals(
  options: PosixTerminationSignalsOptions,
): PosixTerminationSignalsHandle {
  if ((options.platform ?? process.platform) === 'win32') {
    return {
      rebindAfterReady() { /* Windows 不使用 POSIX 信号 */ },
      dispose() { /* no-op */ },
    };
  }
  const target: PosixSignalTarget = options.target ?? process;
  let triggered = false;
  let disposed = false;
  const listeners = new Map<PosixTerminationSignal, () => void>();
  for (const signal of POSIX_TERMINATION_SIGNALS) {
    const listener = (): void => {
      if (disposed) return;
      if (triggered) {
        options.onDuplicate?.(signal);
        return;
      }
      triggered = true;
      options.onSignal(signal);
    };
    listeners.set(signal, listener);
    target.on(signal, listener);
  }
  return {
    rebindAfterReady(): void {
      if (disposed) return;
      for (const [signal, listener] of listeners) {
        target.removeListener(signal, listener);
        target.on(signal, listener);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const [signal, listener] of listeners) {
        target.removeListener(signal, listener);
      }
    },
  };
}
