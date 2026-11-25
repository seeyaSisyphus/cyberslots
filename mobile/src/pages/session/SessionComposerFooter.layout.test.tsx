/**
 * @vitest-environment jsdom
 *
 * SessionComposerFooter 布局接线：
 * - inline/menu 归属来自共享求解器：inline 项不重复进菜单，menu 项常驻；
 * - 语音菜单入口可达、激活样式与停止语义；
 * - 长文展开三态（auto/inline/menu）；
 * - 账号切换等固定项不受 menuActions 影响。
 */

import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../../rpc/client')>()),
);
vi.mock('../../components/MobileAntigravitySessionSwitch', () => ({
  MobileAntigravitySessionSwitch: () => React.createElement('div', { 'data-testid': 'account-switch' }),
}));

import type { ComposerLayout } from '@shared/composerLayout';

import { useI18nStore } from '../../i18n';
import type { PublicSettings, SessionRuntimeView, SessionSummary } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';
import { SessionComposerFooter, type SessionComposerFooterProps } from './SessionComposerFooter';

const SID = 's-layout';
const roots: Root[] = [];

function makeSession(): SessionSummary {
  return {
    id: SID,
    engine: 'kimi',
    title: 'layout',
    cwd: '/repo',
    chatMode: 'chat',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    pinned: false,
    updatedAt: 1,
    createdAt: 1,
  };
}

function runtime(): SessionRuntimeView {
  return {
    models: { current: 'kimi-k2', available: ['kimi-k2'], labels: { 'kimi-k2': 'Kimi K2' } },
    thinking: { current: 'high', available: ['low', 'high'] },
    modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
    usage: { used: 1200, size: 100_000 },
    capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true },
  };
}

function settingsWith(
  layout?: ComposerLayout,
  defaultPermissionMode: PublicSettings['defaultPermissionMode'] = 'default',
): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode,
    defaultPlanMode: false,
    engineOrder: ['kimi'],
    workspaces: [],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: true, mode: 'builtin' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 60,
    engineDefaults: {},
    ...(layout !== undefined ? { composerLayout: layout } : {}),
  } as unknown as PublicSettings;
}

function renderFooter(
  over: Partial<SessionComposerFooterProps> = {},
  layout?: ComposerLayout,
  defaultPermissionMode: PublicSettings['defaultPermissionMode'] = 'default',
): HTMLDivElement {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
  useRemoteStore.setState({ settings: settingsWith(layout, defaultPermissionMode) });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const props: SessionComposerFooterProps = {
    sessionId: SID,
    session: makeSession(),
    isZh: true,
    effectiveArchivedView: false,
    topRails: null,
    showExpandedInput: false,
    collapsedSlotHeight: 40,
    composerSlotRef: createRef<HTMLDivElement>(),
    collapseExpandedInput: vi.fn(),
    toggleExpandedInput: vi.fn(),
    isOverThreeLines: false,
    images: [],
    setImages: vi.fn(),
    imageLimit: 4,
    previewIndex: null,
    setPreviewIndex: vi.fn(),
    removeDraftImage: vi.fn(),
    docs: [],
    removeDocument: vi.fn(),
    fileChips: [],
    onRemoveFileChip: vi.fn(),
    hasAttachmentRows: false,
    xagentCapable: true,
    xagentActive: false,
    xagentChips: [],
    onOpenXAgent: vi.fn(),
    onEditXAgentChip: vi.fn(),
    onRemoveXAgentChip: vi.fn(),
    inputRef: createRef<HTMLTextAreaElement>(),
    fileInputRef: createRef<HTMLInputElement>(),
    engineBtnRef: createRef<HTMLButtonElement>(),
    planBtnRef: createRef<HTMLButtonElement>(),
    goalBtnRef: createRef<HTMLButtonElement>(),
    input: '',
    setInput: vi.fn(),
    rememberInputCaret: vi.fn(),
    trackCaret: vi.fn(),
    recordSelection: vi.fn(),
    tailLoaded: true,
    goalMode: false,
    queueBusy: false,
    busy: false,
    bgRunning: false,
    isPlan: false,
    slashOpen: false,
    slashQuery: null,
    onAcceptSlash: vi.fn(),
    onDismissSlash: vi.fn(),
    sttEnabled: true,
    sttActive: false,
    sttReady: true,
    sttLiveText: '',
    sttVolume: 0,
    onToggleVoiceInput: vi.fn(),
    onStopVoiceInput: vi.fn(),
    onOpenEnginePicker: vi.fn(),
    moreMenu: { mounted: true, leaving: false },
    setShowMore: vi.fn(),
    pickDocuments: vi.fn(),
    unfinishedRaceId: null,
    lastFinishedRaceId: null,
    onOpenRaceFire: vi.fn(),
    runtime: runtime(),
    sessionRunning: false,
    planCapable: true,
    goalCapable: true,
    towerCapable: true,
    towerActive: false,
    onTogglePlanMode: vi.fn(),
    onToggleGoalMode: vi.fn(),
    onSetTowerMode: vi.fn(),
    setShowPlanTip: vi.fn(),
    setShowGoalTip: vi.fn(),
    turnBusy: false,
    sending: false,
    enqueuing: false,
    inFlight: false,
    hasDraft: false,
    isStarting: false,
    awaiting: false,
    stopping: false,
    stopFlipped: false,
    flipBack: false,
    setFlipBack: vi.fn(),
    actionBtnRef: createRef<HTMLButtonElement>(),
    onActionClick: vi.fn(),
    onActionTouchStart: vi.fn(),
    onActionTouchMove: vi.fn(),
    onActionTouchEnd: vi.fn(),
    onActionContextMenu: vi.fn(),
    onSend: vi.fn(),
    onStopTurn: vi.fn(),
    showToast: vi.fn(),
    archivedBusy: false,
    onRestoreArchived: vi.fn(),
    onRequestDeleteArchived: vi.fn(),
    ...over,
  };
  act(() => root.render(<SessionComposerFooter {...props} />));
  return container;
}

const label = (container: ParentNode, text: string): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${text}"]`);

async function click(el: Element | null): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
    await Promise.resolve();
  });
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
  useRemoteStore.setState({ settings: null });
  vi.clearAllMocks();
});

describe('inline / menu 归属', () => {
  it('默认 plan/goal/xagent 未激活只在菜单；激活后内联且菜单双入口保留', async () => {
    const onTogglePlanMode = vi.fn();
    const container = renderFooter({ onTogglePlanMode });
    expect(label(container, '计划模式')).toBeNull();
    expect(label(container, '目标模式')).toBeNull();
    expect(label(container, '跨引擎子代理')).toBeNull();
    expect(container.textContent).toContain('计划模式');
    expect(container.textContent).toContain('目标模式');
    expect(container.textContent).toContain('跨引擎子代理');

    const active = renderFooter({ isPlan: true, goalMode: true, xagentActive: true });
    expect(label(active, '计划模式')).toBeTruthy();
    expect(label(active, '目标模式')).toBeTruthy();
    expect(label(active, '跨引擎子代理')).toBeTruthy();
    // 双入口：激活快捷按钮内联后，菜单条目仍存在。
    expect(active.textContent).toContain('计划模式');
    expect(active.textContent).toContain('目标模式');

    // active shortcut 点击保留 tip 语义，不切换模式。
    await click(label(active, '计划模式'));
    expect(onTogglePlanMode).not.toHaveBeenCalled();
  });

  it('plan 偏好 inline 时空闲也直显，点击切换模式且菜单不重复；点击菜单内行文案同样生效', async () => {
    const onTogglePlanMode = vi.fn();
    const container = renderFooter(
      { onTogglePlanMode },
      { mobile: { placements: { plan: 'inline', files: 'inline' } } },
    );
    const planBtn = label(container, '计划模式');
    expect(planBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(container.textContent).not.toContain('计划模式');
    await click(planBtn);
    expect(onTogglePlanMode).toHaveBeenCalledWith(true);

    expect(label(container, '添加文件')).toBeTruthy();
    expect(container.textContent).not.toContain('添加文件');

    const menuTogglePlan = vi.fn();
    const setShowMore = vi.fn();
    const menuHost = renderFooter({ onTogglePlanMode: menuTogglePlan, setShowMore });
    const planLabel = Array.from(menuHost.querySelectorAll('span')).find((s) => s.textContent === '计划模式')!;
    await click(planLabel);
    expect(menuTogglePlan).toHaveBeenCalledWith(true);
    expect(setShowMore).toHaveBeenCalledWith(false);
  });

  it('菜单按 menuActions 渲染固定动作（含 Swarm）；不支持项不出现', async () => {
    const onToggleSwarmMode = vi.fn();
    const container = renderFooter({
      runtime: { ...runtime(), capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true, swarm: true } },
      onToggleSwarmMode,
    });
    for (const text of ['权限模式', 'Swarm', '塔', '发起新赛马', '跨引擎子代理', '目标模式', '添加文件', '照片', '放大输入框']) {
      expect(container.textContent).toContain(text);
    }
    const swarmLabel = Array.from(container.querySelectorAll('span')).find((s) => s.textContent === 'Swarm')!;
    await click(swarmLabel);
    expect(onToggleSwarmMode).toHaveBeenCalledTimes(1);
    // 账号切换固定项不受 menuActions 影响。
    expect(container.querySelector('[data-testid="account-switch"]')).toBeTruthy();

    const noPlan = renderFooter({ planCapable: false, towerCapable: false, xagentCapable: false });
    expect(noPlan.textContent).not.toContain('计划模式');
    expect(noPlan.textContent).not.toContain('塔');
    expect(noPlan.textContent).not.toContain('跨引擎子代理');
    expect(noPlan.querySelector('[data-testid="account-switch"]')).toBeTruthy();
  });
});

describe('语音菜单入口', () => {
  it('voice=menu 时菜单可达；点击启动录音并关闭菜单', async () => {
    const onToggleVoiceInput = vi.fn();
    const setShowMore = vi.fn();
    const container = renderFooter(
      { onToggleVoiceInput, setShowMore },
      { mobile: { placements: { voice: 'menu' } } },
    );
    expect(label(container, '语音输入')).toBeNull();
    expect(container.textContent).toContain('语音输入');
    const row = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').trim() === '语音输入',
    );
    expect(row?.getAttribute('aria-pressed')).toBe('false');
    await click(row ?? null);
    expect(onToggleVoiceInput).toHaveBeenCalledTimes(1);
    expect(setShowMore).toHaveBeenCalledWith(false);

    const stopToggle = vi.fn();
    const active = renderFooter(
      { onToggleVoiceInput: stopToggle, sttActive: true },
      { mobile: { placements: { voice: 'menu' } } },
    );
    expect(active.textContent).toContain('点击停止录音');
    const stopRow = Array.from(active.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').trim() === '点击停止录音',
    );
    expect(stopRow?.getAttribute('aria-pressed')).toBe('true');
    await click(stopRow ?? null);
    expect(stopToggle).toHaveBeenCalledTimes(1);
  });

  it('voice 默认 inline 时菜单不重复出现', () => {
    const container = renderFooter();
    expect(label(container, '语音输入')).toBeTruthy();
    expect(container.textContent).not.toContain('语音输入');
  });
});

describe('长文展开三态', () => {
  it('auto：无长文仅菜单；长文内联且菜单仍保留', () => {
    const short = renderFooter();
    expect(label(short, '放大输入框')).toBeNull();
    expect(short.textContent).toContain('放大输入框');

    const long = renderFooter({ isOverThreeLines: true });
    expect(label(long, '放大输入框')).toBeTruthy();
    expect(long.textContent).toContain('放大输入框');
  });

  it('inline：直显且菜单不重复；menu：展开后仍只走菜单', () => {
    const inline = renderFooter({}, { mobile: { placements: { expand: 'inline' } } });
    expect(label(inline, '放大输入框')).toBeTruthy();
    expect(inline.textContent).not.toContain('放大输入框');

    const menu = renderFooter({}, { mobile: { placements: { expand: 'menu' } } });
    expect(label(menu, '放大输入框')).toBeNull();
    expect(menu.textContent).toContain('放大输入框');

    const expanded = renderFooter({ showExpandedInput: true }, { mobile: { placements: { expand: 'menu' } } });
    expect(label(expanded, '收起')).toBeNull();
    expect(expanded.textContent).toContain('收起');
  });
});

describe('加号高亮', () => {
  it('菜单内有激活项时高亮，否则中性色', () => {
    const idle = renderFooter();
    expect(label(idle, '会话选项')?.style.color).toContain('ink-soft');
    const active = renderFooter({ isPlan: true });
    expect(label(active, '会话选项')?.style.color).toContain('accent');
  });

  it('权限档与全局默认一致（如默认 yolo）时不点亮加号，偏离默认时高亮', () => {
    const sameYolo = renderFooter(
      { runtime: { ...runtime(), modes: { current: 'yolo', available: ['default', 'auto', 'yolo'], planMode: false } } },
      undefined,
      'yolo',
    );
    expect(label(sameYolo, '会话选项')?.style.color).toContain('ink-soft');

    const switchedAuto = renderFooter(
      { runtime: { ...runtime(), modes: { current: 'auto', available: ['default', 'auto', 'yolo'], planMode: false } } },
      undefined,
      'yolo',
    );
    expect(label(switchedAuto, '会话选项')?.style.color).toContain('accent');
  });
});
