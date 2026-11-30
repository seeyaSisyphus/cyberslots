// @vitest-environment jsdom
/**
 * promptDelivery 单测 — 覆盖单一在途判据与异步权威 deliverOrQueuePromptImpl 全部出口。
 */
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTOMATED_PROMPT_BLOCKED, type SessionMeta, type WebDebugCard } from '@shared/types';
import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { executeComposerSend } from '../components/composer/composerSendAction';
import SideChatPanel from '../components/SideChatPanel';
import { translate } from '../i18n';
import { resetQueueDispatchForTest, useChatStore } from './chatStore';
import { bindOutboxSnapshotListener } from './outboxBridge';
import {
  deliverOrQueuePromptImpl,
  isPromptInFlightFlags,
  isSessionPromptInFlight,
  shouldQueuePrompt,
  type PromptDeliveryStore,
} from './promptDelivery';
import { useToastStore } from './toastStore';
import { useTrustStore } from './trustStore';

const SID = 's-delivery';

function makeMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'omp',
    title: 'Delivery Test',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...overrides,
  };
}

function makeStore(overrides: Partial<PromptDeliveryStore> = {}) {
  const sendPromptTo = vi.fn(async () => undefined);
  const enqueueTo = vi.fn(async () => true);
  const state: PromptDeliveryStore = {
    sessions: [makeMeta()],
    sending: {},
    dispatching: {},
    undoing: {},
    queues: {},
    sendPromptTo,
    enqueueTo,
    ...overrides,
  };
  return { state, get: () => state, sendPromptTo, enqueueTo };
}

beforeEach(() => {
  useToastStore.setState({ active: null });
  useTrustStore.setState({ pendingTrust: null });
});

afterEach(() => {
  useToastStore.setState({ active: null });
  useTrustStore.setState({ pendingTrust: null });
});

describe('promptDelivery · 在途判据与统一异步投递/排队入口', () => {
  it('isPromptInFlightFlags：仅 running/awaiting/sending/dispatching/undoing 判在途，starting/idle/error 不拦', () => {
    expect(isPromptInFlightFlags({ status: 'idle' })).toBe(false);
    expect(isPromptInFlightFlags({ status: 'error' })).toBe(false);
    expect(isPromptInFlightFlags({ status: 'starting' })).toBe(false);
    expect(isPromptInFlightFlags({ status: 'running' })).toBe(true);
    expect(isPromptInFlightFlags({ status: 'awaiting' })).toBe(true);
    expect(isPromptInFlightFlags({ status: 'idle', sending: true })).toBe(true);
    expect(isPromptInFlightFlags({ status: 'idle', dispatching: true })).toBe(true);
    expect(isPromptInFlightFlags({ status: 'idle', undoing: true })).toBe(true);
  });

  it('shouldQueuePrompt：在途 OR 队列非空均要求入队；空闲且队空直接发送', () => {
    const idle = makeStore().state;
    expect(isSessionPromptInFlight(idle, SID)).toBe(false);
    expect(shouldQueuePrompt(idle, SID)).toBe(false);

    const queued = makeStore({ queues: { [SID]: [{ id: 'q1', text: 'first' }] } }).state;
    expect(isSessionPromptInFlight(queued, SID)).toBe(false);
    expect(shouldQueuePrompt(queued, SID)).toBe(true);

    const undoing = makeStore({ undoing: { [SID]: true } }).state;
    expect(isSessionPromptInFlight(undoing, SID)).toBe(true);
    expect(shouldQueuePrompt(undoing, SID)).toBe(true);
  });

  it('空闲且队空 → 等待 sendPromptTo(..., "dispatch") 受理后才返回 sent，4 类调试卡均完整透传', async () => {
    const kinds: WebDebugCard['kind'][] = ['console', 'network', 'storage', 'mixed'];
    for (const kind of kinds) {
      const card: WebDebugCard = { kind, url: 'https://demo-app.example.com', n: 5, prompt: `check-${kind}` };
      let resolveSend!: () => void;
      const sendPromptTo = vi.fn(() => new Promise<void>((r) => { resolveSend = r; }));
      const { get, enqueueTo } = makeStore({ sendPromptTo });

      let settled: string | undefined;
      const p = deliverOrQueuePromptImpl(get, SID, {
        text: `raw ${kind} report`,
        attachments: ['/tmp/a.png'],
        webDebugCard: card,
      }).then((r) => {
        settled = r;
        return r;
      });

      await Promise.resolve();
      // 未 settle 前绝不提前返回 sent
      expect(settled).toBeUndefined();
      resolveSend();
      const outcome = await p;

      expect(outcome).toBe('sent');
      expect(enqueueTo).not.toHaveBeenCalled();
      expect(sendPromptTo).toHaveBeenCalledWith(
        SID,
        `raw ${kind} report`,
        ['/tmp/a.png'],
        undefined,
        undefined,
        card,
        undefined,
        'dispatch',
        undefined,
      );
    }
  });

  it('starting 且无在途/无排队 → 直发 sendPromptTo（主进程等启动完自动投递）', async () => {
    const { get, sendPromptTo, enqueueTo } = makeStore({
      sessions: [makeMeta({ status: 'starting' })],
    });
    expect(await deliverOrQueuePromptImpl(get, SID, { text: 'hello' })).toBe('sent');
    expect(sendPromptTo).toHaveBeenCalledTimes(1);
    expect(enqueueTo).not.toHaveBeenCalled();
  });

  it('在途（running/awaiting/sending/dispatching/undoing）入队不带 resumeHeldQueue；空闲但队列非空带 resumeHeldQueue', async () => {
    const card: WebDebugCard = { kind: 'network', url: 'https://demo-app.example.com', n: 22 };
    const inFlightCases: Array<Partial<PromptDeliveryStore>> = [
      { sessions: [makeMeta({ status: 'running' })] },
      { sessions: [makeMeta({ status: 'awaiting' })] },
      { sending: { [SID]: true } },
      { dispatching: { [SID]: true } },
      { undoing: { [SID]: true } },
    ];

    for (const patch of inFlightCases) {
      useToastStore.setState({ active: null });
      const { get, sendPromptTo, enqueueTo } = makeStore(patch);
      const outcome = await deliverOrQueuePromptImpl(get, SID, {
        text: 'network dump',
        attachments: ['/tmp/shot.png'],
        webDebugCard: card,
      });
      expect(outcome).toBe('queued');
      expect(sendPromptTo).not.toHaveBeenCalled();
      expect(enqueueTo).toHaveBeenCalledWith(SID, 'network dump', ['/tmp/shot.png'], undefined, { webDebugCard: card });
      expect(useToastStore.getState().active?.message).toBe(translate('queueAddedToast'));
    }

    // 空闲但队列非空（如停止闩锁扣留旧队首）→ 带 resumeHeldQueue: true 解除闩锁按 FIFO 推进
    useToastStore.setState({ active: null });
    const idleQueued = makeStore({ queues: { [SID]: [{ id: 'q0', text: 'earlier' }] } });
    expect(
      await deliverOrQueuePromptImpl(idleQueued.get, SID, {
        text: 'network dump',
        attachments: ['/tmp/shot.png'],
        webDebugCard: card,
      }),
    ).toBe('queued');
    expect(idleQueued.sendPromptTo).not.toHaveBeenCalled();
    expect(idleQueued.enqueueTo).toHaveBeenCalledWith(SID, 'network dump', ['/tmp/shot.png'], undefined, {
      webDebugCard: card,
      resumeHeldQueue: true,
    });
    expect(useToastStore.getState().active?.message).toBe(translate('queueAddedToast'));
  });

  it('enqueueTo 返回 false 或抛错时返回 failed 且绝不弹 queued Toast', async () => {
    const hFalse = makeStore({
      sessions: [makeMeta({ status: 'running' })],
      enqueueTo: vi.fn(async () => false),
    });
    expect(await deliverOrQueuePromptImpl(hFalse.get, SID, { text: 'full' })).toBe('failed');
    expect(useToastStore.getState().active).toBeNull();

    const hReject = makeStore({
      sessions: [makeMeta({ status: 'running' })],
      enqueueTo: vi.fn(async () => {
        throw new Error('Queue limit reached (200 messages)');
      }),
    });
    expect(await deliverOrQueuePromptImpl(hReject.get, SID, { text: 'overflow' })).toBe('failed');
    expect(useToastStore.getState().active?.kind).toBe('error');
    expect(useToastStore.getState().active?.message).toBe('Queue limit reached (200 messages)');
  });

  it('支持自定义 queuedMessage 与显式静音 queuedMessage: false', async () => {
    const { get } = makeStore({ sessions: [makeMeta({ status: 'running' })] });
    await deliverOrQueuePromptImpl(get, SID, { text: 'a', queuedMessage: '自定义排队提示' });
    expect(useToastStore.getState().active?.message).toBe('自定义排队提示');

    useToastStore.setState({ active: null });
    await deliverOrQueuePromptImpl(get, SID, { text: 'b', queuedMessage: false });
    expect(useToastStore.getState().active).toBeNull();
  });

  it('已归档会话阻止 user 来源并弹 error Toast，auto/cron 来源不被归档门拦截', async () => {
    const { get, sendPromptTo, enqueueTo } = makeStore({
      sessions: [makeMeta({ archived: true, status: 'running' })],
    });
    expect(await deliverOrQueuePromptImpl(get, SID, { text: 'blocked' })).toBe('blocked');
    expect(sendPromptTo).not.toHaveBeenCalled();
    expect(enqueueTo).not.toHaveBeenCalled();
    expect(useToastStore.getState().active?.kind).toBe('error');
    expect(useToastStore.getState().active?.message).toBe(translate('inputArchived'));

    useToastStore.setState({ active: null });
    expect(await deliverOrQueuePromptImpl(get, SID, { text: 'auto job', origin: 'auto' })).toBe('queued');
    expect(enqueueTo).toHaveBeenCalledWith(SID, 'auto job', undefined, undefined, { source: 'auto' });

    useToastStore.setState({ active: null });
    expect(await deliverOrQueuePromptImpl(get, SID, { text: 'cron job', origin: 'cron' })).toBe('queued');
    expect(enqueueTo).toHaveBeenCalledWith(SID, 'cron job', undefined, undefined, { source: 'cron' });
  });

  it('直发 sendPromptTo 异步抛错时返回 failed（绝不返回 sent）并弹 error Toast', async () => {
    const { get } = makeStore({
      sendPromptTo: vi.fn(async () => {
        throw new Error('boom-ipc');
      }),
    });
    expect(await deliverOrQueuePromptImpl(get, SID, { text: 'fail' })).toBe('failed');
    expect(useToastStore.getState().active?.kind).toBe('error');
    expect(useToastStore.getState().active?.message).toBe('boom-ipc');
  });

  it('直发命中 UNTRUSTED_WORKSPACE 时唤起信任确认框并返回 blocked（不弹原始 error Toast）', async () => {
    const { get } = makeStore({
      sendPromptTo: vi.fn(async () => {
        throw new Error('UNTRUSTED_WORKSPACE');
      }),
    });
    expect(await deliverOrQueuePromptImpl(get, SID, { text: 'need trust' })).toBe('blocked');
    expect(useTrustStore.getState().pendingTrust).toMatchObject({ engine: 'omp', cwd: '/tmp/proj' });
    expect(useToastStore.getState().active).toBeNull();
  });

  it('真实 chatStore：主进程早期拒绝（undoing/compacting/worktree）清除乐观气泡并返回 failed', async () => {
    const prevApi = window.cyberslots;
    const origEnqueue = useChatStore.getState().enqueueTo;
    try {
      window.cyberslots = {
        ...prevApi,
        sessionPrompt: vi.fn(async () => {
          throw new Error('Session is being rolled back — please wait');
        }),
      } as unknown as typeof window.cyberslots;
      useChatStore.setState({
        sessions: [makeMeta({ status: 'idle' })],
        sending: {},
        dispatching: {},
        undoing: {},
        queues: {},
        pendingMessages: {},
        ui: { [SID]: { messages: [], models: { current: 'm', available: [] }, modes: { current: 'default', available: [], planMode: false }, commands: [] } },
      });

      const outcome = await useChatStore.getState().deliverOrQueuePrompt(SID, { text: 'early reject test' });
      expect(outcome).toBe('failed');
      expect(useChatStore.getState().pendingMessages[SID] ?? []).toEqual([]);
      expect(useToastStore.getState().active?.kind).toBe('error');
    } finally {
      window.cyberslots = prevApi;
      useChatStore.setState({ enqueueTo: origEnqueue, pendingMessages: {}, sessions: [], ui: {} });
    }
  });

  it('真实 chatStore：auto/cron 初态空闲但主进程复验转忙（AUTOMATED_PROMPT_BLOCKED）→ 撤乐观气泡并如实返回 queued/failed，绝不伪报 sent', async () => {
    const prevApi = window.cyberslots;
    const origEnqueue = useChatStore.getState().enqueueTo;
    try {
      window.cyberslots = {
        ...prevApi,
        sessionPrompt: vi.fn(async () => {
          throw new Error(`${AUTOMATED_PROMPT_BLOCKED}: session ${SID} is running`);
        }),
      } as unknown as typeof window.cyberslots;

      // 1) 回退入队成功 → 返回 'queued' 且无残留乐观气泡
      const enqueueOk = vi.fn(async () => true);
      useChatStore.setState({
        sessions: [makeMeta({ status: 'idle' })],
        sending: {},
        dispatching: {},
        undoing: {},
        queues: {},
        pendingMessages: {},
        ui: { [SID]: { messages: [], models: { current: 'm', available: [] }, modes: { current: 'default', available: [], planMode: false }, commands: [] } },
        enqueueTo: enqueueOk as never,
      });
      const outOk = await useChatStore.getState().deliverOrQueuePrompt(SID, { text: 'cron task', origin: 'cron' });
      expect(outOk).toBe('queued');
      expect(enqueueOk).toHaveBeenCalledWith(SID, 'cron task', undefined, undefined, { source: 'cron' });
      expect(useChatStore.getState().pendingMessages[SID] ?? []).toEqual([]);

      // 2) 回退入队返回 false → 返回 'failed'（绝不伪报 'sent' 或 'queued'）
      useToastStore.setState({ active: null });
      const enqueueFail = vi.fn(async () => false);
      useChatStore.setState({ enqueueTo: enqueueFail as never, pendingMessages: {} });
      const outFail = await useChatStore.getState().deliverOrQueuePrompt(SID, { text: 'auto task', origin: 'auto' });
      expect(outFail).toBe('failed');
      expect(enqueueFail).toHaveBeenCalledWith(SID, 'auto task', undefined, undefined, { source: 'auto' });
      expect(useChatStore.getState().pendingMessages[SID] ?? []).toEqual([]);
      expect(useToastStore.getState().active).toBeNull();
    } finally {
      window.cyberslots = prevApi;
      useChatStore.setState({ enqueueTo: origEnqueue, pendingMessages: {}, sessions: [], ui: {} });
    }
  });

  it('桌面主输入链（executeComposerSend + SideChatPanel）在停止后空闲但已有排队项时严守 FIFO，绝不绕过旧队首裸发', async () => {
    vi.useFakeTimers();
    const prevApi = window.cyberslots;
    const prevRO = globalThis.ResizeObserver;
    const dispatched: string[] = [];
    const directPrompts: string[] = [];
    const dbl = new OutboxIpcTestDouble({
      readSessionGate: (sessionId) => {
        const st = useChatStore.getState();
        const m = st.sessions.find((s) => s.id === sessionId);
        if (!m) return { exists: false };
        return {
          exists: true,
          status: m.status,
          archived: m.archived === true,
          isDispatching: !!st.dispatching[sessionId],
        };
      },
      prompt: async (_sid, text, _a, _e, _u, _o, _x, _ack, _skip, _cmd, onAccepted) => {
        dispatched.push(text);
        onAccepted?.();
        return { delivered: true };
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      class FakeResizeObserver {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
      globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
      resetQueueDispatchForTest();
      dbl.installOnWindow({
        sessionPrompt: vi.fn(async (req: { text?: string; displayText?: string }) => {
          directPrompts.push(req.displayText ?? req.text ?? '');
          return { delivered: true };
        }),
        attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,AAA='),
      });
      bindOutboxSnapshotListener(useChatStore.setState);

      // 1) 主 Composer（executeComposerSend）：停止后 idle + 旧队首 q-comp-1 → 提交 q-comp-2 走 FIFO 恢复，q-comp-1 必先于 q-comp-2 派发
      dbl.seed(SID, [{ id: 'q-comp-1', text: 'earlier-composer-head' }]);
      dbl.onUserCancel(SID);
      useChatStore.setState({
        sessions: [makeMeta({ status: 'idle' })],
        activeSessionId: SID,
        queues: dbl.snapshot(),
        sending: {},
        dispatching: {},
        undoing: {},
        cancelling: {},
        pendingMessages: {},
        settings: { language: 'zh' } as never,
        ui: { [SID]: { messages: [], models: { current: 'm', available: [] }, modes: { current: 'default', available: [], planMode: false }, commands: [] } },
      });

      executeComposerSend({
        sessionId: SID,
        archived: false,
        chipRef: { current: null },
        text: 'new-from-composer',
        attachments: [],
        selections: [],
        goalMode: false,
        inFlight: false,
        undoing: false,
        goalLiveEdit: false,
        ctxFull: false,
        injectable: false,
        setText: vi.fn(),
        setAttachments: vi.fn(),
        setGoalMode: vi.fn(),
        setCtxFullOpen: vi.fn(),
        collapseExpanded: vi.fn(),
        t: (k) => String(k),
      });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      // 不得绕过队列直调 sessionPrompt
      expect(directPrompts).toEqual([]);
      expect((useChatStore.getState().queues[SID] ?? []).map((q) => q.text)).toEqual([
        'earlier-composer-head',
        'new-from-composer',
      ]);

      await vi.advanceTimersByTimeAsync(600);
      expect(dbl.isUserStopped(SID)).toBe(false);
      expect(dispatched).toEqual(['earlier-composer-head']);

      dbl.applyEngineEvent(SID, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      await vi.advanceTimersByTimeAsync(600);
      expect(dispatched).toEqual(['earlier-composer-head', 'new-from-composer']);

      // 2) SideChatPanel：同样在停止后 idle + 旧队首 q-side-1 → 提交新消息严守 FIFO，绝不直发插队
      const sideId = 's-sidechat-fifo';
      dbl.seed(sideId, [{ id: 'q-side-1', text: 'earlier-sidechat-head' }]);
      dbl.onUserCancel(sideId);
      useChatStore.setState({
        sessions: [makeMeta({ id: sideId, status: 'idle', sidechat: true })],
        queues: dbl.snapshot(),
        sending: {},
        dispatching: {},
        undoing: {},
        cancelling: {},
        drafts: {},
        draftAttachments: {},
        composerDrafts: {},
        ui: { [sideId]: { messages: [], models: { current: 'm', available: [] }, modes: { current: 'default', available: [], planMode: false }, commands: [] } },
      });
      await act(async () => {
        root.render(React.createElement(SideChatPanel, { sessionId: sideId, width: 400 }));
      });
      const ta = host.querySelector<HTMLTextAreaElement>('textarea')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(ta, 'new-from-sidechat');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
      await act(async () => {
        sendBtn.click();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(directPrompts).toEqual([]);
      await vi.advanceTimersByTimeAsync(600);
      expect(dbl.isUserStopped(sideId)).toBe(false);
      expect(dispatched).toEqual(['earlier-composer-head', 'new-from-composer', 'earlier-sidechat-head']);

      dbl.applyEngineEvent(sideId, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
      await vi.advanceTimersByTimeAsync(600);
      expect(dispatched).toEqual([
        'earlier-composer-head',
        'new-from-composer',
        'earlier-sidechat-head',
        'new-from-sidechat',
      ]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      dbl.dispose();
      resetQueueDispatchForTest();
      globalThis.ResizeObserver = prevRO;
      window.cyberslots = prevApi;
      useChatStore.setState({ pendingMessages: {}, sessions: [], queues: {}, ui: {} });
      vi.useRealTimers();
    }
  });
});
