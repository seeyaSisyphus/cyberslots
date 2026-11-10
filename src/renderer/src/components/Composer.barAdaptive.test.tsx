// @vitest-environment jsdom
/**
 * Composer 底栏宽度自适应与防撞车 DOM 契约测试：
 * 1. ModelPicker 胶囊触发器必须带 flex min-w-0 + w-full max-w-full overflow-hidden，
 *    内部模型名 span 带 truncate（不与 overflow-* 同元素，守契约 270），杜绝长模型名越界覆盖 ContextRing / Stop 按钮；
 * 2. ModelPicker 在 hideEffort=true 时隐去「｜思考深度」文字，释放胶囊宽度给模型名；
 * 3. AddMenu 在 hideGoal=true / hideSwarm=true 但引擎不支持对应能力时不渲染孤立空分割线或假阳金点；
 * 4. useComposerBarLayout 绑定 ResizeObserver 随卡片宽度变化实时驱动渐进收起与 ±6px 迟滞防抖。
 */
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore, type SessionUiState } from '../store/chatStore';
import { AddMenu, ModelPicker } from './Composer';
import { useComposerBarLayout, type ComposerBarLayoutResult } from './composerBarLayout';

const SID = 's-bar-adaptive';
const roots: Root[] = [];

const PI_MODEL_FIXTURES = [
  {
    slug: 'deepseek/deepseek-v4.1-flash',
    provider: 'deepseek',
    modelID: 'deepseek-v4.1-flash',
    displayName: 'DeepSeek V4.1 Flash',
    efforts: ['off', 'low', 'high', 'max'],
    defaultEffort: 'max',
  },
];

function mount(ui: JSX.Element): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(ui);
  });
  return { container, root };
}

const baseMeta = (): SessionMeta => ({
  id: SID,
  engine: 'pi',
  title: 'adaptive-test',
  cwd: '',
  chatMode: 'chat',
  modelId: 'deepseek/deepseek-v4.1-flash',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  capabilities: {
    goal: true,
    swarm: false,
    tower: false,
  } as never,
});

const baseUi = (): SessionUiState => ({
  messages: [],
  models: {
    current: 'deepseek/deepseek-v4.1-flash',
    available: ['deepseek/deepseek-v4.1-flash'],
  },
  modes: { current: 'default', available: ['default', 'yolo'], planMode: false },
  commands: [],
  usage: { used: 42000, size: 128000 },
});

describe('ModelPicker 窄宽防越界与两段式思考深度收起', () => {
  beforeEach(() => {
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      piCatalogGet: vi.fn().mockResolvedValue({ models: PI_MODEL_FIXTURES }),
    };
    useChatStore.setState({
      sessions: [baseMeta()],
      ui: { [SID]: baseUi() },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: PI_MODEL_FIXTURES as never,
      efforts: { [SID]: 'max' },
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    useChatStore.setState({ sessions: [], ui: {}, piModels: [], efforts: {}, activeSessionId: null });
  });

  it('外层容器具备 flex min-w-0 且 button 具备 w-full min-w-0 max-w-full overflow-hidden，杜绝长模型名越界遮挡右侧按钮', () => {
    const { container } = mount(<ModelPicker sessionId={SID} hideEffort={false} />);
    const wrapper = container.firstElementChild as HTMLElement;
    const button = container.querySelector('button')!;

    expect(wrapper).not.toBeNull();
    expect(wrapper.className).toContain('flex');
    expect(wrapper.className).toContain('min-w-0');

    expect(button.className).toContain('w-full');
    expect(button.className).toContain('min-w-0');
    expect(button.className).toContain('max-w-full');
    expect(button.className).toContain('overflow-hidden');

    // 模型名 span 独立承担 truncate，不与 overflow-hidden 同元素（契约 270）
    const truncateSpan = button.querySelector('span.truncate')!;
    expect(truncateSpan).not.toBeNull();
    expect(truncateSpan.className).not.toMatch(/overflow-(hidden|clip|auto|scroll)/);
    expect(truncateSpan.textContent).toContain('DeepSeek V4.1 Flash');
  });

  it('hideEffort 从 false 切到 true 时收起「｜思考深度」后缀，释放胶囊宽度给模型名', () => {
    const { container, root } = mount(<ModelPicker sessionId={SID} hideEffort={false} />);
    const button = container.querySelector('button')!;
    // 展开态：同时包含模型名与思考深度档位文案
    expect(button.textContent).toContain('DeepSeek V4.1 Flash');
    const fullTextLen = (button.textContent ?? '').length;

    // 窄宽退避态：hideEffort=true 时隐藏思考深度分割线与文案
    act(() => {
      root.render(<ModelPicker sessionId={SID} hideEffort={true} />);
    });
    expect(button.textContent).toContain('DeepSeek V4.1 Flash');
    expect((button.textContent ?? '').length).toBeLessThan(fullTextLen);
  });
});

describe('AddMenu 折叠区能力门禁与防空分割线', () => {
  beforeEach(() => {
    useChatStore.setState({
      settings: { language: 'zh', browserUse: { enabled: false }, computerUse: false } as never,
      sessions: [{ ...baseMeta(), capabilities: { goal: false, swarm: false, tower: false } as never }],
      ui: { [SID]: baseUi() },
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      efforts: {},
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('当 hideGoal=true & hideSwarm=true 但引擎均不支持时，+ 菜单不渲染孤立分割线，也不误亮金色活跃角标', () => {
    const { container, root } = mount(
      <AddMenu
        sessionId={SID}
        hideGoal={true}
        goalMode={true}
        goalActive={true}
        goalCapable={false}
        hideSwarm={true}
        onToggleGoal={vi.fn()}
        onExpand={vi.fn()}
        onPickFiles={vi.fn()}
        onTogglePlan={vi.fn()}
        onToolBlocked={vi.fn()}
      />,
    );

    // 触发按钮上不应出现活跃微标
    const triggerBtn = container.querySelector('button')!;
    expect(triggerBtn.querySelector('.bg-accent')).toBeNull();

    // 打开菜单：不应出现 border-t 分割线
    act(() => {
      triggerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('.border-t.border-line')).toBeNull();

    // 反例自检：当 goalCapable=true 时，触发按钮上的活跃微标与展开菜单内的分割线立即出现
    act(() => {
      root.render(
        <AddMenu
          sessionId={SID}
          hideGoal={true}
          goalMode={true}
          goalActive={true}
          goalCapable={true}
          hideSwarm={true}
          onToggleGoal={vi.fn()}
          onExpand={vi.fn()}
          onPickFiles={vi.fn()}
          onTogglePlan={vi.fn()}
          onToolBlocked={vi.fn()}
        />,
      );
    });
    expect(triggerBtn.querySelector('.bg-accent')).not.toBeNull();
    expect(container.querySelector('.border-t.border-line')).not.toBeNull();
  });
});

describe('useComposerBarLayout 响应式 ResizeObserver 联动', () => {
  let resizeCallback: (() => void) | null = null;
  let origResizeObserver: typeof ResizeObserver;

  beforeEach(() => {
    origResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: () => void) {
        resizeCallback = cb;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;

    (window as unknown as { cyberslots: unknown }).cyberslots = {
      piCatalogGet: vi.fn().mockResolvedValue({ models: PI_MODEL_FIXTURES }),
    };
    useChatStore.setState({
      sessions: [baseMeta()],
      ui: { [SID]: baseUi() },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: PI_MODEL_FIXTURES as never,
      efforts: { [SID]: 'max' },
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    globalThis.ResizeObserver = origResizeObserver;
    resizeCallback = null;
    useChatStore.setState({ sessions: [], ui: {}, piModels: [], efforts: {}, activeSessionId: null });
  });

  it('随卡片 clientWidth 缩窄与回拉动态更新 bar* 显隐并执行迟滞防抖', () => {
    let latest: ComposerBarLayoutResult | null = null;
    let mockWidth = 720;

    function Harness({ goalMode = false }: { goalMode?: boolean }): JSX.Element {
      const ref = useRef<HTMLDivElement | null>(null);
      const layout = useComposerBarLayout(SID, ref, {
        isPlan: false,
        planEngineSupported: true,
        permissionVisible: true,
        showGoal: true,
        goalMode,
        goalActive: false,
        showCornerToggle: false,
      });
      latest = layout;
      return (
        <div
          ref={(el) => {
            ref.current = el;
            if (el) {
              Object.defineProperty(el, 'clientWidth', {
                configurable: true,
                get: () => mockWidth,
              });
            }
          }}
        />
      );
    }

    mount(<Harness />);
    act(() => {
      resizeCallback?.();
    });

    // 720px 宽：支持的能力（plan / permission / race / goal）全部显示，不支持的（swarm / tower）为 false
    expect(latest!.barPlan).toBe(true);
    expect(latest!.barPermission).toBe(true);
    expect(latest!.barRace).toBe(true);
    expect(latest!.barGoal).toBe(true);
    expect(latest!.barSwarm).toBe(false);
    expect(latest!.barTower).toBe(false);
    expect(latest!.barContextRing).toBe(true);
    expect(latest!.hideEffort).toBe(false);

    // 缩窄到 465px：未开启的 goal 与 race 退入 + 菜单，plan 与 permission 仍在底栏
    mockWidth = 465;
    act(() => {
      resizeCallback?.();
    });
    expect(latest!.barGoal).toBe(false);
    expect(latest!.barRace).toBe(false);
    expect(latest!.barPermission).toBe(true);
    expect(latest!.barPlan).toBe(true);

    // 缩窄到 340px：左侧开关全退入 + 菜单，右侧收起思考深度以保全模型全名，但保留 ContextRing
    mockWidth = 340;
    act(() => {
      resizeCallback?.();
    });
    expect(latest!.barPlan).toBe(false);
    expect(latest!.hideEffort).toBe(true);
    expect(latest!.barContextRing).toBe(true);

    // 缩窄到 290px：极窄下连 ContextRing 也退避隐藏
    mockWidth = 290;
    act(() => {
      resizeCallback?.();
    });
    expect(latest!.barContextRing).toBe(false);
  });
});
