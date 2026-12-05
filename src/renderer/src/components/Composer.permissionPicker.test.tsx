// @vitest-environment jsdom
// 需要 jsdom：渲染层模块（logger.ts 等）模块级访问 window。
/**
 * PermissionPicker 权限档位菜单 portal 契约回归测试。
 *
 * 背景（真实缺陷）：底栏模式开关 2026-09-10 起被 AnimatedBarItem 包裹 —— 该容器用
 * overflow-hidden + scale(transform) 做收放动画，于是 a) 后代浮层被容器整块裁剪；
 * b) 后代的 position:fixed（菜单遮罩）被 transform 降级为「相对容器」定位。权限菜单
 * 当时仍是就地 absolute 渲染，DOM 里明明渲染了、视觉上却被裁成 0 高度 —— 用户看到
 * 的就是「点权限图标没反应、菜单弹不出来」。
 *
 * 契约：菜单与遮罩必须 createPortal 到 body（Dropdown 的 anchor 通道），不得留在
 * 底栏收放容器内。本测试把该容器结构原样搬进来复现：一旦有人拿掉 anchor、退回就地
 * 渲染，容器内立刻就能查到菜单节点 / 容器成为菜单祖先，测试即失败。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { useChatStore, type SessionUiState } from '../store/chatStore';
import { resetSessionSettingControllerForTest } from '../store/sessionSettingController';
import { PermissionPicker } from './Composer';

const SID = 's1';

const meta = (): SessionMeta => ({
  id: SID,
  engine: 'kimi',
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const uiState = (): SessionUiState => ({
  messages: [],
  models: { current: '', available: [] },
  modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
  commands: [],
});

/** 菜单根节点（Dropdown 的就地/portal 两种形态同款类名）。 */
const MENU_SEL = '[class~="min-w-40"]';
/** 裁剪源：底栏收放容器本体的类名特征。 */
const CLIP_CLS = 'overflow-hidden';

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

async function mountWithClipWrapper(): Promise<{ container: HTMLDivElement; wrapper: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  // 与 Composer 底栏 AnimatedBarItem 同结构：overflow-hidden + scale 收放容器。
  // render 是并发异步的 —— 必须在 act 里等待落盘后再取 wrapper。
  await act(async () => {
    root.render(
      <div className={CLIP_CLS} style={{ transform: 'scale(1)' }}>
        <PermissionPicker sessionId={SID} />
      </div>,
    );
  });
  const wrapper = container.firstElementChild as HTMLDivElement;
  return { container, wrapper, root };
}

describe('PermissionPicker 权限菜单的 portal 契约', () => {
  beforeEach(() => {
    resetSessionSettingControllerForTest();
    useChatStore.setState({
      sessions: [meta()],
      ui: { [SID]: uiState() },
      settings: { language: 'zh' } as never,
    });
  });

  afterEach(async () => {
    resetSessionSettingControllerForTest();
    vi.restoreAllMocks();
    for (const entry of mounted.splice(0)) {
      await act(async () => {
        entry.root.unmount();
      });
      entry.container.remove();
    }
    document.body.innerHTML = '';
    useChatStore.setState({ sessions: [], ui: {}, activeSessionId: null });
  });

  it('菜单 portal 到 body：不被底栏收放容器裁剪，且容器内查不到菜单节点', async () => {
    const { container, wrapper, root } = await mountWithClipWrapper();

    // 未展开时无菜单。
    expect(wrapper.querySelector(MENU_SEL)).toBeNull();

    const trigger = wrapper.querySelector('button');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 回归点①：菜单不得渲染在收放容器内（就地 absolute 会被裁到不可见）。
    expect(wrapper.querySelector(MENU_SEL)).toBeNull();
    // 回归点②：菜单必须出现在 body 上。
    const menu = document.querySelector(MENU_SEL);
    expect(menu).not.toBeNull();
    expect(container.contains(menu)).toBe(false);
    // 回归点③：菜单祖先链上不得再出现裁剪容器（fixed 遮罩也一并出容器）。
    expect(menu!.closest(`.${CLIP_CLS}`)).toBeNull();
    // 三个档位项齐全（default / auto / yolo）。
    expect(menu!.querySelectorAll('button').length).toBe(3);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('portal 后菜单仍可点选：选中档位走统一权限切换控制器', async () => {
    const sessionSetMode = vi.fn(async () => 'auto' as const);
    Object.assign(window, { cyberslots: { sessionSetMode } });
    const { container, wrapper, root } = await mountWithClipWrapper();
    const trigger = wrapper.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const options = Array.from(document.querySelectorAll(`${MENU_SEL} button`));
    expect(options.length).toBe(3);
    await act(async () => {
      options[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(sessionSetMode).toHaveBeenCalledWith(SID, 'auto');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('★ 引擎只声明 default（Pi）时整条权限入口不渲染 —— 不谎报 auto/yolo', async () => {
    // Pi 核心无权限面：适配器 modes.update 的 available 恒为 ['default']。
    // UI 必须按引擎声明收敛，而不是继续渲染两档「点了必被拒绝」的假入口。
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'pi' }],
      ui: {
        [SID]: {
          ...uiState(),
          modes: { current: 'default', available: ['default'], planMode: false },
        },
      },
    } as never);
    const { container, root } = await mountWithClipWrapper();
    expect(container.querySelector('button')).toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('★ 未启动 runtime（emptyUi）+ Pi：shared permissionModesFor 收敛 default，入口不渲染', async () => {
    // M9 单一真源：ui.modes.available 为空时按 engine 调 permissionModesFor。
    // Pi 只有 default → visible=false；即使全局默认是 auto，也不显示可切换入口。
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'pi', permissionMode: 'auto' }],
      ui: {
        [SID]: {
          ...uiState(),
          modes: { current: 'auto', available: [], planMode: false },
        },
      },
    } as never);
    const { container, root } = await mountWithClipWrapper();
    expect(container.querySelector('button')).toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('★ 未启动 runtime（emptyUi）+ 其他引擎：shared 表仍给三档（对照）', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'codex', permissionMode: 'default' }],
      ui: {
        [SID]: {
          ...uiState(),
          modes: { current: 'default', available: [], planMode: false },
        },
      },
    } as never);
    const { container, wrapper, root } = await mountWithClipWrapper();
    await act(async () => {
      wrapper.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelectorAll(`${MENU_SEL} button`).length).toBe(3);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('引擎声明的值域优先于静态三档：available=[default,auto] 时只出两项', async () => {
    useChatStore.setState({
      ui: {
        [SID]: {
          ...uiState(),
          modes: { current: 'default', available: ['default', 'auto'], planMode: false },
        },
      },
    } as never);
    const { container, wrapper, root } = await mountWithClipWrapper();
    await act(async () => {
      wrapper.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelectorAll(`${MENU_SEL} button`).length).toBe(2);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('align="right" 时 portal 菜单按右缘锚定（用于右侧窄 dock 的 Sidechat 面板防溢出）', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    await act(async () => {
      root.render(<PermissionPicker sessionId={SID} align="right" />);
    });
    const trigger = container.querySelector('button')!;
    trigger.getBoundingClientRect = () =>
      ({ top: 600, bottom: 632, left: 1000, right: 1032, width: 32, height: 32, x: 1000, y: 600, toJSON: () => ({}) }) as DOMRect;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const menu = document.querySelector(MENU_SEL) as HTMLElement | null;
    expect(menu).not.toBeNull();
    expect(menu!.style.right).not.toBe('');
    expect(menu!.style.left).toBe('');
  });
});
