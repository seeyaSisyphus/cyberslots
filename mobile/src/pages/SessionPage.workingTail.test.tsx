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
/** 独立产物卡（edit）：不入活动组 → 流尾不是工具阶段，Working 正常补位。 */
const editTool = (turnId: number): Msg =>
  ({
    kind: 'tool_call',
    id: `edit${turnId}`,
    turnId,
    toolName: 'edit',
    toolKind: 'edit',
    status: 'completed',
    title: 'edit /p/a.ts',
    createdAt: 1_150 + turnId,
  }) as Msg;
const turnEnd = (turnId: number, stopReason: string): Msg =>
  ({ kind: 'turn_end', id: `e${turnId}`, turnId, stopReason, createdAt: 1_200 + turnId }) as Msg;

/** 会话状态由调用方钉死（模拟「状态投影晚于消息流落地」的报障时序）。 */
function seedSession(status: SessionSummary['status']): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'omp',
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
const hasWorkingText = (): boolean =>
  Array.from(scrollEl()?.querySelectorAll<HTMLElement>('.activity-text[data-text="Working"]') ?? []).some((el) => !el.closest('[hidden]'));

describe('SessionPage 流尾 Working：准入判据与尾行残影重绘保护', () => {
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

  it('本回合未收尾且流尾是活动组 → 组驻留展开（顶栏原位显 Working），不挂独立流尾第二份 Working', async () => {
    await mountWith([user(1), readTool(1)]);
    // 独立的流尾指示行不得挂载，避免双份进行态。
    expect(scrollEl()?.querySelector('[data-tail-activity-exit]')).toBeNull();
    // 活动窗仍在（Working 原位顶栏 + 已完成工具行，静线停表但保留时间），没有退回单行摘要。
    const header = scrollEl()?.querySelector('[data-activity-mode]');
    expect(header?.getAttribute('data-activity-mode')).toBe('working');
    expect(scrollEl()?.textContent ?? '').toContain('Working');
    expect(scrollEl()?.textContent ?? '').not.toContain('Working…');
    expect(scrollEl()?.textContent ?? '').toContain('1 step ·');
    expect(scrollEl()?.textContent ?? '').not.toContain('Exploring');
    expect(scrollEl()?.querySelectorAll('.activity-text[data-text="Working"]')).toHaveLength(1);
  });

  it('流尾活动组随 runtime.bg 与 status=awaiting 原位切 Waiting / Waiting for approval', async () => {
    await mountWith([user(1), readTool(1)]);
    expect(scrollEl()?.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');

    await act(async () => {
      useRemoteStore.setState((s) => ({
        runtimeBySession: {
          ...s.runtimeBySession,
          [SID]: {
            ...s.runtimeBySession[SID]!,
            bg: { alive: 1, pending: 0 },
          } as unknown as SessionRuntimeView,
        },
      }));
    });
    expect(scrollEl()?.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(scrollEl()?.textContent ?? '').toContain('Waiting');
    expect(scrollEl()?.textContent ?? '').not.toContain('Waiting…');

    await act(async () => {
      seedSession('awaiting');
    });
    expect(scrollEl()?.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('awaiting');
    expect(scrollEl()?.textContent ?? '').toContain('Waiting for approval');
    expect(scrollEl()?.querySelector('[data-activity-awaiting-dot]')).toBeTruthy();
  });
  it('流尾是独立产物卡（edit）且回合在途 → Working 正常补位', async () => {
    await mountWith([user(1), editTool(1)]);
    expect(hasWorkingText()).toBe(true);
  });
  it('流尾 Working 排版契约：包裹 14px RowIconSlot 且容器为 gap-2（与 ToolSummary 22px 轴线同轴）', async () => {
    await mountWith([user(1), editTool(1)]);
    const workingEl = Array.from(scrollEl()?.querySelectorAll<HTMLElement>('.activity-text[data-text="Working"]') ?? []).find(
      (el) => !el.closest('[hidden]'),
    );
    expect(workingEl).toBeTruthy();
    const row = workingEl!.parentElement;
    expect(row).toBeTruthy();
    expect(row!.className).toContain('gap-2');
    const slot = row!.querySelector('span.h-3\\.5.w-3\\.5');
    expect(slot, '流尾指示器必须包裹 14px RowIconSlot（使图标中心落在 7px、文字落在 22px）').toBeTruthy();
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

  const captureAnimationFrames = () => {
    const callbacks: FrameRequestCallback[] = [];
    let nextId = 1;
    const spy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callbacks.push(callback);
      return nextId++;
    });
    return {
      callbacks,
      flush: async (): Promise<void> => {
        await act(async () => {
          for (const callback of callbacks.splice(0)) callback(performance.now());
        });
      },
      restore: (): void => {
        spy.mockRestore();
      },
    };
  };

  it('turn_end 后只有会话公告追加到流尾 → 不重新打开 Working…', async () => {
    await mountWith([
      user(1),
      readTool(1),
      turnEnd(1, 'cancelled'),
      { kind: 'system', id: 'notice', turnId: -1, text: '后台任务已完成', createdAt: 1_300 } as Msg,
    ]);
    expect(scrollEl()?.textContent ?? '').toContain('已停止');
    expect(hasWorkingText()).toBe(false);
  });

  it('仅 turnBusy 先回落：先隐藏驻留并停掉动画，再卸载尾行', async () => {
    await mountWith([user(1), editTool(1)]);
    const el = scrollEl()!;
    const frames = captureAnimationFrames();
    // 离场驻留由 useEnterLeave 的 50ms 定时器卸载；满载下真实计时器可能在断言前抢先触发，
    // 用假时钟钉死「先隐藏驻留 → 再卸载」两个阶段，避免机器负载把断言变成偶发假红。
    vi.useFakeTimers();
    try {
      await act(async () => {
        seedSession('idle');
      });
      expect(hasWorkingText()).toBe(false);
      const exitRow = el.querySelector<HTMLElement>('[data-tail-activity-exit="true"]');
      expect(exitRow, '动画行必须先隐藏驻留，不能直接硬删').not.toBeNull();
      expect(exitRow!.hidden).toBe(true);
      expect(exitRow!.style.display).toBe('none');
      expect(exitRow!.querySelector('.brand-sparkle')).toBeNull();
      expect(exitRow!.querySelector('.activity-text[data-text="Working"]')!.closest('[hidden]')).toBe(exitRow);
      expect(frames.callbacks.length).toBeGreaterThan(0);
      expect(el.style.opacity).toBe('0.999');
      await frames.flush();
      expect(el.style.opacity).toBe('');

      await act(async () => {
        vi.advanceTimersByTime(70);
      });
      expect(el.querySelector('[data-tail-activity-exit]')).toBeNull();
      expect(el.style.opacity).toBe('');
    } finally {
      vi.useRealTimers();
      frames.restore();
    }
  });

  it('隐藏驻留尚未卸载时新回合到来 → 取消退出，Working… 不被迟到定时器误删', async () => {
    await mountWith([user(1), editTool(1)]);
    await act(async () => {
      seedSession('idle');
    });
    expect(scrollEl()!.querySelector('[data-tail-activity-exit="true"]')).not.toBeNull();
    await act(async () => {
      seedSession('running');
    });
    expect(scrollEl()!.querySelector('[data-tail-activity-exit="true"]')).toBeNull();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 70));
    });
    expect(hasWorkingText()).toBe(true);
    expect(scrollEl()!.querySelector('[data-tail-activity-exit="true"]')).toBeNull();
  });

  it('尾行消失 / 本回合收口时触发一帧渲染面重建（残影重绘保护），随后自动复原', async () => {
    await mountWith([user(1), readTool(1)]);
    const el = scrollEl();
    expect(el).toBeTruthy();
    // 首帧不是「卸载」帧：不得无端重建渲染面。
    expect(el!.style.opacity).toBe('');
    const frames = captureAnimationFrames();

    try {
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
      // 必须真的进入 0.999 重绘帧；只断言最终复原会让「完全没重绘」也假绿。
      expect(frames.callbacks.length).toBeGreaterThan(0);
      expect(el!.style.opacity).toBe('0.999');
      await frames.flush();
      expect(el!.style.opacity).toBe('');
    } finally {
      frames.restore();
    }
  });
});
