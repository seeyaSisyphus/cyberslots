// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useI18nStore } from '../i18n';
import type { RemoteSwarmBoardView, RemoteSwarmSnapshot, WorkflowAgentTranscript } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { resetMobileInteractionStateForTest } from '../store/interactionStateStore';
import { SwarmPill, SwarmPillSheets } from './SwarmPill';

let SID = '';
let sidSeq = 0;
const roots: Root[] = [];

function makeSnapshot(over: Partial<RemoteSwarmSnapshot> = {}): RemoteSwarmSnapshot {
  return {
    status: 'ok',
    title: '移动端魔法贴效果统一',
    swarmId: 'sw-1',
    headSeq: 4,
    postCount: 4,
    swarmDone: false,
    members: [
      {
        name: 'coordinator',
        conversationId: 'conv-coord',
        role: 'coordinator',
        state: 'waiting',
        auxiliary: false,
        completed: false,
        killed: false,
      },
      {
        name: 'worker-ui',
        conversationId: 'conv-ui',
        role: 'Frontend Author',
        model: 'gemini-3.1-pro',
        state: 'working',
        auxiliary: false,
        completed: false,
        killed: false,
      },
      {
        name: 'worker-rpc',
        conversationId: 'conv-rpc',
        role: 'worker',
        state: 'waiting',
        auxiliary: false,
        completed: true,
        killed: false,
      },
    ],
    recentPosts: [
      { seq: 4, agent: 'worker-ui', text: 'Updating SelectionViewSheet styles.', time: '2026-11-18T09:42:00Z' },
    ],
    plan: {
      goalTitle: '统一魔法贴胶囊',
      goalLine: '双端视觉与交互对齐',
      threads: [{ id: 't-platform-engines', title: '胶囊渲染与灯箱', tasks: ['T1.1', 'T1.2'] }],
    },
    readAt: 1_763_458_920_000,
    ...over,
  };
}

describe('SwarmPill (Mobile)', () => {
  beforeEach(() => {
    SID = `s-swarm-pill-${++sidSeq}`;
    localStorage.clear();
    resetMobileInteractionStateForTest();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ swarmDismissed: {}, toast: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      for (const root of roots.splice(0)) root.unmount();
    });
    document.body.innerHTML = '';
    localStorage.clear();
    useRemoteStore.setState({ swarmDismissed: {}, toast: null });
  });

  it('与桌面同构渲染计划/成员/最近消息，支持打开完整消息板与成员转录抽屉', async () => {
    const onRefresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const onLoadBoard = vi.fn<() => Promise<RemoteSwarmBoardView>>().mockResolvedValue({
      ok: true,
      title: '移动端魔法贴效果统一',
      headSeq: 4,
      omitted: 1,
      posts: [
        { seq: 4, agent: 'worker-ui', text: '**Done**: `SelectionViewSheet` unified.', time: '2026-11-18T09:42:00Z' },
      ],
    });
    const onLoadTranscript = vi.fn<(agentId: string) => Promise<WorkflowAgentTranscript>>().mockResolvedValue({
      taskPrompt: 'Implement SelectionViewSheet unified styles.',
      entries: [
        {
          seq: 1,
          kind: 'text',
          ts: 1_763_458_900_000,
          text: 'Inspecting SelectionViewSheet component.',
        },
      ],
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SwarmPill
          sessionId={SID}
          snapshot={makeSnapshot()}
          runningMembers={1}
          onRefresh={onRefresh}
          onLoadBoard={onLoadBoard}
          onLoadTranscript={onLoadTranscript}
        />,
      );
    });

    expect(host.textContent).toContain('Swarm');
    expect(host.textContent).not.toContain('Swarm 协作');
    const titleBadge = [...host.querySelectorAll('span')].find((el) => el.textContent === '移动端魔法贴效果统一');
    expect(titleBadge?.className).toContain('min-w-0');
    expect(titleBadge?.className).toContain('truncate');
    expect(titleBadge?.className).not.toContain('max-w-[38%]');
    // 标题徽标只留内容：不得再套四周边框 / 圆角 / 底色（用户 2026-12-08 裁决）
    expect(titleBadge?.className).not.toContain('rounded');
    expect(titleBadge?.className).not.toContain('bg-');
    expect(titleBadge?.getAttribute('style') ?? '').not.toContain('border');
    const summaryEl = host.querySelector('[data-swarm-rail-summary="1"]');
    expect(summaryEl?.textContent).toContain('1 在跑');
    expect(summaryEl?.textContent).toContain('1/2 完成');
    expect(summaryEl?.textContent).not.toContain('条消息');

    // 展开行条触发自动刷新并展示分组（SwipeRail 首按钮为左滑「隐藏」动作钮，主行为 aria-expanded 按钮）
    const rowBtn = host.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => {
      rowBtn.click();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('协作计划');
    expect(host.textContent).toContain('统一魔法贴胶囊');
    expect(host.textContent).toContain('双端视觉与交互对齐');
    const goalBox = host.querySelector('[data-swarm-plan-goal="1"]');
    expect(goalBox).not.toBeNull();
    expect(goalBox?.textContent).not.toContain('·');
    expect([...(goalBox?.children ?? [])].map((el) => [el.tagName, el.textContent])).toEqual([
      ['DIV', '统一魔法贴胶囊'],
      ['DIV', '双端视觉与交互对齐'],
    ]);
    expect(host.textContent).toContain('胶囊渲染与灯箱');
    const threadRow = host.querySelector('[data-swarm-plan-thread="t-platform-engines"]');
    expect(threadRow).not.toBeNull();
    expect(threadRow?.textContent).not.toContain('t-platform-engines');
    expect(threadRow?.textContent).toContain('2');
    expect(host.textContent).toContain('成员');
    expect(host.textContent).toContain('最近消息');
    const rpcInspectBtn = host.querySelector('[data-swarm-inspect="worker-rpc"]');
    expect(rpcInspectBtn?.parentElement?.textContent?.replace('worker-rpc', '')).not.toContain('worker');

    // 打开完整消息板 Sheet
    const openBoardBtn = host.querySelector('[data-swarm-open-board="1"]') as HTMLButtonElement | null;
    expect(openBoardBtn).not.toBeNull();
    await act(async () => {
      openBoardBtn!.click();
    });
    expect(onLoadBoard).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('较早的 1 条消息已省略');
    expect(document.body.textContent).toContain('SelectionViewSheet');

    // 点击成员 ⤢ 打开转录抽屉
    const inspectBtn = host.querySelector('[data-swarm-inspect="worker-ui"]') as HTMLButtonElement | null;
    expect(inspectBtn).not.toBeNull();
    await act(async () => {
      inspectBtn!.click();
    });
    expect(onLoadTranscript).toHaveBeenCalledWith('conv-ui');
    expect(document.body.textContent).toContain('Inspecting SelectionViewSheet component.');
  });

  it('Snooze 签名命中时隐藏行条，签名变化时自动重现', async () => {
    const snap1 = makeSnapshot();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<SwarmPill sessionId={SID} snapshot={snap1} />);
    });
    expect(host.textContent).toContain('Swarm');
    expect(host.textContent).not.toContain('Swarm 协作');

    // 直接验证 store 级签名隐藏与推进重现
    const { buildSwarmRailView } = await import('@shared/swarmRail');
    const sig1 = buildSwarmRailView({ snapshot: snap1 })!.signature;
    act(() => {
      useRemoteStore.getState().dismissSwarm(SID, sig1);
    });
    expect(host.textContent).toBe('');

    const finishedSnap = makeSnapshot({
      swarmDone: true,
      headSeq: 5,
      postCount: 5,
      members: snap1.members.map((m) =>
        m.name === 'worker-ui' ? { ...m, state: 'waiting', completed: true } : m,
      ),
    });
    await act(async () => {
      root.render(<SwarmPill sessionId={SID} snapshot={finishedSnap} />);
    });
    expect(host.textContent).toContain('Swarm');
    expect(host.textContent).toContain('已完成 2');
  });

  it('0 个业务成员且已有消息板消息时，标题栏汇总回落展示「待命」', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <SwarmPill
          sessionId={SID}
          snapshot={makeSnapshot({ members: [], headSeq: 3, postCount: 3 })}
        />,
      );
    });

    expect(host.textContent).toContain('Swarm');
    expect(host.textContent).not.toContain('Swarm 协作');
    expect(host.querySelector('[data-swarm-rail-summary="1"]')?.textContent).toBe('待命');
  });

  it('支持 runningMembers 实时兜底可见性，以及 210ms 滑动离场签名复核与撤销恢复', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 1. 快照尚未落盘但后台任务台账已有在跑 swarm-worker → 行条立即呈现
    await act(async () => {
      root.render(<SwarmPill sessionId={SID} snapshot={undefined} runningMembers={2} />);
    });
    expect(host.textContent).toContain('2 在跑');

    // 2. 210ms 离场动画期间若新消息上板（签名变化），不误隐藏新状态
    const snap1 = makeSnapshot();
    await act(async () => {
      root.render(<SwarmPill sessionId={SID} snapshot={snap1} />);
    });
    const hideBtn = host.querySelector('button[aria-label="隐藏"]') as HTMLButtonElement;
    act(() => {
      hideBtn.click();
    });
    const snapAdvanced = makeSnapshot({ headSeq: 5, postCount: 5 });
    await act(async () => {
      root.render(<SwarmPill sessionId={SID} snapshot={snapAdvanced} />);
    });
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    expect(useRemoteStore.getState().swarmDismissed[SID]).toBeUndefined();
    expect(host.textContent).toContain('Swarm');
    expect(host.querySelector('[data-swarm-rail-summary="1"]')?.textContent).not.toContain('条消息');

    // 3. 态势未变满 210ms 正常隐藏，点 Toast 撤销立即恢复显示
    const hideBtnAgain = host.querySelector('button[aria-label="隐藏"]') as HTMLButtonElement;
    act(() => {
      hideBtnAgain.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    expect(host.textContent).toBe('');
    const toast = useRemoteStore.getState().toast;
    expect(toast?.actionLabel).toBe('撤销');
    act(() => {
      toast?.onAction?.();
    });
    expect(host.textContent).toContain('Swarm');
    expect(host.textContent).not.toContain('Swarm 协作');
  });

  it('打开消息板 Sheet 互斥切换至成员转录（不叠两层 Sheet）、采用 dock 非 high 且点遮罩不关闭，并支持 plan.tasks / BrandSpinner / headSeq 自动重载', async () => {
    const onLoadBoard = vi.fn<() => Promise<RemoteSwarmBoardView>>().mockImplementation(
      () =>
        new Promise<RemoteSwarmBoardView>((resolve) => {
          setTimeout(
            () =>
              resolve({
                ok: true,
                title: '移动端魔法贴效果统一',
                headSeq: 4,
                omitted: 0,
                posts: [{ seq: 4, agent: 'worker-ui', text: 'Board initial post', time: '2026-11-18T09:42:00Z' }],
              }),
            0,
          );
        }),
    );
    const onLoadTranscript = vi.fn<(agentId: string) => Promise<WorkflowAgentTranscript>>().mockResolvedValue({
      taskPrompt: 'Implement plan tasks',
      entries: [],
    });

    const fallbackSnap = makeSnapshot({
      plan: {
        goalTitle: 'Fallback Plan',
        tasks: { 'opencode-agy-dsh-fixer': 'Render mobile plan.tasks entry' },
        threads: [],
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <>
          <SwarmPill
            sessionId={SID}
            snapshot={fallbackSnap}
            onLoadBoard={onLoadBoard}
            onLoadTranscript={onLoadTranscript}
          />
          <SwarmPillSheets
            sessionId={SID}
            snapshot={fallbackSnap}
            onLoadBoard={onLoadBoard}
            onLoadTranscript={onLoadTranscript}
          />
        </>,
      );
    });

    const rowBtn = host.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => {
      rowBtn.click();
    });
    const taskRow = host.querySelector('[data-swarm-plan-task="opencode-agy-dsh-fixer"]');
    expect(taskRow).not.toBeNull();
    expect(taskRow?.textContent).toContain('opencode-agy-dsh-fixer');
    expect(taskRow?.textContent).toContain('Render mobile plan.tasks entry');
    const taskKeySpan = taskRow?.querySelector('span');
    expect(taskKeySpan?.className).toContain('truncate');
    expect(taskKeySpan?.className).not.toContain('w-7');

    // 打开消息板：首帧展示 BrandSpinner，Sheet 不带 high 遮罩且 dismissable=false（点遮罩不关闭）
    const openBoardBtn = host.querySelector('[data-swarm-open-board="1"]') as HTMLButtonElement;
    act(() => {
      openBoardBtn.click();
    });
    expect(document.body.querySelector('.brand-sparkle')).not.toBeNull();
    const highOverlay = document.body.querySelector('div.z-50.bg-black\\/50');
    expect(highOverlay).toBeNull();
    const sheetOverlay = document.body.querySelector('div.fixed.inset-0.z-40') as HTMLElement | null;
    expect(sheetOverlay).not.toBeNull();

    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.body.textContent).toContain('Board initial post');

    act(() => {
      sheetOverlay!.click();
    });
    expect(document.body.textContent).toContain('Board initial post');

    // headSeq 推进触发自动重载
    onLoadBoard.mockResolvedValueOnce({
      ok: true,
      title: '移动端魔法贴效果统一',
      headSeq: 5,
      omitted: 0,
      posts: [{ seq: 5, agent: 'worker-ui', text: 'Board auto-reloaded post #5', time: '2026-11-18T09:44:00Z' }],
    });
    const nextSnap = makeSnapshot({ headSeq: 5, postCount: 5 });
    await act(async () => {
      root.render(
        <>
          <SwarmPill
            sessionId={SID}
            snapshot={nextSnap}
            onLoadBoard={onLoadBoard}
            onLoadTranscript={onLoadTranscript}
          />
          <SwarmPillSheets
            sessionId={SID}
            snapshot={nextSnap}
            onLoadBoard={onLoadBoard}
            onLoadTranscript={onLoadTranscript}
          />
        </>,
      );
    });
    expect(onLoadBoard).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('Board auto-reloaded post #5');

    // 打开成员转录抽屉时互斥收起消息板 Sheet
    const inspectBtn = host.querySelector('[data-swarm-inspect="worker-ui"]') as HTMLButtonElement;
    await act(async () => {
      inspectBtn.click();
    });
    expect(onLoadTranscript).toHaveBeenCalledWith('conv-ui');
    expect(document.body.querySelectorAll('div.fixed.inset-0').length).toBeLessThanOrEqual(2);
  });

  it('会话切换 S1->S2->S1 自动清理旧 Sheet；snooze 仅隐藏行条时 SwarmPillSheets 保活轮询、畸形包容错、waiting->working 续传不清空转录且卸载无定时器残留', async () => {
    vi.useFakeTimers();
    const sid2 = `${SID}-other`;
    const onRefresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const onLoadBoard = vi.fn<() => Promise<RemoteSwarmBoardView>>().mockResolvedValue({
      ok: true,
      title: '移动端魔法贴效果统一',
      headSeq: 4,
      omitted: 0,
      posts: [{ seq: 4, agent: 'worker-ui', text: 'Board kept alive during snooze', time: '2026-11-18T09:42:00Z' }],
    });
    const onLoadTranscript = vi.fn<(agentId: string) => Promise<WorkflowAgentTranscript>>().mockResolvedValue({
      taskPrompt: 'Implement styles',
      entries: [{ seq: 1, kind: 'text', ts: 1_763_458_900_000, text: 'Initial waiting entry' }],
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const renderBoth = async (sessionId: string, snapshot: RemoteSwarmSnapshot | undefined, withPill = true) => {
      await act(async () => {
        root.render(
          <>
            {withPill && (
              <SwarmPill
                sessionId={sessionId}
                snapshot={snapshot}
                runningMembers={1}
                onRefresh={onRefresh}
                onLoadBoard={onLoadBoard}
                onLoadTranscript={onLoadTranscript}
              />
            )}
            <SwarmPillSheets
              sessionId={sessionId}
              snapshot={snapshot}
              runningMembers={1}
              onRefresh={onRefresh}
              onLoadBoard={onLoadBoard}
              onLoadTranscript={onLoadTranscript}
            />
          </>,
        );
      });
    };

    // 1. 打开 S1 消息板，随后只卸载 SwarmPill（snooze），SwarmPillSheets 必须继续保持打开与 3s 轮询
    const snap1 = makeSnapshot();
    await renderBoth(SID, snap1, true);
    const rowBtn = host.querySelector('button[aria-expanded]');
    expect(rowBtn).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      rowBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const openBoardBtn = host.querySelector('[data-swarm-open-board="1"]');
    expect(openBoardBtn).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      openBoardBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('Board kept alive during snooze');

    await renderBoth(SID, snap1, false);
    expect(document.body.textContent).toContain('Board kept alive during snooze');
    const refreshesBefore = onRefresh.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(onRefresh.mock.calls.length).toBeGreaterThan(refreshesBefore);

    // 2. 畸形消息板回包容错（不崩溃）
    const malformed: RemoteSwarmBoardView = JSON.parse('{}');
    onLoadBoard.mockResolvedValueOnce(malformed);
    await renderBoth(SID, makeSnapshot({ headSeq: 5, postCount: 5 }), false);
    expect(document.body.textContent).toContain('无法读取 Swarm 状态目录');

    // 3. 切会话 S1 -> S2 -> S1 后，原 S1 消息板 Sheet 已被清掉，不会幽灵复活
    await renderBoth(sid2, makeSnapshot({ swarmId: 'sw-2' }), true);
    await renderBoth(SID, makeSnapshot({ headSeq: 5, postCount: 5 }), true);
    expect(document.body.textContent).not.toContain('无法读取 Swarm 状态目录');

    // 4. waiting -> working 恢复成员转录轮询，且保留已渲染旧条目
    const waitingSnap = makeSnapshot({
      members: [
        {
          name: 'worker-ui',
          conversationId: 'conv-ui',
          role: 'Frontend Author',
          state: 'waiting',
          auxiliary: false,
          completed: false,
          killed: false,
        },
      ],
    });
    await renderBoth(SID, waitingSnap, true);
    const rowBtn2 = host.querySelector('button[aria-expanded]');
    await act(async () => {
      rowBtn2?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const inspectBtn = host.querySelector('[data-swarm-inspect="worker-ui"]');
    expect(inspectBtn).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      inspectBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('Initial waiting entry');
    const transcriptCallsBefore = onLoadTranscript.mock.calls.length;

    onLoadTranscript.mockResolvedValueOnce({
      taskPrompt: 'Implement styles',
      entries: [
        { seq: 1, kind: 'text', ts: 1_763_458_900_000, text: 'Initial waiting entry' },
        { seq: 2, kind: 'text', ts: 1_763_458_905_000, text: 'Resumed working entry' },
      ],
    });
    const workingSnap = makeSnapshot({
      members: [
        {
          name: 'worker-ui',
          conversationId: 'conv-ui',
          role: 'Frontend Author',
          state: 'working',
          auxiliary: false,
          completed: false,
          killed: false,
        },
      ],
    });
    await renderBoth(SID, workingSnap, true);
    expect(document.body.textContent).toContain('Initial waiting entry');
    expect(onLoadTranscript.mock.calls.length).toBeGreaterThan(transcriptCallsBefore);
    expect(document.body.textContent).toContain('Resumed working entry');

    // 5. 卸载后定时器彻底清零（预留 10ms 让 jsdom history.back() popstate 零延迟宏任务收尾，若有遗留 setInterval 仍会 >0）
    await act(async () => {
      root.unmount();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
