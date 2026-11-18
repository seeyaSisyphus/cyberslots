// @vitest-environment jsdom
/**
 * 桌面 QueuePanel「引导中可撤回」交互契约。
 *
 * 用户要求（第一版仅 claude / opencode / dsh）：
 *   · 回合进行中、steer 已被引擎受理（item.steering）后，steer 图标变为撤回图标
 *     （X）；**只有** capabilities.steerCancel=true 的会话显示；
 *   · steer IPC 在途（尚未受理）时不显示 X，只显示 spinner；受理成功后才出现 X；
 *   · 撤回成功 → 不弹输入框、不删除队列项，只清 steering（该项留在原位，之后按
 *     普通排队项派发），行恢复编辑/删除入口；
 *   · 撤回失败/已被消费 → 明确提示「已进入当前回合，无法撤回」，保持 steering；
 *   · 引导中的行隐藏编辑/垃圾桶（避免本地删除但引擎仍消费）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QueuedMessage, SessionMeta, SteerCancelResult } from '@shared/types';
import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { resetQueueDispatchForTest, useChatStore } from '../store/chatStore';
import { bindOutboxSnapshotListener } from '../store/outboxBridge';
import { TopRails } from './Composer';

const SID = 's-cancel-steer-ui';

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
  engine: 'claude',
  title: '引导中可撤回',
  cwd: '/ws',
  chatMode: 'work',
  modelId: 'claude/sonnet',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  capabilities: { goal: false, steer: true, steerCancel: true, fork: false, compact: false },
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(onEditItem: (item: unknown) => void = () => {}): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <TopRails sessionId={SID} onEditGoal={() => {}} onEditItem={onEditItem} onViewSelection={() => {}} />,
    );
  });
  await act(async () => {});
  return container;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** 队列行（含队列项文本的 row 容器）。 */
function queueRows(host: HTMLElement): HTMLElement[] {
  return Array.from(host.querySelectorAll<HTMLElement>('div')).filter((d) =>
    d.className.includes('queue-row-in'),
  );
}

/** 撤回按钮（aria-label 由 i18n 提供，稳定可查）。 */
function cancelBtn(host: HTMLElement): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>('button[aria-label="撤回引导"]');
}

/** 普通 steer 按钮 = 唯一带 rotate-45 箭头图标的按钮。 */
function steerBtn(host: HTMLElement): HTMLButtonElement {
  const btn = Array.from(host.querySelectorAll('button')).find((b) =>
    b.querySelector('svg[class*="rotate-45"]'),
  );
  if (!btn) throw new Error('steer button not found');
  return btn as HTMLButtonElement;
}

const queue = () => useChatStore.getState().queues[SID] ?? [];

let dbl: OutboxIpcTestDouble;

function seedQueue(items: QueuedMessage[]): void {
  dbl.seed(SID, items, true);
}

beforeEach(() => {
  resetQueueDispatchForTest();
  dbl = new OutboxIpcTestDouble({
    readSessionGate: (sessionId) => {
      const m = useChatStore.getState().sessions.find((s) => s.id === sessionId);
      return m ? { exists: true, status: m.status, archived: m.archived === true } : { exists: false };
    },
  });
  dbl.installOnWindow({
    worktreeMergePrecheck: vi
      .fn()
      .mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
    sessionChangesList: vi.fn().mockResolvedValue([]),
  });
  bindOutboxSnapshotListener(useChatStore.setState);

  const initial: QueuedMessage[] = [{ id: 'q1', text: '引导中的一条', steering: true }];
  dbl.seed(SID, initial);

  useChatStore.setState({
    sessions: [session()],
    activeSessionId: SID,
    queues: dbl.snapshot(),
    goals: {},
    dismissedChanges: {},
    settings: { language: 'zh' } as never,
  } as never);
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
  dbl.dispose();
  resetQueueDispatchForTest();
  vi.clearAllMocks();
});

describe('QueuePanel · 引导中可撤回', () => {
  it('能力门控：steerCancel=false 不显示撤回图标（保持 disabled 的 steer 按钮）', async () => {
    useChatStore.setState({
      sessions: [
        session({
          capabilities: { goal: false, steer: true, steerCancel: false, fork: false, compact: false },
        }),
      ],
    });
    const host = await mount();

    expect(cancelBtn(host)).toBeNull();
    // 仍显示「引导中…」；steer 按钮保持原状（disabled）。
    expect(host.textContent).toContain('引导中');
    expect(steerBtn(host).disabled).toBe(true);
    // 引导中的行无论能力位如何都隐藏编辑/删除。
    expect(queueRows(host)[0]!.querySelector('svg[class*="pencil"]')).toBeNull();
    expect(queueRows(host)[0]!.querySelector('svg[class*="trash"]')).toBeNull();

    // 能力位变为 true（会话能力快照晚到）→ 撤回图标出现。
    await act(async () => {
      useChatStore.setState({
        sessions: [
          session({
            capabilities: { goal: false, steer: true, steerCancel: true, fork: false, compact: false },
          }),
        ],
      });
    });
    expect(cancelBtn(host)).not.toBeNull();
  });

  it('★ 撤回成功：不删项、保持原位、只清 steering，行恢复编辑/删除', async () => {
    // 两条队列项：撤回中间那条，位置必须原样保留（不插队、不删除）。
    seedQueue([
      { id: 'q1', text: '第一条' },
      { id: 'q2', text: '引导中的一条', steering: true },
      { id: 'q3', text: '第三条' },
    ]);
    const onEdit = vi.fn();
    const host = await mount(onEdit);
    const steeringRow = queueRows(host)[1]!;
    expect(steeringRow.querySelector('svg[class*="pencil"]')).toBeNull();
    expect(steeringRow.querySelector('svg[class*="trash"]')).toBeNull();

    await act(async () => {
      cancelBtn(host)!.click();
    });
    await flush();

    expect(dbl.cancelSteerMock).toHaveBeenCalledTimes(1);
    expect(dbl.cancelSteerMock).toHaveBeenCalledWith(SID, 'q2');
    // 队列项一个不少、顺序不变，只清 steering。
    expect(queue().map((q) => q.id)).toEqual(['q1', 'q2', 'q3']);
    expect(queue()[1]!.steering).toBeUndefined();
    // 撤回不是「编辑」：不回填输入框。
    expect(onEdit).not.toHaveBeenCalled();
    // 行恢复普通排队项：撤回图标消失、编辑/删除入口回来。
    expect(cancelBtn(host)).toBeNull();
    const restored = queueRows(host)[1]!;
    expect(restored.querySelector('svg[class*="pencil"]')).not.toBeNull();
    expect(restored.querySelector('svg[class*="trash"]')).not.toBeNull();
    expect(host.textContent).toContain('已撤回引导');
  });

  it('★ 已被消费：保持 steering、明确提示「已进入当前回合，无法撤回」，不静默删除', async () => {
    dbl.cancelSteerMock.mockResolvedValue('consumed' satisfies SteerCancelResult);
    const host = await mount();

    await act(async () => {
      cancelBtn(host)!.click();
    });
    await flush();

    expect(queue()).toHaveLength(1);
    expect(queue()[0]!.steering).toBe(true);
    // 撤回入口仍在（该项仍处引导中，等 user.echo 收口）。
    expect(cancelBtn(host)).not.toBeNull();
    expect(host.textContent).toContain('已进入当前回合，无法撤回');
  });

  it('撤回失败（unknown/unsupported）：如实提示失败并保持 steering', async () => {
    dbl.cancelSteerMock.mockResolvedValue('unknown' satisfies SteerCancelResult);
    const host = await mount();

    await act(async () => {
      cancelBtn(host)!.click();
    });
    await flush();

    expect(queue()[0]!.steering).toBe(true);
    expect(host.textContent).toContain('撤回失败');
  });

  it('★ steer IPC 在途不显示 X（只显示 spinner），受理成功后才出现撤回图标', async () => {
    seedQueue([{ id: 'q1', text: '排队的一条' }]);
    let resolveSteer!: (ok: boolean) => void;
    const pending = new Promise<boolean>((res) => {
      resolveSteer = res;
    });
    dbl.steerMock.mockImplementationOnce(() => pending);
    const host = await mount();

    await act(async () => {
      steerBtn(host).click();
      await Promise.resolve();
    });

    // 乐观置位：store 已标 steering，但 IPC 未受理 → 不显示撤回图标，只有 spinner。
    expect(queue()[0]!.steering).toBe(true);
    expect(cancelBtn(host)).toBeNull();
    expect(host.textContent).toContain('引导中');

    await act(async () => {
      resolveSteer(true);
      await pending;
    });
    await flush();

    // 受理成功（steeringId 归零、steering 仍为 true）→ 撤回图标出现。
    expect(cancelBtn(host)).not.toBeNull();
    expect(queue()[0]!.steering).toBe(true);
  });

  it('★ steerAcked=false（remote.steer 转发/面板重挂载）不显示 X，受理后出现', async () => {
    // 手机端 remote.steer 由主进程直接驱动 store，桌面 QueuePanel 的本地
    // steeringId 为 null；重挂载也会丢失该状态。门控必须落在持久化的
    // steerAcked 位上，否则 IPC 在途就提前出现 X，点击会被误报 'consumed'。
    seedQueue([{ id: 'q1', text: '远程引导的一条', steering: true, steerAcked: false }]);
    const host = await mount();

    expect(cancelBtn(host)).toBeNull();
    expect(host.textContent).toContain('引导中');

    await act(async () => {
      seedQueue([{ id: 'q1', text: '远程引导的一条', steering: true, steerAcked: true }]);
    });
    expect(cancelBtn(host)).not.toBeNull();
  });
});
