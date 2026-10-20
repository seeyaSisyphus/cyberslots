/**
 * @vitest-environment jsdom
 *
 * 手机端子代理卡：后台子代理的**单独停止**（大窗 header）。
 *
 * 契约（与桌面同源）：
 *  · 只在「后台 && 运行中 && 卡上有引擎侧 ids」时出现 —— 前台跟回合停、终态无可取消；
 *  · 批量派发一张卡多个 id → 一次全停；
 *  · 请求发出后进入「停止中…」，终态由引擎 lifecycle 帧收卡（不乐观改卡状态）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rpcState = vi.hoisted(() => ({ transcript: null as unknown }));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    call: (method: string) => {
      if (method === 'session.cancelSubagents') return { cancelled: 2, noop: 0, failed: 0 };
      if (method === 'session.workflowTranscript') return rpcState.transcript ?? {};
      return {};
    },
  }),
);

import { ToolStandalone } from './TurnParts';
import { SessionIdContext } from './sessionScope';
import { useI18nStore } from '../i18n';
import { client } from '../store/remoteStore';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const BASE = {
  kind: 'tool_call' as const,
  id: 'm1',
  turnId: 1,
  title: '审计代码',
  toolName: 'task',
  toolKind: 'task',
  createdAt: 1,
};

const BACKGROUND: ToolCallMsg = {
  ...BASE,
  status: 'in_progress',
  task: {
    background: true,
    subagent: { agentType: 'reviewer', ids: ['A', 'B'], transcriptIds: ['A', 'B'] },
    progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: 'BODY', ts: 1 }] },
  },
} as ToolCallMsg;

const FOREGROUND: ToolCallMsg = {
  ...BACKGROUND,
  task: { ...BACKGROUND.task, background: undefined },
} as ToolCallMsg;

const DONE: ToolCallMsg = { ...BACKGROUND, status: 'completed' } as ToolCallMsg;

let host: HTMLDivElement;
let root: Root;

async function render(msg: ToolCallMsg): Promise<void> {
  await act(async () => {
    root.render(
      <SessionIdContext.Provider value="s1">
        <ToolStandalone msg={msg} />
      </SessionIdContext.Provider>,
    );
  });
}

async function openSheet(): Promise<void> {
  const btn = host.querySelector<HTMLButtonElement>('button[aria-label="放大查看执行过程"]');
  expect(btn, '找不到 TaskCard 的 ⤢').toBeTruthy();
  await act(async () => {
    btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** 抽屉走 portal：在 document.body 里找 header 的停止按钮。 */
const stopButton = (): HTMLButtonElement | undefined =>
  [...document.body.querySelectorAll('button')].find((b) =>
    (b.getAttribute('aria-label') ?? '').startsWith('停止'),
  ) as HTMLButtonElement | undefined;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  rpcState.transcript = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  (client.call as unknown as ReturnType<typeof vi.fn>).mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

describe('手机端后台子代理单独停止', () => {
  it('★ 后台运行中：抽屉 header 显示「停止」，点击按卡上 ids 一次取消并进入停止中', async () => {
    await render(BACKGROUND);
    await openSheet();
    const btn = stopButton();
    expect(btn, '后台运行卡没有停止按钮').toBeTruthy();

    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(client.call).toHaveBeenCalledWith(
      'session.cancelSubagents',
      { sessionId: 's1', subagentIds: ['A', 'B'] },
      65_000,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // 引擎终态帧未到之前保持「停止中…」（终态由 lifecycle 帧收卡）。
    expect(stopButton()?.getAttribute('aria-label')).toBe('停止中…');
  });

  it('前台运行中同样显示停止（OMP cancel_subagent 支持任意运行中成员，不停主回合）', async () => {
    await render(FOREGROUND);
    await openSheet();
    const btn = stopButton();
    expect(btn, '前台运行卡没有停止按钮').toBeTruthy();
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(client.call).toHaveBeenCalledWith(
      'session.cancelSubagents',
      { sessionId: 's1', subagentIds: ['A', 'B'] },
      65_000,
    );
  });

  it('抽屉打开时按 transcriptIds[0] 拉取完整历史并覆盖 live', async () => {
    rpcState.transcript = {
      entries: [{ seq: 1, kind: 'text', text: 'FULL_HISTORY', ts: 1 }],
      nextByte: 10,
      source: 'file',
    };
    await render(BACKGROUND);
    await openSheet();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(client.call).toHaveBeenCalledWith(
      'session.workflowTranscript',
      { sessionId: 's1', messageId: 'm1', agentId: 'A' },
      30_000,
    );
    expect(document.body.textContent).toContain('FULL_HISTORY');
  });

  it('终态卡不显示停止（无可取消）', async () => {
    await render(DONE);
    await openSheet();
    expect(stopButton()).toBeUndefined();
  });
});
