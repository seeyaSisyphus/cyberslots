// @vitest-environment jsdom
/**
 * ArchivedView.layer — 「归档对话不被列内弹窗挡住」全链路层叠与导航竞态回归测试。
 *
 * 覆盖：
 * 1. ArchivedView 挂载进 window LayerRoot（zIndex=60），即使强制并发打开 column 作用域
 *    EngineSwitchOverDialog（位于 <main className="isolate"> 内 column LayerRoot zIndex=55），
 *    全窗归档层严格压过列内弹窗，且 Esc 先关归档、再关底层；
 * 2. 归档内二次确认弹窗（清空全部）按 z-50 叠在归档主体（z-40）之上，按 Esc 只关确认框、不关归档主体；
 * 3. openShellView('archived' | 'usage' | 'cron') 统一清理 engineSwitchOver 并推进 navigationEpoch；
 * 4. 切引擎预检在途时打开归档（推进 navigationEpoch），迟到的预检回包不得复活 engineSwitchOver。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineSwitchPlan, SessionMeta } from '@shared/types';
import LayerRoot from '../layers/LayerRoot';
import { LayerScopeProvider } from '../layers/LayerScope';
import { reset as resetLayers } from '../layers/layerStore';
import { Z_INDEX } from '../layers/zIndex';
import { useChatStore } from '../store/chatStore';
import { useAirspaceStore } from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import ArchivedView from './ArchivedView';
import EngineSwitchOverDialog from './EngineSwitchOverDialog';

const roots: Root[] = [];

const SAMPLE_ARCHIVED: SessionMeta = {
  id: 'arch-1',
  engine: 'kimi',
  title: '历史归档会话',
  createdAt: 1000,
  updatedAt: 2000,
  archivedAt: 2500,
  status: 'idle',
  cwd: '/tmp/demo',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: true,
};

const OVER_PLAN: EngineSwitchPlan = {
  tier: 'over',
  estTokens: 2_478_125,
  seedChars: 5_000_000,
  window: 1_000_000,
  ratio: 2.48,
  turns: 6,
  targetModelId: 'gpt-5',
  keepProseFit: {
    seedChars: 1_193_327,
    estTokens: 427_188,
    budgetChars: 1_500_000,
    keptToolOutputs: 201,
    droppedToolOutputs: 10,
    keptSubagentOutputs: 3,
    droppedTurns: 0,
    truncated: false,
  },
};

async function mount(node: React.ReactNode): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(node);
  });
  return { container, root };
}

beforeEach(() => {
  resetLayers();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
  useChatStore.setState({
    sessions: [SAMPLE_ARCHIVED],
    activeSessionId: 'sess-active',
    homeView: 'new-session',
    shellView: null,
    engineSwitchOver: null,
    engineSwitchPlanning: null,
    navigationEpoch: 0,
    settings: {
      ...useChatStore.getState().settings!,
      language: 'zh',
      workspaces: [],
    },
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  resetLayers();
  useAirspaceStore.getState().clear();
});

describe('ArchivedView 统一层叠与壳层导航互斥', () => {
  it('归档弹窗进入 window LayerRoot(60)，并发开启 column EngineSwitchOverDialog 时归档在上且 Esc 先关归档', async () => {
    useChatStore.setState({
      engineSwitchOver: { sessionId: 'sess-active', engine: 'codex', plan: OVER_PLAN },
      shellView: { kind: 'archived' },
    });

    await mount(
      <>
        <main className="isolate">
          <LayerScopeProvider scope="column">
            <EngineSwitchOverDialog sessionId="sess-active" />
            <LayerRoot scope="column" />
          </LayerScopeProvider>
        </main>
        <LayerRoot scope="window" />
        <ArchivedView />
      </>,
    );

    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    const columnRoot = document.body.querySelector<HTMLElement>('[data-layer-root="column"]')!;
    const archivedSurface = windowRoot.querySelector<HTMLElement>('[data-layer-source="view.archived"]')!;
    const switchOverSurface = columnRoot.querySelector<HTMLElement>('[data-layer-scope="column"]')!;

    expect(windowRoot.style.zIndex).toBe(String(Z_INDEX.windowRoot));
    expect(columnRoot.style.zIndex).toBe(String(Z_INDEX.columnRoot));
    expect(archivedSurface).not.toBeNull();
    expect(switchOverSurface).not.toBeNull();
    expect(archivedSurface.dataset.layerAirspaceKind).toBe('view');
    // 确认 column root 被 <main class="isolate"> 物理包裹
    expect(columnRoot.closest('main')?.className).toContain('isolate');

    // Esc 必须先关闭更高作用域（window）的归档弹窗，不动底层的 column 决策框
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useChatStore.getState().shellView).toBeNull();
    expect(useChatStore.getState().engineSwitchOver).not.toBeNull();
  });

  it('归档内「清空全部」二次确认框在 window root 内高于归档主体，按 Esc 只关确认框、保留归档弹窗', async () => {
    useChatStore.setState({ shellView: { kind: 'archived' } });

    await mount(
      <>
        <LayerRoot scope="window" />
        <ArchivedView />
      </>,
    );

    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    const archivedSurface = windowRoot.querySelector<HTMLElement>('[data-layer-source="view.archived"]')!;
    const clearAllBtn = Array.from(archivedSurface.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('清空全部'),
    );
    expect(clearAllBtn).toBeTruthy();

    await act(async () => {
      clearAllBtn!.click();
    });

    const confirmSurface = windowRoot.querySelector<HTMLElement>(
      '[data-layer-source="view.archived.confirmClearAll"]',
    )!;
    expect(confirmSurface).not.toBeNull();
    expect(Number(confirmSurface.style.zIndex)).toBeGreaterThan(Number(archivedSurface.style.zIndex));

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(useChatStore.getState().shellView?.kind).toBe('archived');
    const confirmAfterEsc = windowRoot.querySelector<HTMLElement>(
      '[data-layer-source="view.archived.confirmClearAll"]',
    );
    expect(
      confirmAfterEsc === null ||
        (confirmAfterEsc.className.includes('overlay-fade-out') && confirmAfterEsc.style.pointerEvents === 'none'),
    ).toBe(true);
  });

  it('openShellView 统一互斥并清理 engineSwitchOver；在途预检回包遇到新 navigationEpoch 不复活决策框', async () => {
    useChatStore.setState({
      engineSwitchOver: { sessionId: 'sess-active', engine: 'codex', plan: OVER_PLAN },
      shellView: { kind: 'settings' },
    });

    const beforeEpoch = useChatStore.getState().navigationEpoch;
    useChatStore.getState().openShellView('archived');
    expect(useChatStore.getState().shellView?.kind).toBe('archived');
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
    expect(useChatStore.getState().navigationEpoch).toBeGreaterThan(beforeEpoch);

    // 模拟在途切引擎预检期间点击打开归档：迟到回包不得重新写入 engineSwitchOver
    let resolvePlan!: (p: EngineSwitchPlan) => void;
    const planPromise = new Promise<EngineSwitchPlan>((r) => {
      resolvePlan = r;
    });
    const origPlan = window.cyberslots?.sessionEngineSwitchPlan;
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...(window.cyberslots ?? {}),
      sessionEngineSwitchPlan: vi.fn(() => planPromise),
    };
    try {
      useChatStore.setState({ shellView: null });
      const pendingSwitch = useChatStore.getState().beginEngineSwitch('sess-active', 'codex');
      useChatStore.getState().openShellView('archived');
      resolvePlan(OVER_PLAN);
      await pendingSwitch;
      expect(useChatStore.getState().engineSwitchOver).toBeNull();
      expect(useChatStore.getState().shellView?.kind).toBe('archived');
    } finally {
      const bridge = (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots;
      if (origPlan !== undefined) bridge.sessionEngineSwitchPlan = origPlan;
      else delete bridge.sessionEngineSwitchPlan;
    }
  });

  it('在途切引擎预检返回 ok/可交接方案期间切到新建会话页，不得迟到执行 forkToEngine 抢走当前页', async () => {
    const OK_PLAN: EngineSwitchPlan = {
      ...OVER_PLAN,
      tier: 'ok',
    };
    let resolvePlan!: (p: EngineSwitchPlan) => void;
    const planPromise = new Promise<EngineSwitchPlan>((r) => {
      resolvePlan = r;
    });
    const forkSpy = vi.fn().mockResolvedValue({ session: { id: 'forked' } });
    const origPlan = window.cyberslots?.sessionEngineSwitchPlan;
    const origFork = window.cyberslots?.sessionForkEngine;
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...(window.cyberslots ?? {}),
      sessionEngineSwitchPlan: vi.fn(() => planPromise),
      sessionForkEngine: forkSpy,
    };
    try {
      const pendingSwitch = useChatStore.getState().beginEngineSwitch('sess-active', 'codex');
      useChatStore.getState().openNewSession();
      resolvePlan(OK_PLAN);
      await pendingSwitch;
      expect(forkSpy).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBeNull();
    } finally {
      const bridge = (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots;
      if (origPlan !== undefined) bridge.sessionEngineSwitchPlan = origPlan;
      else delete bridge.sessionEngineSwitchPlan;
      if (origFork !== undefined) bridge.sessionForkEngine = origFork;
      else delete bridge.sessionForkEngine;
    }
  });

  it('forkToEngine 在途时用户切到新建页：新会话元数据仍入库，但不得调用 selectSession 抢走当前页', async () => {
    let resolveFork!: (meta: SessionMeta) => void;
    const forkPromise = new Promise<SessionMeta>((r) => {
      resolveFork = r;
    });
    const origFork = window.cyberslots?.sessionForkEngine;
    const origCron = window.cyberslots?.cronList;
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...(window.cyberslots ?? {}),
      sessionForkEngine: vi.fn(() => forkPromise),
      cronList: vi.fn().mockResolvedValue([]),
    };
    try {
      useChatStore.setState({ activeSessionId: 'sess-active', sessions: [SAMPLE_ARCHIVED] });
      const pendingFork = useChatStore.getState().forkToEngine('sess-active', 'codex');
      useChatStore.getState().openNewSession();
      const forkedMeta: SessionMeta = { ...SAMPLE_ARCHIVED, id: 'forked-late', engine: 'codex', archived: false };
      resolveFork(forkedMeta);
      await pendingFork;
      expect(useChatStore.getState().sessions.some((s) => s.id === 'forked-late')).toBe(true);
      expect(useChatStore.getState().activeSessionId).toBeNull();
    } finally {
      const bridge = (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots;
      if (origFork !== undefined) bridge.sessionForkEngine = origFork;
      else delete bridge.sessionForkEngine;
      if (origCron !== undefined) bridge.cronList = origCron;
      else delete bridge.cronList;
    }
  });
});
