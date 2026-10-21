/**
 * @vitest-environment jsdom
 *
 * 流尾 Working… 指示器准入与「尾行残影重绘保护」回归（2026-10-13 真机报障）：
 *
 * 现象：用户中止回答后，「已停止」统计行下方透出**半截** Working… 字形（实拍截图）。
 * 拆成两条独立事实分别钉住：
 *  ① **虚假进行态**：会话状态投影（推送乱序 / 断线丢帧 / 旧快照回包）会晚于消息流
 *     落地 —— 只按 status 门控时，本回合已被 turn_end 收口（统计行已显示「已停止」）
 *     却仍在流尾挂一行 Working…。准入判据必须并入「流尾确有未收尾回合」
 *     （@shared/turnFold.shouldShowWorkingTail，契约 8 的互斥子句）。
 *  ② **残影重绘保护**：尾行卸载 / 本回合被 turn_end 收口两个时刻必须触发一次滚动
 *     容器渲染面重建（opacity 0.999 一帧），否则被视口底边裁掉一半字形的旧栅格会
 *     留在容器底缘（表头 busy 胶囊同帧缺席已证明那不是 DOM 状态）。
 */
import { createRoot, type Root } from 'react-dom/client';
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
import type { RemoteMessage, SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 'sess-working-tail';

type Msg = RemoteMessage;

const user = (turnId: number): Msg => ({ kind: 'user', id: `u${turnId}`, turnId, text: '问', createdAt: 1_000 + turnId }) as Msg;
const readTool = (turnId: number): Msg =>
  ({
    kind: 'tool_call',
    id: `t${turnId}`,
    turnId,
    toolName: 'read',
    toolKind: 'read',
    status: 'completed',
    title: 'read /p/a.ts',
    createdAt: 1_100 + turnId,
  }) as Msg;
const turnEnd = (turnId: number, stopReason: string): Msg =>
  ({ kind: 'turn_end', id: `e${turnId}`, turnId, stopReason, createdAt: 1_200 + turnId }) as Msg;

/** 会话状态由调用方钉死（模拟「状态投影晚于消息流落地」的报障时序）。 */
function seedSession(status: SessionSummary['status']): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'omp-rpc',
        title: 'Working 尾行测试',
        status,
        updatedAt: Date.now(),
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    dispatching: {},
    toast: null,
    queues: {},
    runtimeBySession: {
      [SID]: {
        models: { current: 'deepseek-v4.1-flash', available: ['deepseek-v4.1-flash'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

const scrollEl = (): HTMLElement | null => document.querySelector<HTMLElement>('.session-scroll');
const hasWorkingText = (): boolean => (scrollEl()?.textContent ?? '').includes('Working…');

describe('SessionPage 流尾 Working…：准入判据与尾行残影重绘保护', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  const mountWith = async (messages: Msg[], status: SessionSummary['status'] = 'running'): Promise<void> => {
    seedSession(status);
    callSpy.mockReset();
    callSpy.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return Promise.resolve({ items: messages, total: messages.length });
      return Promise.resolve({});
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
  };

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
    host.remove();
  });

  it('本回合未收尾（尾部只有已完成的工具卡）→ 静默空窗照常显示 Working…', async () => {
    await mountWith([user(1), readTool(1)]);
    expect(hasWorkingText()).toBe(true);
  });

  it('★ 核心回归：turn_end 已落消息流（已停止）而会话状态仍是 running → 不得再挂 Working…', async () => {
    // 报障时序：消息流已含 turn_end(cancelled) 且统计行已渲染「已停止」，
    // 但会话状态投影还停在 running（推送乱序/丢帧/旧快照回包）。
    await mountWith([user(1), readTool(1), turnEnd(1, 'cancelled')], 'running');
    expect(scrollEl()?.textContent ?? '').toContain('已停止');
    expect(hasWorkingText()).toBe(false);
  });

  it('正常收尾（end_turn）同样不得留虚假进行态', async () => {
    await mountWith([user(1), readTool(1), turnEnd(1, 'end_turn')], 'running');
    expect(hasWorkingText()).toBe(false);
  });

  it('收尾之后起的新回合（新 user 气泡在尾）→ 重新显示 Working…', async () => {
    await mountWith([user(1), turnEnd(1, 'cancelled'), user(2)], 'running');
    expect(hasWorkingText()).toBe(true);
  });

  it('回流内已有可见进行态（流式正文）→ 静默，不与正文进行态重复', async () => {
    await mountWith(
      [user(1), { kind: 'text', id: 'x1', turnId: 1, text: '写', streaming: true, createdAt: 1_300 } as Msg],
      'running',
    );
    expect(hasWorkingText()).toBe(false);
  });

  it('尾行消失 / 本回合收口时触发一帧渲染面重建（残影重绘保护），随后自动复原', async () => {
    await mountWith([user(1), readTool(1)]);
    const el = scrollEl();
    expect(el).toBeTruthy();
    // 首帧不是「卸载」帧：不得无端重建渲染面。
    expect(el!.style.opacity).toBe('');

    // 收口：消息流落下 turn_end（内容整体替换的那一帧）。三段式 refetch 首跳 300ms，
    // 断言前必须等它落地（否则是在断言「旧内容 + 新门控」的中间态）。
    await act(async () => {
      callSpy.mockImplementation((method: string) => {
        if (method === 'session.getMessagesTail')
          return Promise.resolve({ items: [user(1), readTool(1), turnEnd(1, 'cancelled')], total: 3 });
        return Promise.resolve({});
      });
      // 触发一次尾部对账（与 turnEnded 推送等价的入口）。
      useRemoteStore.getState().invalidateMessages(SID);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });

    expect(hasWorkingText()).toBe(false);
    // rAF 复原由下一帧执行 —— 断言它确实被挂上并已自动清掉（不残留合成状态）。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(scrollEl()!.style.opacity).toBe('');
  });
});
