/**
 * @vitest-environment jsdom
 *
 * useQueueDrag 状态机单测（确定性，不依赖 SessionPage）：
 *  - leaving 禁拖、锚点/dragDy 输出与行命中换位；
 *  - synced 相对下标转发 session.moveQueued；
 *  - 未连接 / 无会话 / 位置未变不发 RPC；
 *  - 远端失败回拉权威快照；
 *  - touchcancel 不提交远端，已换位时回拉快照复位。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, beforeAll } from 'vitest';
import { useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';
import type { QueuedMessage } from '../store/remoteStore';
import { useQueueDrag, type QueueDragOptions, type QueueDragState } from './useQueueDrag';

let api: QueueDragState | null = null;
let options: QueueDragOptions;
let queue: QueuedMessage[];
let moveQueued: Mock;
let call: Mock;
let showToast: Mock;
let refresh: Mock;
let selection: Mock;
let host: HTMLDivElement;
let root: Root | null = null;

function Probe(): JSX.Element {
  api = useQueueDrag(options);
  return (
    <div>
      {options.displayQueue.map((q, i) => (
        <div
          key={q.id}
          ref={(el) => {
            if (api) api.rowRefs.current[i] = el;
          }}
        />
      ))}
    </div>
  );
}

async function mount(): Promise<void> {
  root = createRoot(host);
  await act(async () => {
    root!.render(<Probe />);
  });
}

/** React.TouchEvent 最小形状：状态机只读 touches[0].clientY。 */
function touch(clientY: number): React.TouchEvent {
  return { touches: [{ clientY }] } as unknown as React.TouchEvent;
}

const ROW_H = 20;

/** jsdom 的 getBoundingClientRect 恒为 0：按 20px 行高铺出可命中的行矩形。 */
function stubRows(): void {
  api!.rowRefs.current.forEach((el, i) => {
    if (!el) return;
    el.getBoundingClientRect = () =>
      ({
        top: i * ROW_H,
        bottom: (i + 1) * ROW_H,
        height: ROW_H,
        left: 0,
        right: 0,
        width: 0,
        x: 0,
        y: i * ROW_H,
        toJSON: () => ({}),
      }) as DOMRect;
  });
}

beforeEach(() => {
  queue = [
    { id: 'a', text: 'a', createdAt: 1, synced: true },
    { id: 'b', text: 'b', createdAt: 2 },
    { id: 'c', text: 'c', createdAt: 3, synced: true },
  ];
  // 与 remoteStore.moveQueued 同语义（原位 splice），让 getQueue 反映乐观序。
  moveQueued = vi.fn((_sessionId: string, from: number, to: number) => {
    const [moved] = queue.splice(from, 1);
    queue.splice(to, 0, moved!);
  });
  call = vi.fn().mockResolvedValue({});
  showToast = vi.fn();
  refresh = vi.fn().mockResolvedValue(undefined);
  selection = vi.spyOn(haptics, 'selection').mockReturnValue(true);
  options = {
    sessionId: 's-1',
    displayQueue: queue,
    leavingIds: new Set<string>(),
    getQueue: () => queue,
    hasSession: true,
    connState: 'ready',
    moveQueued,
    call,
    showToast,
    refreshQueuedSnapshot: refresh,
  };
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  api = null;
  host.remove();
  vi.restoreAllMocks();
});

// 组件/服务文案已接入 i18n：jsdom 的 navigator.language 是 en-US，先把词典钉在中文再断言中文文案。
beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

describe('useQueueDrag 状态机', () => {
  it('leaving 项禁拖：目标行离场或整列离场期都不起拖', async () => {
    options.leavingIds = new Set(['a']);
    await mount();
    act(() => {
      api!.onGripTouchStart(touch(10), 0);
    });
    expect(api!.dragIndex).toBeNull();
    expect(selection).not.toHaveBeenCalled();
  });

  it('leavingIds 非空时即使目标行不在离场集合也禁拖', async () => {
    options.leavingIds = new Set(['c']);
    await mount();
    act(() => {
      api!.onGripTouchStart(touch(10), 1);
    });
    expect(api!.dragIndex).toBeNull();
    expect(selection).not.toHaveBeenCalled();
  });

  it('起拖置 dragIndex、dragDy 归零；未命中行时 dragDy 跟随触点', async () => {
    await mount();
    act(() => {
      api!.onGripTouchStart(touch(10), 1);
    });
    expect(api!.dragIndex).toBe(1);
    expect(api!.dragDy).toBe(0);
    expect(selection).toHaveBeenCalledTimes(1);

    act(() => {
      api!.onQueueTouchMove(touch(25));
    });
    expect(api!.dragDy).toBe(15);
    expect(moveQueued).not.toHaveBeenCalled();
  });

  it('命中行即本地换位并重置锚点/dragDy，松手按 synced 相对下标转发远端', async () => {
    await mount();
    stubRows();
    act(() => {
      api!.onGripTouchStart(touch(10), 0);
    });
    act(() => {
      api!.onQueueTouchMove(touch(45)); // 落在第 3 行（top 40 / bottom 60）
    });
    expect(moveQueued).toHaveBeenCalledWith('s-1', 0, 2);
    expect(api!.dragIndex).toBe(2);
    expect(api!.dragDy).toBe(0);
    expect(queue.map((q) => q.id)).toEqual(['b', 'c', 'a']);

    act(() => {
      api!.onQueueTouchEnd();
    });
    // synced 子序列 [c, a]：a 从 0 移到 1。
    expect(call).toHaveBeenCalledWith('session.moveQueued', { sessionId: 's-1', id: 'a', to: 1 });
    expect(api!.dragIndex).toBeNull();
    expect(api!.dragDy).toBe(0);
  });

  it('起拖于 synced 项时 from 取 synced 子序列下标（本机未委托项不参与）', async () => {
    await mount();
    stubRows();
    act(() => {
      api!.onGripTouchStart(touch(50), 2); // c，synced 子序列下标 1
    });
    act(() => {
      api!.onQueueTouchMove(touch(10)); // 落在第 1 行
    });
    expect(moveQueued).toHaveBeenCalledWith('s-1', 2, 0);
    act(() => {
      api!.onQueueTouchEnd();
    });
    expect(call).toHaveBeenCalledWith('session.moveQueued', { sessionId: 's-1', id: 'c', to: 0 });
  });

  it('未连接时只保留本地乐观序，不发远端 RPC', async () => {
    options.connState = 'reconnecting';
    await mount();
    stubRows();
    act(() => {
      api!.onGripTouchStart(touch(10), 0);
    });
    act(() => {
      api!.onQueueTouchMove(touch(45));
    });
    act(() => {
      api!.onQueueTouchEnd();
    });
    expect(moveQueued).toHaveBeenCalledWith('s-1', 0, 2);
    expect(call).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('本机无会话对象时不发远端 RPC', async () => {
    options.hasSession = false;
    await mount();
    stubRows();
    act(() => {
      api!.onGripTouchStart(touch(10), 0);
    });
    act(() => {
      api!.onQueueTouchMove(touch(45));
    });
    act(() => {
      api!.onQueueTouchEnd();
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('synced 相对位置未变（finalIndex === from）时不发远端 RPC', async () => {
    await mount();
    stubRows();
    act(() => {
      api!.onGripTouchStart(touch(10), 0); // a，from = 0
    });
    act(() => {
      api!.onQueueTouchMove(touch(30)); // 移到 b（展示下标 1），synced 相对仍为 0
    });
    act(() => {
      api!.onQueueTouchEnd();
    });
    expect(moveQueued).toHaveBeenCalledWith('s-1', 0, 1);
    expect(call).not.toHaveBeenCalled();
  });

  it('远端转发失败时提示并回拉权威快照', async () => {
    call.mockRejectedValueOnce(new Error('offline'));
    await mount();
    stubRows();
    act(() => {
      api!.onGripTouchStart(touch(10), 0);
    });
    act(() => {
      api!.onQueueTouchMove(touch(45));
    });
    await act(async () => {
      api!.onQueueTouchEnd();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('排序未能同步到桌面');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('touchcancel 未换位：只清态，不提交远端也不回拉快照', async () => {
    await mount();
    act(() => {
      api!.onGripTouchStart(touch(10), 0);
    });
    act(() => {
      api!.onQueueTouchCancel();
    });
    expect(api!.dragIndex).toBeNull();
    expect(api!.dragDy).toBe(0);
    expect(call).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('touchcancel 已换位：不提交远端，回拉权威快照复位本地乐观序', async () => {
    await mount();
    stubRows();
    act(() => {
      api!.onGripTouchStart(touch(10), 0);
    });
    act(() => {
      api!.onQueueTouchMove(touch(45));
    });
    act(() => {
      api!.onQueueTouchCancel();
    });
    expect(api!.dragIndex).toBeNull();
    expect(api!.dragDy).toBe(0);
    expect(call).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('未起拖时 move/end/cancel 都是安全空操作', async () => {
    await mount();
    act(() => {
      api!.onQueueTouchMove(touch(10));
      api!.onQueueTouchEnd();
      api!.onQueueTouchCancel();
    });
    expect(api!.dragIndex).toBeNull();
    expect(call).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});
