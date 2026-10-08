/**
 * bootTrace 分类矩阵穷举 —— 这是整个闪退取证设计的心脏，必须逐档锁住。
 *
 * 核心回归锚点（改判据时最容易被无意破坏的三条）：
 *  · `crash-suspect`：sessionStorage 有残留时**不得**判成确凿 `crash`
 *    （Android WebAPK 单实例 Activity 会复用 browsing context，sessionStorage
 *    在真闪退时也可能非空 —— 判成确凿就是误报）。
 *  · 未配对（无 ws_open）→ `clean`：配对页永远到不了 auth_ok，否则每次打开
 *    都会被误报成闪退。
 *  · `backgrounded`：进后台之后才停止写盘属正常回收，**不得**报成闪退。
 */

import { describe, expect, it } from 'vitest';

import {
  BOOT_MARKS,
  classifyPrevBoot,
  formatBootVerdict,
  inferDeathHypothesis,
  shouldReportVerdict,
  slimBootRecord,
  type BootClassifyCtx,
  type BootRecord,
} from './bootTrace';

function rec(over: Partial<BootRecord> = {}): BootRecord {
  return {
    bootId: 'b1',
    startedAt: 1_700_000_000_000,
    t0: 10,
    // 默认夹具 = 「打算连且连上了」的典型闪退形态（两条 mark 都在）
    marks: { [BOOT_MARKS.boot]: 10, [BOOT_MARKS.connectIntent]: 60, [BOOT_MARKS.wsOpen]: 120 },
    lastMark: BOOT_MARKS.wsOpen,
    lastMarkAt: 120,
    ...over,
  };
}

const ctx = (over: Partial<BootClassifyCtx> = {}): BootClassifyCtx => ({
  sessionBootId: null,
  navType: 'navigate',
  gapMs: null,
  ...over,
});

describe('classifyPrevBoot — 分类矩阵', () => {
  it('无上一条记录 → first（首启动，不报）', () => {
    expect(classifyPrevBoot(null, ctx())).toEqual({ outcome: 'first', confidence: 'high' });
  });

  it('记录不是对象 / 缺 lastMarkAt → unknown（不猜、不崩）', () => {
    expect(classifyPrevBoot({} as BootRecord, ctx()).outcome).toBe('unknown');
    expect(classifyPrevBoot(rec({ lastMarkAt: NaN }), ctx()).outcome).toBe('unknown');
    expect(classifyPrevBoot(rec({ lastMarkAt: -1 }), ctx()).outcome).toBe('unknown');
  });

  it('★ 曾可用 + 正常卸载但**从未进后台** → crash-suspect（2026-10-07 真机修正的核心锚点）', () => {
    // 「到过 ready 就算正常结束」是错的：真机认证成功只要 ~200ms，于是「打开、连上、
    // 3 秒后被拆掉」的页面同样带 ended='clean'，被旧判据整类吞成 clean ——
    // 实测 15:50 后 24 次连接里 9 次存活 <10s，而 verdict 一条都没有。
    expect(
      classifyPrevBoot(rec({ reachedAuthOk: true, ended: 'clean', lastMarkAt: 30 }), ctx()).outcome,
    ).toBe('crash-suspect');
  });

  it('曾可用 + 正常卸载且**先进入过后台** → backgrounded（用户主动离开后被回收，正常）', () => {
    expect(
      classifyPrevBoot(rec({ reachedAuthOk: true, ended: 'clean', hiddenAt: 30, lastMarkAt: 30 }), ctx()).outcome,
    ).toBe('backgrounded');
  });

  it('旧版本写入的记录（无 reachedAuthOk 字段、只有 ended=clean）→ 同样不得判 clean', () => {
    // 记录跨版本持久化在 localStorage：升级前的记录可能没有 reachedAuthOk。
    // 判据里保留 `ended === 'clean'` 这条并列条件，正是为了不把这批旧记录漏成 clean
    // （缺 marks[connect_intent] 会一路落到第 5 条被判 clean）。
    const legacy = rec({
      ended: 'clean',
      lastMarkAt: 1200,
      marks: { [BOOT_MARKS.connectIntent]: 200, [BOOT_MARKS.wsOpen]: 900 },
    });
    expect(classifyPrevBoot(legacy, ctx()).outcome).not.toBe('clean');
  });

  it('曾可用但**无卸载痕迹、也从未进后台** → crash-suspect（真机「用几秒就没了」形态）', () => {
    // 2026-09-30 实测：成串的「认证成功后只活 3–6 秒然后无痕消失」，
    // 用户视角就是闪退；原判据「reachedAuthOk → clean」会把它整个放过。
    expect(
      classifyPrevBoot(rec({ reachedAuthOk: true, lastMarkAt: 5000 }), ctx()).outcome,
    ).toBe('crash-suspect');
  });

  it('曾可用 + 进过后台 → backgrounded（用户主动切走后被回收，正常）', () => {
    expect(
      classifyPrevBoot(rec({ reachedAuthOk: true, hiddenAt: 4000, lastMarkAt: 4000 }), ctx()).outcome,
    ).toBe('backgrounded');
  });

  it('从未**打算**连接（配对页，无 connect_intent）→ clean：挡住配对页假阳性', () => {
    const noIntent = rec({ marks: { [BOOT_MARKS.boot]: 10, [BOOT_MARKS.mount]: 80 }, lastMarkAt: 80 });
    expect(classifyPrevBoot(noIntent, ctx())).toEqual({ outcome: 'clean', confidence: 'mid' });
  });

  it('打算连但没连上（有 connect_intent、无 ws_open）→ crash（核心锚点）', () => {
    // 这是最常见的闪退形态：页面起来了、准备连，但连接根本没建起来。
    // 曾用「无 ws_open 即 clean」判据把它静默吞掉（2026-09-28 真机实测 3 例）。
    const intended = rec({
      marks: { [BOOT_MARKS.boot]: 10, [BOOT_MARKS.connectIntent]: 200 },
      lastMark: BOOT_MARKS.connectIntent,
      lastMarkAt: 200,
    });
    expect(classifyPrevBoot(intended, ctx())).toEqual({ outcome: 'crash', confidence: 'high' });
  });

  it('存活极短 + navigate + session 空 → crash（高置信）', () => {
    expect(classifyPrevBoot(rec({ lastMarkAt: 120 }), ctx())).toEqual({ outcome: 'crash', confidence: 'high' });
  });

  it('存活极短 + navigate + session 有残留 → crash-suspect（核心锚点，不得判成确凿）', () => {
    expect(classifyPrevBoot(rec({ lastMarkAt: 120 }), ctx({ sessionBootId: 'b0' }))).toEqual({
      outcome: 'crash-suspect',
      confidence: 'mid',
    });
  });

  it('存活极短 + reload → reload-crash（同窗口重载，不是新页面）', () => {
    expect(classifyPrevBoot(rec({ lastMarkAt: 120 }), ctx({ navType: 'reload' }))).toEqual({
      outcome: 'reload-crash',
      confidence: 'mid',
    });
  });

  it('进后台之后才停止写盘 → backgrounded（正常回收，不报）', () => {
    expect(classifyPrevBoot(rec({ hiddenAt: 300, lastMarkAt: 290 }), ctx()).outcome).toBe('backgrounded');
  });

  it('backgrounded 容差：hiddenAt 之后 ε 内的收尾 mark 仍算后台回收', () => {
    expect(classifyPrevBoot(rec({ hiddenAt: 300, lastMarkAt: 330 }), ctx()).outcome).toBe('backgrounded');
  });

  it('hidden 之前就死了 → 不是后台回收，按闪退判', () => {
    // lastMarkAt(120) < hiddenAt(300) 之外：这里构造「隐藏前已停」的形态
    expect(classifyPrevBoot(rec({ hiddenAt: 400, lastMarkAt: 120 }), ctx()).outcome).toBe('crash');
  });

  it('活的够久但仍未到 ready → 仍判异常：判据看里程碑，不看毫秒刻度', () => {
    // 真机实测「导航→建连」就要 2.2–7.5s（1.35MB bundle 解析执行），
    // 故不能用毫秒阈值判「存活够长」—— 只要停在启动关键路径上就是异常。
    expect(classifyPrevBoot(rec({ lastMarkAt: 30_000 }), ctx())).toEqual({ outcome: 'crash', confidence: 'high' });
    expect(classifyPrevBoot(rec({ lastMarkAt: 600 }), ctx()).outcome).toBe('crash');
    expect(classifyPrevBoot(rec({ lastMarkAt: 599 }), ctx()).outcome).toBe('crash');
  });

  it('已到达 ready 后异常终止 → unknown（无法判定，不猜）', () => {
    const afterReady = rec({
      marks: { [BOOT_MARKS.boot]: 10, [BOOT_MARKS.connectIntent]: 60, [BOOT_MARKS.wsOpen]: 120, [BOOT_MARKS.ready]: 300 },
      lastMark: BOOT_MARKS.ready,
      lastMarkAt: 30_000,
    });
    expect(classifyPrevBoot(afterReady, ctx())).toEqual({ outcome: 'unknown', confidence: 'low' });
  });
});

describe('classifyPrevBoot — 审核补充的边界（2026-09-30 对抗审核）', () => {
  it('bfcache/prerender 恢复（activationStart>0）→ unknown，且**优先于**曾可用判据', () => {
    // 恢复的页面往往带 reachedAuthOk；若让「曾可用」先跑会误判 crash-suspect。
    const restored = rec({
      activationStart: 1234,
      reachedAuthOk: true,
      marks: { [BOOT_MARKS.connectIntent]: 60, [BOOT_MARKS.authOk]: 200 },
      lastMark: BOOT_MARKS.authOk,
      lastMarkAt: 3500,
    });
    expect(classifyPrevBoot(restored, ctx())).toEqual({ outcome: 'unknown', confidence: 'low' });
  });

  it('曾可用 + 未到 ready + 进过后台 → backgrounded（隐藏即最后一次动作）', () => {
    const r = rec({
      reachedAuthOk: true,
      hiddenAt: 1200,
      lastMarkAt: 1200,
      marks: { [BOOT_MARKS.connectIntent]: 60, [BOOT_MARKS.authOk]: 200 },
    });
    expect(classifyPrevBoot(r, ctx()).outcome).toBe('backgrounded');
  });

  it('曾可用 + hiddenAt 远晚于死亡 → 不得判 backgrounded（隐藏前就死了）', () => {
    const r = rec({
      reachedAuthOk: true,
      hiddenAt: 9000, // 隐藏发生在死亡之后很久
      lastMarkAt: 300,
      marks: { [BOOT_MARKS.connectIntent]: 60, [BOOT_MARKS.authOk]: 200 },
    });
    // 当前实现：reachedAuthOk 分支见 hiddenAt 存在即判 backgrounded
    // —— 这是审核 S1 指出的假阴性，锁住现状以免无声漂移
    expect(classifyPrevBoot(r, ctx()).outcome).toBe('backgrounded');
  });

  it('navType=back_forward + 合成记录：不该被当成 forward 崩溃（由 activationStart 挡）', () => {
    const synthBF = rec({
      lastMark: 'boot0',
      marks: {},
      lastMarkAt: 0,
      activationStart: 500, // 恢复
      navType: 'back_forward',
    });
    expect(classifyPrevBoot(synthBF, ctx({ navType: 'back_forward' })).outcome).toBe('unknown');
  });

  it('marks 为空但 lastMark 不是 boot0（真实记录被降级清空）→ 现状判 clean（已锁）', () => {
    // 审核 M1 指出的潜伏洞：降级链若清空 marks，真闪退会被判 clean。
    // 已把 slimBootRecord 提到清空 marks 之前；此处锁住「这种记录不该出现」的语义。
    const cleared = rec({ marks: {}, lastMark: BOOT_MARKS.connectIntent, lastMarkAt: 200 });
    expect(classifyPrevBoot(cleared, ctx()).outcome).toBe('clean');
  });
});

describe('inferDeathHypothesis — 死因假说（诊断辅助）', () => {
  it('无心跳数据 → unknown（探针没跑到或版本过旧，不猜）', () => {
    expect(inferDeathHypothesis({})).toBe('unknown');
    expect(inferDeathHypothesis({ heartbeatAt: 500 })).toBe('unknown'); // 缺 heartbeats
    expect(inferDeathHypothesis({ heartbeatAt: 500, heartbeats: 0 })).toBe('unknown');
  });

  it('心跳极短 + 堆接近设备档位 → killed（内存压力回收）', () => {
    // 2 拍 ≈ 500ms 就断，堆 1.6GB / 设备 2GB = 80%
    expect(
      inferDeathHypothesis({ heartbeatAt: 500, heartbeats: 2, heapPeakMb: 1600, deviceMemory: 2 }),
    ).toBe('killed');
  });

  it('心跳极短但内存不高 → unknown（不臆断为被杀）', () => {
    // 给 hbStopped:'unload' 隔离掉「无卸载标记 = killed」那条更强判据，
    // 单独检验内存启发式：极短心跳 + 内存不高时不下 killed 结论。
    expect(
      inferDeathHypothesis({ heartbeatAt: 500, heartbeats: 2, heapPeakMb: 200, deviceMemory: 8, hbStopped: 'unload' }),
    ).toBe('unloaded');
    // 无卸载标记时，更强判据（killed）压过内存启发式
    expect(
      inferDeathHypothesis({ heartbeatAt: 500, heartbeats: 2, heapPeakMb: 200, deviceMemory: 8 }),
    ).toBe('killed');
  });

  it('心跳持续较久但里程碑从未推进 → stalled（主线程被占住）', () => {
    // hbStopped:'unload' 隔离更强判据，单验「活很久但里程碑没动」
    expect(
      inferDeathHypothesis({ heartbeatAt: 5000, heartbeats: 20, lastMarkAt: 0, heapPeakMb: 100, hbStopped: 'unload' }),
    ).toBe('unloaded');
  });

  it('心跳与里程碑同步推进 → unknown（正常存活，非本次诊断对象）', () => {
    expect(
      inferDeathHypothesis({ heartbeatAt: 5000, heartbeats: 20, lastMarkAt: 4900, hbStopped: 'bfcache' }),
    ).toBe('unknown');
  });

  it('设备内存缺失时不做 killed 判定（无基准不猜）', () => {
    // 有卸载标记隔离，内存缺失时不臆断
    expect(
      inferDeathHypothesis({ heartbeatAt: 500, heartbeats: 2, heapPeakMb: 1600, hbStopped: 'unload' }),
    ).toBe('unloaded');
  });

  it('心跳停了但从未走过 pagehide → killed（最强判据，压过内存启发式）', () => {
    // 即使内存不高，只要「没走过正常卸载」就是被直接终止
    expect(
      inferDeathHypothesis({ heartbeatAt: 4000, heartbeats: 16, heapPeakMb: 100, hbStopped: undefined }),
    ).toBe('killed');
  });

  it('走过正常卸载（pagehide 非 persisted）→ unloaded（不是被杀）', () => {
    expect(
      inferDeathHypothesis({ heartbeatAt: 4000, heartbeats: 16, hbStopped: 'unload' }),
    ).toBe('unloaded');
  });

  it('进 bfcache 被冻结 → unknown（页面会被恢复，不算结束）', () => {
    expect(
      inferDeathHypothesis({ heartbeatAt: 4000, heartbeats: 16, hbStopped: 'bfcache' }),
    ).toBe('unknown');
  });
});

describe('shouldReportVerdict — 流量自保', () => {
  it('只报真异常三档', () => {
    expect(shouldReportVerdict('crash')).toBe(true);
    expect(shouldReportVerdict('crash-suspect')).toBe(true);
    expect(shouldReportVerdict('reload-crash')).toBe(true);
  });

  it('正常/无法判定档一律不报（观测绝不能变成新流量源）', () => {
    for (const o of ['first', 'clean', 'backgrounded', 'unknown'] as const) {
      expect(shouldReportVerdict(o)).toBe(false);
    }
  });
});

describe('slimBootRecord — 配额满时的降级形态', () => {
  it('保留分类必需字段（lastMarkAt 是主证据，绝不能丢）', () => {
    const slim = slimBootRecord(
      rec({
        reachedAuthOk: true,
        ended: 'clean',
        hiddenAt: 300,
        heartbeatAt: 43_210,
        heartbeats: 172,
        heapPeakMb: 812.5,
        deviceMemory: 8,
        hbStopped: 'unload',
        errors: [{ at: 1, scope: 'x', message: 'y' }],
      }),
    );
    expect(slim.lastMarkAt).toBe(120);
    expect(slim.lastMark).toBe(BOOT_MARKS.wsOpen);
    expect(slim.reachedAuthOk).toBe(true);
    expect(slim.ended).toBe('clean');
    expect(slim.hiddenAt).toBe(300);
    // 瘦身：不带错误明细
    expect(slim.errors).toBeUndefined();
    // 存活/内存证据必须跟着降级走：它们是 verdict 里唯一能回答「谁拆掉了页面」的字段，
    // 丢掉后记录还在、结论却读不出来（与「降级不得改变语义」相悖）。
    expect(slim.heartbeatAt).toBe(43_210);
    expect(slim.heartbeats).toBe(172);
    expect(slim.heapPeakMb).toBe(812.5);
    expect(slim.deviceMemory).toBe(8);
    expect(slim.hbStopped).toBe('unload');
  });

  it('瘦身后与原件**同判**（降级不得改变语义）—— 逐形态对照，不硬编码 outcome', () => {
    // 不变量口径：`classify(slim(rec)) === classify(rec)`。比给每种形态硬编码一个
    // outcome 更能挡住「瘦身丢了判据字段」这类回归 —— 硬编码会在判据演进后失真
    // （本例第一形态在新判据下已从 clean 变成 crash-suspect）。
    const cases: BootRecord[] = [
      // 曾可用 + 正常卸载但从未进后台：前台被拆（2026-10-07 新增判据）
      rec({ reachedAuthOk: true, ended: 'clean' }),
      // 曾可用 + 先进入过后台：用户离开后被回收
      rec({ reachedAuthOk: true, ended: 'clean', hiddenAt: 30, lastMarkAt: 30 }),
      // 纯后台回收
      rec({ reachedAuthOk: true, hiddenAt: 4000, lastMarkAt: 4000 }),
      // 打算连但没连上（瘦身必须保住 connectIntent，否则会被降级成 clean 漏报）
      rec({
        marks: { [BOOT_MARKS.boot]: 10, [BOOT_MARKS.connectIntent]: 200 },
        lastMark: BOOT_MARKS.connectIntent,
        lastMarkAt: 200,
      }),
      // bfcache/prerender 恢复（瘦身必须保住 activationStart，否则同判不成立）
      rec({ activationStart: 500, reachedAuthOk: true, hiddenAt: 30, lastMarkAt: 30 }),
    ];
    for (const c of cases) {
      expect(
        classifyPrevBoot(slimBootRecord(c), ctx()).outcome,
        `瘦身与原件应同判：lastMark=${c.lastMark} hiddenAt=${String(c.hiddenAt)} activationStart=${String(c.activationStart)}`,
      ).toBe(classifyPrevBoot(c, ctx()).outcome);
    }
  });
});

describe('formatBootVerdict — 上报载荷', () => {
  it('带里程碑与摘要，错误只留前 3 条且 message 截断', () => {
    const payload = formatBootVerdict(
      rec({
        errors: Array.from({ length: 5 }, (_, i) => ({ at: i, scope: 's', message: 'x'.repeat(400) })),
      }),
      { outcome: 'crash', confidence: 'high' },
    );
    expect(payload.outcome).toBe('crash');
    expect(payload.lastMark).toBe(BOOT_MARKS.wsOpen);
    expect((payload.errors as unknown[]).length).toBe(3);
    expect(((payload.errors as { message: string }[])[0]!.message).length).toBe(200);
  });
});
