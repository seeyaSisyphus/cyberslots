// @vitest-environment jsdom
import React, { createRef, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { dshPresetLabel } from '@shared/dshPresets';
import { selectionChipLabeler } from '@shared/selectionChips';
import { useI18nStore } from '../i18n';
import type { EngineInfo, RemoteEngineSettingsCatalog, RemoteMessage } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client, useRemoteStore, type QueuedMessage } from '../store/remoteStore';
import { buildQueuedSnapshotList } from '../store/remoteStoreEvents';
import { SessionQueueRows } from '../pages/session/SessionQueueRows';
import { canMobileSessionTriggerXAgent } from '../pages/session/xagentMobileCapability';
import { dispatchLocalQueuedAction, type SessionQueueActionsHost } from '../pages/session/sessionQueueActions';
import { useSessionSendAndQueue, type UseSessionSendAndQueueResult } from '../pages/session/useSessionSendAndQueue';
import { MessageBubble } from './MessageBubble';
import { XAgentConfigSheet } from './XAgentConfigSheet';
import { XAgentQuickButton, XAgentTriggerMenuItem } from './XAgentTriggerMenuItem';

const ENGINES: EngineInfo[] = [
  { id: 'codex', label: 'Codex', available: true },
  { id: 'claude', label: 'Claude Code', available: true },
  { id: 'dsh', label: 'DeepSeek Harness', available: true },
  { id: 'kimi', label: 'Kimi Code', available: false },
];

const CATALOG: RemoteEngineSettingsCatalog = {
  codex: {
    models: [{ value: 'gpt-5.4', label: 'GPT-5.4 Display', efforts: ['high', 'xhigh'] }],
    defaultEfforts: ['high'],
  },
  dsh: {
    models: [{ value: 'deepseek-chat', label: 'DeepSeek V3', efforts: ['max'] }],
    defaultEfforts: ['max'],
    presets: [{ id: 'minimal', label: 'minimal' }],
  },
};

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function cleanupDom(): Promise<void> {
  if (root) {
    const r = root;
    root = null;
    await act(async () => r.unmount());
  }
  host?.remove();
  host = null;
  document.body.innerHTML = '';
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    queues: {},
    sessions: [],
    drafts: {},
    draftFiles: {},
    draftSelections: {},
    draftImages: {},
    draftXAgent: {},
    settings: null,
  });
  vi.spyOn(client, 'call').mockImplementation(async (method) => {
    if (method === 'engine.settingsCatalog') return CATALOG;
    return {};
  });
});

afterEach(async () => {
  await cleanupDom();
  vi.restoreAllMocks();
});

describe('Mobile XAgent UI & Offline Queue', () => {
  it('XAgentConfigSheet renders EngineInfo.label, places multi-target pills outside divide-y card, and shows friendly model/preset labels', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onChange = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root!.render(
        <XAgentConfigSheet
          open
          onClose={onClose}
          spec={{
            version: 1,
            targets: [
              { engine: 'codex', modelId: 'gpt-5.4', effort: 'xhigh' },
              { engine: 'dsh', modelId: 'deepseek-chat', agentPreset: 'minimal' },
            ],
          }}
          onChange={onChange}
          engines={ENGINES}
          focusEngine="codex"
        />,
      );
    });
    await act(async () => {});

    // Reuses EnginePicker short labels (DSH, not truncated DeepSeek Harness) and omits auto-select + unavailable Kimi
    expect(document.body.textContent).toContain('Claude Code');
    expect(document.body.textContent).toContain('DSH');
    expect(document.body.textContent).not.toContain('DeepSeek Harness');
    expect(document.body.textContent).not.toContain('Kimi Code');
    expect(document.body.textContent).not.toContain('自动选引擎');
    expect(document.body.textContent).not.toContain('Auto-select engine');

    // Shows friendly model label rather than raw slug
    expect(document.body.textContent).toContain('GPT-5.4 Display');

    // Multi-target pill row is OUTSIDE the .divide-y card
    const divideCard = document.body.querySelector('.divide-y');
    expect(divideCard).toBeTruthy();
    const dshPillInsideDivide = [...divideCard!.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'DSH');
    expect(dshPillInsideDivide).toBeUndefined();

    // Switching to DSH pill shows localized preset label
    const dshPill = [...document.body.querySelectorAll('button')]
      .find((b) => (b.textContent ?? '').trim() === 'DSH' && b.className.includes('rounded-full'));
    expect(dshPill).toBeTruthy();
    await act(async () => {
      dshPill!.click();
    });
    expect(document.body.textContent).toContain('DeepSeek V3');
    expect(document.body.textContent).toContain(dshPresetLabel({ id: 'minimal', label: 'minimal' }, 'zh'));

    // Apply emits updated spec and closes sheet
    const applyBtn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('应用 (2)'));
    expect(applyBtn).toBeTruthy();
    await act(async () => {
      applyBtn!.click();
    });
    expect(onChange).toHaveBeenCalledWith({
      version: 1,
      targets: [
        { engine: 'codex', modelId: 'gpt-5.4', effort: 'xhigh' },
        { engine: 'dsh', modelId: 'deepseek-chat', agentPreset: 'minimal' },
      ],
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders XAgentTriggerMenuItem, XAgentQuickButton, and user bubble delegation flag', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onOpen = vi.fn();

    const msgWithSpec: RemoteMessage = {
      kind: 'user',
      id: 'm1',
      turnId: 1,
      text: 'Check this',
      createdAt: 1,
      xagentDispatch: {
        version: 1,
        targets: [{ engine: 'antigravity', modelId: 'gemini-4-hydrogen', effort: 'xhigh' }],
      },
    };

    await act(async () => {
      root!.render(
        <div>
          <XAgentTriggerMenuItem active summary="Codex" onOpen={onOpen} />
          <XAgentQuickButton onOpen={onOpen} />
          <MessageBubble msg={msgWithSpec} />
        </div>,
      );
    });

    expect(host.textContent).toContain('跨引擎子代理');
    expect(host.textContent).toContain('Codex');
    expect(host.textContent).toContain('已请求跨引擎委派 · Antigravity (gemini-4-hydrogen · xhigh)');

    const flagRow = [...host.querySelectorAll('div')].find(
      (d) => d.textContent?.includes('已请求跨引擎委派') && d.className.includes('justify-end'),
    );
    expect(flagRow).toBeTruthy();
    expect(flagRow!.className).toContain('flex-nowrap');
    expect(flagRow!.className).toContain('max-w-full');
    expect(flagRow!.className).not.toContain('flex-wrap');
    // 跨引擎委派徽标挂在气泡 max-w-[85%] 之外，不被气泡 85% 宽度挤压换行，也不撑宽短气泡
    expect(flagRow!.closest('.max-w-\\[85\\%\\]')).toBeNull();
    const flagText = [...flagRow!.querySelectorAll('span')].find((s) =>
      s.textContent === '已请求跨引擎委派 · Antigravity (gemini-4-hydrogen · xhigh)' && !s.querySelector('svg'),
    );
    expect(flagText?.className).toContain('truncate');
    expect(flagText?.className).toContain('whitespace-nowrap');

    const quickBtn = host.querySelector<HTMLButtonElement>('button[aria-label="跨引擎子代理"]');
    expect(quickBtn).toBeTruthy();
    await act(async () => {
      quickBtn!.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('preserves xagentDispatch across mobile persist partialize and snapshot merge', () => {
    const spec = { version: 1 as const, dispatchId: 'd-mob', targets: [{ engine: 'claude' as const }] };
    const queued: QueuedMessage = { id: 'q1', text: 'Offline send', createdAt: 10, xagentDispatch: spec };
    useRemoteStore.setState({ queues: { s1: [queued] } });

    const partialize = useRemoteStore.persist.getOptions().partialize;
    const persisted = partialize!(useRemoteStore.getState()) as { queues: Record<string, Array<{ xagentDispatch?: unknown }>> };
    expect(persisted.queues.s1![0]!.xagentDispatch).toEqual(spec);

    const merged = buildQueuedSnapshotList([queued], [{ id: 'synced-1', text: 'Remote item', xagentDispatch: spec }]);
    expect(merged.map((x) => x.id)).toEqual(['q1', 'synced-1']);
    expect(merged[0]!.xagentDispatch).toEqual(spec);
    expect(merged[1]!.xagentDispatch).toEqual(spec);
  });

  it('pauses retry and warns on 4012 when local queued item loses XAgent capability, and restores draft on 4003', async () => {
    const localRetryRef = { current: new Map<string, { attempts: number; nextAt: number }>([['q-loc', { attempts: 1, nextAt: 0 }]]) };
    const restoreFailedLocalQueueItem = vi.fn();
    const pauseLocalXAgentQueueItem = vi.fn();
    const removeQueued = vi.fn();
    const showToast = vi.fn();

    const makeHost = (doSendCode: number): SessionQueueActionsHost => ({
      sessionId: 's1',
      session: {
        id: 's1',
        engine: 'claude',
        title: 'S1',
        cwd: '/repo',
        chatMode: 'work',
        modelId: 'sonnet',
        permissionMode: 'default',
        planMode: false,
        status: 'idle',
        pinned: false,
        updatedAt: 1,
        createdAt: 1,
      },
      runtime: undefined,
      connState: 'ready',
      turnBusy: false,
      goalCapable: false,
      selLabelT: selectionChipLabeler('zh'),
      t: (k) => String(k),
      showToast,
      removeQueued,
      moveQueued: vi.fn(),
      setQueuedSteering: vi.fn(),
      setInput: vi.fn(),
      setImages: vi.fn(),
      setDraftFiles: vi.fn(),
      setDocs: vi.fn(),
      setGoalMode: vi.fn(),
      setXagentOpen: vi.fn(),
      inputRef: createRef<HTMLTextAreaElement>(),
      steeringId: null,
      setSteeringId: vi.fn(),
      cancellingId: null,
      setCancellingId: vi.fn(),
      localDispatchInFlightRef: { current: null },
      localRetryRef,
      activeSessionIdRef: { current: 's1' },
      dispatchedIdsRef: { current: new Set() },
      steerBridgeSkipRef: { current: new Set() },
      stillQueued: () => true,
      clearLocalDispatchInFlight: vi.fn(),
      restoreFailedLocalQueueItem,
      pauseLocalXAgentQueueItem,
      refreshQueuedSnapshot: vi.fn(async () => undefined),
      refreshQueuedSnapshotFor: vi.fn(async () => undefined),
      deleteQueuedItem: vi.fn(async () => undefined),
      refetch: vi.fn(async () => true),
      doSend: vi.fn(async () => ({ ok: false, code: doSendCode })),
    });

    const head: QueuedMessage = {
      id: 'q-loc',
      text: 'Delegate offline',
      createdAt: 10,
      xagentDispatch: { version: 1, dispatchId: 'old-id', targets: [{ engine: 'codex' }] },
    };

    useRemoteStore.setState({ settings: { xagent: { enabled: true }, xagentDispatchVersion: 1 } as never });
    const host4012 = makeHost(4012);
    dispatchLocalQueuedAction(host4012, head);
    await Promise.resolve();
    await Promise.resolve();

    expect(host4012.doSend).toHaveBeenCalledTimes(1);
    expect(pauseLocalXAgentQueueItem).toHaveBeenCalledWith('s1', head, true);

    pauseLocalXAgentQueueItem.mockClear();
    useRemoteStore.setState({ settings: { xagent: { enabled: false }, xagentDispatchVersion: 1 } as never });
    const hostDisabled = makeHost(200);
    dispatchLocalQueuedAction(hostDisabled, head);

    expect(hostDisabled.doSend).not.toHaveBeenCalled();
    expect(pauseLocalXAgentQueueItem).toHaveBeenCalledWith('s1', head, true);

    useRemoteStore.setState({ settings: { xagent: { enabled: true }, xagentDispatchVersion: 1 } as never });
    const host4003 = makeHost(4003);
    dispatchLocalQueuedAction(host4003, head);
    await Promise.resolve();
    await Promise.resolve();

    expect(host4003.doSend).toHaveBeenCalledTimes(1);
    expect(useRemoteStore.getState().draftXAgent.s1).toEqual({
      version: 1,
      targets: [{ engine: 'codex' }],
    });
    expect(showToast).toHaveBeenCalledWith('closedDraftRestored');
  });

  it('fails closed on old/unhydrated host settings and renders QueueFlagBadge in SessionQueueRows', async () => {
    const baseSession = {
      id: 's1',
      engine: 'claude',
      title: 'S1',
      cwd: '/repo',
      chatMode: 'work' as const,
      modelId: 'sonnet',
      permissionMode: 'default' as const,
      planMode: false,
      status: 'idle' as const,
      pinned: false,
      updatedAt: 1,
      createdAt: 1,
    };
    expect(canMobileSessionTriggerXAgent(baseSession, null)).toBe(false);
    expect(canMobileSessionTriggerXAgent(baseSession, { xagent: { enabled: true } } as never)).toBe(false);
    expect(canMobileSessionTriggerXAgent(baseSession, { xagent: { enabled: true }, xagentDispatchVersion: 1 } as never)).toBe(true);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SessionQueueRows
          displayQueue={[
            {
              id: 'q-row-1',
              text: 'Cross review',
              createdAt: 1,
              xagentDispatch: { version: 1, targets: [{ engine: 'codex' }, { engine: 'claude' }] },
            },
          ]}
          leavingIds={new Set()}
          curQueueIds={new Set(['q-row-1'])}
          dispatchedIdsRef={{ current: new Set() }}
          steeringId={null}
          cancellingId={null}
          steerCancelCapable={false}
          dragIndex={null}
          dragDy={0}
          rowRefs={{ current: [] }}
          onGripTouchStart={vi.fn()}
          onQueueTouchMove={vi.fn()}
          onQueueTouchEnd={vi.fn()}
          onQueueTouchCancel={vi.fn()}
          onCancelQueuedItem={vi.fn()}
          onSteerQueuedItem={vi.fn()}
          onEditQueuedItem={vi.fn()}
          onDeleteQueuedItem={vi.fn()}
        />,
      );
    });
    expect(host.textContent).toContain('Cross review');
    expect(host.textContent).toContain('2');
  });

  it('restores draft on session.enqueue 4012 and avoids infinite 4012 dispatch loop on busy flips', async () => {
    const session = {
      id: 's-hook',
      engine: 'claude',
      title: 'Hook',
      cwd: '/repo',
      chatMode: 'work' as const,
      modelId: 'sonnet',
      permissionMode: 'default' as const,
      planMode: false,
      status: 'running' as const,
      pinned: false,
      updatedAt: 1,
      createdAt: 1,
    };
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [session],
      settings: { xagent: { enabled: true }, xagentDispatchVersion: 1 } as never,
      draftXAgent: { 's-hook': { version: 1, targets: [{ engine: 'codex' }] } },
      queues: {},
    });

    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'session.enqueue') throw new RpcError(4012, 'xagent_dispatch_unavailable');
      if (method === 'session.send') throw new RpcError(4012, 'xagent_dispatch_unavailable');
      return {};
    });

    let api!: UseSessionSendAndQueueResult;
    function Harness() {
      const s = useRemoteStore((st) => st.sessions.find((x) => x.id === 's-hook'));
      const q = useRemoteStore((st) => st.queues['s-hook']) ?? [];
      const [goalMode, setGoalMode] = React.useState(false);
      const [, setXagentOpen] = React.useState(false);
      const [docs, setDocs] = React.useState<never[]>([]);
      const [steeringId, setSteeringId] = React.useState<string | null>(null);
      const [cancellingId, setCancellingId] = React.useState<string | null>(null);
      api = useSessionSendAndQueue({
        sessionId: 's-hook',
        session: s,
        runtime: undefined,
        isZh: true,
        tailLoaded: true,
        tailLoadedRef: { current: true },
        goalMode,
        setGoalMode,
        setXagentOpen,
        goalCapable: true,
        goalLiveEdit: false,
        cancelSkipRef: { current: new Set<string>() },
        input: 'Audit carefully',
        setInput: vi.fn(),
        images: [],
        setImages: vi.fn(),
        fileChips: [],
        setDraftFiles: vi.fn(),
        docs,
        docPayload: [],
        setDocs: setDocs as never,
        ensureDocsSendable: () => true,
        clearDrafts: () => useRemoteStore.getState().setDraftXAgent('s-hook', undefined),
        restoreDrafts: vi.fn(),
        inputRef: createRef<HTMLTextAreaElement>(),
        isVoiceBusy: () => false,
        completeVoiceFinish: () => '',
        setPending: vi.fn(),
        setPreviews: vi.fn(),
        refetch: async () => true,
        refetchLadder: async () => undefined,
        setQueueExpanded: vi.fn(),
        steeringId,
        setSteeringId,
        cancellingId,
        setCancellingId,
        dispatchedIdsRef: { current: new Set() },
        steerBridgeSkipRef: { current: new Set() },
        queue: q,
      });
      return null;
    }

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<Harness />);
    });

    await act(async () => {
      await api.send();
    });
    expect(useRemoteStore.getState().queues['s-hook'] ?? []).toHaveLength(0);
    expect(useRemoteStore.getState().draftXAgent['s-hook']).toEqual({ version: 1, targets: [{ engine: 'codex' }] });

    // Local paused item on 4012 when session turns idle must not spin RPC calls
    callSpy.mockClear();
    await act(async () => {
      useRemoteStore.setState({
        sessions: [{ ...session, status: 'idle' }],
        queues: {
          's-hook': [
            { id: 'q-1', text: 'Wait', createdAt: 1, xagentDispatch: { version: 1, targets: [{ engine: 'codex' }] } },
            { id: 'q-2', text: 'Plain', createdAt: 2 },
          ],
        },
        settings: { xagent: { enabled: false }, xagentDispatchVersion: 1 } as never,
      });
    });
    expect(callSpy.mock.calls.filter(([m]) => m === 'session.send')).toHaveLength(0);
    expect(useRemoteStore.getState().queues['s-hook']?.map((item) => item.id)).toEqual(['q-1', 'q-2']);
  });

  it('XAgentConfigSheet loads engineDefaults and catalog defaults without 跟随引擎默认', async () => {
    const richCatalog: RemoteEngineSettingsCatalog = {
      codex: {
        models: [
          { value: 'gpt-5.4', label: 'GPT-5.4 Display', efforts: ['high', 'xhigh'], defaultEffort: 'high' },
          { value: 'o3', label: 'o3', efforts: ['medium', 'high'], defaultEffort: 'medium' },
        ],
        defaultModelId: 'o3',
        defaultEffort: 'medium',
        defaultEfforts: ['high'],
      },
      dsh: {
        models: [{ value: 'deepseek-chat', label: 'DeepSeek V3', efforts: ['max'], defaultEffort: 'max' }],
        defaultModelId: 'deepseek-chat',
        defaultEffort: 'max',
        defaultEfforts: ['max'],
        presets: [{ id: 'standard', isDefault: true }, { id: 'minimal' }],
      },
    };
    vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'engine.settingsCatalog') return richCatalog;
      return {};
    });
    useRemoteStore.setState({
      settings: {
        engineDefaults: {
          codex: { modelId: 'gpt-5.4', effort: 'xhigh' },
        },
      } as never,
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onChange = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root!.render(
        <XAgentConfigSheet
          open
          onClose={onClose}
          spec={{ version: 1, targets: [{ engine: 'codex' }] }}
          onChange={onChange}
          engines={ENGINES}
          focusEngine="codex"
        />,
      );
    });
    await act(async () => {});

    expect(document.body.textContent).toContain('GPT-5.4 Display');
    expect(document.body.textContent).toContain('Extra high');
    expect(document.body.textContent).not.toContain('跟随引擎默认');
    expect(document.body.textContent).not.toContain('Follow engine default');

    // Open Model SelectSheet: no 跟随引擎默认, pick override o3 (xhigh clamps to High)
    const modelRow = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.includes('模型') && b.textContent?.includes('GPT-5.4 Display'),
    );
    expect(modelRow).toBeTruthy();
    await act(async () => {
      modelRow!.click();
    });
    expect(document.body.textContent).not.toContain('跟随引擎默认');
    const o3Opt = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'o3');
    expect(o3Opt).toBeTruthy();
    await act(async () => {
      o3Opt!.click();
    });
    await act(async () => {});
    expect(document.body.textContent).toContain('High');

    // Open Thinking SelectSheet: no 跟随引擎默认, pick Medium override then pick High (clamped default) back
    const effortRow = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.includes('思考深度') && b.textContent?.includes('High'),
    );
    await act(async () => {
      effortRow!.click();
    });
    expect(document.body.textContent).not.toContain('跟随引擎默认');
    const medOpt = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Medium');
    await act(async () => {
      medOpt!.click();
    });
    await act(async () => {});
    expect(document.body.textContent).toContain('Medium');

    // Switch back to default model GPT-5.4 Display -> clears modelId and effort overrides
    const o3ModelRow = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.includes('模型') && b.textContent?.includes('o3'),
    );
    await act(async () => {
      o3ModelRow!.click();
    });
    const gptOpt = [...document.body.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').trim() === 'GPT-5.4 Display',
    );
    await act(async () => {
      gptOpt!.click();
    });
    await act(async () => {});

    const applyBtn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('应用 (1)'));
    await act(async () => {
      applyBtn!.click();
    });
    expect(onChange).toHaveBeenCalledWith({ version: 1, targets: [{ engine: 'codex' }] });

    // Empty engineDefaults on DSH falls back to catalog defaultModelId / defaultEffort / isDefault preset
    onChange.mockClear();
    await act(async () => {
      root!.render(
        <XAgentConfigSheet
          open={false}
          onClose={onClose}
          spec={{ version: 1, targets: [{ engine: 'dsh' }] }}
          onChange={onChange}
          engines={ENGINES}
          focusEngine="dsh"
        />,
      );
    });
    await act(async () => {
      root!.render(
        <XAgentConfigSheet
          open
          onClose={onClose}
          spec={{ version: 1, targets: [{ engine: 'dsh' }] }}
          onChange={onChange}
          engines={ENGINES}
          focusEngine="dsh"
        />,
      );
    });
    await act(async () => {});

    expect(document.body.textContent).toContain('DeepSeek V3');
    expect(document.body.textContent).toContain('Max');
    expect(document.body.textContent).toContain('标准模式');
    expect(document.body.textContent).not.toContain('跟随引擎默认');

    const presetRow = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.includes('模式') && b.textContent?.includes('标准模式'),
    );
    await act(async () => {
      presetRow!.click();
    });
    expect(document.body.textContent).not.toContain('跟随引擎默认');
    const minimalOpt = [...document.body.querySelectorAll('button')].find(
      (b) => (b.textContent ?? '').trim() === '极简模式',
    );
    await act(async () => {
      minimalOpt!.click();
    });
    await act(async () => {});
    const applyDsh = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('应用 (1)'));
    await act(async () => {
      applyDsh!.click();
    });
    expect(onChange).toHaveBeenCalledWith({
      version: 1,
      targets: [{ engine: 'dsh', agentPreset: 'minimal' }],
    });
  });
});
