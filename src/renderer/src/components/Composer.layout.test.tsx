// @vitest-environment jsdom
/**
 * Composer 整机布局契约（hook → props → 真实渲染）：
 * 1. store 中 files=inline：底栏出现文件按钮，+ 菜单不再重复；
 * 2. store 中 goal=menu：Goal 不在底栏可见项里，但 + 菜单出现 Goal 行；
 * 3. dsh minimal：preset 感知 planSupported=false → 底栏无可见 Plan，+ 菜单也无 Plan。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ComposerLayout } from '@shared/composerLayout';
import type { EngineId, SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import Composer from './Composer';

const SID = 's-composer-layout';
const roots: Root[] = [];

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

function settingsWith(composerLayout: ComposerLayout): never {
  return {
    language: 'zh',
    browserUse: { enabled: false },
    computerUse: false,
    sendKey: 'enter',
    engineOrder: ['codex', 'kimi', 'dsh'],
    composerLayout,
  } as never;
}

function sessionMeta(engine: EngineId, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine,
    title: 'layout-test',
    cwd: '/tmp/layout',
    chatMode: 'chat',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    capabilities: { goal: true, swarm: false, tower: false },
    ...overrides,
  } as SessionMeta;
}

function setStore(settings: never, meta: SessionMeta): void {
  useChatStore.setState({
    settings,
    sessions: [meta],
    activeSessionId: SID,
    drafts: { [SID]: '' },
    draftAttachments: {},
    selections: {},
    ui: {
      [SID]: {
        messages: [],
        models: { current: '', available: [] },
        modes: { current: 'default', available: ['default', 'yolo'], planMode: false },
        commands: [],
        usage: { used: 0, size: 0 },
      },
    },
    goals: {},
    efforts: {},
    sending: {},
    cancelling: {},
    dispatching: {},
    undoing: {},
    queues: {},
    composerDrafts: {},
    pendingComposerFiles: {},
    codexCatalog: [],
    kimiModels: [],
    claudeModelLabels: {},
    ompCatalog: null,
    dshCatalog: null,
    piModels: [],
  } as never);
}

function mountComposer(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<Composer sessionId={SID} />);
  });
  return { container, root };
}

function plusButton(container: HTMLElement): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    b.querySelector('svg.lucide-plus'),
  );
  if (!button) throw new Error('+ menu trigger not found');
  return button;
}

function openPlusMenu(container: HTMLElement): void {
  act(() => plusButton(container).click());
}

function visibleBarItems(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-composer-bar-item="visible"]'));
}

function menuButtonTexts(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button')).map((b) => b.textContent ?? '');
}

beforeEach(() => {
  document.body.innerHTML = '';
  Reflect.set(
    window,
    'cyberslots',
    new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        sessionPrompt: vi.fn(async () => undefined),
      },
      {
        get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
      },
    ),
  );
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
});

describe('Composer 整机 · 共享布局接线', () => {
  it('files=inline：底栏出现文件入口，+ 菜单不重复', () => {
    setStore(settingsWith({ desktop: { kimi: { files: 'inline' } } }), sessionMeta('kimi'));
    const { container } = mountComposer();

    const inlineFiles = container.querySelector<HTMLButtonElement>(
      '[data-composer-bar-item="visible"] button[aria-label="选择文件…"]',
    );
    expect(inlineFiles, 'files=inline 时底栏应出现文件按钮').toBeTruthy();

    openPlusMenu(container);
    expect(menuButtonTexts(container).some((text) => text.includes('选择文件'))).toBe(false);
  });

  it('goal=menu：底栏无可见 Goal，+ 菜单出现 Goal 行', () => {
    setStore(settingsWith({ desktop: { kimi: { goal: 'menu' } } }), sessionMeta('kimi'));
    const { container } = mountComposer();

    const visibleGoal = visibleBarItems(container).some((item) => item.querySelector('svg.lucide-target'));
    expect(visibleGoal, 'goal=menu 时底栏不应有可见 Goal 按钮').toBe(false);

    openPlusMenu(container);
    expect(menuButtonTexts(container).some((text) => text.includes('创建目标'))).toBe(true);
  });

  it('expand=menu：只在菜单出现，展开后也不强制内联收起按钮', () => {
    setStore(settingsWith({ desktop: { kimi: { expand: 'menu' } } }), sessionMeta('kimi'));
    const { container } = mountComposer();

    expect(container.querySelector('button[aria-label="展开为大输入框"]')).toBeNull();

    openPlusMenu(container);
    const expandItem = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('展开为大输入框'),
    );
    expect(expandItem, '+ 菜单应承接 expand=menu').toBeTruthy();
    act(() => expandItem!.click());

    expect(container.querySelector('[data-composer-expanded="1"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="收起"]'), 'menu 档展开后不得强制内联收起').toBeNull();
  });

  it('dsh minimal：preset 感知后底栏与 + 菜单都不出现 Plan', () => {
    setStore(
      settingsWith({}),
      sessionMeta('dsh', { agentPreset: 'minimal' }),
    );
    const { container } = mountComposer();

    const visiblePlan = visibleBarItems(container).some((item) =>
      item.querySelector('svg.lucide-clipboard-list'),
    );
    expect(visiblePlan, 'dsh minimal 底栏不应出现 Plan').toBe(false);

    openPlusMenu(container);
    expect(menuButtonTexts(container).some((text) => text.trim() === 'Plan')).toBe(false);
  });
});
