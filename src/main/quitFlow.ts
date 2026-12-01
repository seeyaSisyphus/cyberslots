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
}

/** Electron before-quit 的可测试编排：确认 → 清理 → 最终退出，取消不产生清理副作用。 */
export class QuitFlow {
  private approved = false;
  private cleanedUp = false;

  constructor(private readonly hooks: QuitFlowHooks) {}

  /** 应用重启免二次确认，但仍走同一套引擎与服务清理。 */
  restart(): void {
    if (this.cleanedUp) return;
    this.approved = true;
    this.hooks.requestQuit();
  }

  beforeQuit(event: BeforeQuitEvent): void {
    if (this.cleanedUp) return;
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
              if (!this.cleanedUp) this.hooks.restoreWindow();
              return;
            }
            if (this.cleanedUp || this.approved) return;
            this.approved = true;
            this.hooks.requestQuit();
          })
          .catch((error: unknown) => {
            this.hooks.error('quit confirmation failed', error);
            if (!this.cleanedUp) this.hooks.restoreWindow();
          });
        return;
      }
    }

    this.hooks.disposeConfirmation();
    this.hooks.setQuitting();
    const cleanup = this.hooks.cleanup();
    this.cleanedUp = true;
    if (this.hooks.isDev()) {
      void cleanup.detached();
      return;
    }
    event.preventDefault();
    void cleanup.awaited().finally(() => this.hooks.requestQuit());
  }
}
