/**
 * @vitest-environment jsdom
 *
 * bootTrace 采集层的持久化与自保行为。
 *
 * 关键锚点：
 *  · 每次 mark() 必须**同步写盘** —— renderer 被强杀时不给任何回调机会，
 *    只有已写进 localStorage 的 lastMarkAt 才是可信的存活证据。
 *  · localStorage 写失败（配额满 / 隐私模式）必须降级为瘦身版而非放弃，
 *    且绝不外抛。
 *  · 上报去重：只有 ack 之后才从缓冲移除（「发了但没到」不得被永久丢弃）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOOT_MARKS } from '@shared/bootTrace';

import {
  __resetBootTraceForTest,
  ackBootVerdicts,
  clearNavTrail,
  endBoot,
  mark,
  reachedReady,
  readNavTrail,
  recordError,
  startBoot,
  takeBootVerdicts,
} from './bootTrace';

const CUR_KEY = 'cs_mobile_boot_cur';
const HIST_KEY = 'cs_mobile_boot_hist';

function readCur(): Record<string, unknown> | null {
  const raw = localStorage.getItem(CUR_KEY);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

describe('bootTrace 采集层', () => {
  beforeEach(() => {
    __resetBootTraceForTest();
    localStorage.clear();
    sessionStorage.clear();
    // boot0 探针由 index.html 写入：这里直接摆好现场
    localStorage.setItem(
      'cs_mobile_boot0',
      JSON.stringify({ navType: 'navigate', activationStart: -1, mode: 'standalone' }),
    );
  });

  afterEach(() => {
    __resetBootTraceForTest();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('startBoot 建立记录并同步落盘', () => {
    startBoot();
    const cur = readCur();
    expect(cur).not.toBeNull();
    expect(typeof cur!.bootId).toBe('string');
    expect(cur!.lastMark).toBe(BOOT_MARKS.boot);
    expect(typeof cur!.lastMarkAt).toBe('number');
    // 从 boot0 探针继承的导航事实
    expect(cur!.navType).toBe('navigate');
    expect(cur!.mode).toBe('standalone');
  });

  it('mark 每次同步写盘（renderer 被强杀后仍能读到最后存活偏移）', () => {
    startBoot();
    mark(BOOT_MARKS.wsOpen);
    expect(readCur()!.lastMark).toBe(BOOT_MARKS.wsOpen);
    mark(BOOT_MARKS.authOk);
    const cur = readCur()!;
    expect(cur.lastMark).toBe(BOOT_MARKS.authOk);
    expect(cur.reachedAuthOk).toBe(true);
  });

  it('hidden 里程碑记进 hiddenAt（供区分后台回收与前台被杀）', () => {
    startBoot();
    mark(BOOT_MARKS.wsOpen);
    mark(BOOT_MARKS.hidden);
    expect(typeof readCur()!.hiddenAt).toBe('number');
  });

  it('endBoot 标 clean（下次启动即判正常结束）', () => {
    startBoot();
    mark(BOOT_MARKS.authOk);
    mark(BOOT_MARKS.ready);
    endBoot();
    const cur = readCur()!;
    expect(cur.ended).toBe('clean');
    expect(typeof cur.endedAt).toBe('number');
  });

  it('reachedReady：未到 ready 时为 false —— pagehide 不得据此标 clean（2026-09-30 锚点）', () => {
    startBoot();
    mark(BOOT_MARKS.connectIntent);
    mark(BOOT_MARKS.authOk); // 已可用但未到 ready
    expect(reachedReady()).toBe(false);
    mark(BOOT_MARKS.ready);
    expect(reachedReady()).toBe(true);
  });

  it('localStorage 写失败时不外抛，且降级写入仍保住 lastMarkAt（主证据）', () => {
    const orig = Storage.prototype.setItem;
    let calls = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      calls += 1;
      // 第一次（完整记录）抛配额错，之后放行（瘦身版）
      if (calls === 1) throw new Error('QuotaExceededError');
      return orig.call(this, k, v);
    });
    expect(() => {
      startBoot();
      mark(BOOT_MARKS.wsOpen);
    }).not.toThrow();
    const cur = readCur();
    expect(cur).not.toBeNull();
    expect(cur!.lastMarkAt).toBeGreaterThanOrEqual(0);
  });

  it('recordError 有界：超限丢最旧的（按写入顺序，不依赖时钟精度）', () => {
    startBoot();
    // 用短消息，避免触发记录超长降级（这里只测环形缓冲本身）
    for (let i = 0; i < 10; i += 1) recordError('ui.error', new Error(`${i}`));
    const errors = readCur()!.errors as { message: string }[] | undefined;
    expect(errors).toBeDefined();
    expect(errors!.length).toBe(5);
    expect(errors!.map((e) => e.message)).toEqual(['5', '6', '7', '8', '9']);
  });

  it('记录超长时渐进降级：**绝不丢 lastMarkAt**（分类主证据，不变量）', () => {
    startBoot();
    mark(BOOT_MARKS.wsOpen);
    // 极端负载：塞满里程碑（长名）+ 满额错误明细，逼近记录上限
    for (let i = 0; i < 24; i += 1) mark(`m${'x'.repeat(36)}${i}`);
    for (let i = 0; i < 5; i += 1) recordError('ui.error', new Error('y'.repeat(400)));
    const cur = readCur()!;
    expect(cur).not.toBeNull();
    // 不变量：无论降级到哪一档，分类主证据必须存活且正确
    expect(cur.lastMarkAt).toBeGreaterThanOrEqual(0);
    expect(typeof cur.lastMark).toBe('string');
    // errors 若被保留则必须有界（降级链可能丢掉它，故不断言具体分支）
    if (cur.errors) expect((cur.errors as unknown[]).length).toBeLessThanOrEqual(5);
  });

  it('错误明细在正常预算内被完整保留（不被降级链误伤）', () => {
    startBoot();
    mark(BOOT_MARKS.wsOpen);
    recordError('ui.error', new Error('boom'));
    const cur = readCur()!;
    const errors = cur.errors as { message: string }[];
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toBe('boom');
  });

  it('marks 超上限后不再新增键，但 lastMark/lastMarkAt 仍更新（关键字段优先）', () => {
    startBoot();
    for (let i = 0; i < 40; i += 1) mark(`m${i}`);
    const cur = readCur()!;
    expect(Object.keys(cur.marks as object).length).toBeLessThanOrEqual(24);
    expect(cur.lastMark).toBe('m39');
  });

  it('上一条为异常启动时进待上报缓冲，ack 后才移除（去重锚点）', () => {
    // 第一条：打算连、连上了、但没到 auth 就"死掉"（不 endBoot）
    startBoot();
    mark(BOOT_MARKS.connectIntent);
    mark(BOOT_MARKS.wsOpen);
    __resetBootTraceForTest();
    // 模拟「窗口被销毁后重开」：sessionStorage 随窗口消失（有残留则降级为 crash-suspect）
    sessionStorage.clear();
    // 第二条：startBoot 会分类上一条 → crash → 进 hist
    startBoot();
    const pending = takeBootVerdicts();
    expect(pending.length).toBe(1);
    expect(pending[0]!.payload.outcome).toBe('crash');

    // 未 ack 前重复取仍在（「发了但没到」不得被永久丢弃）
    expect(takeBootVerdicts().length).toBe(1);
    ackBootVerdicts([pending[0]!.bootId]);
    expect(takeBootVerdicts().length).toBe(0);
  });

  it('sessionStorage 残留上一条 bootId 时降级为 crash-suspect（WebAPK 复用 context）', () => {
    startBoot();
    mark(BOOT_MARKS.connectIntent);
    mark(BOOT_MARKS.wsOpen);
    __resetBootTraceForTest();
    // 不清 sessionStorage：模拟 Android WebAPK 单实例 Activity 复用 browsing context
    startBoot();
    const pending = takeBootVerdicts();
    expect(pending.length).toBe(1);
    expect(pending[0]!.payload.outcome).toBe('crash-suspect');
  });

  it('死在 ws_open 之前（打算连但没连上）也能被抓到并上报（2026-09-28 真机实测形态）', () => {
    startBoot();
    // 只到 connect_intent 就没了 —— 最常见的闪退形态
    mark(BOOT_MARKS.connectIntent);
    __resetBootTraceForTest();
    sessionStorage.clear();
    startBoot();
    const pending = takeBootVerdicts();
    expect(pending.length).toBe(1);
    expect(pending[0]!.payload.outcome).toBe('crash');
  });

  it('正常结束的上一条不进待上报缓冲（先进入过后台才算正常结束）', () => {
    startBoot();
    mark(BOOT_MARKS.authOk);
    // 2026-10-07 起：到过 ready **不再**单独算正常结束 —— 真机认证只要 ~200ms，
    // 「打开、连上、几秒后被拆掉」的页面同样带 ended='clean'，旧判据把它整类吞成
    // clean（实测 15:50 后 24 次连接含 9 次短命、verdict 一条都没有）。
    // 正常结束的必要条件是**先进入过后台**（用户主动离开：切应用 / 锁屏 / 开最近任务）。
    mark(BOOT_MARKS.hidden);
    endBoot();
    __resetBootTraceForTest();
    startBoot();
    expect(takeBootVerdicts().length).toBe(0);
    expect(localStorage.getItem(HIST_KEY)).toBeNull();
  });

  it('★ 心跳镜像：真实记录带上存活/内存证据（2026-10-08 真机修正）', () => {
    // 此前心跳五件套只在**合成记录**（boot0-…，死在 bundle 之前那类）里被消费，
    // 「跑到 startBoot 之后才死」的页面 verdict 里这几个字段恒为 null、
    // hypothesis 恒为 unknown —— 恰好把「谁拆掉了页面」最需要的证据丢了。
    localStorage.setItem(
      'cs_mobile_boot0',
      JSON.stringify({ at: 111, navType: 'navigate', heartbeatAt: 43210, heartbeats: 172, heapPeakMb: 812.5, deviceMemory: 8 }),
    );
    startBoot();
    // 卸载现场：内联探针先写下 hbStopped，随后我们的镜像抄进真实记录。
    const b0 = JSON.parse(localStorage.getItem('cs_mobile_boot0')!) as Record<string, unknown>;
    b0.hbStopped = 'unload';
    localStorage.setItem('cs_mobile_boot0', JSON.stringify(b0));
    window.dispatchEvent(new Event('pagehide'));

    const cur = readCur()!;
    expect(cur.heartbeatAt).toBe(43210);
    expect(cur.heartbeats).toBe(172);
    expect(cur.heapPeakMb).toBe(812.5);
    expect(cur.deviceMemory).toBe(8);
    expect(cur.hbStopped).toBe('unload');
  });

  it('快照已被下次导航覆盖 → 停表，不把别的页面的心跳记到自己头上', () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(
        'cs_mobile_boot0',
        JSON.stringify({ at: 111, navType: 'navigate', heartbeatAt: 1000, heartbeats: 4 }),
      );
      startBoot();
      expect(readCur()!.heartbeatAt).toBe(1000);
      // 下一次导航覆盖了快照（at 变了）：镜像必须停表而不是把新页面的心跳抄过来。
      localStorage.setItem(
        'cs_mobile_boot0',
        JSON.stringify({ at: 222, navType: 'navigate', heartbeatAt: 999999, heartbeats: 999 }),
      );
      vi.advanceTimersByTime(5000);
      expect(readCur()!.heartbeatAt, '不得抄别的页面').toBe(1000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 到过 ready 但从未进后台就结束 → 进待上报缓冲（2026-10-07 真机修正）', () => {
    // 这正是用户报的「打开、能用一下、然后自己没了」：认证成功、没有 hidden 痕迹。
    startBoot();
    mark(BOOT_MARKS.connectIntent);
    mark(BOOT_MARKS.wsOpen);
    mark(BOOT_MARKS.authOk);
    mark(BOOT_MARKS.ready);
    endBoot(); // pagehide 跑到过 → ended='clean'，但从未 hidden
    __resetBootTraceForTest();
    startBoot();
    const pending = takeBootVerdicts();
    expect(pending.length, '不得因为 ended=clean 就当成正常结束').toBe(1);
    expect(pending[0]?.payload.outcome).toBe('crash-suspect');
  });

  it('死在模块加载前（导航链残留、startBoot 从未跑）→ 被抓到并上报（2026-09-30 真机修正）', () => {
    // 模拟：内联探针追加了两条导航，但只有第二条跑到 startBoot（=第一条那次的页面
    // JS 从未执行到本模块）。这是「打开就闪退」最隐蔽的形态，此前零留痕。
    const t1 = Date.now() - 60_000;
    const t2 = Date.now();
    localStorage.setItem(
      'cs_mobile_navs',
      JSON.stringify([
        { at: t1, navType: 'navigate', mode: 'standalone' },
        { at: t2, navType: 'navigate', mode: 'standalone' },
      ]),
    );
    startBoot();
    const pending = takeBootVerdicts();
    expect(pending.length).toBe(1);
    expect(pending[0]!.payload.outcome).toBe('crash');
    const synthId = pending[0]!.bootId;
    // 导航链**整链清空**（2026-10-07 修正）：原实现写回链尾那条，而链尾恰恰是
    // **本次**页面（它正在执行 startBoot，必然成功）→ 下次启动会把它当「没跑到
    // startBoot」合成崩溃，每次成功导航都产出一条假崩溃。
    const chain = JSON.parse(localStorage.getItem('cs_mobile_navs')!) as unknown[];
    expect(chain.length).toBe(0);
    // 再次 startBoot 不会把同一条合成记录**重复**入列（bootId 去重）。
    // 注：未 ack 前它仍会出现在待上报列表里 —— 那是刻意契约（「发了但没到」不得丢弃）。
    const histBefore = (JSON.parse(localStorage.getItem('cs_mobile_boot_hist')!) as unknown[]).length;
    __resetBootTraceForTest();
    startBoot();
    const histAfter = (JSON.parse(localStorage.getItem('cs_mobile_boot_hist')!) as unknown[]).length;
    expect(histAfter).toBe(histBefore);
    // ack 之后才真正消失
    ackBootVerdicts([synthId]);
    expect(takeBootVerdicts().some((p) => p.bootId === synthId)).toBe(false);
  });

  it('连续成功启动**不得**产生幻觉崩溃（2026-10-07 真机修正锚点）', () => {
    // 真机实证：21 条 verdict 里 19 条的心跳显示页面活了 2 分钟到 3.2 小时、
    // 且存活期内成功建连过（建连即证明 bundle 跑过、startBoot 跑过）—— 全是幻觉。
    // 根因是消费后「只保留链尾」，而链尾恰是**本次**页面（正在执行 startBoot，必然成功），
    // 下次启动便把它当「没跑到 startBoot」上报。
    //
    // 本锚点：模拟两次「探针追加 → startBoot 正常跑」的完整启动，必须零上报。
    const t1 = Date.now() - 60_000;
    localStorage.setItem('cs_mobile_navs', JSON.stringify([{ at: t1, navType: 'navigate' }]));
    startBoot(); // 页面 A 成功（跑了 startBoot）
    expect(takeBootVerdicts().length).toBe(0);

    // 页面 B 加载：探针追加 B，startBoot 再次正常跑
    __resetBootTraceForTest();
    const t2 = Date.now();
    const chain = JSON.parse(localStorage.getItem('cs_mobile_navs') ?? '[]') as unknown[];
    chain.push({ at: t2, navType: 'navigate' });
    localStorage.setItem('cs_mobile_navs', JSON.stringify(chain));
    startBoot();
    // A 是成功页面（它跑过 startBoot），绝不能被当成「死在模块加载前」
    expect(takeBootVerdicts().length).toBe(0);
    expect(localStorage.getItem(HIST_KEY)).toBeNull();
  });

  it('导航链只本次一条（正常启动）→ 不产生合成崩溃', () => {
    localStorage.setItem('cs_mobile_navs', JSON.stringify([{ at: Date.now(), navType: 'navigate' }]));
    startBoot();
    expect(takeBootVerdicts().length).toBe(0);
  });

  it('导航链**饱和**（满 8 条）时仍逐个取证，不得只看一条（审核 B1 锚点）', () => {
    const now = Date.now();
    // 8 条：前 7 条代表「全部死于模块加载前」，第 8 条是本次
    const chain = Array.from({ length: 8 }, (_, i) => ({
      at: now - (8 - i) * 60_000,
      navType: 'navigate',
      mode: 'standalone',
    }));
    localStorage.setItem('cs_mobile_navs', JSON.stringify(chain));
    startBoot();
    // 7 条都应被抓到（HIST 是权威；takeBootVerdicts 有 REPORT_BATCH_MAX 分批限流）
    const hist = JSON.parse(localStorage.getItem('cs_mobile_boot_hist')!) as { rec: { bootId: string } }[];
    expect(hist.length).toBe(7);
    // 分批取出：反复 ack 直到清空，累计应恰好 7 条（无重复、无遗漏）
    const seen = new Set<string>();
    for (let guard = 0; guard < 10; guard += 1) {
      const batch = takeBootVerdicts();
      if (batch.length === 0) break;
      for (const b of batch) {
        expect(seen.has(b.bootId)).toBe(false); // 不重复
        seen.add(b.bootId);
      }
      ackBootVerdicts(batch.map((b) => b.bootId));
    }
    expect(seen.size).toBe(7);
  });

  it('降级链不得把真闪退清成 clean：slimBootRecord 排在清空 marks 之前（审核 M1 锚点）', () => {
    // 构造一条「打算连但没连上」的记录，并灌入足以触发降级的错误明细
    startBoot();
    mark(BOOT_MARKS.connectIntent);
    for (let i = 0; i < 5; i += 1) recordError('ui.error', new Error('z'.repeat(400)));
    const cur = readCur()!;
    // 无论降到哪一档，connectIntent 判据必须存活
    const marks = (cur.marks ?? {}) as Record<string, number>;
    expect(marks[BOOT_MARKS.connectIntent]).toBeGreaterThanOrEqual(0);
    __resetBootTraceForTest();
    sessionStorage.clear();
    startBoot();
    const pending = takeBootVerdicts();
    expect(pending.length).toBe(1);
    expect(pending[0]!.payload.outcome).toBe('crash');
  });

  it('readNavTrail 在无 IndexedDB 环境静默返回空（主链路不受影响）', async () => {
    // jsdom 不提供 indexedDB：这正是「SW 取证不可用时优雅降级」的真实场景
    const rows = await readNavTrail();
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBe(0);
  });

  it('clearNavTrail 在无 IndexedDB 环境静默完成、不外抛', async () => {
    await expect(clearNavTrail()).resolves.toBeUndefined();
  });

  it('页面退入后台时先补写一次终态镜像随后停表，回前台恢复心跳镜像', () => {
    vi.useFakeTimers();
    let vis: 'visible' | 'hidden' = 'visible';
    const visSpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => vis);
    try {
      localStorage.setItem(
        'cs_mobile_boot0',
        JSON.stringify({ at: 111, navType: 'navigate', heartbeatAt: 1000, heartbeats: 4 }),
      );
      startBoot();
      expect(readCur()!.heartbeatAt).toBe(1000);

      // 进入后台：先抄一次当前心跳，之后停表（即使有写入也不再周期刷 localStorage）
      localStorage.setItem(
        'cs_mobile_boot0',
        JSON.stringify({ at: 111, navType: 'navigate', heartbeatAt: 1500, heartbeats: 5 }),
      );
      vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      expect(readCur()!.heartbeatAt).toBe(1500);

      localStorage.setItem(
        'cs_mobile_boot0',
        JSON.stringify({ at: 111, navType: 'navigate', heartbeatAt: 9999, heartbeats: 9 }),
      );
      vi.advanceTimersByTime(10_000);
      expect(readCur()!.heartbeatAt, '后台停表期间不得继续写 CUR_KEY').toBe(1500);

      // 回到前台：立即补抄并恢复周期镜像
      vis = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      expect(readCur()!.heartbeatAt).toBe(9999);

      localStorage.setItem(
        'cs_mobile_boot0',
        JSON.stringify({ at: 111, navType: 'navigate', heartbeatAt: 12000, heartbeats: 12 }),
      );
      vi.advanceTimersByTime(3_000);
      expect(readCur()!.heartbeatAt).toBe(12000);
    } finally {
      visSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
