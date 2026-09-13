import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/**
 * 提取自 SessionUsageChip 的核心交互状态机（纯逻辑抽象），
 * 严密验证 Hover、Click (Pinned)、外部点击、Esc 与 Auto-pop 的互锁行为。
 */
class SessionUsageChipStateMachine {
  open = false;
  pinned = false;
  hovering = false;
  openTimer: NodeJS.Timeout | number | undefined = undefined;
  closeTimer: NodeJS.Timeout | number | undefined = undefined;

  onEnter(): void {
    this.hovering = true;
    clearTimeout(this.closeTimer);
    clearTimeout(this.openTimer);
    if (!this.open) {
      this.openTimer = setTimeout(() => {
        this.open = true;
      }, 180);
    }
  }

  onLeave(): void {
    this.hovering = false;
    clearTimeout(this.openTimer);
    if (!this.pinned) {
      this.scheduleClose(160);
    }
  }

  scheduleClose(ms: number): void {
    clearTimeout(this.closeTimer);
    this.closeTimer = setTimeout(() => {
      if (!this.hovering && !this.pinned) {
        this.open = false;
      }
    }, ms);
  }

  onToggle(): void {
    clearTimeout(this.openTimer);
    clearTimeout(this.closeTimer);
    if (!this.open) {
      // 当前是关闭态：点击展开并锁定常驻
      this.pinned = true;
      this.open = true;
    } else if (!this.pinned) {
      // 当前虽展开但未锁定（hover 临时弹出或回合结束自动弹出），点击升级为锁定常驻，不关
      this.pinned = true;
    } else {
      // 当前已经被点击锁定常驻：再次点击收起
      this.pinned = false;
      this.hovering = false;
      this.open = false;
    }
  }

  onPointerDownOutside(): void {
    this.pinned = false;
    this.hovering = false;
    clearTimeout(this.openTimer);
    clearTimeout(this.closeTimer);
    this.open = false;
  }

  onEsc(): void {
    this.pinned = false;
    this.hovering = false;
    clearTimeout(this.openTimer);
    clearTimeout(this.closeTimer);
    this.open = false;
  }

  onTurnCompleted(): void {
    this.pinned = false;
    this.open = true;
    this.scheduleClose(20_000);
  }
}

describe('SessionUsageChip 交互状态机', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('场景 1（用户反馈 bug 修复）：先点击空白处关掉浮层，再移动鼠标点击统计，绝不闪现消失', () => {
    const sm = new SessionUsageChipStateMachine();
    // 假设原本已打开，点击空白处关闭
    sm.open = true;
    sm.onPointerDownOutside();
    expect(sm.open).toBe(false);
    expect(sm.pinned).toBe(false);

    // 鼠标从空白处移动到统计 chip 上
    sm.onEnter();
    expect(sm.open).toBe(false);

    // 200ms 后用户的点击动作到达（超过 180ms hover 定时器）
    // 在 180ms 时 hover 先触发了弹出
    vi.advanceTimersByTime(180);
    expect(sm.open).toBe(true);
    expect(sm.pinned).toBe(false); // 此时只是 hover 预览，未 pinned

    // 用户在 200ms 时触发 click (onToggle)
    vi.advanceTimersByTime(20);
    sm.onToggle();

    // 核心断言：必须保持打开，且升级为 pinned！绝不能被 toggle 关掉！
    expect(sm.open).toBe(true);
    expect(sm.pinned).toBe(true);

    // 随后用户鼠标从 chip 移开去看卡片内容
    sm.onLeave();
    // 快进 500ms（超过 160ms 默认 hover 关闭延时）
    vi.advanceTimersByTime(500);
    // 因为已经 pinned，绝不会自动消失！
    expect(sm.open).toBe(true);

    // 用户看完后再次点击 chip
    sm.onToggle();
    expect(sm.open).toBe(false);
    expect(sm.pinned).toBe(false);
  });

  it('场景 2：用户迅速点击统计 chip（在 180ms hover 触发前点击）', () => {
    const sm = new SessionUsageChipStateMachine();
    sm.onEnter();
    // 在 80ms 时就点击了
    vi.advanceTimersByTime(80);
    expect(sm.open).toBe(false);

    sm.onToggle();
    expect(sm.open).toBe(true);
    expect(sm.pinned).toBe(true);

    // 快进 200ms，原 180ms 定时器已被清除，不会有冲突
    vi.advanceTimersByTime(200);
    expect(sm.open).toBe(true);

    // 鼠标移出也不自动关
    sm.onLeave();
    vi.advanceTimersByTime(500);
    expect(sm.open).toBe(true);

    // 点击外部关闭
    sm.onPointerDownOutside();
    expect(sm.open).toBe(false);
    expect(sm.pinned).toBe(false);
  });

  it('场景 3：纯 Hover 预览行为不受影响（移入弹出，移出自动关闭）', () => {
    const sm = new SessionUsageChipStateMachine();
    sm.onEnter();
    expect(sm.open).toBe(false);

    vi.advanceTimersByTime(180);
    expect(sm.open).toBe(true);
    expect(sm.pinned).toBe(false);

    // 移出
    sm.onLeave();
    expect(sm.open).toBe(true); // 160ms 延时中

    vi.advanceTimersByTime(160);
    expect(sm.open).toBe(false); // 正常关闭
  });

  it('场景 4：回合完成自动弹出 20 秒，可被外部点击或 Esc 立即关闭，也可被点击升级为常驻', () => {
    const sm = new SessionUsageChipStateMachine();
    sm.onTurnCompleted();
    expect(sm.open).toBe(true);
    expect(sm.pinned).toBe(false);

    // 用户在弹出后点击 chip -> 升级为常驻
    sm.onToggle();
    expect(sm.open).toBe(true);
    expect(sm.pinned).toBe(true);

    // 25 秒过去，不会自动收起
    vi.advanceTimersByTime(25_000);
    expect(sm.open).toBe(true);

    // 按 Esc 退出
    sm.onEsc();
    expect(sm.open).toBe(false);
    expect(sm.pinned).toBe(false);
  });
});
