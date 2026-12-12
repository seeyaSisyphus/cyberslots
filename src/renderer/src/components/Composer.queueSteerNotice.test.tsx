// @vitest-environment jsdom
/**
 * 桌面 QueuePanel「引导结果提示条」左缘对齐契约。
 *
 * 契约（用户实拍反馈）：提示条（「当前引擎不支持即时引导…」/「已插队到队首…」/
 * 「会话空闲，已直接发送」）是**队列行的附属说明**，其左缘必须与队列行的正文列
 * 对齐，不得顶到行首图标列而向左探出——图标列在正文列左侧 19px（GripVertical
 * 13px + gap-1.5 6px），提示条若只吃容器的 px-3，视觉上会比上方正文/标题「越界」
 * 出一列，读起来像错位。
 *
 * 与 ShadowGitRail 展开说明 pl-[34px]（对齐标题正文列）同一范式：rail 内的附属
 * 说明一律对齐所属行的正文列，而非容器内边距。
 *
 * 覆盖真实链路：chatStore.steerQueued → outboxSteer → 引擎无原生 steer（steer 返回
 * false）→ 降级「已在队首」回执 → QueuePanel 渲染提示条。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { resetQueueDispatchForTest, useChatStore } from '../store/chatStore';
import { bindOutboxSnapshotListener } from '../store/outboxBridge';
import { TopRails } from './Composer';

const SID = 's-queue-steer-notice';

// Composer 卡宽自适应用 ResizeObserver（jsdom 无）—— 与既有 Composer 用例同款补桩。
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const session = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: SID,
  engine: 'kimi',
  title: '队列引导提示条',
  cwd: 'D:\\proj',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <TopRails
        sessionId={SID}
        onEditGoal={() => {}}
        onEditItem={() => {}}
        onViewSelection={() => {}}
      />,
    );
  });
  await act(async () => {});
  return container;
}

/** 队列行内的 steer 按钮 = 唯一带 rotate-45 箭头图标的按钮（编辑/删除是笔与垃圾桶）。 */
function steerButton(host: HTMLElement): HTMLButtonElement {
  const btn = Array.from(host.querySelectorAll('button')).find((b) =>
    b.querySelector('svg[class*="rotate-45"]'),
  );
  if (!btn) throw new Error('steer button not found');
  return btn as HTMLButtonElement;
}

let dbl: OutboxIpcTestDouble;

beforeEach(() => {
  resetQueueDispatchForTest();
  dbl = new OutboxIpcTestDouble({
    steer: async () => false,
    readSessionGate: (sessionId) => {
      const m = useChatStore.getState().sessions.find((s) => s.id === sessionId);
      return m ? { exists: true, status: m.status, archived: m.archived === true } : { exists: false };
    },
  });
  dbl.seed(SID, [{ id: 'q1', text: '赛马环节过程上滑也有问题' }]);
  dbl.installOnWindow({
    worktreeMergePrecheck: vi.fn().mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
    sessionChangesList: vi.fn().mockResolvedValue([]),
  });
  bindOutboxSnapshotListener(useChatStore.setState);

  useChatStore.setState({
    sessions: [session()],
    activeSessionId: SID,
    queues: dbl.snapshot(),
    goals: {},
    dismissedChanges: {},
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
  dbl.dispose();
  resetQueueDispatchForTest();
  vi.useRealTimers();
});

describe('QueuePanel 引导结果提示条：左缘对齐队列行正文列', () => {
  it('★ steer 在途期间该项即被标 steering（出队逻辑据此跳过，杜绝同文本被再发一次）', async () => {
    // 回归锚点（审核发现）：steer 在途期间，主进程 SessionQueueCoordinator 在
    // 调 adapter.steer 前即推送 steering=true 快照，防止 turn.ended 竞态重发。
    dbl.steerMock.mockImplementationOnce(() => new Promise<boolean>(() => undefined));
    const host = await mount();
    await act(async () => {
      steerButton(host).click();
      // 让 click 处理链推进到 await IPC 处（微任务 flush）。
      await Promise.resolve();
    });
    const item = useChatStore.getState().queues[SID]?.[0];
    expect(item?.steering, '在途期间必须已置 steering（否则会被出队重发）').toBe(true);
    // 行内呈现「引导中…」，用户看得见这次正在注入。
    expect(host.textContent).toContain('引导中');
  });

  it('降级「已在队首」提示条与行正文列同列（pl-9 = 36px，契约 542）', async () => {
    const host = await mount();
    expect(host.textContent).toContain('等待发送 1');

    await act(async () => {
      steerButton(host).click();
    });
    await act(async () => {});

    expect(host.textContent).toContain('当前引擎不支持即时引导');

    const notice = Array.from(host.querySelectorAll('div')).find((d) =>
      (d.textContent ?? '').includes('当前引擎不支持即时引导') && d.children.length === 0,
    );
    expect(notice).toBeTruthy();
    expect(host.querySelector('[data-queue-scroll]')!.contains(notice!), '提示条固定在明细滚动区外').toBe(false);
    // 36px = 行条 12px 内边距 + 16px 行首图标槽 + 8px 间距 —— 与队列行正文列严格同列。
    expect(notice!.className).toContain('pl-9');
    expect(notice!.className).not.toContain('px-3');
  });

  it('提示条缩进量严格等于行壳左内边距 + 行首图标槽 + 行 gap（任一侧漂移都会失败）', async () => {
    const host = await mount();
    await act(async () => {
      steerButton(host).click();
    });
    await act(async () => {});

    const notice = Array.from(host.querySelectorAll('div')).find((d) =>
      (d.textContent ?? '').includes('当前引擎不支持即时引导') && d.children.length === 0,
    );
    const row = Array.from(host.querySelectorAll('div')).find((d) =>
      d.className.includes('queue-row-in'),
    );
    expect(notice).toBeTruthy();
    expect(row).toBeTruthy();

    // 缩进 = 行壳 pl(12) + 行首图标槽宽(16) + 行 gap(8) = 36（`pl-9`）。
    const padPx = Number((row!.className.match(/(?:^| )pl-(\d+)/) ?? [])[1]) * 4;
    const slotPx = Number((row!.firstElementChild!.className.match(/w-(\d+)/) ?? [])[1]) * 4;
    const gapPx = Number((row!.className.match(/(?:^| )gap-(\d+)/) ?? [])[1]) * 4;
    expect(padPx).toBe(12);
    expect(slotPx).toBe(16);
    expect(gapPx).toBe(8);

    // 提示条缩进必须逐像素等于该槽宽 —— 行 gap 改了而提示条没跟，这里就会失败。
    const indent = Number((notice!.className.match(/(?:^| )pl-(\d+)/) ?? [])[1]) * 4;
    expect(indent).toBe(padPx + slotPx + gapPx);
  });
});
