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

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { createFakeClaudeSession, type FakeClaudeSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { classifyTurnError } from '../turnRetry';

const sessions: FakeClaudeSession[] = [];

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose();
});

describe('claude resume 目标缺失：分类与降级', () => {
  it('★ 分类：该错误判不可重试（code 与 transient 两条都堵）', () => {
    // 旧实现只发 code='process exited unexpectedly'（命中 RETRYABLE_RE 的 process exited）
    // → 排 8 次必死重试链。新实现显式 transient:false + code='conversation not found'。
    const d = classifyTurnError('engine', 'No conversation found with session ID: x', {
      code: 'conversation not found',
      transient: false,
    });
    expect(d.retryable).toBe(false);
    // 对照：旧的 code 形态确实会被判可重试（这就是「必死重试链」的成因）。
    const old = classifyTurnError('engine', 'claude 进程意外退出 (code=1)', { code: 'process exited unexpectedly' });
    expect(old.retryable).toBe(true);
  });

  it('★ 非空会话也降级（旧门槛 quietResumeFallback 不再拦），并发 resumeDowngraded 旗标', async () => {
    const session = createFakeClaudeSession({ resumeSessionId: 'stale-id', quietResumeFallback: false });
    sessions.push(session);
    await session.start();
    const proc = session.process()!;
    proc.pushStderr('No conversation found with session ID: stale-id\n');
    await Promise.resolve();
    proc.emitExit(1, null);
    expect(session.spawnCalls).toHaveLength(2); // 换了新 id 重开
    expect(session.spawnCalls[1]?.args).toContain('--session-id');
    expect(session.spawnCalls[1]?.args).not.toContain('stale-id');
    const metaPatch = session.events.find(
      (e): e is Extract<EngineEvent, { type: 'session.meta' }> => e.type === 'session.meta',
    );
    expect(metaPatch?.patch.engineSessionId).toBeTruthy();
    expect(metaPatch?.patch.resumeDowngraded).toBe(true); // 主进程据此补种
    // 用户可见的错误条：说明发生了什么，而不是干巴巴的「进程意外退出」
    const err = session.events.find((e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error');
    expect(err?.code).toBe('conversation not found');
    expect(err?.transient).toBe(false);
  });

  it('空会话降级保持静默（无历史可丢，不打扰用户）', async () => {
    const session = createFakeClaudeSession({ resumeSessionId: 'stale-id', quietResumeFallback: true });
    sessions.push(session);
    await session.start();
    const proc = session.process()!;
    proc.pushStderr('No conversation found with session ID: stale-id\n');
    await Promise.resolve();
    proc.emitExit(1, null);
    expect(session.events.find((e) => e.type === 'error')).toBeUndefined();
    const metaPatch = session.events.find(
      (e): e is Extract<EngineEvent, { type: 'session.meta' }> => e.type === 'session.meta',
    );
    expect(metaPatch?.patch.resumeDowngraded).toBeUndefined(); // 空会话不置旗标（不必补种）
  });

  it('对照：非该错误的普通退出仍走原路径（不误判成降级）', async () => {
    const session = createFakeClaudeSession({ resumeSessionId: 'some-id', quietResumeFallback: false });
    sessions.push(session);
    const turn = session.adapter.prompt('hi');
    await new Promise<void>((r) => setImmediate(r));
    const proc = session.process()!;
    proc.pushStderr('some unrelated crash\n');
    await Promise.resolve();
    proc.emitExit(1, null);
    await turn;
    const err = session.events.find((e): e is Extract<EngineEvent, { type: 'error' }> => e.type === 'error');
    expect(err?.code).toBe('process exited unexpectedly');
  });
});
