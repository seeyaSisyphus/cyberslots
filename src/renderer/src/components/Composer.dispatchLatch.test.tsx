// @vitest-environment jsdom
/**
 * Composer 发送 → ack:'dispatch' → session.status:'running' 衔接期间按钮无闪回回归测试：
 * 1. 点击发送后立即显示黑底停止按钮（aria-label="停止"）；
 * 2. sessionPrompt 返回 { delivered: true }（ack:'dispatch'）清掉 sending 时，即使此时
 *    meta.status 仍为 'idle'（模拟 omp 9ms 起回合 + 合批窗口空隙），按钮仍必须保持
 *    黑底停止按钮，不得闪回「发送」箭头按钮，也不得降级为 spinner；
 * 3. 当 session.status='running' 随后抵达时平滑接管并清掉 dispatchAcked；
 * 4. 回合结束（turn.ended + session.status:'idle'）或未入回合中止（session.dispatching:false）
 *    均正确恢复发送按钮；
 * 5. 仅外部 dispatching=true（cron/远程，无本端 sending/dispatchAcked）仍保持 !busy 走 spinner。
 */
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { applyEnvelope, resetQueueDispatchForTest, useChatStore } from '../store/chatStore';
import { resetDesktopEnvelopeCursorsForTest } from '../store/desktopEventProjector';
import Composer from './Composer';

const SID = 's-composer-dispatch-latch';
const roots: Root[] = [];

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

function makeSession(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'omp',
    title: 'omp flash test',
    cwd: '/tmp/omp-flash',
    chatMode: 'work',
    modelId: 'deepseek/deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    capabilities: { goal: false, swarm: false, tower: false } as never,
    ...over,
  };
}

function mountComposer(onCommit?: () => void, initialGoalMode = false): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <Profiler id="composer-dispatch-latch" onRender={() => onCommit?.()}>
        <Composer key={SID} sessionId={SID} initialGoalMode={initialGoalMode} />
      </Profiler>,
    );
  });
  return { container, root };
}

function getActionButton(container: HTMLElement): { stop: HTMLButtonElement | null; send: HTMLButtonElement | null } {
  return {
    stop: container.querySelector<HTMLButtonElement>('button[aria-label="停止"]'),
    send: container.querySelector<HTMLButtonElement>('button[aria-label="发送"]'),
  };
}

describe('Composer 发送/停止按钮在 dispatch ack 衔接期不闪回', () => {
  beforeEach(() => {
    resetDesktopEnvelopeCursorsForTest();
    resetQueueDispatchForTest();
  });

  afterEach(() => {
    for (const r of roots.splice(0)) act(() => r.unmount());
    document.body.innerHTML = '';
  });

  it('★ send -> ack:dispatch -> status:running -> idle 全程无闪回，dispatching-only 仍不抢占停止钮', async () => {
    let resolvePrompt!: (v: { delivered: boolean }) => void;
    const sessionPromptMock = vi.fn(
      () =>
        new Promise<{ delivered: boolean }>((res) => {
          resolvePrompt = res;
        }),
    );
    Reflect.set(
      window,
      'cyberslots',
      new Proxy(
        {
          sessionPrompt: sessionPromptMock,
          sessionEnqueuePrompt: vi.fn(async () => ({ id: 'q1' })),
          sessionCancel: vi.fn(async () => ({})),
          sessionMarkRead: vi.fn(async () => undefined),
          sessionMessagesGet: vi.fn(async () => []),
          sessionChangesList: vi.fn(async () => []),
          ompCatalogGet: vi.fn(async () => ({ models: [] })),
          onAntigravityAccountsUpdated: vi.fn(() => () => undefined),
        },
        {
          get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
        },
      ),
    );

    useChatStore.setState({
      settings: { language: 'zh', sendKey: 'enter', engineOrder: ['omp'] } as never,
      sessions: [makeSession({ status: 'idle' })],
      activeSessionId: SID,
      drafts: { [SID]: 'hello omp' },
      draftAttachments: {},
      selections: {},
      ui: {
        [SID]: {
          messages: [],
          models: { current: 'deepseek/deepseek-flash', available: ['deepseek/deepseek-flash'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
          usage: { used: 0, size: 0 },
        },
      },
      pendingMessages: {},
      goals: {},
      efforts: {},
      sending: {},
      cancelling: {},
      dispatching: {},
      dispatchAcked: {},
      undoing: {},
      queues: {},
      composerDrafts: {},
      pendingComposerFiles: {},
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      dshCatalog: null,
      piModels: [],
    } as never);

    let trackingCommits = false;
    const committedFrames: Array<{ hasStop: boolean; hasSend: boolean; hasSpin: boolean; sending: boolean; acked: boolean; status?: string }> = [];
    const { container } = mountComposer(() => {
      if (!trackingCommits) return;
      const btns = getActionButton(container);
      const st = useChatStore.getState();
      committedFrames.push({
        hasStop: btns.stop !== null,
        hasSend: btns.send !== null,
        hasSpin: container.querySelector('.brand-sparkle') !== null,
        sending: !!st.sending[SID],
        acked: !!st.dispatchAcked?.[SID],
        status: st.sessions.find((m) => m.id === SID)?.status,
      });
    });

    // 观察发送后的每一次 store 变更与每一次 React 提交帧，断言衔接期间黑底停止按钮一次都没丢失。
    const storeTimeline: Array<{ sending: boolean; acked: boolean; status?: string }> = [];
    let trackingStore = false;
    const unsub = useChatStore.subscribe((st) => {
      if (!trackingStore) return;
      storeTimeline.push({
        sending: !!st.sending[SID],
        acked: !!st.dispatchAcked?.[SID],
        status: st.sessions.find((m) => m.id === SID)?.status,
      });
    });

    try {
      const initialSend = getActionButton(container).send;
      expect(initialSend).toBeTruthy();

      trackingStore = true;
      trackingCommits = true;
      await act(async () => {
        initialSend!.click();
      });

      expect(sessionPromptMock).toHaveBeenCalledTimes(1);
      expect(useChatStore.getState().sending[SID]).toBe(true);
      expect(getActionButton(container).stop).toBeTruthy();
      expect(getActionButton(container).send).toBeNull();

      // 模拟冷启动 / 启动就绪在 ack 前推来的 starting + idle
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 90,
          event: { type: 'session.status', status: 'starting' },
        });
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 91,
          event: { type: 'session.status', status: 'idle' },
        });
      });

      // 主进程 ack='dispatch' 返回（此时 meta.status 仍为 'idle'，模拟 omp agent_start 尚未回传）
      await act(async () => {
        resolvePrompt({ delivered: true });
      });

      const afterAckState = useChatStore.getState();
      expect(afterAckState.sending[SID]).toBe(false);
      expect(afterAckState.dispatchAcked?.[SID]).toBe(true);
      expect(afterAckState.sessions.find((m) => m.id === SID)?.status).toBe('idle');
      const stopDuringGap = getActionButton(container).stop;
      expect(stopDuringGap, 'ack 回执后即使 status 仍为 idle 也必须保持停止按钮').toBeTruthy();
      expect(stopDuringGap!.className).toContain('bg-ink');
      expect(getActionButton(container).send).toBeNull();
      expect(container.querySelector('.brand-sparkle')).toBeNull();

      // 模拟 OMP approvalMode 重启在 ack 后、running 前发出的 idle，也不得打掉停止钮
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 95,
          event: { type: 'session.status', status: 'idle' },
        });
      });
      expect(useChatStore.getState().dispatchAcked?.[SID]).toBe(true);
      expect(getActionButton(container).stop).toBeTruthy();
      expect(getActionButton(container).send).toBeNull();
      expect(container.querySelector('.brand-sparkle')).toBeNull();

      // 模拟随后 agent_start 产出 session.status: 'running'
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 100,
          event: { type: 'session.status', status: 'running' },
        });
      });

      trackingCommits = false;
      trackingStore = false;

      expect(useChatStore.getState().dispatchAcked?.[SID]).toBeUndefined();
      expect(getActionButton(container).stop).toBeTruthy();
      expect(getActionButton(container).send).toBeNull();

      const firstSendingIdx = storeTimeline.findIndex((s) => s.sending);
      expect(firstSendingIdx).toBeGreaterThanOrEqual(0);
      expect(
        storeTimeline.slice(firstSendingIdx).every((s) => s.sending || s.acked || s.status === 'running'),
      ).toBe(true);
      const firstStopCommit = committedFrames.findIndex((f) => f.hasStop);
      expect(firstStopCommit).toBeGreaterThanOrEqual(0);
      expect(committedFrames.slice(firstStopCommit).length).toBeGreaterThan(0);
      expect(committedFrames.slice(firstStopCommit).every((f) => f.hasStop && !f.hasSend && !f.hasSpin)).toBe(true);

      // 回合结束 → 恢复发送箭头按钮
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 200,
          event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        });
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 201,
          event: { type: 'session.status', status: 'idle' },
        });
      });

      expect(getActionButton(container).stop).toBeNull();
      expect(getActionButton(container).send).toBeTruthy();

      // 仅外部 dispatching=true（cron/远程来源，无本端发送动作）仍显示 spinner 而非停止按钮
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 300,
          event: { type: 'session.dispatching', active: true },
        });
      });
      expect(getActionButton(container).stop).toBeNull();
      expect(getActionButton(container).send).toBeNull();
      expect(container.querySelector('.brand-sparkle')).toBeTruthy();

      // dispatching:false 收尾 → 回到发送按钮；若处于 dispatchAcked 衔接期遇到 pre-turn 错误仅发 dispatching:false 也必须回正
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 301,
          event: { type: 'session.dispatching', active: false },
        });
        useChatStore.setState({ dispatchAcked: { [SID]: true } });
      });
      expect(getActionButton(container).stop).toBeTruthy();
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 302,
          event: { type: 'session.dispatching', active: false },
        });
      });
      expect(getActionButton(container).stop).toBeNull();
      expect(getActionButton(container).send).toBeTruthy();
    } finally {
      unsub();
    }
  });
});

describe('Composer Goal 投递交接闩', () => {
  beforeEach(() => {
    resetDesktopEnvelopeCursorsForTest();
    resetQueueDispatchForTest();
  });

  afterEach(() => {
    for (const r of roots.splice(0)) act(() => r.unmount());
    document.body.innerHTML = '';
  });

  it.each(['before-ack', 'after-ack'] as const)(
    '★ goal-set 应答与 dispatching(false) 的 %s 顺序下均不闪回发送按钮',
    async (dispatchingEndOrder) => {
      let resolveGoal!: () => void;
      const sessionGoalSetMock = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveGoal = resolve;
          }),
      );
      Reflect.set(
        window,
        'cyberslots',
        new Proxy(
          {
            sessionGoalSet: sessionGoalSetMock,
            sessionEnqueuePrompt: vi.fn(async () => ({ id: 'q1' })),
            sessionCancel: vi.fn(async () => ({})),
            sessionMarkRead: vi.fn(async () => undefined),
            sessionMessagesGet: vi.fn(async () => []),
            sessionChangesList: vi.fn(async () => []),
            ompCatalogGet: vi.fn(async () => ({ models: [] })),
            onAntigravityAccountsUpdated: vi.fn(() => () => undefined),
          },
          {
            get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
          },
        ),
      );
      useChatStore.setState({
        settings: { language: 'zh', sendKey: 'enter', engineOrder: ['omp'] } as never,
        sessions: [makeSession({ capabilities: { goal: true, swarm: false, tower: false } as never })],
        activeSessionId: SID,
        drafts: { [SID]: 'finish the goal' },
        draftAttachments: {},
        selections: {},
        ui: {
          [SID]: {
            messages: [],
            models: { current: 'deepseek/deepseek-flash', available: ['deepseek/deepseek-flash'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
            usage: { used: 0, size: 0 },
          },
        },
        pendingMessages: {},
        goals: {},
        efforts: {},
        sending: {},
        cancelling: {},
        dispatching: {},
        dispatchAcked: {},
        undoing: {},
        queues: {},
        composerDrafts: {},
        pendingComposerFiles: {},
        codexCatalog: [],
        kimiModels: [],
        claudeModelLabels: {},
        ompCatalog: null,
        dshCatalog: null,
        piModels: [],
      } as never);

      const { container } = mountComposer(undefined, true);
      const timeline: Array<{ sending: boolean; acked: boolean; status?: string }> = [];
      const unsub = useChatStore.subscribe((st) => {
        timeline.push({
          sending: !!st.sending[SID],
          acked: !!st.dispatchAcked?.[SID],
          status: st.sessions.find((m) => m.id === SID)?.status,
        });
      });
      const feed = (active: boolean): void => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: 100,
          event: { type: 'session.dispatching', active },
        });
      };

      try {
        const createGoal = container.querySelector<HTMLButtonElement>('button[aria-label="创建目标"]');
        expect(createGoal).toBeTruthy();
        await act(async () => {
          createGoal!.click();
        });
        expect(sessionGoalSetMock).toHaveBeenCalledTimes(1);
        expect(useChatStore.getState().sending[SID]).toBe(true);
        expect(getActionButton(container).stop).toBeTruthy();

        await act(async () => feed(true));
        if (dispatchingEndOrder === 'before-ack') {
          await act(async () => feed(false));
          expect(useChatStore.getState().dispatching[SID]).toBeUndefined();
        }

        await act(async () => {
          resolveGoal();
          await Promise.resolve();
        });
        expect(useChatStore.getState().sending[SID]).toBe(false);
        expect(useChatStore.getState().dispatchAcked?.[SID]).toBe(true);
        expect(getActionButton(container).stop).toBeTruthy();
        expect(getActionButton(container).send).toBeNull();
        expect(container.querySelector('.brand-sparkle')).toBeNull();

        if (dispatchingEndOrder === 'after-ack') {
          await act(async () => feed(false));
          expect(useChatStore.getState().dispatchAcked?.[SID]).toBe(true);
          expect(getActionButton(container).stop).toBeTruthy();
          expect(getActionButton(container).send).toBeNull();
        }

        await act(async () => {
          applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
            sessionId: SID,
            ts: 101,
            event: { type: 'session.status', status: 'running' },
          });
        });
        expect(useChatStore.getState().dispatchAcked?.[SID]).toBeUndefined();
        expect(getActionButton(container).stop).toBeTruthy();
        const firstSending = timeline.findIndex((snap) => snap.sending);
        expect(firstSending).toBeGreaterThanOrEqual(0);
        expect(
          timeline.slice(firstSending).every((snap) => snap.sending || snap.acked || snap.status === 'running'),
        ).toBe(true);

        await act(async () => {
          applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
            sessionId: SID,
            ts: 102,
            event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
          });
          applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
            sessionId: SID,
            ts: 103,
            event: { type: 'session.status', status: 'idle' },
          });
        });
        expect(getActionButton(container).stop).toBeNull();
        expect(getActionButton(container).send).toBeTruthy();
      } finally {
        unsub();
      }
    },
  );
});
