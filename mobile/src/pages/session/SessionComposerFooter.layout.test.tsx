/**
 * @vitest-environment jsdom
 *
 * SessionComposerFooter 布局接线（Option B + 高亮语义）：
 * - Option B：常规动作恒进菜单；激活模式（计划/目标/Swarm/Tower/赛马/XAgent）内联出现黄色高亮图标且保留菜单入口；
 * - 语音按钮非可配置，仅受 sttEnabled 开关控制；
 * - 放大输入框二态（auto / menu）及展开后折叠按钮黄色高亮（var(--accent)）；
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

  it('Option B：过滤伪造 inline，全部 7 种激活模式在底栏渲染黄色高亮快捷图标且菜单保留入口', async () => {
    const onTogglePlanMode = vi.fn();
    // 即使旧数据含 mobile: { placements: { plan: 'inline', files: 'inline' } }，空闲态仍仅留菜单
    const idleContainer = renderFooter(
      { onTogglePlanMode },
      { mobile: { placements: { plan: 'inline', files: 'inline' } } },
    );
    expect(label(idleContainer, '添加文件')).toBeNull();
    expect(idleContainer.textContent).toContain('计划模式');
    expect(idleContainer.textContent).toContain('添加文件');

    const menuTogglePlan = vi.fn();
    const setShowMore = vi.fn();
    const menuHost = renderFooter({ onTogglePlanMode: menuTogglePlan, setShowMore });
    const planLabel = Array.from(menuHost.querySelectorAll('span')).find((s) => s.textContent === '计划模式')!;
    await click(planLabel);
    expect(menuTogglePlan).toHaveBeenCalledWith(true);
    expect(setShowMore).toHaveBeenCalledWith(false);

    // 激活 6 种模式：宽卡片（800px）下同屏全部显示为带 var(--accent) 高亮的底栏快捷按钮
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
    let wideSix: HTMLDivElement;
    try {
      wideSix = renderFooter({
        isPlan: true,
        goalMode: true,
        swarmMode: true,
        towerCapable: true,
        towerActive: true,
        unfinishedRaceId: 'race-1',
        xagentActive: true,
        sessionLinks: [
          {
            id: 'sl_layout_1',
            targetSessionId: 's-target',
            targetTitle: 'Target',
            mode: 'read',
            readScope: 'recent_3',
          },
        ],
        onOpenSessionLink: vi.fn(),
        moreMenu: { mounted: false, leaving: false },
        runtime: {
          ...runtime(),
          swarm: true,
          capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true, swarm: true },
        },
      });
    } finally {
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
      else delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
    }
    for (const ariaLabel of ['计划模式', '目标模式', 'Swarm', '塔', '进入赛场', '跨引擎子代理', '关联对话']) {
      const btn = label(wideSix, ariaLabel);
      expect(btn, `800px 宽卡片下应同屏渲染高亮图标：${ariaLabel}`).toBeTruthy();
      expect(btn!.style.color).toContain('var(--accent)');
    }
  });

  it('Swarm 与 runtime.goal 快捷按钮点击触发 Tip，窄宽折叠时自动关闭已打开的 Tip', async () => {
    const setShowSwarmTip = vi.fn();
    const setShowGoalTip = vi.fn();
    const setShowPlanTip = vi.fn();
    const rtWithGoalAndSwarm: SessionRuntimeView = {
      ...runtime(),
      swarm: true,
      goal: { objective: 'ship', status: 'active', tokensUsed: 12, timeUsedSeconds: 3 },
      capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true, swarm: true },
    };
    const wide = renderFooter({
      goalMode: false,
      runtime: rtWithGoalAndSwarm,
      moreMenu: { mounted: false, leaving: false },
      setShowSwarmTip,
      setShowGoalTip,
    });
    const swarmBtn = label(wide, 'Swarm');
    const goalBtn = label(wide, '目标模式');
    expect(swarmBtn?.style.color).toContain('var(--accent)');
    expect(goalBtn?.style.color).toContain('var(--accent)');
    await click(swarmBtn);
    await click(goalBtn);
    expect(setShowSwarmTip).toHaveBeenCalledTimes(1);
    expect(setShowGoalTip).toHaveBeenCalledTimes(1);

    // 窄卡片宽度将 plan / goal / swarm 折叠进加号菜单时，自动复位关闭三个 Tip
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 220 });
    try {
      renderFooter({
        isPlan: true,
        goalMode: true,
        runtime: rtWithGoalAndSwarm,
        setShowPlanTip,
        setShowGoalTip,
        setShowSwarmTip,
      });
    } finally {
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
      else delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
    }
    expect(setShowPlanTip).toHaveBeenCalledWith(false);
    expect(setShowGoalTip).toHaveBeenCalledWith(false);
    expect(setShowSwarmTip).toHaveBeenCalledWith(false);
  });

  it('runtime.goal 存在而 goalMode=false 时：+ 菜单目标模式图标与胶囊同为已开启态（对齐 goalOn = goalMode || goalActive）', async () => {
    const onToggleGoalMode = vi.fn();
    const goalBtnPill = (host: HTMLElement): HTMLButtonElement => {
      const span = Array.from(host.querySelectorAll('span')).find((s) => s.textContent === '目标模式');
      const row = span?.parentElement;
      expect(row).toBeTruthy();
      return row!.querySelector('button') as HTMLButtonElement;
    };

    const idle = renderFooter({
      goalMode: false,
      runtime: { ...runtime(), goal: null },
      onToggleGoalMode,
    });
    const idlePill = goalBtnPill(idle);
    expect(idlePill.textContent).toBe('已关闭');
    expect(idlePill.parentElement?.querySelector('svg')?.getAttribute('class')).toContain('text-ink-soft');

    const activeRuntime = renderFooter({
      goalMode: false,
      runtime: {
        ...runtime(),
        goal: { objective: 'release v1.0.3', status: 'active', tokensUsed: 0, timeUsedSeconds: 12 },
      },
      onToggleGoalMode,
    });
    const activePill = goalBtnPill(activeRuntime);
    expect(activePill.textContent).toBe('已开启');
    expect(activePill.style.background).toBe('var(--accent)');
    expect(activePill.parentElement?.querySelector('svg')?.getAttribute('class')).toContain('text-accent');
    expect(label(activeRuntime, '目标模式')?.style.color).toContain('var(--accent)');

    await click(activePill);
    expect(onToggleGoalMode).toHaveBeenCalledWith(true);
  });

  it('菜单按 menuActions 渲染固定动作（含 Swarm 与关联对话）且文字保持不换行；不支持项不出现', async () => {
    const onToggleSwarmMode = vi.fn();
    const onOpenSessionLink = vi.fn();
    const setShowMore = vi.fn();
    const container = renderFooter({
      runtime: { ...runtime(), capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true, swarm: true } },
      onToggleSwarmMode,
      onOpenSessionLink,
      setShowMore,
    });
    for (const text of ['权限模式', 'Swarm', '塔', '发起新赛马', '跨引擎子代理', '关联对话', '目标模式', '添加文件', '照片', '放大输入框']) {
      expect(container.textContent).toContain(text);
    }
    const swarmLabel = Array.from(container.querySelectorAll('span')).find((s) => s.textContent === 'Swarm')!;
    expect(swarmLabel.className).toContain('whitespace-nowrap');
    await click(swarmLabel);
    expect(onToggleSwarmMode).toHaveBeenCalledTimes(1);

    const slLabel = Array.from(container.querySelectorAll('span')).find((s) => s.textContent === '关联对话')!;
    expect(slLabel.className).toContain('whitespace-nowrap');
    await click(slLabel);
    expect(onOpenSessionLink).toHaveBeenCalledTimes(1);
    expect(setShowMore).toHaveBeenCalledWith(false);
    // 账号切换固定项不受 menuActions 影响。
    expect(container.querySelector('[data-testid="account-switch"]')).toBeTruthy();

    const noPlan = renderFooter({ planCapable: false, towerCapable: false, xagentCapable: false, sessionLinkCapable: false });
    expect(noPlan.textContent).not.toContain('计划模式');
    expect(noPlan.textContent).not.toContain('塔');
    expect(noPlan.textContent).not.toContain('跨引擎子代理');
    expect(noPlan.textContent).not.toContain('关联对话');
    expect(noPlan.querySelector('[data-testid="account-switch"]')).toBeTruthy();
  });
});

describe('xagent 草稿行圆角与真实排列', () => {
  it('只有真正的首行继承上两角；上方有附件时保持直角，下方 sessionLinks 不算上方附件', () => {
    const chips = [{ key: 'antigravity', engine: 'antigravity' as const, label: 'Antigravity' }];
    const rowOf = (host: HTMLElement): HTMLElement => {
      const chip = Array.from(host.querySelectorAll('span')).find((span) => span.textContent === 'Antigravity');
      const row = chip?.closest('.overflow-x-auto');
      expect(row).toBeTruthy();
      expect(row?.parentElement?.hasAttribute('data-composer-card')).toBe(true);
      expect(row?.parentElement?.className).toContain('rounded-modal');
      return row as HTMLElement;
    };

    const first = renderFooter({ xagentChips: chips });
    expect(rowOf(first).className).toContain('rounded-t-[inherit]');
    expect(rowOf(first).className).not.toContain('rounded-[inherit]');

    const withFileAbove = renderFooter({
      xagentChips: chips,
      fileChips: [{ path: '/tmp/a.ts', name: 'a.ts' }],
      hasAttachmentRows: true,
    });
    expect(withFileAbove.textContent).toContain('a.ts');
    expect(rowOf(withFileAbove).className).not.toContain('rounded-t-[inherit]');
    expect(rowOf(withFileAbove).className).toContain('pt-1');

    const withLinkBelow = renderFooter({
      xagentChips: chips,
      hasAttachmentRows: true,
      sessionLinks: [{ id: 'sl-xagent-radius', targetSessionId: 's-target', targetTitle: 'Target', mode: 'read', readScope: 'recent_3' }],
      onEditSessionLink: vi.fn(),
      onRemoveSessionLink: vi.fn(),
    });
    expect(withLinkBelow.textContent).toContain('Target');
    expect(rowOf(withLinkBelow).className).toContain('rounded-t-[inherit]');
    expect(rowOf(withLinkBelow).className).toContain('pt-2');
  });
});

describe('语音按钮非可配置且严格受 sttEnabled 开关控制', () => {
  it('sttEnabled=true 时语音按钮紧邻发送显示且不进入加号菜单；sttEnabled=false 时隐藏', () => {
    const enabled = renderFooter({ sttEnabled: true });
    expect(label(enabled, '语音输入')).toBeTruthy();
    expect(enabled.textContent).not.toContain('语音输入');

    const disabled = renderFooter({ sttEnabled: false, sttActive: false });
    expect(label(disabled, '语音输入')).toBeNull();
    expect(disabled.textContent).not.toContain('语音输入');
  });
});

describe('放大输入框 Option B（auto / menu）与折叠黄色高亮', () => {
  it('auto：无长文仅菜单；长文或已展开内联且展开后折叠按钮呈现 var(--accent) 黄色高亮', () => {
    const short = renderFooter();
    expect(label(short, '放大输入框')).toBeNull();
    expect(short.textContent).toContain('放大输入框');

    const long = renderFooter({ isOverThreeLines: true });
    expect(label(long, '放大输入框')).toBeTruthy();
    expect(long.textContent).toContain('放大输入框');

    const expanded = renderFooter({ showExpandedInput: true });
    const collapseBtn = label(expanded, '收起');
    expect(collapseBtn).toBeTruthy();
    expect(collapseBtn!.style.color).toContain('var(--accent)');
    expect(collapseBtn!.getAttribute('aria-pressed')).toBe('true');
  });

  it('menu：展开后仍只走菜单，且菜单内折叠图标高亮 accent', () => {
    const menu = renderFooter({}, { mobile: { placements: { expand: 'menu' } } });
    expect(label(menu, '放大输入框')).toBeNull();
    expect(menu.textContent).toContain('放大输入框');

    const expanded = renderFooter({ showExpandedInput: true }, { mobile: { placements: { expand: 'menu' } } });
    expect(label(expanded, '收起')).toBeNull();
    expect(expanded.textContent).toContain('收起');
    expect(expanded.querySelector('svg.text-accent')).toBeTruthy();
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
