/**
 * ClaudeAdapter「resume 目标缺失」分支回归锚点（2026-09-26 事故）。
 *
 * 真机故障：`engineSessionId` 指向**从未落盘**的 transcript（claude 的 sessionId 由我方
 * 预生成 UUID，CLI 只有真正处理过消息才写文件）→ 每次唤醒 `--resume` 一个不存在的 id →
 * CLI 报 `No conversation found with session ID: …` 后 1.2-1.5s 退出 → 主进程只摘 adapter
 * 不清 id → 循环 20 分钟（由手机端每次打开会话的 warmUp 反复驱动）。
 *
 * 本文件锁两条：
 *  ① 该错误**不落进通用重试链**（code/transient 两条都判不可重试）；
 *  ② 非空会话也走降级分支（旧实现要求 quietResumeFallback，而事故里正是「降级自己产生的
 *     失败回合消息」把那个门槛永久关掉），且必须发 `resumeDowngraded` 让主进程补种。
 *
 * 驱动方式：直接调私有 exit 处理路径（不 spawn 真进程），与既有子代理套件同法。
 */

import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';
import { ClaudeAdapter } from './ClaudeAdapter';
import { classifyTurnError } from '../turnRetry';

type ExitInternals = {
  stderrTail: string[];
  child: unknown;
  promptActive: boolean;
  disposed: boolean;
  spawnProcess(): void;
  handleProcessExit(code: number | null, signal: string | null): void;
  opts: Record<string, unknown>;
};

/** 造一个 adapter 并把「已 spawn 的 child」换成哑对象，避免真起进程。 */
function makeAdapter(opts: Record<string, unknown>): { events: EngineEvent[]; as: ExitInternals } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', ...opts } as never, (e) => events.push(e));
  const as = adapter as unknown as ExitInternals;
  as.spawnProcess = () => {
    /* 不真起进程：下面的 exit 路径只依赖 stderrTail / child 判等 */
  };
  as.child = {}; // 与 exit 回调里的 `this.child !== child` 判等一致
  return { events, as };
}

describe('claude resume 目标缺失：分类与降级', () => {
  it('★ 分类：该错误判不可重试（code 与 transient 两条都堵）', () => {
    // 旧实现只发 code='process exited unexpectedly'（命中 RETRYABLE_RE 的 process exited）
    // → 排 8 次必死重试链。新实现显式 transient:false + code='conversation not found'。
    const d = classifyTurnError('engine', 'No conversation found with session ID: x', {
      code: 'conversation not found',
      transient: false,
    } as never);
    expect(d.retryable).toBe(false);
    // 对照：旧的 code 形态确实会被判可重试（这就是「必死重试链」的成因）。
    const old = classifyTurnError('engine', 'claude 进程意外退出 (code=1)', { code: 'process exited unexpectedly' } as never);
    expect(old.retryable).toBe(true);
  });

  it('★ 非空会话也降级（旧门槛 quietResumeFallback 不再拦），并发 resumeDowngraded 旗标', () => {
    const { events, as } = makeAdapter({ resumeSessionId: 'stale-id', quietResumeFallback: false });
    as.promptActive = false;
    as.stderrTail.push('No conversation found with session ID: stale-id');
    let respawned = 0;
    as.spawnProcess = () => {
      respawned += 1;
    };
    as.handleProcessExit(1, null);
    expect(respawned).toBe(1); // 换了新 id 重开
    const metaPatch = events.find((e) => e.type === 'session.meta') as
      | { patch: Partial<SessionMeta> & { resumeDowngraded?: boolean } }
      | undefined;
    expect(metaPatch?.patch.engineSessionId).toBeTruthy();
    expect(metaPatch?.patch.resumeDowngraded).toBe(true); // 主进程据此补种
    // 用户可见的错误条：说明发生了什么，而不是干巴巴的「进程意外退出」
    const err = events.find((e) => e.type === 'error') as { code?: string; transient?: boolean } | undefined;
    expect(err?.code).toBe('conversation not found');
    expect(err?.transient).toBe(false);
  });

  it('空会话降级保持静默（无历史可丢，不打扰用户）', () => {
    const { events, as } = makeAdapter({ resumeSessionId: 'stale-id', quietResumeFallback: true });
    as.stderrTail.push('No conversation found with session ID: stale-id');
    as.spawnProcess = () => undefined;
    as.handleProcessExit(1, null);
    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    const patch = (events.find((e) => e.type === 'session.meta') as { patch: Record<string, unknown> } | undefined)?.patch;
    expect(patch?.resumeDowngraded).toBeUndefined(); // 空会话不置旗标（不必补种）
  });

  it('对照：非该错误的普通退出仍走原路径（不误判成降级）', () => {
    const { events, as } = makeAdapter({ resumeSessionId: 'some-id', quietResumeFallback: false });
    as.promptActive = true;
    as.stderrTail.push('some unrelated crash');
    as.spawnProcess = () => undefined;
    as.handleProcessExit(1, null);
    const err = events.find((e) => e.type === 'error') as { code?: string } | undefined;
    expect(err?.code).toBe('process exited unexpectedly');
  });
});
