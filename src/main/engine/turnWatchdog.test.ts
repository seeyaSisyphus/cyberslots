import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TurnWatchdog } from './turnWatchdog';

describe('TurnWatchdog 回合活性看门狗', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('持续活性不火灾：每次 feed 重排计时', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(29 * 60_000);
      wd.feed();
    }
    vi.advanceTimersByTime(29 * 60_000);
    expect(calls).toEqual([]);
    wd.disarm();
  });

  it('连续 N 分钟零事件火灾：先 onFire，宽限后 onKill', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls).toEqual(['fire']);
    vi.advanceTimersByTime(15_000);
    expect(calls).toEqual(['fire', 'kill']);
  });

  it('火灾后活性恢复（假僵死）：feed 取消待发强杀并重排，再静默可二次火灾', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls).toEqual(['fire']);
    vi.advanceTimersByTime(10_000);
    wd.feed();
    vi.advanceTimersByTime(15_000);
    expect(calls).toEqual(['fire']); // 强杀已取消
    // 重排后再静默 → 二次火灾，且宽限后强杀照旧
    vi.advanceTimersByTime(30 * 60_000 - 15_000);
    expect(calls).toEqual(['fire', 'fire']);
    vi.advanceTimersByTime(15_000);
    expect(calls).toEqual(['fire', 'fire', 'kill']);
  });

  it('disarm 撤防：火灾后 disarm 取消待发强杀', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    vi.advanceTimersByTime(30 * 60_000);
    wd.disarm();
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls).toEqual(['fire']);
  });

  it('分钟数 0 = 关闭：arm 后永不火灾', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 0, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.feed();
    vi.advanceTimersByTime(120 * 60_000);
    expect(calls).toEqual([]);
  });

  it('未 arm 时 feed 不武装（回合外事件不启动看门狗）', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.feed();
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls).toEqual([]);
  });

  it('分钟数热更新：重排时读最新值', () => {
    let min = 60;
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => min, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    min = 1; // 调小到 1 分钟，feed 重排后生效
    wd.feed();
    vi.advanceTimersByTime(61_000);
    expect(calls).toEqual(['fire']);
  });

  it('pause 停表不火灾：等用户期间静默远超 N 分钟零事件也不超时', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    vi.advanceTimersByTime(180 * 60_000); // 3 倍超时档仍静默
    expect(calls).toEqual([]);
  });

  it('resume 后重新从零计时：再静默 N 分钟才火灾', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    vi.advanceTimersByTime(90 * 60_000);
    wd.resume();
    vi.advanceTimersByTime(29 * 60_000);
    expect(calls).toEqual([]); // 恢复后不足 N 分钟不火灾
    vi.advanceTimersByTime(1 * 60_000);
    expect(calls).toEqual(['fire']);
  });

  it('pause 期间 feed 空转：等用户时迟到事件不重启倒计时，再久也不火灾', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    wd.feed(); // 等待用户期间的迟到协议事件（usage 回声/状态更新）——不得重启倒计时
    vi.advanceTimersByTime(180 * 60_000); // 远超 N 分钟仍静默
    expect(calls).toEqual([]);
  });

  it('pause 后 resume 解除挂起：feed 恢复重排续跑', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    wd.feed();
    vi.advanceTimersByTime(90 * 60_000);
    expect(calls).toEqual([]);
    wd.resume(); // 用户应答
    wd.feed(); // 应答后的协议事件正常重排
    vi.advanceTimersByTime(29 * 60_000);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1 * 60_000);
    expect(calls).toEqual(['fire']);
  });

  it('在途工具让位：静默到期不判死，按 yield 重排续等（契约 247）', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.holdTool('call-1');
    // 静默 30 分钟：有在途工具 → 不火灾，按 yield（5 分钟）重排。
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls).toEqual([]);
    // 再静默多轮仍在让位窗口内（heldFor < 6h）：持续不火灾。
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls).toEqual([]);
    // 工具结算出账 → 账空 → 下一轮静默到期即正常火灾（不再让位）。
    wd.releaseTool('call-1');
    vi.advanceTimersByTime(5 * 60_000);
    expect(calls).toEqual(['fire']);
    wd.disarm();
  });

  it('在途让位有绝对上界：自首次在途起 6 小时到顶照常火灾（契约 247）', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.holdTool('leaked-call'); // 永不 release（账泄漏/工具真僵死）
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls).toEqual([]);
    // 让位窗口内持续推进：到上界前 1 分钟仍不火灾。
    vi.advanceTimersByTime(5 * 60 * 60_000 + 29 * 60_000); // t = 5h59m
    expect(calls).toEqual([]);
    // 跨过上界（自首次在途起 6 小时）→ 火灾（绝不无限让位）。
    vi.advanceTimersByTime(1 * 60_000);
    expect(calls).toEqual(['fire']);
    vi.advanceTimersByTime(15_000);
    expect(calls).toEqual(['fire', 'kill']);
    wd.disarm();
  });

  it('在途账出账幂等且计数正确：重复 release 不影响、清空后归零', () => {
    const wd = new TurnWatchdog(() => 30, () => {}, () => {});
    wd.arm();
    wd.holdTool('a');
    wd.holdTool('b');
    expect(wd.inFlightCount()).toBe(2);
    wd.releaseTool('a');
    expect(wd.inFlightCount()).toBe(1);
    wd.releaseTool('a'); // 重复出账：幂等
    expect(wd.inFlightCount()).toBe(1);
    wd.releaseTool('b');
    expect(wd.inFlightCount()).toBe(0);
    wd.disarm();
  });

  it('★ pause 不消耗让位预算：挂起超过上界后恢复，仍按剩余预算让位（不立刻火灾）', () => {
    // 审核逮出的真缺陷：pause 期间 heldSinceMs 继续累计 → 挂起 >6h 后一恢复就判死，
    // 与「等用户期间绝不火灾」的 pause 语义相反。修复后挂起时长不计入上界。
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.holdTool('t');
    vi.advanceTimersByTime(60_000); // 已消耗 1 分钟让位预算
    wd.pause();
    vi.advanceTimersByTime(7 * 60 * 60_000); // 挂起 7 小时（远超 6h 上界）
    wd.resume();
    // 恢复后：上界起点被前移 7h → 已消耗仍只有 1 分钟 → 首个 30 分钟窗到点走让位，
    // 绝不立刻火灾（修复前此处会直接 fire）。
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls, 'pause 期间不得消耗让位预算（恢复后不应立刻判死）').toEqual([]);
    wd.disarm();
  });

  it('★ 重复 pause 幂等：第二次 pause 不得覆盖起点（两段挂起都不得消耗预算）', () => {
    // 审核逮出的缺陷 1：pause 无幂等守卫时，[第一次 pause, 第二次 pause) 这段挂起漏冻结。
    // 删掉 `if (this.paused) return;` → 下面的让位断言转红（已实测）。
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.holdTool('t');
    wd.pause();
    // 第一段挂起 4h；正确实现下这 4h 全冻结（不消耗预算），缺陷实现下会被计入。
    vi.advanceTimersByTime(4 * 60 * 60_000);
    wd.pause(); // 第二次 pause（并发卡/迟到审批帧）——不得覆盖起点
    vi.advanceTimersByTime(4 * 60 * 60_000);
    wd.resume();
    // 恢复后静默到让位网格的下一格（30 分钟窗 + 一格让位 = 35 分钟）：
    //   · 正确实现：heldFor ≈ 5 分钟 ≪ 6h → 继续让位，**不火**；
    //   · 缺陷实现：前段 4h 计入 heldFor ≈ 4h05m，仍 < 6h → 也不火（不可判别）。
    // 故再推 2h：正确实现 heldFor ≈ 2h05m < 6h → 仍不火；
    //          缺陷实现 heldFor ≈ 6h05m > 6h → 越过上界 **fire**。
    vi.advanceTimersByTime(35 * 60_000);
    expect(calls, '重复 pause 不得覆盖起点（前段挂起不得计入预算）').toEqual([]);
    vi.advanceTimersByTime(2 * 60 * 60_000);
    expect(calls, '缺陷实现（覆盖起点）会在此越过 6h 上界并判死；正确实现不应判死').toEqual([]);
    wd.disarm();
  });

  it('★ pause 期间新入账不得把上界延长：该段自恢复时刻起算', () => {
    // 审核逮出的缺陷 2：pause 中 holdTool 的起点落在挂起窗口内，无条件叠加挂起时长
    // 会让 heldFor 变负、上界被延长最多一个挂起时长。修法：落在挂起内则自恢复起算。
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.pause();
    vi.advanceTimersByTime(2 * 60 * 60_000);
    wd.holdTool('during-pause'); // 挂起中入账
    vi.advanceTimersByTime(5 * 60 * 60_000); // 再挂起 5h（合计 7h）
    wd.resume();
    // 该段自恢复起算 → 让位预算完整 6h：推 6h 前不应火灾。
    vi.advanceTimersByTime(5 * 60 * 60_000);
    expect(calls, 'pause 中入账的段不得把上界延长（6h 内不火）').toEqual([]);
    // 越过 6h（含让位网格余量）→ 必须火灾（证明确实有上界、且不是被延长后的）。
    // 注：单次推进跨过 15s 强杀宽限，故用 toContain 而非严格相等。
    vi.advanceTimersByTime(70 * 60_000);
    expect(calls, '上界必须生效（自恢复起算 6h）').toContain('fire');
    wd.disarm();
  });

  it('★ pause 中出清后 resume 不得复活起点（releaseTool 在挂起期必须清账）', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.holdTool('t');
    wd.pause();
    wd.releaseTool('t'); // 挂起期间工具结算
    vi.advanceTimersByTime(7 * 60 * 60_000);
    wd.resume();
    expect(wd.inFlightCount()).toBe(0);
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls, 'pause 中出清后 resume 不得复活起点（否则凭空让位）').toEqual(['fire']);
    wd.disarm();
  });

  it('★ arm 重入清在途账：不 disarm 直接 arm（新回合）也不残留旧账', () => {
    // 审核逮出的覆盖缺口：交付用例只走 disarm→arm，未钉「直接 arm 重入」。
    // 删掉 arm() 里的清账 → 此断言转红（已实测变异逃逸）。
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.holdTool('stale');
    expect(wd.inFlightCount()).toBe(1);
    wd.arm(); // 新回合重入（未先 disarm）
    expect(wd.inFlightCount(), 'arm 重入必须清账（否则新回合开局即让位）').toBe(0);
    wd.disarm();
  });

  it('★ feed 不重置上界：让位窗口内反复 feed 仍按首次在途起算（防无限让位）', () => {
    // 审核逮出的覆盖缺口：若把 feed() 改成重置 heldSinceMs，上界可被周期性杂讯无限后推。
    // 本用例推进超过上界并夹带 feed —— 上界必须仍然到点放行火灾。
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    wd.holdTool('long');
    // 5 小时 35 分：期间周期 feed（模拟协议杂讯，每次把静默窗重排到 30 分钟后）。
    // 上界（heldSinceMs）**不应**被 feed 重置。
    for (let i = 0; i < 67; i++) {
      vi.advanceTimersByTime(5 * 60_000);
      wd.feed();
    }
    expect(calls, '上界前不应火灾').toEqual([]);
    // 再推 30 分钟：静默窗到点 → onDeadline 读 heldFor = 6h05m > 上界 → 必须火灾。
    // 若 feed 把 heldSinceMs 重置到最后一次 feed，heldFor 只有 30 分钟 → 继续让位、不火（转红）。
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls, '上界必须自首次在途起算，feed 不得重置').toEqual(['fire']);
    wd.disarm();
  });

  it('disarm 清在途账：撤防后重新 arm 不残留旧账', () => {
    const wd = new TurnWatchdog(() => 30, () => {}, () => {});
    wd.arm();
    wd.holdTool('stale');
    wd.disarm();
    expect(wd.inFlightCount()).toBe(0);
    wd.arm();
    expect(wd.inFlightCount()).toBe(0);
    wd.disarm();
  });

  it('火灾后 pause 取消待发强杀：不误杀', () => {
    const calls: string[] = [];
    const wd = new TurnWatchdog(() => 30, () => calls.push('fire'), () => calls.push('kill'));
    wd.arm();
    vi.advanceTimersByTime(30 * 60_000);
    expect(calls).toEqual(['fire']);
    wd.pause(); // 强杀宽限计时被清
    vi.advanceTimersByTime(60 * 60_000);
    expect(calls).toEqual(['fire']); // 无 kill
  });
});
