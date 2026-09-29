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
    endBoot();
    const cur = readCur()!;
    expect(cur.ended).toBe('clean');
    expect(typeof cur.endedAt).toBe('number');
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

  it('正常结束的上一条不进待上报缓冲', () => {
    startBoot();
    mark(BOOT_MARKS.authOk);
    endBoot();
    __resetBootTraceForTest();
    startBoot();
    expect(takeBootVerdicts().length).toBe(0);
    expect(localStorage.getItem(HIST_KEY)).toBeNull();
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
});
