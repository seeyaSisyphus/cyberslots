import type { PermissionMode } from '@shared/types';

export type ApprovalBucket = 'ask' | 'write' | 'yolo';

export function approvalBucket(mode: PermissionMode): ApprovalBucket {
  switch (mode) {
    case 'auto':
      return 'write';
    case 'yolo':
      return 'yolo';
    default:
      return 'ask';
  }
}

interface ApprovalModeHooks {
  hasActiveTurn(): boolean;
  hasSession(): boolean;
  isDisposed(): boolean;
  emitModes(): void;
  pendingApprovalIds(): string[];
  approve(requestId: string): void;
  respawn(): Promise<PermissionMode>;
  reportError(detail: string): void;
  reportStatus(): void;
  logError(message: string, mode: PermissionMode, err: unknown): void;
}

export class OmpApprovalMode {
  private currentMode: PermissionMode;
  private spawnedMode: PermissionMode;
  private recoveryRequired = false;
  private respawnNeeded = false;
  private respawnPromise: Promise<void> | undefined;
  private promptPreparing = 0;

  constructor(
    initialMode: PermissionMode | undefined,
    private readonly hooks: ApprovalModeHooks,
  ) {
    this.currentMode = initialMode ?? 'default';
    this.spawnedMode = this.currentMode;
  }

  get mode(): PermissionMode {
    return this.currentMode;
  }

  get spawned(): PermissionMode {
    return this.spawnedMode;
  }

  noteSpawned(mode: PermissionMode | undefined): void {
    this.spawnedMode = mode ?? 'default';
    this.recoveryRequired = false;
  }

  autoApproves(unattended: boolean | undefined): boolean {
    return unattended || this.currentMode === 'yolo';
  }

  trackPrompt(promise: Promise<void>): Promise<void> {
    const end = this.beginPrompt();
    return promise.finally(end);
  }

  private beginPrompt(): () => void {
    this.promptPreparing += 1;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.promptPreparing -= 1;
      if (this.promptPreparing === 0 && this.respawnNeeded) this.turnSettled();
    };
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.currentMode = mode;
    if (mode === 'yolo') {
      for (const id of this.hooks.pendingApprovalIds()) this.hooks.approve(id);
    }
    this.respawnNeeded =
      this.hooks.hasSession() && (this.recoveryRequired || approvalBucket(mode) !== approvalBucket(this.spawnedMode));
    if (this.busy()) {
      this.hooks.emitModes();
      return;
    }
    if (this.respawnNeeded || this.respawnPromise) {
      await this.schedule();
      return;
    }
    this.hooks.emitModes();
  }

  beforePrompt(): Promise<void> | undefined {
    if (this.busy()) return this.respawnPromise;
    if (this.respawnNeeded || this.respawnPromise) return this.schedule();
    return undefined;
  }

  turnSettled(): void {
    if (!this.respawnNeeded && !this.respawnPromise) return;
    void this.schedule().catch(() => undefined);
  }

  private busy(): boolean {
    return this.promptPreparing > 0 || this.hooks.hasActiveTurn();
  }

  private schedule(): Promise<void> {
    if (this.busy()) {
      this.respawnNeeded = true;
      return this.respawnPromise ?? Promise.resolve();
    }
    if (this.respawnPromise) return this.respawnPromise;
    const run = this.drain();
    this.respawnPromise = run;
    const clear = (): void => {
      if (this.respawnPromise === run) this.respawnPromise = undefined;
    };
    void run.then(clear, clear);
    return run;
  }

  private async drain(): Promise<void> {
    while (this.respawnNeeded && !this.busy() && !this.hooks.isDisposed()) {
      this.respawnNeeded = false;
      try {
        this.noteSpawned(await this.hooks.respawn());
      } catch (err) {
        this.recoveryRequired = true;
        this.respawnNeeded = true;
        if (!this.hooks.isDisposed()) {
          const detail = err instanceof Error ? err.message : String(err);
          this.hooks.logError('approval-mode respawn failed', this.currentMode, err);
          this.hooks.reportError(detail);
          this.hooks.reportStatus();
        }
        throw err;
      }
      this.respawnNeeded = approvalBucket(this.currentMode) !== approvalBucket(this.spawnedMode);
    }
  }
}
