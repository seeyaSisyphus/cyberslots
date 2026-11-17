/**
 * codex 惰性分叉（lazy fork）回归锚点 —— 2026-10-07 真机事故的根因锁。
 *
 * ## 事故
 *
 * sidechat 创建时由**父进程**执行 `thread/fork`。两个后果（探针 v1/v2/v5 实测）：
 *   · fork 出的线程其 rollout **writer 归执行 fork 的进程** → 分支自己的进程
 *     `thread/resume` 永远撞 `already has an active writer` → 分支降级为整段文本
 *     种子重放（真机实测 469KB）；
 *   · fork 期间的线程级通知打到**父连接**上 → 父会话里冒出一张「幽灵子代理卡」
 *     （真机证据：父会话消息库 10-07 17:49:26 / 17:49:49 两张 `subagent:01a115c4-…`，
 *     id 正是两次 fork 产出的线程 id）。
 *
 * ## 修法与锚点
 *
 * 父进程只采集源（`forkSource`：线程 id + 回合锚点），`thread/fork` 交给**分支
 * 自己的进程**首启执行（`forkFromThreadId`）。本文件钉死：
 *   ① 采集不下发 fork，锚点取 desc 首个**非 inProgress** 回合（父会话忙时不复制半截回合）；
 *   ② 分支首启执行 fork，带 lastTurnId + excludeTurns（载荷瘦身，探针 v7 证实不动历史）；
 *   ③ ID 源定位失败 → 先按 `thread/list` 的 rollout 路径重试，仍失败才降级全新线程 + `resumeDowngraded`。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { createFakeCodexSession, type FakeCodexSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

interface RpcReply {
  result?: Json;
  error?: Error;
}

interface LazyForkHarness {
  session: FakeCodexSession;
  events: EngineEvent[];
  calls: Array<{ id?: number | string; method: string; params?: Json }>;
  reply(method: string, value: RpcReply | RpcReply[]): void;
}

function makeHarness(opts: { forkFromThreadId?: string; forkFromLastTurnId?: string } = {}): LazyForkHarness {
  const replies = new Map<string, RpcReply | RpcReply[]>();
  const session = createFakeCodexSession({
    threadId: 'thread-parent',
    ...opts,
    onRpcRequest: (method) => {
      const configured = replies.get(method);
      if (!configured) return undefined;
      const hit = Array.isArray(configured) ? (configured.length > 1 ? configured.shift() : configured[0]) : configured;
      if (hit?.error) throw hit.error;
      return hit?.result ?? {};
    },
  });
  return {
    session,
    events: session.events,
    calls: session.calls,
    reply: (m, v) => replies.set(m, v),
  };
}

describe('CodexAdapter 惰性分叉 · 源采集', () => {
  it('★ forkSource 取源线程与「desc 首个非 inProgress」回合作锚点，绝不下发 thread/fork', async () => {
    const h = makeHarness();
    await h.session.start();
    h.reply('thread/turns/list', {
      result: { data: [{ id: 'turn-live', status: 'inProgress' }, { id: 'turn-done', status: 'completed' }] },
    });
    const src = await h.session.adapter.forkSource();
    expect(src).toEqual({ threadId: 'thread-parent', lastTurnId: 'turn-done' });
    expect(h.calls.some((c) => c.method === 'thread/fork')).toBe(false);
    const list = h.calls.find((c) => c.method === 'thread/turns/list');
    expect(list?.params).toMatchObject({ threadId: 'thread-parent', sortDirection: 'desc' });
    await h.session.dispose();
  });

  it('★ 源线程零回合（turns/list 全 inProgress 或空）→ lastTurnId 缺省（全量分叉）', async () => {
    const h = makeHarness();
    await h.session.start();
    h.reply('thread/turns/list', { result: { data: [{ id: 'turn-live', status: 'inProgress' }] } });
    expect(await h.session.adapter.forkSource()).toEqual({ threadId: 'thread-parent', lastTurnId: undefined });
    h.reply('thread/turns/list', { result: { data: [] } });
    expect(await h.session.adapter.forkSource()).toEqual({ threadId: 'thread-parent', lastTurnId: undefined });
    await h.session.dispose();
  });

  it('★ 锚点采集失败（旧版无该方法）不致命：仍给源线程，fork 走全量', async () => {
    const h = makeHarness();
    await h.session.start();
    h.reply('thread/turns/list', { error: new Error('Method not found') });
    expect(await h.session.adapter.forkSource()).toEqual({ threadId: 'thread-parent', lastTurnId: undefined });
    await h.session.dispose();
  });

  it('★ 父线程未就绪（start 未完成）→ null（调用方回落历史种子重放）', async () => {
    const h = makeHarness();
    expect(await h.session.adapter.forkSource()).toBeNull();
    await h.session.dispose();
  });
});

describe('CodexAdapter 惰性分叉 · 分支首启执行', () => {
  it('★ 首启执行 thread/fork：带 lastTurnId 锚点与 excludeTurns，回填新线程 id', async () => {
    const h = makeHarness({ forkFromThreadId: 'thread-parent', forkFromLastTurnId: 'turn-done' });
    h.reply('thread/fork', { result: { thread: { id: 'thread-forked' } } });
    const { engineSessionId: id } = await h.session.start();
    expect(id).toBe('thread-forked');
    const fork = h.calls.find((c) => c.method === 'thread/fork');
    expect(fork?.params).toMatchObject({
      threadId: 'thread-parent',
      lastTurnId: 'turn-done',
      excludeTurns: true,
      cwd: '.',
    });
    expect(h.events.some((e) => e.type === 'error')).toBe(false);
    expect(h.events.some((e) => e.type === 'session.meta')).toBe(false);
    await h.session.dispose();
  });

  it('★ 无锚点时不带 lastTurnId（零回合父会话的全量分叉）', async () => {
    const h = makeHarness({ forkFromThreadId: 'thread-parent' });
    h.reply('thread/fork', { result: { thread: { id: 'thread-forked' } } });
    await h.session.start();
    const fork = h.calls.find((c) => c.method === 'thread/fork');
    expect(fork?.params).toMatchObject({ threadId: 'thread-parent', excludeTurns: true });
    expect(fork?.params?.lastTurnId).toBeUndefined();
    await h.session.dispose();
  });

  it('★ ID 源定位失败 → 翻页取 rollout 路径重试成功，不降种也不上报错误', async () => {
    const h = makeHarness({ forkFromThreadId: 'thread-parent', forkFromLastTurnId: 'turn-done' });
    h.reply('thread/fork', [
      { error: new Error('no rollout found for thread id thread-parent') },
      { result: { thread: { id: 'thread-recovered' } } },
    ]);
    h.reply('thread/list', [
      { result: { data: [], nextCursor: 'page-2' } },
      { result: { data: [{ id: 'thread-parent', path: 'C:/Users/me/.codex/sessions/parent.jsonl' }] } },
    ]);
    const { engineSessionId: id } = await h.session.start();
    expect(id).toBe('thread-recovered');
    const forks = h.calls.filter((c) => c.method === 'thread/fork');
    expect(forks).toHaveLength(2);
    expect(forks[1]?.params).toMatchObject({
      threadId: 'thread-parent',
      lastTurnId: 'turn-done',
      path: 'C:/Users/me/.codex/sessions/parent.jsonl',
      excludeTurns: true,
    });
    const lists = h.calls.filter((c) => c.method === 'thread/list');
    expect(lists).toHaveLength(2);
    expect(lists[1]?.params).toMatchObject({ cursor: 'page-2' });
    expect(h.events.some((e) => e.type === 'error' || e.type === 'session.meta')).toBe(false);
    expect(h.calls.some((c) => c.method === 'thread/start')).toBe(false);
    await h.session.dispose();
  });

  it('★ 源不可用且列表无 rollout 路径 → 降级全新线程 + resumeDowngraded + 明确报错', async () => {
    const h = makeHarness({ forkFromThreadId: 'thread-gone' });
    h.reply('thread/fork', { error: new Error('no rollout found for thread id thread-gone') });
    h.reply('thread/start', { result: { thread: { id: 'thread-fresh' } } });
    const { engineSessionId: id } = await h.session.start();
    expect(id).toBe('thread-fresh');
    expect(h.calls.some((c) => c.method === 'thread/start')).toBe(true);
    const meta = h.events.filter((e) => e.type === 'session.meta');
    expect(meta.some((e) => e.patch.resumeDowngraded === true)).toBe(true);
    const errs = h.events.filter((e) => e.type === 'error');
    expect(errs).toHaveLength(1);
    expect(errs[0]?.transient).toBe(false);
    await h.session.dispose();
  });

  it('★ 引擎拒绝方法（-32601）同样降级，且不做过多的路径恢复请求', async () => {
    const h = makeHarness({ forkFromThreadId: 'thread-parent' });
    h.reply('thread/fork', { error: new Error('Method not found: thread/fork') });
    h.reply('thread/start', { result: { thread: { id: 'thread-fresh' } } });
    const { engineSessionId } = await h.session.start();
    expect(engineSessionId).toBe('thread-fresh');
    expect(h.calls.some((c) => c.method === 'thread/list')).toBe(false);
    await h.session.dispose();
  });
});
