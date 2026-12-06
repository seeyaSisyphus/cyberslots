/**
 * @vitest-environment jsdom
 *
 * 手机端 Goal 双入口一致性回归：
 * 1. dsh 等引擎自建 goal（goalActive=true, goalMode=false）时，＋ 菜单「目标模式」胶囊显示「已开启」；
 * 2. 点底栏高亮目标图标弹出的提示卡反映真实运行态（目标状态 + 目标正文），不出现无效的「退出」按钮；
 * 3. 用户主动武装 goalMode=true 时，提示卡仍展示「当前处于目标模式」与可点击的「退出」按钮；
 * 4. runtime.goal 清除且 goalMode=false 时，已打开的提示卡自动收起。
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../../rpc/client')>()),
);

import SessionPage from '../SessionPage';
import type { SessionRuntimeView } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';

const callMock = vi.spyOn(client, 'call');
const SID = 's-goal-tip';
const now = 1_700_000_000_000;

function makeRuntime(goal: SessionRuntimeView['goal']): SessionRuntimeView {
  return {
    models: {
      current: 'wb/deepseek-flash',
      available: ['wb/deepseek-flash'],
      labels: { 'wb/deepseek-flash': 'wb/deepseek-flash' },
    },
    modes: { current: 'yolo', available: ['default', 'auto', 'yolo'], planMode: false },
    thinking: { current: 'max', available: ['off', 'high', 'max'] },
    capabilities: { goal: true, steer: true, fork: true, compact: true, tower: false, goalLiveEdit: false },
    goal,
  };
}

function seedSession(goal: SessionRuntimeView['goal']): void {
  const rt = makeRuntime(goal);
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: [
      {
        id: SID,
        title: '开源',
        engine: 'dsh',
        status: 'running',
        cwd: '/repo',
        modelId: 'wb/deepseek-flash',
        updatedAt: now,
        createdAt: now,
      } as never,
    ],
    runtimeBySession: { [SID]: rt },
    settings: {} as never,
    streamBySession: {},
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({
        id: SID,
        title: '开源',
        engine: 'dsh',
        status: 'running',
        cwd: '/repo',
        modelId: 'wb/deepseek-flash',
        createdAt: now,
        updatedAt: now,
      });
    }
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
      return Promise.resolve({ messages: [], total: 0, items: [] });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve(useRemoteStore.getState().runtimeBySession[SID] ?? rt);
    }
    return Promise.resolve({});
  });
}

describe('SessionPage Goal 双入口与提示浮层一致性', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useI18nStore.getState().setLocale('zh');
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useRemoteStore.setState({ runtimeBySession: {}, sessions: [], settings: null });
    vi.restoreAllMocks();
  });

  async function mountAndSettle(goal: SessionRuntimeView['goal']): Promise<void> {
    seedSession(goal);
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
    });
  }

  it('dsh 自建 goal（goalMode=false）：+ 菜单显示已开启，点底栏目标图标展示状态与目标正文且无无效退出钮，goal 清除后自动收起', async () => {
    await mountAndSettle({
      objective: '发布 v1.0.3 Release',
      status: 'active',
      tokensUsed: 0,
      timeUsedSeconds: 42,
    });

    const moreBtn = container.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement | null;
    expect(moreBtn).not.toBeNull();
    await act(async () => {
      moreBtn!.click();
    });

    const goalRowSpan = Array.from(container.querySelectorAll('span')).find((s) => s.textContent === '目标模式');
    const goalPill = goalRowSpan?.parentElement?.querySelector('button');
    expect(goalPill?.textContent).toBe('已开启');

    // 关闭 + 菜单并等待离场动画（160ms）卸载完成，再点击底栏内联目标图标
    const overlay = container.querySelector('.fixed.inset-0.z-30') as HTMLElement | null;
    await act(async () => {
      overlay?.click();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });
    expect(container.querySelector('.fixed.inset-0.z-30')).toBeNull();

    const inlineGoalBtn = container.querySelector('button[aria-label="目标模式"]') as HTMLButtonElement | null;
    expect(inlineGoalBtn).not.toBeNull();
    expect(inlineGoalBtn!.style.color).toContain('var(--accent)');

    await act(async () => {
      inlineGoalBtn!.click();
    });

    const tipOverlay = container.querySelector('.fixed.inset-0.z-30') as HTMLElement | null;
    expect(tipOverlay).not.toBeNull();
    expect(tipOverlay!.textContent).toContain('目标进行中');
    expect(tipOverlay!.textContent).toContain('发布 v1.0.3 Release');
    expect(tipOverlay!.textContent).not.toContain('当前处于目标模式');
    const tipExitBtn = Array.from(tipOverlay!.querySelectorAll('button')).find((b) => b.textContent === '退出');
    expect(tipExitBtn).toBeUndefined();

    // 服务端清除 goal 后，浮层应自动关闭（useSessionActions 监听 goalOn），且离场过渡期不闪烁成「当前处于目标模式」
    await act(async () => {
      useRemoteStore.setState({
        runtimeBySession: { [SID]: makeRuntime(null) },
      });
    });
    const leavingOverlay = container.querySelector('.fixed.inset-0.z-30');
    expect(leavingOverlay?.textContent).toContain('目标进行中');
    expect(leavingOverlay?.textContent).not.toContain('当前处于目标模式');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });
    expect(container.querySelector('.fixed.inset-0.z-30')).toBeNull();
  });

  it('用户主动武装 goalMode=true 时：提示卡显示「当前处于目标模式」与「退出」，点击可退出 goalMode', async () => {
    await mountAndSettle(null);

    const moreBtn = container.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    await act(async () => {
      moreBtn.click();
    });
    const goalRowSpan = Array.from(container.querySelectorAll('span')).find((s) => s.textContent === '目标模式');
    const goalPill = goalRowSpan?.parentElement?.querySelector('button') as HTMLButtonElement;
    expect(goalPill.textContent).toBe('已关闭');

    await act(async () => {
      goalPill.click();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });
    expect(container.querySelector('.fixed.inset-0.z-30')).toBeNull();

    const inlineGoalBtn = container.querySelector('button[aria-label="目标模式"]') as HTMLButtonElement;
    await act(async () => {
      inlineGoalBtn.click();
    });

    const tipOverlay = container.querySelector('.fixed.inset-0.z-30') as HTMLElement;
    expect(tipOverlay.textContent).toContain('当前处于目标模式');
    expect(tipOverlay.textContent).toContain('发送即创建目标');
    const tipExitBtn = Array.from(tipOverlay.querySelectorAll('button')).find((b) => b.textContent === '退出') as HTMLButtonElement;
    expect(tipExitBtn).toBeTruthy();

    await act(async () => {
      tipExitBtn.click();
      await new Promise<void>((resolve) => setTimeout(resolve, 180));
    });
    expect(container.querySelector('button[aria-label="目标模式"]')).toBeNull();
  });
});
