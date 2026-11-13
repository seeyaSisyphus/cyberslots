/**
 * SessionManager 远程队列回执（ack 回环）+ markPlanImplemented 回归测试 ——
 * 「手机端假成功」第二批修复：
 *
 * A1. session.enqueue/removeQueued/moveQueued/steerQueued 的 ok 必须代表
 *     「渲染层已实际应用」（桌面队列是唯一权威），而不是「事件已转发」：
 *     - 渲染帧销毁/不可用时立即 reject（不等 5s 超时），RPC 层转错误码让手机走本机兜底；
 *     - 合批被 flushBatch 丢弃时在途操作立即失败；
 *     - 渲染层 remote:queue-op-ack 回执 ok=false 时 reject；
 *     - 回执超时（5s）reject。
 * A2. markPlanImplemented 主进程直写磁盘后必须推送渲染层同步内存标记
 *    （否则渲染层陈旧内存防抖回写会把标记覆盖掉，按钮复活），且幂等。
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';
import type { EngineEventEnvelope, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import type { WebContents } from 'electron';
import { SessionManager } from './SessionManager';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-rq-'));
  dirs.push(state.dir);
});

/** 构造被测对象：8 个构造依赖在本功能路径上零调用，空桩即可（同 checkpoint 测试）。 */
function makeSM(): SessionManager {
  return new SessionManager(
    // workspaces 必须存在：构造函数会跑 sweepWorktreeWorkspaceEntities（读其长度）。
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

type LiveSession = {
  meta: SessionMeta;
  adapter: null;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
};

/** 注入一条会话并**返回它**：需要就地改 `meta` 的用例直接拿返回值，别再二次强转私有 `sessions`。 */
function injectSession(sm: SessionManager, id: string, engine: EngineId): LiveSession {
  const live: LiveSession = {
    meta: metaOf(id, engine),
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  };
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, live);
  return live;
}

function stubTarget(destroyed = false): { wc: WebContents; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  const wc = { isDestroyed: () => destroyed, send } as unknown as WebContents;
  return { wc, send };
}

/** 等 16ms 合批窗口 flush（真实定时器，短等待）。 */
const flushNow = (): Promise<void> => new Promise((r) => setTimeout(r, 40));

/** 从 send spy 里提取最近一次 engine:event 批次中指定类型的 opId。 */
function opIdOf(send: ReturnType<typeof vi.fn>, type: string): string {
  for (const call of send.mock.calls) {
    const [channel, batch] = call as [string, EngineEventEnvelope[]];
    if (channel !== IPC.engineEvent) continue;
    for (const env of batch) {
      if (env.event.type === type) {
        const opId = (env.event as { opId?: string }).opId;
        if (opId) return opId;
      }
    }
  }
  throw new Error(`no ${type} event with opId sent`);
}

describe('SessionManager 远程队列回执（ack = 渲染层已应用）', () => {
  it('渲染层回执 ok 后 enqueueRemote 才 resolve，事件带 opId 与 clientId', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const { wc, send } = stubTarget();
    sm.attach(wc);

    let settled: boolean | undefined;
    const p = sm.enqueueRemote('s1', 'hello', undefined, 'cid-1').then(() => (settled = true));
    await flushNow();
    // flush 后事件已发出，但 ack 未到：Promise 仍未落定（ack ≠ 已转发）。
    expect(settled).toBeUndefined();
    const opId = opIdOf(send, 'remote.enqueue');
    sm.ackRemoteQueueOp(opId, true);
    await p;
    expect(settled).toBe(true);
    // 事件同时携带 clientId（两端同源 id）与 opId（回执关联）。
    const batch = send.mock.calls[0]![1] as EngineEventEnvelope[];
    const ev = batch[0]!.event as { type: string; clientId?: string; opId?: string; text?: string };
    expect(ev).toMatchObject({ type: 'remote.enqueue', clientId: 'cid-1', text: 'hello' });
  });

  it('渲染帧已销毁：立即 reject（不转发、不等超时）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const { wc, send } = stubTarget(true);
    sm.attach(wc);
    await expect(sm.enqueueRemote('s1', 'x')).rejects.toThrow('renderer unavailable');
    expect(send).not.toHaveBeenCalled();
  });

  it('合批 flush 时渲染帧已销毁：在途操作立即失败（不等 5s 超时）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const { wc, send } = stubTarget();
    sm.attach(wc);
    const p = sm.removeRemoteQueued('s1', 'q1');
    // 转发后、flush 前渲染帧销毁（reload 竞态）。
    (wc as unknown as { isDestroyed: () => boolean }).isDestroyed = () => true;
    await expect(p).rejects.toThrow('renderer rejected');
    expect(send).not.toHaveBeenCalled();
  });

  it('渲染层回执 ok=false（如 steer 未命中队列项）→ reject', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const { wc, send } = stubTarget();
    sm.attach(wc);
    const p = sm.steerRemoteQueued('s1', 'missing', 'text');
    const assertion = expect(p).rejects.toThrow('renderer rejected');
    await flushNow();
    sm.ackRemoteQueueOp(opIdOf(send, 'remote.steer'), false);
    await assertion;
  });

  it('回执超时（5s）reject', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const { wc } = stubTarget();
    sm.attach(wc);
    const p = sm.moveRemoteQueued('s1', 'q1', 0);
    const assertion = expect(p).rejects.toThrow('renderer ack timeout');
    await vi.advanceTimersByTimeAsync(5_100);
    await assertion;
  });

  it('未知 opId 的回执静默忽略（幂等）', () => {
    const sm = makeSM();
    expect(() => sm.ackRemoteQueueOp('no-such-op', true)).not.toThrow();
  });
});

describe('SessionManager.markPlanImplemented（远程标记已实施）', () => {
  type TextMessage = Extract<UnifiedMessage, { kind: 'text' }>;
  const planMsg = (id: string): TextMessage => ({
    kind: 'text',
    id,
    turnId: 1,
    text: 'plan',
    streaming: false,
    createdAt: 1,
    planDoc: true,
  });

  function writeMessages(id: string, messages: UnifiedMessage[]): void {
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify(messages), 'utf8');
  }

  it('await 落盘 + 推送渲染层同步内存标记', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    writeMessages('s1', [planMsg('m1')]);
    const { wc, send } = stubTarget();
    sm.attach(wc);

    const changed = await sm.markPlanImplemented('s1', 'm1');

    expect(changed).toBe(true);
    // 磁盘已是新值（await 语义，同 undo 修复）。
    const raw = JSON.parse(readFileSync(join(state.dir, 'messages', 's1.json'), 'utf8')) as UnifiedMessage[];
    expect(raw[0]).toMatchObject({ id: 'm1', planImplemented: true });
    // 渲染层收到同步事件（防陈旧内存回写覆盖）。
    expect(send).toHaveBeenCalledWith(IPC.sessionPlanImplemented, { sessionId: 's1', messageId: 'm1' });
  });

  it('幂等：已标记/消息不存在返回 false 且不再写盘发事件', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    writeMessages('s1', [{ ...planMsg('m1'), planImplemented: true }]);
    const { wc, send } = stubTarget();
    sm.attach(wc);

    expect(await sm.markPlanImplemented('s1', 'm1')).toBe(false);
    expect(await sm.markPlanImplemented('s1', 'no-such')).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('SessionManager.markRead（已读同时清除被打断标记）', () => {
  it('清 unread 与 interrupted，并回推渲染层元数据补丁', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's1', 'kimi');
    live.meta.unread = true;
    live.meta.interrupted = { at: 123 };
    const { wc, send } = stubTarget();
    sm.attach(wc);

    sm.markRead('s1');
    await flushNow();

    expect(live.meta.unread).toBe(false);
    expect(live.meta.interrupted).toBeUndefined();
    expect(send).toHaveBeenCalledWith(
      IPC.engineEvent,
      expect.arrayContaining([
        expect.objectContaining({
          event: expect.objectContaining({
            type: 'session.meta',
            patch: expect.objectContaining({ unread: false, interrupted: undefined }),
          }),
        }),
      ]),
    );
  });

  it('keepInterrupted: true 时仅清 unread，保留 interrupted 标记与投递包字段豁免', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const live = (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get('s1')!;
    live.meta.unread = true;
    live.meta.interrupted = { at: 456 };
    const { wc, send } = stubTarget();
    sm.attach(wc);

    sm.markRead('s1', { keepInterrupted: true });
    await flushNow();

    expect(live.meta.unread).toBe(false);
    expect(live.meta.interrupted).toEqual({ at: 456 });
    const batch = send.mock.calls.find((c) => c[0] === IPC.engineEvent)?.[1] as Array<{
      event: { type: string; patch?: Record<string, unknown> };
    }>;
    const metaEvt = batch?.find((item) => item.event.type === 'session.meta');
    expect(metaEvt?.event.patch).toEqual({ unread: false });
    expect('interrupted' in (metaEvt?.event.patch ?? {})).toBe(false);
  });
});
