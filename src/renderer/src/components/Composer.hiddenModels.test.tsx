// @vitest-environment jsdom
// 需要 jsdom：渲染层模块（logger.ts 等）模块级访问 window。
/**
 * omp 模型展示黑名单（`settings.ompHiddenModels`）—— 桌面渲染层契约。
 *
 * 背景：oh-my-pi 只剩 `omp` 一个引擎（2026-10-21 由 `omp-rpc` 正名），模型目录
 * 只有一份 `ompCatalog`，展示黑名单为 `ompHiddenModels`。
 *
 * 本文件钉住三条用户可见语义（都走真实组件挂载，不 mock 过滤逻辑本身）：
 *   ① ModelPicker（下拉模型列表）按 omp 的黑名单过滤；
 *   ② 恒保留当前模型 —— 选中项被隐藏时仍必须出现在列表里（否则用户「看不见自己
 *      正在用的模型」，也点不回去）；
 *   ③ Ctrl+M 循环模型时跨过被隐藏项，落到下一个**可见**模型。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OmpCatalog, PiConfigModelView, SessionMeta } from '@shared/types';

import { useChatStore, type SessionUiState } from '../store/chatStore';
import { resetPiCatalogLoaderForTest } from '../store/piCatalogLoader';
import Composer, { ModelPicker } from './Composer';

const SID = 's-omp-hidden';

/** 同一份目录喂给两个引擎：omp 的黑名单不得影响 omp，反之亦然。 */
const OMP_CATALOG: OmpCatalog = {
  models: [
    { slug: 'p/x', provider: 'p', providerName: 'Pprov', modelID: 'x', displayName: 'p/x' },
    { slug: 'p/y', provider: 'p', providerName: 'Pprov', modelID: 'y', displayName: 'p/y' },
    { slug: 'p/z', provider: 'p', providerName: 'Pprov', modelID: 'z', displayName: 'p/z' },
  ],
};

const PI_MODELS: PiConfigModelView[] = [
  { slug: 'p/a', provider: 'p', modelID: 'a', displayName: 'p/a', efforts: ['off', 'max'], defaultEffort: 'max' },
  { slug: 'p/x', provider: 'p', modelID: 'x', displayName: 'p/x', efforts: ['off', 'max'], defaultEffort: 'max' },
  { slug: 'p/b', provider: 'p', modelID: 'b', displayName: 'p/b', efforts: ['off', 'max'], defaultEffort: 'max' },
];

const meta = (engine: SessionMeta['engine'], modelId: string): SessionMeta => ({
  id: SID,
  engine,
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId,
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const uiWithModels = (current: string, available: string[]): SessionUiState => ({
  messages: [],
  models: { current, available },
  modes: { current: 'default', available: [], planMode: false },
  commands: [],
});

const roots: Root[] = [];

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

/** 打开 ModelPicker → 进入「主模型列表」视图（主控行带 ✦ 标记）。 */
async function openModelsView(container: HTMLElement): Promise<void> {
  const trigger = container.querySelector('button');
  expect(trigger, '未找到 ModelPicker 触发胶囊').not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const mainRow = Array.from(document.querySelectorAll('button')).find((b) =>
    (b.textContent ?? '').includes('✦'),
  );
  expect(mainRow, '未进入主模型列表视图（picker 结构变了？）').toBeTruthy();
  await act(async () => {
    mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** 模型列表本体（共享 `ModelList` 的 `[data-model-list]`；触发胶囊里的当前模型名
 *  不在此区域内，所以「当前模型是否真的进了列表」必须在这里断言，否则会被胶囊
 *  文字假绿）。 */
function modelsListText(): string {
  const list = document.querySelector('[data-model-list]');
  expect(list, '未找到模型列表（picker 结构变了？）').not.toBeNull();
  return list!.textContent ?? '';
}

function baseState(engine: SessionMeta['engine'], current: string, available: string[], settings: Record<string, unknown>): void {
  useChatStore.setState({
    sessions: [meta(engine, current)],
    activeSessionId: SID,
    ui: { [SID]: uiWithModels(current, available) },
    // browserUse/computerUse/sendKey：整树挂载 Composer（Ctrl+M 用例）时 AddMenu
    // 等子组件会直读这几个字段，缺了会 TypeError 打断挂载。
    settings: {
      language: 'zh',
      browserUse: { enabled: false },
      computerUse: false,
      sendKey: 'enter',
      ...settings,
    } as never,
    drafts: { [SID]: '' },
    draftAttachments: {},
    draftSegments: {},
    selections: {},
    goals: {},
    composerDrafts: {},
    pendingComposerFiles: {},
    codexCatalog: [],
    kimiModels: [],
    claudeModelLabels: {},
    ompCatalog: OMP_CATALOG,
    opencodeCatalog: null,
    dshCatalog: null,
    piModels: PI_MODELS,
    efforts: {},
    sending: {},
    cancelling: {},
    dispatching: {},
    undoing: {},
    // TopRails / 变更栏读取的容器字段：缺了会在整树挂载时直读成 undefined。
    queues: {},
    planDismissed: {},
    dismissedChanges: {},
    changesRefreshTick: {},
  } as never);
}

beforeEach(() => {
  // jsdom 无 matchMedia；展开选择器会渲染 HeightMorph（usePrefersReducedMotion）。
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as never;
  // jsdom 无 preload 桥：整块替身挂到 window（只写不读，无形状断言诉求）。
  // sessionChangesList 必须回数组：TopRails 会 await 后把结果直接 setState，
  // 回 undefined 会让 resolveVisibleChanges 读 .length 崩掉。
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    { sessionChangesList: vi.fn(async () => []) },
    {
      get: (target, key) =>
        key in target
          ? (target as Record<PropertyKey, unknown>)[key]
          : () => Promise.resolve(undefined),
    },
  );
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  useChatStore.setState({ sessions: [], ui: {}, efforts: {}, piModels: [], activeSessionId: null });
  resetPiCatalogLoaderForTest();
  vi.restoreAllMocks();
});

describe('ModelPicker · omp 取自己那一栏的展示黑名单', () => {
  it('omp 会话：`ompHiddenModels` 命中的模型不出现在模型列表里', async () => {
    baseState('omp', 'p/y', ['p/x', 'p/y', 'p/z'], { ompHiddenModels: ['p/x'] });
    const { container } = mount(<ModelPicker sessionId={SID} />);
    await openModelsView(container);

    // 列表里可见的是未被隐藏的两项……
    expect(modelsListText()).toContain('p/y');
    expect(modelsListText()).toContain('p/z');
    // ……被 omp 自己那一栏隐藏的项必须消失（修复前 omp 根本没接黑名单）。
    expect(modelsListText()).not.toContain('p/x');
    expect(document.body.textContent).not.toContain('p/x');
  });

  it('当前模型命中隐藏 → 仍留在列表里（恒保留语义，防「看不见自己在用的模型」）', async () => {
    baseState('omp', 'p/x', ['p/x', 'p/y'], { ompHiddenModels: ['p/x'] });
    const { container } = mount(<ModelPicker sessionId={SID} />);
    await openModelsView(container);

    // 断言必须落在**列表区**（触发胶囊本来就显示当前模型名，用 body 会假绿）。
    expect(modelsListText()).toContain('p/x');
    expect(modelsListText()).toContain('p/y');
  });

});

describe('Composer · Ctrl+M 循环模型跨过被隐藏项', () => {
  it('omp：Ctrl+M 落到下一个**可见**模型（被 omp 黑名单命中的项被跳过）', async () => {
    // available = [a, x, b]，x 被 omp 栏隐藏。可见序列 = [a, b]。
    baseState('omp', 'p/a', ['p/a', 'p/x', 'p/b'], { ompHiddenModels: ['p/x'] });
    const { container } = mount(<Composer key={SID} sessionId={SID} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(container).toBeTruthy();
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('p/a');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true }));
    });

    // 修复前 omp 不吃黑名单 → 顺序是 a → x（停在被隐藏的模型上）。
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('p/b');

    // 再按一次：b → 回卷到 a（可见环只有两项，x 永不进入）。
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true }));
    });
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('p/a');
  });
});

describe('ModelPicker & Composer · pi 取 piHiddenModels 黑名单', () => {
  it('pi 会话：piHiddenModels 命中的模型不出现在列表里，当前模型命中仍保留', async () => {
    baseState('pi', 'p/a', ['p/a', 'p/x', 'p/b'], { piHiddenModels: ['p/x'] });
    const { container } = mount(<ModelPicker sessionId={SID} />);
    await openModelsView(container);
    expect(modelsListText()).toContain('p/a');
    expect(modelsListText()).toContain('p/b');
    expect(modelsListText()).not.toContain('p/x');

    baseState('pi', 'p/x', ['p/x', 'p/b'], { piHiddenModels: ['p/x'] });
    const { container: c2 } = mount(<ModelPicker sessionId={SID} />);
    await openModelsView(c2);
    expect(modelsListText()).toContain('p/x');
    expect(modelsListText()).toContain('p/b');
  });

  it('pi：Ctrl+M 循环模型跨过被 piHiddenModels 隐藏的项', async () => {
    baseState('pi', 'p/a', ['p/a', 'p/x', 'p/b'], { piHiddenModels: ['p/x'] });
    mount(<Composer key={SID} sessionId={SID} />);
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true }));
    });
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('p/b');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true }));
    });
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('p/a');
  });
});
