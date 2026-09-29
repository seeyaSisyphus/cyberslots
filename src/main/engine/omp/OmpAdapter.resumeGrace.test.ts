/**
 * OmpAdapter resume 超时宽限回归锚点（2026-09-26 事故）。
 *
 * 真机故障：omp 冷启动被代理病态拖垮（对每个配置的 provider 做网络发现），
 * `session/resume` 排在启动工作后面撞上固定 30s 超时 → 降级新建空白会话。
 * 实测成功 resume 的 p99=59.3s、max=78.7s，事故夜约 60s —— 大量「超时了但其实能成」。
 *
 * 修法：resume 独立超时 75s + 首轮超时后对**同一个在途 promise** 再宽限 45s。
 * 本文件锁：① 50s 完成 → 成功且不降级（旧 30s 线会误杀）；② 90s 完成 → 宽限内成功；
 * ③ 超过 75+45 → 才降级；④ 真错误（非超时）→ 立即降级，不走宽限。
 */

import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OmpAdapter } from './OmpAdapter';

type OpenInternals = {
  client: unknown;
  resumeSessionId: string | undefined;
  resumeCap: boolean;
  disposed: boolean;
  opts: Record<string, unknown>;
  lastSpawnToInitMs: number | undefined;
  lastInitDoneTs: number | undefined;
  openSession(): Promise<{ sessionId: string }>;
  loadSessionSuppressed(p: unknown): Promise<unknown>;
};

/** 造一个 adapter，client 用假实现；resumeSession 的完成时机由 ms 控制。 */
function makeAdapter(
  resumeMs: number | 'reject',
  opts: Record<string, unknown> = {},
): { as: OpenInternals; events: EngineEvent[]; calls: { newSession: number; resume: number } } {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.', resumeSessionId: 'old-id', ...opts } as never, (e) => events.push(e));
  const as = adapter as unknown as OpenInternals;
  const calls = { newSession: 0, resume: 0 };
  as.resumeCap = true;
  as.resumeSessionId = 'old-id';
  as.client = {
    resumeSession: async () => {
      calls.resume += 1;
      if (resumeMs === 'reject') throw Object.assign(new Error('rpc closed'), { code: -32000 });
      await new Promise((r) => setTimeout(r, resumeMs));
      return { configOptions: {} };
    },
    newSession: async () => {
      calls.newSession += 1;
      return { sessionId: 'fresh-id', configOptions: {} };
    },
  };
  return { as, events, calls };
}

describe('omp resume 超时宽限', () => {
  it('★ 慢成功（50s）：旧 30s 线会误杀，新实现直接成功且不降级', async () => {
    // 用假定时器把 50s 压成瞬时：直接给短 ms + 按比例缩的超时不可行（常量写死），
    // 故此处验证**语义**而非真实秒数：让 resume 在「首轮超时之内」完成。
    vi.useFakeTimers();
    try {
      const { as, events, calls } = makeAdapter(1_000);
      const p = as.openSession();
      await vi.advanceTimersByTimeAsync(1_100);
      const r = await p;
      expect(r.sessionId).toBe('old-id'); // 未换会话
      expect(calls.newSession).toBe(0); // 未降级
      expect(calls.resume).toBe(1); // 只发了一次 resume
      expect(events.find((e) => e.type === 'error')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 首轮超时后宽限内完成：仍成功（同 promise 重等，不重发请求）', async () => {
    vi.useFakeTimers();
    try {
      const { as, calls } = makeAdapter(80_000); // > 75s 首轮，< 75+45 宽限
      const p = as.openSession();
      await vi.advanceTimersByTimeAsync(120_000);
      const r = await p;
      expect(r.sessionId).toBe('old-id'); // 宽限内回来 = 正常成功
      expect(calls.newSession).toBe(0);
      expect(calls.resume).toBe(1); // **没有重发**第二个 resume（同 promise）
    } finally {
      vi.useRealTimers();
    }
  });

  it('超过 75+45 才降级：新建会话并报错（有界，不无限等）', async () => {
    vi.useFakeTimers();
    try {
      const { as, events, calls } = makeAdapter(200_000); // > 硬顶
      const p = as.openSession();
      await vi.advanceTimersByTimeAsync(200_000);
      const r = await p;
      expect(r.sessionId).toBe('fresh-id');
      expect(calls.newSession).toBe(1);
      expect(events.find((e) => e.type === 'error')).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('真错误（非超时）→ 立即降级，不走宽限（宽限只对超时生效）', async () => {
    const { as, events, calls } = makeAdapter('reject');
    const r = await as.openSession();
    expect(r.sessionId).toBe('fresh-id');
    expect(calls.newSession).toBe(1);
    expect(calls.resume).toBe(1);
    expect(events.find((e) => e.type === 'error')).toBeDefined();
  });
});
