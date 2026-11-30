// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, QueuedMessage, SessionMeta, UnifiedMessage } from '@shared/types';
import { OutboxIpcTestDouble } from '../../../../../test/helpers/outboxIpcTestDouble';
import { useXAgentDraftController } from '@shared-ui/hooks/useXAgentDraftController';
import { resetEngineConfigsSnapshotForTest, setEngineConfigsSnapshot } from '../../store/engineConfigsSnapshot';
import { resetQueueDispatchForTest, useChatStore } from '../../store/chatStore';
import { useToastStore } from '../../store/toastStore';
import { resolveDesktopComposerClasses } from '../ComposerExpandShell';
import { engineLabel } from '../EngineIcon';
import MessageItem, { canUndoMessage } from '../MessageItem';
import { QueuePanel } from '../QueuePanel';
import { resolveAddMenuCollapsedState, resolveComposerBarLayout, COMPOSER_BAR_BASE_PRIORITY } from '../composerBarLayout';
import { XAgentTriggerSlot } from './XAgentTriggerSlot';

const SID = 's-xagent-ui';

const baseSession = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: SID,
  engine: 'claude',
  title: 'Desktop XAgent',
  cwd: '/repo',
  chatMode: 'work',
  modelId: 'sonnet',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const roots: Root[] = [];
const hosts: HTMLElement[] = [];

async function cleanupDom(): Promise<void> {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const h of hosts.splice(0)) h.remove();
  document.body.innerHTML = '';
}

let dbl: OutboxIpcTestDouble | undefined;

beforeEach(() => {
  resetEngineConfigsSnapshotForTest();
  resetQueueDispatchForTest();
  useToastStore.getState().dismiss();
  dbl = new OutboxIpcTestDouble();
  dbl.installOnWindow();
  Object.assign(window.cyberslots, {
    attachmentDataUrl: async () => 'data:image/png;base64,aGk=',
    antigravityCatalogGet: vi.fn(async () => ({ models: [] })),
    engineConfigsGet: vi.fn(async () => ({ codex: null, claude: null, kimi: null })),
    opencodeCatalog: vi.fn(async () => ({ models: [], settled: true })),
    ompCatalog: vi.fn(async () => ({ models: [], settled: true })),
    dshCatalog: vi.fn(async () => ({ models: [], presets: [], settled: true })),
    piCatalog: vi.fn(async () => ({ models: [], settled: true })),
    listEngineCatalogs: vi.fn(async () => ({})),
    refreshPiCatalog: vi.fn(async () => ({})),
    sessionPrompt: vi.fn(async () => ({ delivered: true })),
    sessionSteer: vi.fn(async () => true),
  });
  useChatStore.setState({
    sessions: [baseSession()],
    engineAvailability: {
      claude: true,
      codex: true,
      dsh: true,
      omp: true,
      antigravity: true,
      pi: false,
      opencode: true,
      kimi: true,
    } as never,
    queues: {},
    composerDrafts: {},
    dshCatalog: null,
    settings: undefined as never,
  });
});

afterEach(async () => {
  resetEngineConfigsSnapshotForTest();
  await cleanupDom();
  dbl?.dispose();
  dbl = undefined;
});

function TriggerHarness({
  initialActive = 'codex',
  autoExpandParams = false,
}: {
  initialActive?: EngineId;
  autoExpandParams?: boolean;
} = {}) {
  const spec = useChatStore((s) => s.composerDrafts[SID]?.xagentDispatch);
  const setSpec = (next: ReturnType<typeof useXAgentDraftController>['spec']): void => {
    useChatStore.setState((s) => ({
      composerDrafts: { ...s.composerDrafts, [SID]: { text: '', nonce: 1, xagentDispatch: next } },
    }));
  };
  const controller = useXAgentDraftController({
    spec,
    onChange: setSpec,
    engineLabel: (engine) => engineLabel(engine, { short: true }),
  });
  const anchorRef = useRef<HTMLButtonElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(true);
  const [active, setActive] = useState<EngineId | undefined>(initialActive);
  return (
    <XAgentTriggerSlot
      controller={controller}
      open={open}
      onOpenChange={setOpen}
      activeEngine={active}
      onActiveEngine={setActive}
      anchorRef={anchorRef}
      buttonRef={buttonRef}
      autoExpandParams={autoExpandParams}
    />
  );
}

describe('Desktop XAgent UI components & store guards', () => {
  it('renders XAgentTriggerSlot + XAgentPopover with short labels, no auto-select, and disables unavailable unselected pi', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    hosts.push(el);
    const root = createRoot(el);
    roots.push(root);

    useChatStore.setState({
      composerDrafts: {
        [SID]: { text: '', nonce: 1, xagentDispatch: { version: 1, targets: [{ engine: 'codex' }, { engine: 'claude' }] } },
      },
    });

    await act(async () => {
      root.render(<TriggerHarness />);
    });
    await act(async () => {});

    // Trigger button shows numeric badge when > 1 targets
    const triggerBtn = el.querySelector('button[aria-label="跨引擎子代理"]');
    expect(triggerBtn?.textContent).toContain('2');

    // Popover renders short engine labels in document.body portal, omits auto-select, and disables unavailable Pi
    expect(document.body.textContent).toContain(engineLabel('codex', { short: true }));
    expect(document.body.textContent).toContain(engineLabel('dsh', { short: true }));
    expect(document.body.textContent).not.toContain('自动选引擎');
    expect(document.body.textContent).not.toContain('Auto-select engine');
    const piBtn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === engineLabel('pi', { short: true }));
    expect(piBtn).toBeDefined();
    expect(piBtn?.disabled).toBe(true);

    // 已选引擎网格按钮仅保留白底阴影高亮，右侧不渲染对号图标
    const selectedGridBtns = [...document.body.querySelectorAll('button')].filter(
      (b) => b.classList.contains('bg-bg') && ['Codex', 'Claude Code'].includes((b.textContent ?? '').trim()),
    );
    expect(selectedGridBtns).toHaveLength(2);
    for (const btn of selectedGridBtns) {
      expect(btn.querySelectorAll('svg')).toHaveLength(1);
      expect(btn.querySelector('.lucide-check')).toBeNull();
    }

    // Toggling DSH adds a 3rd target and clicking Codex unselects it cleanly
    const dshBtn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'DSH');
    expect(dshBtn).toBeDefined();
    await act(async () => {
      dshBtn!.click();
    });
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch?.targets.map((t) => t.engine)).toEqual(['codex', 'claude', 'dsh']);
  });

  it('places XAgent delegation indicator below UserBubble and shows QueueFlagBadge in QueuePanel', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    hosts.push(el);
    const root = createRoot(el);
    roots.push(root);

    const spec = {
      version: 1 as const,
      targets: [
        { engine: 'antigravity' as const, modelId: 'gemini-4-hydrogen', effort: 'xhigh' },
        { engine: 'claude' as const },
      ],
    };
    const msg: UnifiedMessage = {
      kind: 'user',
      id: 'u-xa-1',
      turnId: 1,
      text: 'Review this module',
      createdAt: Date.now(),
      xagentDispatch: spec,
    };
    const queued: QueuedMessage = {
      id: 'q-xa-1',
      text: 'Wait for turn',
      createdAt: Date.now(),
      xagentDispatch: spec,
    };
    useChatStore.setState({ queues: { [SID]: [queued] } });

    await act(async () => {
      root.render(
        <div>
          <QueuePanel sessionId={SID} onEditItem={vi.fn()} />
          <MessageItem msg={msg} sessionId={SID} />
        </div>,
      );
    });

    expect(el.textContent).toContain('已请求跨引擎委派');
    expect(el.textContent).toContain('2');
    const indicator = [...el.querySelectorAll('div')].find(
      (d) => d.textContent?.includes('已请求跨引擎委派') && d.className.includes('justify-end'),
    );
    expect(indicator).toBeTruthy();
    expect(indicator!.className).toContain('flex-nowrap');
    expect(indicator!.className).not.toContain('flex-wrap');
    expect(indicator!.closest('.max-w-\\[80\\%\\]')).toBeNull();
    const flagText = [...indicator!.querySelectorAll('span')].find((s) =>
      s.textContent?.startsWith('已请求跨引擎委派 · Antigravity') && !s.querySelector('svg'),
    );
    expect(flagText?.className).toContain('truncate');
    expect(flagText?.className).toContain('whitespace-nowrap');
    expect(canUndoMessage({ archived: false, busy: false, undoing: false, sentAsGoal: msg.sentAsGoal, isRaceRole: false, turnId: msg.turnId }).enabled).toBe(true);
  });

  it('steerLive and sendPromptTo restore draft and warn on Electron IPC XAGENT_DISPATCH_UNAVAILABLE errors without .code', async () => {
    useChatStore.setState({ sessions: [baseSession({ status: 'running' })] });
    (window.cyberslots.sessionSteer as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("Error invoking remote method 'session:steer': XAgentDispatchUnavailableError: XAGENT_DISPATCH_UNAVAILABLE: session_capability"),
    );

    const outcome = await useChatStore
      .getState()
      .steerLive(SID, 'Check architecture', undefined, undefined, { version: 1, dispatchId: 'old-id', targets: [{ engine: 'codex' }] });

    expect(outcome).toBe('blocked');
    expect(useChatStore.getState().queues[SID]).toBeUndefined();
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch).toEqual({
      version: 1,
      targets: [{ engine: 'codex' }],
    });
    expect(useToastStore.getState().active?.message).toContain('不可用');

    useToastStore.getState().dismiss();
    useChatStore.setState({ sessions: [baseSession({ status: 'idle' })], composerDrafts: {}, pendingMessages: {} });
    (window.cyberslots.sessionPrompt as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("Error invoking remote method 'session:prompt': XAgentDispatchUnavailableError: XAGENT_DISPATCH_UNAVAILABLE: session_capability"),
    );
    await useChatStore
      .getState()
      .sendPromptTo(SID, 'Direct send check', undefined, undefined, undefined, undefined, 'user', undefined, {
        version: 1,
        dispatchId: 'old-direct',
        targets: [{ engine: 'claude' }],
      });
    expect(useChatStore.getState().pendingMessages[SID] ?? []).toHaveLength(0);
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch).toEqual({
      version: 1,
      targets: [{ engine: 'claude' }],
    });
    expect(useToastStore.getState().active?.message).toContain('不可用');
  });

  it('tightens top padding when hasImages is true for visual draft rows', () => {
    const withRows = resolveDesktopComposerClasses({ expanded: false, showCornerToggle: false, archived: false, hasImages: true });
    const plain = resolveDesktopComposerClasses({ expanded: false, showCornerToggle: false, archived: false, hasImages: false });
    expect(withRows.inputClass).toContain('pt-1.5');
    expect(plain.inputClass).toContain('pt-3');
  });

  it('pins active xagent trigger longer and exposes xagentCollapsedVisible in + menu when narrow', () => {
    expect(COMPOSER_BAR_BASE_PRIORITY).toContain('xagent');
    const narrow = resolveComposerBarLayout({
      cardWidth: 300,
      present: { plan: true, xagent: true, goal: true },
      active: { xagent: true },
      modelLabel: 'Claude Opus 4.5',
      effortLabel: 'Max',
    });
    expect(narrow.hideGoal).toBe(true);
    const collapsed = resolveAddMenuCollapsedState({
      menuActions: narrow.menuActions,
      isPlan: false,
      permActive: false,
      swarmOn: false,
      towerOn: false,
      raceActive: false,
      xagentActive: true,
      goalOn: false,
    });
    expect(narrow.menuActions).toContain('xagent');
    expect(collapsed.xagentCollapsedVisible).toBe(true);
    expect(collapsed.hasActiveCollapsed).toBe(true);
  });

  it('XAgentPopover loads engineDefaults directly without 跟随引擎默认 and keeps matching selections override-free', async () => {
    const snap = {
      codex: {
        exists: true,
        authMode: 'apikey' as const,
        providers: [],
        model: 'o3',
        reasoningEffort: 'medium',
        catalogModels: [
          { slug: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] },
          { slug: 'o3', displayName: 'o3', efforts: ['medium', 'high'] },
        ],
      },
      kimi: { providers: [] },
    } as never;
    const dshCat = {
      models: [
        { slug: 'deepseek/chat', provider: 'deepseek', model: 'chat', displayName: 'DeepSeek Chat', efforts: ['off', 'high', 'max'], defaultEffort: 'high' },
      ],
      presets: [{ id: 'standard', isDefault: true as const }, { id: 'minimal' }],
      settled: true,
    };
    setEngineConfigsSnapshot(snap);
    Object.assign(window.cyberslots, {
      engineConfigsGet: vi.fn(async () => snap),
      dshCatalog: vi.fn(async () => dshCat),
    });
    useChatStore.setState({
      settings: {
        language: 'zh',
        engineDefaults: {
          codex: { modelId: 'gpt-5.4', effort: 'high' },
          dsh: { modelId: 'deepseek/chat', effort: 'max', agentPreset: 'minimal' },
        },
      } as never,
      dshCatalog: dshCat,
      composerDrafts: {
        [SID]: {
          text: '',
          nonce: 1,
          xagentDispatch: { version: 1, targets: [{ engine: 'codex' }, { engine: 'dsh' }] },
        },
      },
    });

    const el = document.createElement('div');
    document.body.appendChild(el);
    hosts.push(el);
    const root = createRoot(el);
    roots.push(root);

    await act(async () => {
      root.render(<TriggerHarness initialActive="codex" autoExpandParams />);
    });
    await act(async () => {});

    expect(document.body.textContent).toContain('GPT-5.4 · High');
    expect(document.body.textContent).not.toContain('跟随引擎默认');
    expect(document.body.textContent).not.toContain('Follow engine default');

    const highBtn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'High');
    expect(highBtn?.getAttribute('aria-pressed')).toBe('true');

    // Clicking active default effort keeps it pressed and does not store redundant override
    await act(async () => {
      highBtn!.click();
    });
    expect(highBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch?.targets[0]).toEqual({ engine: 'codex' });

    // Switching effort stores override; switching back to default clears override
    const xhighBtn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Extra high');
    await act(async () => {
      xhighBtn!.click();
    });
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch?.targets[0]?.effort).toBe('xhigh');
    await act(async () => {
      highBtn!.click();
    });
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch?.targets[0]?.effort).toBeUndefined();

    // Open model catalog view: no 跟随引擎默认, pick override then pick default back
    const modelRowBtn = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.includes('模型') && b.textContent?.includes('GPT-5.4'),
    );
    expect(modelRowBtn).toBeTruthy();
    await act(async () => {
      modelRowBtn!.click();
    });
    expect(document.body.textContent).not.toContain('跟随引擎默认');

    const o3Btn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'o3');
    expect(o3Btn).toBeTruthy();
    await act(async () => {
      o3Btn!.click();
    });
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch?.targets[0]?.modelId).toBe('o3');

    const modelRowAfter = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.includes('模型') && b.textContent?.includes('o3'),
    );
    await act(async () => {
      modelRowAfter!.click();
    });
    const gptBtn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'GPT-5.4');
    await act(async () => {
      gptBtn!.click();
    });
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch?.targets[0]?.modelId).toBeUndefined();

    // Switch to DSH tab: preset Select shows configured default without 跟随引擎默认
    const dshPill = [...document.body.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').trim() === 'DSH' && b.className.includes('rounded-full'),
    );
    await act(async () => {
      dshPill!.click();
    });
    expect(document.body.textContent).toContain('DeepSeek Chat · Max · 极简模式');

    const presetSelectBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="模式"]');
    expect(presetSelectBtn?.textContent).toContain('极简模式');
    await act(async () => {
      presetSelectBtn!.click();
    });
    expect(document.body.textContent).not.toContain('跟随引擎默认');
    const stdOption = [...document.body.querySelectorAll('[role="option"], button')].find(
      (b) => (b.textContent ?? '').trim() === '标准模式',
    ) as HTMLElement | undefined;
    expect(stdOption).toBeTruthy();
    await act(async () => {
      stdOption!.click();
    });
    expect(useChatStore.getState().composerDrafts[SID]?.xagentDispatch?.targets[1]?.agentPreset).toBe('standard');
  });
});
