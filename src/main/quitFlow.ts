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
    if (this.hooks.isDev()) {
      this.cleanedUp = true;
      void cleanup.detached();
      return;
    }
    this.cleaning = true;
    event.preventDefault();
    const timeoutMs = this.hooks.cleanupTimeoutMs ?? 15_000;
    const timer = setTimeout(() => {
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
      .catch((error: unknown) => this.hooks.error('quit cleanup failed', error))
      .finally(() => {
        clearTimeout(timer);
        this.finishCleanup();
      });
  }
}
