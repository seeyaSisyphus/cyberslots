// @vitest-environment jsdom
/**
 * 搜索面板「自己又弹出来」缺陷回归（2026-09-25 用户实测反馈）：
 *
 * 现象：用户关掉全局搜索框（Ctrl+F 开的），新建一个对话，搜索框又自己弹出来了。
 *
 * 三个已定位的代码缺陷，本文件各钉一个锚点：
 * 1. App.tsx 全局 Ctrl+F 缺 e.repeat 守卫 —— 键盘 auto-repeat 以 OS 重复率
 *    反复翻转取反语义，松手落点取决于重复次数奇偶（本文件覆盖 chatStore 侧
 *    的幂等与归因；repeat 守卫本身由键盘事件层保证，见 App.tsx onKey）；
 * 2. DialogFrame 关闭时把焦点归还给「打开它的那个元素」—— 若该元素是侧栏
 *    SESSIONS 行的搜索按钮（语义即取反），归还后 Enter/Space 会重新打开；
 *    但目标已脱离文档时必须跳过归还（导航类关闭会卸掉整棵子树）；
 * 3. ColumnOverlay 的 portal 宿主在离场动画期间被摘除（ChatView 卸载）时，
 *    若改挂 fixed 会销毁重建子树、从 0% 重播离场动画 —— 观感即「又弹了一下」。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import { LayerScopeProvider } from '../layers/LayerScope';
import DialogFrame from './DialogFrame';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

beforeEach(() => {
  vi.useFakeTimers();
  act(() => useOverlayHostStore.getState().setHost(null));
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  act(() => useOverlayHostStore.getState().setHost(null));
  vi.useRealTimers();
});

describe('sidebarSearchOpen 单一写入者（setSearchPanelOpen）', () => {
  it('同值写入幂等：不触发额外状态写入（键盘 auto-repeat 不会抖动）', () => {
    useChatStore.setState({ sidebarSearchOpen: false });
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    // 关着的再关一次、开着的再开一次：都必须是 no-op，不产生任何 toggle 日志。
    useChatStore.getState().setSearchPanelOpen(false, 'hotkey');
    expect(useChatStore.getState().sidebarSearchOpen).toBe(false);
    useChatStore.getState().setSearchPanelOpen(true, 'hotkey');
    expect(useChatStore.getState().sidebarSearchOpen).toBe(true);
    const afterOpen = spy.mock.calls.length;
    useChatStore.getState().setSearchPanelOpen(true, 'hotkey');
    expect(useChatStore.getState().sidebarSearchOpen).toBe(true);
    // 幂等分支提前 return，不应再打一条归因日志。
    expect(spy.mock.calls.length).toBe(afterOpen);

    spy.mockRestore();
    useChatStore.setState({ sidebarSearchOpen: false });
  });

  it('导航出口（closeNavigationOverlays）恒关闭搜索面板', () => {
    useChatStore.setState({ sidebarSearchOpen: true });
    useChatStore.getState().closeNavigationOverlays();
    expect(useChatStore.getState().sidebarSearchOpen).toBe(false);
  });
});

describe('DialogFrame 焦点归还', () => {
  it('归还目标仍挂载时恢复焦点（键盘用户不丢落点）', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'open';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { root } = await mount(
      <LayerScopeProvider scope="column">
        <DialogFrame open onClose={() => undefined}>
          <button data-autofocus>ok</button>
        </DialogFrame>
      </LayerScopeProvider>,
    );
    await act(async () => {
      root.render(
        <LayerScopeProvider scope="column">
          <DialogFrame open={false} onClose={() => undefined}>
            <button data-autofocus>ok</button>
          </DialogFrame>
        </LayerScopeProvider>,
      );
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('归还目标已脱离文档时跳过归还（导航类关闭不得把焦点丢给 body 之外的死节点）', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    const { root } = await mount(
      <LayerScopeProvider scope="column">
        <DialogFrame open onClose={() => undefined}>
          <button data-autofocus>ok</button>
        </DialogFrame>
      </LayerScopeProvider>,
    );
    // 模拟导航：打开弹窗的那个元素整棵子树被卸载。
    trigger.remove();
    expect(trigger.isConnected).toBe(false);
    // 盯住 focus 调用本身：jsdom 不会把 activeElement 指向脱离文档的节点，
    // 所以只能断言「没有对死节点发起 focus」，这才是契约本身。
    const focusSpy = vi.spyOn(trigger, 'focus');

    await act(async () => {
      root.render(
        <LayerScopeProvider scope="column">
          <DialogFrame open={false} onClose={() => undefined}>
            <button data-autofocus>ok</button>
          </DialogFrame>
        </LayerScopeProvider>,
      );
    });
    // 不得对脱离文档的节点调用 focus（会静默失败并让焦点悬空）。
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(trigger);
  });
});

describe('DialogFrame 离场期间宿主被摘除', () => {
  it('宿主在本次存活期间消失时不重挂到 fixed（否则离场动画从 0% 重播）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    act(() => useOverlayHostStore.getState().setHost(host));

    const { container, root } = await mount(
      <LayerScopeProvider scope="column">
        <DialogFrame open onClose={() => undefined}>
          <button data-autofocus>ok</button>
        </DialogFrame>
      </LayerScopeProvider>,
    );
    await act(async () => {});
    // 打开态：portal 进宿主（absolute）。
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();

    // 导航切视图：ChatView 卸载 → 宿主置 null，同时弹窗进入离场。
    await act(async () => {
      root.render(
        <LayerScopeProvider scope="column">
          <DialogFrame open={false} onClose={() => undefined}>
            <button data-autofocus>ok</button>
          </DialogFrame>
        </LayerScopeProvider>,
      );
      useOverlayHostStore.getState().setHost(null);
    });

    // 关键：不得以 fixed 全屏重挂一份新子树（那会让用户看到「又弹了一下」）。
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('宿主摘除关闭后再次开启：hostSeen 重新起算，不再误杀离场动画', async () => {
    // 复用同一个组件实例（App 里 GlobalSearchDialog 常驻挂载，只切 open）。
    const hostA = document.createElement('div');
    document.body.appendChild(hostA);
    act(() => useOverlayHostStore.getState().setHost(hostA));
    const { root } = await mount(
      <LayerScopeProvider scope="column">
        <DialogFrame open onClose={() => undefined}>
          <button data-autofocus>ok</button>
        </DialogFrame>
      </LayerScopeProvider>,
    );
    await act(async () => {});
    // 第一轮：宿主摘除式关闭（应直接收摊）。
    await act(async () => {
      root.render(
        <LayerScopeProvider scope="column">
          <DialogFrame open={false} onClose={() => undefined}>
            <button data-autofocus>ok</button>
          </DialogFrame>
        </LayerScopeProvider>,
      );
      useOverlayHostStore.getState().setHost(null);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(400);
    });

    // 第二轮：无宿主场景重新开启，必须能正常播离场动画（不得被上一轮的状态误杀）。
    await act(async () => {
      root.render(
        <LayerScopeProvider scope="column">
          <DialogFrame open onClose={() => undefined}>
            <button data-autofocus>ok</button>
          </DialogFrame>
        </LayerScopeProvider>,
      );
    });
    await act(async () => {
      root.render(
        <LayerScopeProvider scope="column">
          <DialogFrame open={false} onClose={() => undefined}>
            <button data-autofocus>ok</button>
          </DialogFrame>
        </LayerScopeProvider>,
      );
    });
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.className).toContain('modal-scale-out');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    hostA.remove();
  });

  it('本就无宿主的场景（总控台/看板）仍正常播离场动画后卸载', async () => {
    act(() => useOverlayHostStore.getState().setHost(null));
    const { root } = await mount(
      <LayerScopeProvider scope="column">
        <DialogFrame open onClose={() => undefined}>
          <button data-autofocus>ok</button>
        </DialogFrame>
      </LayerScopeProvider>,
    );
    await act(async () => {
      root.render(
        <LayerScopeProvider scope="column">
          <DialogFrame open={false} onClose={() => undefined}>
            <button data-autofocus>ok</button>
          </DialogFrame>
        </LayerScopeProvider>,
      );
    });
    // 离场期间保留 DOM 播动画（fixed 退化路径行为不变；window 模式 portal 到 body）。
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.className).toContain('modal-scale-out');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
