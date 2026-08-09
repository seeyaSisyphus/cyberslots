/**
 * FocusGuard —— 桌面控制期间主窗防干扰（鼠标穿透守卫）。
 *
 * 背景：agent 经 computer use 工具操作桌面时，本程序主窗是干扰源 —— agent 的
 * click 落在主窗上会触发截图放大浮层、点中输入框会把 type 文本打进 composer。
 * 本守卫在 write 占用期间让主窗鼠标穿透（setIgnoreMouseEvents + forward），
 * agent 的点击/输入直接穿过主窗落到下方窗口；渲染层经守卫状态横幅知悉。
 *
 * 状态机：
 * - engage(expiresAt)：占用获取/续租时触发。穿透开 + 注册逃生键 +
 *   到期定时器（占用空闲到期自动 release）；已 engage 的重复调用按 refresh
 *   处理（重置到期定时器，其余不动）。
 * - 逃生键 Ctrl+Alt+C：穿透中按下 → 手动 suspend 60s（恢复交互，用户可自救）；
 *   suspend 中再按 → 立即回到穿透。注册失败（键位冲突）只 warn 降级，穿透仍生效
 *   （逃生退化为等 TTL 到期/审批暂停）。
 * - setApprovalPaused(true/false)：审批挂起时暂停穿透并 show+focus 主窗（用户
 *   必须能点到审批卡）；审批落定且占用仍有效 → 回到穿透。首个写动作的审批
 *   发生在占用获取前，此时仅记标志、无穿透可暂停。
 * - release()：占用释放/到期/设置关闭/app 退出 —— 恢复交互、清全部定时器、
 *   反注册逃生键、推状态。幂等。
 * - setEnabled(false)：一切为 no-op，且 ensure release。
 *
 * 状态推送：getState() 快照经构造注入的 onState 回调在每次跃迁时外发
 * （active = 穿透中；suspendedUntil = 手动 suspend 截止，期间 active=false）。
 * 审批暂停不进入快照字段 —— 暂停时 active 翻 false，横幅让位于审批卡。
 *
 * 可测性：窗口与 globalShortcut 均为构造/方法注入的结构化接口，本模块不
 * import electron —— 单测用 fake 窗口 + fake 快捷键 + fake timers 全量覆盖。
 * 平台无害：非 Windows 上同样可工作（computer use 本身 Windows-only）。
 */

import { log } from '../log/logger';

/** 逃生键：临时恢复交互 60s（suspend 中再按立即回到穿透）。 */
const ESCAPE_ACCELERATOR = 'Ctrl+Alt+C';
const SUSPEND_MS = 60_000;

/** 结构化窗口接口（生产 = BrowserWindow，测试 = fake）。 */
export interface FocusGuardWindow {
  setIgnoreMouseEvents(ignore: boolean, options?: { forward: boolean }): void;
  isDestroyed(): boolean;
  show(): void;
  focus(): void;
}

/** globalShortcut 注入接口（register 返回 false = 键位冲突注册失败）。 */
export interface FocusGuardShortcut {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

/** 守卫快照（并入 ComputerPanelState.focusGuard 推渲染层）。 */
export interface FocusGuardState {
  /** 穿透进行中（审批暂停/手动 suspend 期间为 false）。 */
  active: boolean;
  /** 手动 suspend 截止时间戳（ms）；无 = 未 suspend。 */
  suspendedUntil?: number;
}

export interface FocusGuardDeps {
  /** 状态变化回调（index.ts 接线复用 computerEvent 通道推渲染层）。 */
  onState?: (state: FocusGuardState) => void;
  /** globalShortcut 注入（逃生键；缺省则不注册逃生，其余行为不变）。 */
  globalShortcut?: FocusGuardShortcut;
  /** 手动 suspend 时长（默认 60s；测试可缩短）。 */
  suspendMs?: number;
}

export class FocusGuard {
  private win: FocusGuardWindow | undefined;
  private enabled = true;
  private readonly onState: FocusGuardDeps['onState'];
  private readonly shortcut: FocusGuardShortcut | undefined;
  private readonly suspendMs: number;

  /** 已 engage（穿透周期内，含审批暂停/手动 suspend 时段）。 */
  private engaged = false;
  private approvalPaused = false;
  private suspendedUntil: number | undefined;
  private sessionId: string | undefined;
  /** 窗口当前实际应用的穿透态（applyWin 幂等判定的基准）。 */
  private applied = false;

  private expireTimer: ReturnType<typeof setTimeout> | undefined;
  private suspendTimer: ReturnType<typeof setTimeout> | undefined;
  private escapeRegistered = false;

  constructor(deps: FocusGuardDeps = {}) {
    this.onState = deps.onState;
    this.shortcut = deps.globalShortcut;
    this.suspendMs = deps.suspendMs ?? SUSPEND_MS;
  }

  /** 绑定/换绑主窗（createWindow 与主窗重建路径调用）：穿透态平移到新窗。 */
  attach(win: FocusGuardWindow): void {
    if (this.win === win) return;
    // 旧窗若还活着先恢复其交互（穿透随占用平移到新窗，不留旧窗在穿透态）。
    if (this.win && !this.win.isDestroyed() && this.applied) {
      try {
        this.win.setIgnoreMouseEvents(false);
      } catch {
        /* 窗口竞态销毁：忽略 */
      }
    }
    this.win = win;
    this.applied = false;
    this.applyWin();
  }

  /** 设置开关（settings.computerUseFocusGuard）：关闭即整体 no-op + ensure release。 */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.release('设置关闭');
  }

  /** 占用获取/续租入口（ComputerService.onOwnerActive）：内部区分首次 engage 与 refresh。 */
  engage(expiresAt: number, sessionId?: string): void {
    if (!this.enabled) return;
    if (this.engaged) {
      this.refresh(expiresAt);
      return;
    }
    this.engaged = true;
    this.sessionId = sessionId;
    this.startExpireTimer(expiresAt);
    this.registerEscape();
    this.applyWin();
    log.info('computer.guard', '主窗鼠标穿透开启', {
      sessionId: this.sessionId,
      remainSecs: Math.max(0, Math.round((expiresAt - Date.now()) / 1000)),
    });
    this.push();
  }

  /** 占用续租：重置到期定时器（其余状态不动，不推状态 —— 快照无变化）。 */
  refresh(expiresAt: number): void {
    if (!this.engaged) {
      this.engage(expiresAt);
      return;
    }
    this.startExpireTimer(expiresAt);
  }

  /** 解除穿透（幂等）：恢复交互 + 清全部定时器 + 反注册逃生键 + 推状态。 */
  release(reason = '手动释放'): void {
    if (!this.engaged) return;
    this.engaged = false;
    this.approvalPaused = false;
    this.suspendedUntil = undefined;
    if (this.expireTimer) {
      clearTimeout(this.expireTimer);
      this.expireTimer = undefined;
    }
    if (this.suspendTimer) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = undefined;
    }
    if (this.escapeRegistered && this.shortcut) {
      try {
        this.shortcut.unregister(ESCAPE_ACCELERATOR);
      } catch {
        /* 反注册失败无害：app 退出时 electron 统一清理 */
      }
      this.escapeRegistered = false;
    }
    this.applyWin();
    log.info('computer.guard', '主窗鼠标穿透解除', { sessionId: this.sessionId, reason });
    this.sessionId = undefined;
    this.push();
  }

  /** 审批挂起/落定：挂起时暂停穿透 + show/focus 主窗（用户必须能点审批卡）。 */
  setApprovalPaused(paused: boolean): void {
    if (!this.enabled) return;
    if (paused === this.approvalPaused) return;
    this.approvalPaused = paused;
    // 首个写动作的审批发生在占用获取前 —— 仅记标志，无穿透可暂停。
    if (!this.engaged) return;
    if (paused) {
      try {
        if (this.win && !this.win.isDestroyed()) {
          this.win.show();
          this.win.focus();
        }
      } catch {
        /* 窗口竞态销毁：忽略 */
      }
      log.info('computer.guard', '审批等待：暂停鼠标穿透', { sessionId: this.sessionId });
    } else {
      log.info('computer.guard', '审批落定：回到鼠标穿透', { sessionId: this.sessionId });
    }
    this.applyWin();
    this.push();
  }

  getState(): FocusGuardState {
    const active = this.engaged && !this.approvalPaused && this.suspendedUntil === undefined;
    return { active, ...(this.suspendedUntil !== undefined ? { suspendedUntil: this.suspendedUntil } : {}) };
  }

  // ------------------------------------------------------------ 内部

  /** 逃生键回调：穿透中 → suspend 60s；suspend 中 → 立即回到穿透。 */
  private onEscape(): void {
    if (!this.engaged || this.approvalPaused) return;
    if (this.suspendedUntil !== undefined) this.unsuspend('逃生键再按：立即回到穿透');
    else this.suspend();
  }

  /** 手动 suspend：临时恢复交互（逃生键自救通道），到期自动回到穿透。 */
  private suspend(): void {
    this.suspendedUntil = Date.now() + this.suspendMs;
    this.suspendTimer = setTimeout(() => this.unsuspend('suspend 到期自动回穿透'), this.suspendMs);
    this.applyWin();
    log.info('computer.guard', '手动 suspend：临时恢复交互', {
      sessionId: this.sessionId,
      secs: Math.round(this.suspendMs / 1000),
    });
    this.push();
  }

  private unsuspend(reason: string): void {
    if (this.suspendTimer) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = undefined;
    }
    this.suspendedUntil = undefined;
    this.applyWin();
    log.info('computer.guard', '恢复鼠标穿透', { sessionId: this.sessionId, reason });
    this.push();
  }

  private startExpireTimer(expiresAt: number): void {
    if (this.expireTimer) clearTimeout(this.expireTimer);
    this.expireTimer = setTimeout(() => this.release('占用空闲到期'), Math.max(0, expiresAt - Date.now()));
  }

  /** 注册逃生键；键位冲突等失败只 warn 降级（穿透仍生效，逃生退化为等 TTL/审批）。 */
  private registerEscape(): void {
    if (!this.shortcut) return;
    try {
      this.escapeRegistered = this.shortcut.register(ESCAPE_ACCELERATOR, () => this.onEscape());
    } catch (err) {
      this.escapeRegistered = false;
      log.warn('computer.guard', '逃生键注册异常', { accelerator: ESCAPE_ACCELERATOR }, err);
    }
    if (!this.escapeRegistered) {
      log.warn('computer.guard', '逃生键注册失败（键位冲突？），穿透期间仅能等 TTL/审批恢复交互', {
        accelerator: ESCAPE_ACCELERATOR,
      });
    }
  }

  /** 把期望穿透态应用到窗口（幂等：期望态与已应用态一致时不重复调用）。 */
  private applyWin(): void {
    const want = this.engaged && !this.approvalPaused && this.suspendedUntil === undefined;
    if (want === this.applied) return;
    this.applied = want;
    if (!this.win || this.win.isDestroyed()) return;
    try {
      if (want) this.win.setIgnoreMouseEvents(true, { forward: true });
      else this.win.setIgnoreMouseEvents(false);
    } catch {
      /* 窗口竞态销毁：忽略（applied 已记，重建 attach 时会按新窗重放） */
    }
  }

  private push(): void {
    this.onState?.(this.getState());
  }
}
