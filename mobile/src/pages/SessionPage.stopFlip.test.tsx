/**
 * @vitest-environment jsdom
 *
 * 移动端发送位按钮长按翻面中止（彩蛋，与桌面同构）：
 *
 * 执行中且输入框有草稿时，右下角按钮常态为「排队」时钟；
 * 长按 500ms 就地 3D 翻面为「停止」；
 * 点击翻面后的停止即叫停当前回合，草稿原样保留；
 * 点击非按钮区域（空白处）或再次长按自动翻回排队。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

const { callSpy } = vi.hoisted(() => ({ callSpy: vi.fn() }));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), { call: callSpy }),
);

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 'sess-stop-flip';
const DRAFT_TEXT = '移动端排队中的草稿内容';

function seedRunningSession(): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'kimi',
        title: '长按翻面测试',
        status: 'running',
        updatedAt: Date.now(),
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    dispatching: {},
    toast: null,
    queues: { [SID]: [] },
    drafts: { [SID]: DRAFT_TEXT },
    runtimeBySession: {
      [SID]: {
        models: { current: 'k3-256k', available: ['k3-256k'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

const findButton = (label: string): HTMLButtonElement | null =>
  (Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === label) as
    | HTMLButtonElement
    | undefined) ?? null;

const textareaEl = (): HTMLTextAreaElement | null =>
  document.querySelector('textarea');

describe('SessionPage · 发送位按钮长按 500ms 翻面中止彩蛋', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    callSpy.mockReset();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return Promise.resolve({ items: [], total: 0 });
      if (method === 'session.cancel') return Promise.resolve({});
      return Promise.resolve({});
    });
  });

  afterEach(() => {
    host.remove();
    vi.useRealTimers();
  });

  it('★ 执行中有草稿：长按 500ms 就地翻面为「停止」，抬手不误触发，点击停止下发 cancel 且草稿完好', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedRunningSession();
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      // 模拟在输入框中输入草稿
      const ta = textareaEl();
      expect(ta).toBeTruthy();
      act(() => {
        ta!.value = DRAFT_TEXT;
        ta!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      // 处于排队态
      const queueBtn = findButton('排队') ?? findButton('发送');
      expect(queueBtn, '有输入且在途时应为排队或发送').toBeTruthy();
      expect(findButton('停止')).toBeNull();

      // 长按 500ms
      act(() => {
        queueBtn!.dispatchEvent(
          new TouchEvent('touchstart', {
            bubbles: true,
            touches: [{ clientX: 100, clientY: 100 } as Touch],
          }),
        );
      });

      // 未满 500ms 前不翻面
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(findButton('停止')).toBeNull();

      // 满 500ms 翻面
      await act(async () => {
        await vi.advanceTimersByTimeAsync(210);
      });
      const stopBtn = findButton('停止');
      expect(stopBtn, '长按 500ms 后应翻面为停止钮').toBeTruthy();
      // 翻面必须是同一 DOM 节点：卸载换节点会丢触屏手势目标
      // （touchend 丢失 → suppressClick 残留把下一次真实点按吞掉）。
      expect(stopBtn, '翻面必须复用同一 DOM 节点（勿卸载重挂）').toBe(queueBtn);

      // 抬手：松开手指不应误触触发点击
      act(() => {
        stopBtn!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
      });
      // 抬手后合成的 click 事件被 suppressClick 拦截
      act(() => {
        stopBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      // 此时尚未真正调用 cancel，必须等待明确的第二次轻点
      expect(callSpy.mock.calls.filter(([m]) => m === 'session.cancel')).toHaveLength(0);

      // 二段式确认：用户明确轻点一次停止方块
      act(() => {
        stopBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });

      // 停止 RPC 成功下发
      expect(callSpy.mock.calls.filter(([m]) => m === 'session.cancel')).toHaveLength(1);
      // 输入框内草稿完全保留
      expect(ta!.value).toBe(DRAFT_TEXT);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 点击外部非按钮区域自动翻回排队态', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedRunningSession();
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      const ta = textareaEl();
      act(() => {
        ta!.value = DRAFT_TEXT;
        ta!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      const queueBtn = findButton('排队') ?? findButton('发送');
      expect(queueBtn).toBeTruthy();

      // 长按 500ms 翻面
      act(() => {
        queueBtn!.dispatchEvent(
          new TouchEvent('touchstart', {
            bubbles: true,
            touches: [{ clientX: 100, clientY: 100 } as Touch],
          }),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(520);
      });
      act(() => {
        findButton('停止')!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
      });
      expect(findButton('停止')).toBeTruthy();

      // 在页面非按钮区域（如输入框本身）点击
      act(() => {
        ta!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });

      // 自动翻回排队
      expect(findButton('停止')).toBeNull();
      expect(findButton('排队') ?? findButton('发送')).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 长按期间回合收尾：计时器作废，停止面不凭空出现也不污染下一轮', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedRunningSession();
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      const ta = textareaEl();
      act(() => {
        ta!.value = DRAFT_TEXT;
        ta!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      const queueBtn = findButton('排队') ?? findButton('发送');
      expect(queueBtn).toBeTruthy();

      // 长按开始，但 500ms 未到前回合收尾（busy 回落 → canFlipStop=false）
      act(() => {
        queueBtn!.dispatchEvent(
          new TouchEvent('touchstart', {
            bubbles: true,
            touches: [{ clientX: 100, clientY: 100 } as Touch],
          }),
        );
      });
      act(() => {
        useRemoteStore.setState((s) => ({
          sessions: s.sessions.map((x) => (x.id === SID ? { ...x, status: 'idle' as const } : x)),
        }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(520);
      });
      act(() => {
        queueBtn!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
      });

      // 计时器作废：没有翻面为停止；空闲态回到普通发送钮
      expect(findButton('停止')).toBeNull();
      expect(findButton('发送')).toBeTruthy();

      // 下一轮开始（再跑回合）：不得凭空出现停止面（陈旧 stopFlipped 污染）
      act(() => {
        useRemoteStore.setState((s) => ({
          sessions: s.sessions.map((x) => (x.id === SID ? { ...x, status: 'running' as const } : x)),
        }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(findButton('停止'), '新一轮在途且有草稿时应回到时钟/排队面，而非陈旧停止面').toBeNull();
      expect(findButton('排队') ?? findButton('发送')).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('★ 停止面长按 500ms 翻回时钟面（两方向长按同构）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedRunningSession();
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      const ta = textareaEl();
      act(() => {
        ta!.value = DRAFT_TEXT;
        ta!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      // 第一次长按：翻面为停止
      const queueBtn = findButton('排队') ?? findButton('发送');
      act(() => {
        queueBtn!.dispatchEvent(
          new TouchEvent('touchstart', {
            bubbles: true,
            touches: [{ clientX: 100, clientY: 100 } as Touch],
          }),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(520);
      });
      const stopBtn = findButton('停止');
      expect(stopBtn).toBeTruthy();
      act(() => {
        stopBtn!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
      });
      // 抬手后合成的 click 被 suppress（停在停止面，未触发 cancel）
      act(() => {
        stopBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(findButton('停止')).toBeTruthy();
      expect(callSpy.mock.calls.filter(([m]) => m === 'session.cancel')).toHaveLength(0);

      // 第二次长按（在停止面上）：翻回时钟面
      act(() => {
        stopBtn!.dispatchEvent(
          new TouchEvent('touchstart', {
            bubbles: true,
            touches: [{ clientX: 100, clientY: 100 } as Touch],
          }),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(520);
      });
      act(() => {
        stopBtn!.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
      });
      expect(findButton('停止')).toBeNull();
      expect(findButton('排队') ?? findButton('发送')).toBeTruthy();
      // 长按全程没有下发取消
      expect(callSpy.mock.calls.filter(([m]) => m === 'session.cancel')).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
