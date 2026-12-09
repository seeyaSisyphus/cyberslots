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

function settingsWith(composerLayout: ComposerLayout, defaultPermissionMode: 'default' | 'auto' | 'yolo' = 'default'): never {
  return {
    language: 'zh',
    browserUse: { enabled: false },
    computerUse: false,
    sendKey: 'enter',
    engineOrder: ['codex', 'kimi', 'dsh'],
    defaultPermissionMode,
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

function setStore(
  settings: never,
  meta: SessionMeta,
  currentPermission: 'default' | 'auto' | 'yolo' = 'default',
): void {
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
        modes: { current: currentPermission, available: ['default', 'auto', 'yolo'], planMode: false },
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

let sessionSetPlanModeMock = vi.fn(async (_id: string, active: boolean) => active);
let sessionSetModeMock = vi.fn(async (_id: string, m: string) => m);
let sessionPromptMock = vi.fn(async (..._args: unknown[]) => undefined);

beforeEach(() => {
  document.body.innerHTML = '';
  sessionSetPlanModeMock = vi.fn(async (_id: string, active: boolean) => active);
  sessionSetModeMock = vi.fn(async (_id: string, mode: string) => mode);
  sessionPromptMock = vi.fn(async (..._args: unknown[]) => undefined);
  Reflect.set(
    window,
    'cyberslots',
    new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        sessionPrompt: sessionPromptMock,
        sessionSetPlanMode: sessionSetPlanModeMock,
        sessionSetMode: sessionSetModeMock,
        onAntigravityAccountsUpdated: vi.fn(() => () => undefined),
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
    setStore(settingsWith({ desktop: { placements: { files: 'inline' } } }), sessionMeta('kimi'));
    const { container } = mountComposer();

    const inlineFiles = container.querySelector<HTMLButtonElement>(
      '[data-composer-bar-item="visible"] button[aria-label="选择文件…"]',
    );
    expect(inlineFiles, 'files=inline 时底栏应出现文件按钮').toBeTruthy();

    openPlusMenu(container);
    expect(menuButtonTexts(container).some((text) => text.includes('选择文件'))).toBe(false);
  });

  it('goal=menu：底栏无可见 Goal，+ 菜单出现 Goal 行', () => {
    setStore(settingsWith({ desktop: { placements: { goal: 'menu' } } }), sessionMeta('kimi'));
    const { container } = mountComposer();

    const visibleGoal = visibleBarItems(container).some((item) => item.querySelector('svg.lucide-target'));
    expect(visibleGoal, 'goal=menu 时底栏不应有可见 Goal 按钮').toBe(false);

    openPlusMenu(container);
    expect(menuButtonTexts(container).some((text) => text.includes('创建目标'))).toBe(true);
  });

  it('expand=menu：只在菜单出现，展开后也不强制内联收起按钮', () => {
    setStore(settingsWith({ desktop: { placements: { expand: 'menu' } } }), sessionMeta('kimi'));
    const { container } = mountComposer();

    expect(container.querySelector('button[aria-label="放大输入框"]')).toBeNull();

    openPlusMenu(container);
    const expandItem = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('放大输入框'),
    );
    expect(expandItem, '+ 菜单应承接 expand=menu').toBeTruthy();
    act(() => expandItem!.click());

    expect(container.querySelector('[data-composer-expanded="1"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="收起"]'), 'menu 档展开后不得强制内联收起').toBeNull();
  });

  it('dsh minimal：preset 感知后底栏与 + 菜单都不出现计划模式', () => {
    setStore(
      settingsWith({}),
      sessionMeta('dsh', { agentPreset: 'minimal' }),
    );
    const { container } = mountComposer();

    const visiblePlan = visibleBarItems(container).some((item) =>
      item.querySelector('svg.lucide-clipboard-list'),
    );
    expect(visiblePlan, 'dsh minimal 底栏不应出现计划模式').toBe(false);

    openPlusMenu(container);
    expect(menuButtonTexts(container).some((text) => text.includes('计划模式'))).toBe(false);
  });

  it('permission=menu 时仅当偏离全局默认权限档才将 + 图标变色，且不渲染右上角小点', () => {
    setStore(
      settingsWith({ desktop: { placements: { permission: 'menu' } } }, 'yolo'),
      sessionMeta('kimi', { permissionMode: 'yolo' }),
      'yolo',
    );
    const { container: sameContainer } = mountComposer();
    const sameBtn = plusButton(sameContainer);
    expect(sameBtn.querySelector('.bg-accent')).toBeNull();
    expect(sameBtn.className).not.toContain('text-accent');

    setStore(
      settingsWith({ desktop: { placements: { permission: 'menu' } } }, 'yolo'),
      sessionMeta('kimi', { permissionMode: 'auto' }),
      'auto',
    );
    const { container: diffContainer } = mountComposer();
    expect(diffContainer.querySelector('button svg.lucide-plus')).toBeTruthy();
    const diffBtn = plusButton(diffContainer);
    expect(diffBtn.querySelector('.bg-accent')).toBeNull();
    expect(diffBtn.className).toContain('text-accent');

    openPlusMenu(diffContainer);
    expect(diffBtn.className).toContain('text-accent');
    expect(diffBtn.className).toContain('bg-bg-hover');
  });

  it('plan 与 permission 收入 + 菜单后点击可实际切换（含 activeSessionId 未同步场景）', () => {
    setStore(
      settingsWith({ desktop: { placements: { plan: 'menu', permission: 'menu' } } }),
      sessionMeta('kimi'),
    );
    useChatStore.setState({ activeSessionId: null });
    const { container } = mountComposer();

    openPlusMenu(container);
    const planItem = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('计划模式'),
    );
    expect(planItem).toBeTruthy();
    act(() => planItem!.click());
    expect(sessionSetPlanModeMock).toHaveBeenCalledWith(SID, true);

    openPlusMenu(container);
    const permItem = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('权限'),
    );
    expect(permItem).toBeTruthy();
    act(() => permItem!.click());
    const autoItem = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('全自动'),
    );
    expect(autoItem, '点击权限行应打开三档权限子菜单').toBeTruthy();
    act(() => autoItem!.click());
    expect(sessionSetModeMock).toHaveBeenCalledWith(SID, 'auto');
  });

  it('order 同步控制底栏左到右顺序，Antigravity ⚡ Swarm 自动附带 /swarm 并发送后复位', () => {
    setStore(
      settingsWith({
        desktop: {
          order: ['swarm', 'goal', 'race', 'xagent', 'files', 'expand', 'permission', 'plan', 'tower'],
        },
      }),
      sessionMeta('antigravity', { capabilities: { goal: false, swarm: false, tower: false } as never }),
    );
    useChatStore.setState({ drafts: { [SID]: 'inspect modules' } } as never);
    const { container } = mountComposer();

    const visibleLabels = visibleBarItems(container).map(
      (item) => item.querySelector('button[aria-label]')?.getAttribute('aria-label') ?? item.querySelector('svg')?.className?.baseVal ?? '',
    );
    expect(visibleLabels[0]).toBe('Swarm');

    const swarmBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Swarm"]');
    expect(swarmBtn?.getAttribute('aria-pressed')).toBe('false');
    act(() => swarmBtn!.click());
    expect(swarmBtn?.getAttribute('aria-pressed')).toBe('true');

    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
    expect(sendBtn).toBeTruthy();
    act(() => sendBtn!.click());
    expect(sessionPromptMock).toHaveBeenCalledWith(
      expect.objectContaining({ displayText: '/swarm inspect modules' }),
    );
    expect(swarmBtn?.getAttribute('aria-pressed')).toBe('false');
  });

  it('英文 + 菜单文案精简（Expand input）且所有菜单项带 whitespace-nowrap 不换行', () => {
    setStore(
      {
        ...(settingsWith({
          desktop: { placements: { plan: 'menu', permission: 'menu', race: 'menu', xagent: 'menu' } },
        }) as Record<string, unknown>),
        language: 'en',
      } as never,
      sessionMeta('kimi'),
    );
    const { container } = mountComposer();

    openPlusMenu(container);
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter((b) =>
      b.className.includes('px-3 py-1.5'),
    );
    const texts = buttons.map((b) => b.textContent ?? '');
    expect(texts.some((txt) => txt.includes('Expand input'))).toBe(true);
    expect(texts.some((txt) => txt.includes('Expand to large editor'))).toBe(false);
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    for (const btn of buttons) {
      expect(btn.className, `+ 菜单项「${btn.textContent}」必须带 whitespace-nowrap`).toContain('whitespace-nowrap');
    }
  });

  it('sessionLink 默认进 + 菜单：点击打开会话选择器并写入草稿，移入 inline 后在底栏直显', async () => {
    const candidates = [
      {
        sessionId: 's-target-1',
        title: 'API Refactor',
        engine: 'codex',
        kind: 'chat',
        cwd: '/repo/api',
        workspaceKey: '/repo/api',
        turnCount: 3,
        updatedAt: 100,
        sameWorkspace: true,
      },
    ];
    const listCandidatesMock = vi.fn(async () => candidates);
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        sessionPrompt: sessionPromptMock,
        sessionSetPlanMode: sessionSetPlanModeMock,
        sessionSetMode: sessionSetModeMock,
        sessionLinkListCandidates: listCandidatesMock,
        onAntigravityAccountsUpdated: vi.fn(() => () => undefined),
      },
      {
        get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
      },
    );

    const { useSessionLinkStore } = await import('../store/sessionLinkStore');
    useSessionLinkStore.setState({ drafts: {} });

    setStore(settingsWith({}), sessionMeta('kimi'));
    const { container } = mountComposer();

    // 默认在 + 菜单中，不在底栏内联
    expect(visibleBarItems(container).some((item) => item.querySelector('svg.lucide-link-2'))).toBe(false);

    openPlusMenu(container);
    const linkMenuBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('关联对话'),
    );
    expect(linkMenuBtn).toBeTruthy();

    await act(async () => {
      linkMenuBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const picker = document.body.querySelector<HTMLElement>('[data-testid="session-link-picker-popover"]');
    expect(picker).not.toBeNull();
    expect(picker?.textContent).toContain('API Refactor');

    const pickRowBtn = Array.from(picker!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      (b.textContent ?? '').includes('API Refactor'),
    );
    expect(pickRowBtn).toBeTruthy();
    await act(async () => {
      pickRowBtn!.click();
    });

    expect(useSessionLinkStore.getState().getDraftLinks(SID)).toHaveLength(1);
    expect(useSessionLinkStore.getState().getDraftLinks(SID)[0]?.targetSessionId).toBe('s-target-1');
    expect(plusButton(container).className).toContain('text-accent');

    // 当用户拖入 inline 时，底栏直显 Link2 按钮且 + 菜单不再重复
    setStore(settingsWith({ desktop: { placements: { sessionLink: 'inline' } } }), sessionMeta('kimi'));
    const { container: inlineContainer } = mountComposer();
    const inlineBtn = inlineContainer.querySelector<HTMLButtonElement>(
      '[data-composer-bar-item="visible"] button[aria-label="关联对话"]',
    );
    expect(inlineBtn).toBeTruthy();
    openPlusMenu(inlineContainer);
    expect(menuButtonTexts(inlineContainer).some((text) => text.includes('关联对话'))).toBe(false);
    useSessionLinkStore.setState({ drafts: {} });
  });
});
