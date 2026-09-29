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

  it('正常卸载（ended=clean）→ clean', () => {
    expect(classifyPrevBoot(rec({ ended: 'clean' }), ctx())).toEqual({ outcome: 'clean', confidence: 'high' });
  });

  it('曾可用（到达 auth_ok）→ clean：划掉/后台回收都归此，不报异常', () => {
    expect(classifyPrevBoot(rec({ reachedAuthOk: true, lastMarkAt: 30 }), ctx()).outcome).toBe('clean');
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

  it('存活够长（无 hidden）→ unknown：无法判定，不猜', () => {
    expect(classifyPrevBoot(rec({ lastMarkAt: 30_000 }), ctx())).toEqual({ outcome: 'unknown', confidence: 'low' });
  });

  it('阈值边界：恰为 SHORT_LIVED_MS(600) 归 unknown 档', () => {
    expect(classifyPrevBoot(rec({ lastMarkAt: 600 }), ctx()).outcome).toBe('unknown');
    expect(classifyPrevBoot(rec({ lastMarkAt: 599 }), ctx()).outcome).toBe('crash');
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
      rec({ reachedAuthOk: true, ended: 'clean', hiddenAt: 300, errors: [{ at: 1, scope: 'x', message: 'y' }] }),
    );
    expect(slim.lastMarkAt).toBe(120);
    expect(slim.lastMark).toBe(BOOT_MARKS.wsOpen);
    expect(slim.reachedAuthOk).toBe(true);
    expect(slim.ended).toBe('clean');
    expect(slim.hiddenAt).toBe(300);
    // 瘦身：不带错误明细
    expect(slim.errors).toBeUndefined();
  });

  it('瘦身后仍可被 classifyPrevBoot 正确分类（降级不得破坏判据）', () => {
    const full = rec({ reachedAuthOk: true });
    expect(classifyPrevBoot(slimBootRecord(full), ctx()).outcome).toBe('clean');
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
