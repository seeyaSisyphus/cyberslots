/**
 * 主进程「本轮执行起点」台账回归（手机端顶栏「执行中」胶囊的时长基准）。
 *
 * 现场：手机端顶栏右上角胶囊在回合期间只显示「执行中」文字，用户要求改显时长。
 * 时长真源必须在**主进程**（双端时钟不保证对齐，契约 44 严禁裸减对方时钟），
 * 手机端只按「收帧时刻 + 本地外推」渲染，故这里钉住主进程侧的语义：
 *
 *  ① 空闲→忙碌跳变盖章（running/awaiting/投递在途），**已忙碌不重盖**
 *     （steer / 排队续发 / 后台续跑重盖会让时长永远从 0 起）；
 *  ② 收表点覆盖三类收尾：非运行态状态回落、turn.ended（含 `background`
 *     这类**不落 idle** 的挂起收尾）、投递在途收口而引擎未回运行态；
 *  ③ 无活跃回合返回 undefined（消费侧回落文字，绝不显示可能失真的数字）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId, SessionMeta } from '@shared/types';

import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  // 清理必须带重试：SessionManager 的落盘/日志是**异步收尾**（flush 之后仍可能有
  // atomic rename / 日志 append 在飞），Linux 下直接 rmSync 会偶发 ENOTEMPTY
  // 「Directory not empty」，表现为随机的 afterEach 假红（2026-11-13 实测 3/15）。
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-turnclock-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId = 'dsh'): SessionMeta {
  return makeTestSessionMeta(id, engine, { cwd: '', chatMode: 'chat', modelId: 'deepseek-chat' });
}

function injectSession(sm: SessionManager, id: string, metaPatch?: Partial<SessionMeta>): void {
  sessionManagerSeam(sm).sessions.set(id, createTestLiveSession({ ...metaOf(id), ...metaPatch }));
}

const statusEvent = (status: SessionMeta['status']): EngineEvent => ({ type: 'session.status', status });

describe('SessionManager 本轮计时（手机端胶囊时长基准）', () => {
  it('无活跃回合：turnElapsedFor 返回 undefined（消费侧回落文字，不编造数字）', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    expect(sm.turnElapsedFor('s1')).toBeUndefined();
    expect(sm.turnElapsedFor('nope')).toBeUndefined();
  });

  it('running 开表且已流逝毫秒随时间推进（收帧对表基准）', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    vi.useFakeTimers();
    try {
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      expect(sm.turnElapsedFor('s1')?.ms).toBe(0);
      vi.advanceTimersByTime(3_500);
      expect(sm.turnElapsedFor('s1')?.ms).toBe(3_500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 同一回合只前进不后退：晚取的值永不小于先取的（乱序补投旧帧的兜底）', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    vi.useFakeTimers();
    try {
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      vi.advanceTimersByTime(9_000);
      const first = sm.turnElapsedFor('s1');
      expect(first?.ms).toBe(9_000);
      // 同回合重复采样（心跳/多通道推送都会触发）：只前进。
      const second = sm.turnElapsedFor('s1');
      expect(second?.ms).toBeGreaterThanOrEqual(first!.ms);
      expect(second?.id).toBe(first?.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 回合身份：开表即取号，换回合换号（消费侧据此允许回表）', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
    const a = sm.turnElapsedFor('s1')!;
    expect(typeof a.id).toBe('string');
    expect(a.id.length).toBeGreaterThan(0);
    sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('idle'));
    sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
    const b = sm.turnElapsedFor('s1')!;
    expect(b.id).not.toBe(a.id);
    // 新回合从 ~0 起（不是继承上一回合的累计）。留 50ms 容差：真实墙钟在两次
    // 采样之间会走几毫秒，断言的是「回表到起跑附近」而非精确 0。
    expect(b.ms).toBeLessThan(50);
    expect(a.ms).toBeLessThan(50); // 首个回合同样从起跑附近开始
  });

  it('★ 已忙碌不重盖：running 期间的重复 status / turn.started 不推后起点', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    vi.useFakeTimers();
    try {
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      vi.advanceTimersByTime(5_000);
      // 工具续跑等场景引擎会重发 running / turn.started —— 起点必须原地不动。
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.started', turnId: 2 });
      expect(sm.turnElapsedFor('s1')?.ms).toBe(5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('awaiting（等待授权）保持开表：用户在审批卡上停留的时间算本轮', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    vi.useFakeTimers();
    try {
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      vi.advanceTimersByTime(2_000);
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('awaiting'));
      expect(sm.turnElapsedFor('s1')?.ms).toBe(2_000);
      vi.advanceTimersByTime(1_000);
      expect(sm.turnElapsedFor('s1')?.ms).toBe(3_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('非运行态状态回落收表（idle/error/closed 三态）', () => {
    for (const status of ['idle', 'error', 'closed'] as const) {
      const sm = makeSM();
      injectSession(sm, 's1');
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      expect(sm.turnElapsedFor('s1')).not.toBeUndefined();
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent(status));
      expect(sm.turnElapsedFor('s1'), `status=${status} 应收表`).toBeUndefined();
    }
  });

  it('★ turn.ended 收表：background 挂起收尾不落 idle，只有它能把胶囊停住', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'background', backgroundPending: true });
    expect(sm.turnElapsedFor('s1')).toBeUndefined();
    // 挂起期间会话状态仍是 running（引擎侧后台任务在跑）—— 起点已清，不得复活。
    expect(sm.turnElapsedFor('s1')).toBeUndefined();
  });

  it('★ 投递在途开表 / 收口而引擎未回运行态时收表（启动失败窗口不留下永久时长）', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    sessionManagerSeam(sm).dispatchingBegin('s1');
    // 墙钟断言取宽阈值（契约 238/203）：满载下起点到断言之间会走 0→1ms，
    // 那是调度延迟不是行为差异；语义是「投递期已开表」而非毫秒数为 0。
    const elapsed = sm.turnElapsedFor('s1');
    expect(elapsed).not.toBeUndefined();
    expect(elapsed!.ms).toBeGreaterThanOrEqual(0);
    expect(elapsed!.ms).toBeLessThan(1_000);
    sessionManagerSeam(sm).dispatchingEnd('s1');
    expect(sm.turnElapsedFor('s1')).toBeUndefined();
  });

  it('投递收口但回合仍在跑（running）：起点保留，不被 dispatchingEnd 误清', () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    sessionManagerSeam(sm).dispatchingBegin('s1');
    sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
    sessionManagerSeam(sm).dispatchingEnd('s1');
    expect(sm.turnElapsedFor('s1')).not.toBeUndefined();
  });

  it('会话删除清表（防 id 复用时把陈旧起点算给新会话）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
    expect(sm.turnElapsedFor('s1')).not.toBeUndefined();
    await sm.delete('s1');
    expect(sm.turnElapsedFor('s1')).toBeUndefined();
  });

  it('仅非 running → running 跳变刷新 meta.updatedAt，回合内重复 running 不得抢占排序', () => {
    const sm = makeSM();
    injectSession(sm, 's1', { status: 'idle', updatedAt: 100 });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      const meta = sessionManagerSeam(sm).sessions.get('s1')!.meta;
      expect(meta.updatedAt).toBe(10_000);

      // 回合内重复广播 running 不得推进 updatedAt
      vi.setSystemTime(25_000);
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      expect(meta.updatedAt).toBe(10_000);

      // 经 awaiting 恢复到 running 属于真实状态跳变，可刷新一次
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('awaiting'));
      vi.setSystemTime(30_000);
      sessionManagerSeam(sm).onEngineEvent('s1', statusEvent('running'));
      expect(meta.updatedAt).toBe(30_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
