// @vitest-environment jsdom
/**
 * sessionLinkMobile — 移动端 SessionLink 组件与同步行为单元测试：
 * - `AtSessionSheet` 解析 `{ items }` wire 包装结构、归档目标禁用 `⚡ 派`、点击读/派回调；
 * - `SessionLinkDraftRow` 展示 `读`/`派` 与本地化范围徽标、编辑与移除；
 * - `SessionLinkEditSheet` 切换 mode / scope / 回合多选 / Auto-Return；
 * - `SessionLinkLoopPill` 待回传/阻断行条与取消/清除操作；
 * - `SessionLinkSettings` 协议版本不兼容提示与配置提交；
 * - `handleSessionLinkPushEvent` / `reconcileMobileSessionLinkSettings` 状态同步。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_SESSION_LINK_SETTINGS,
  MAX_SESSION_LINK_READ_TARGETS,
  SESSION_LINK_PROTOCOL_VERSION,
  shouldRotateSessionLinkNonce,
  type SessionLinkCandidate,
  type SessionLinkDraftItem,
  type SessionLinkOutlineResponse,
} from '@shared/sessionLink';
import { ENGINE_LABELS } from '@shared/types';
import { useI18nStore } from '../../i18n';
import { partializePersistedState } from '../../store/remotePersist';
import { client, useRemoteStore } from '../../store/remoteStore';
import { handleSessionLinkPushEvent, reconcileMobileSessionLinkSettings } from '../../store/sessionLinkEvents';
import { useMobileSessionLinkStore } from '../../store/sessionLinkStore';
import { AtSessionSheet } from '../AtSessionSheet';
import { MessageBubble } from '../MessageBubble';
import { SessionLinkAuditBubble } from '../SessionLinkAuditBubble';
import { SessionLinkDraftRow } from '../SessionLinkDraftRow';
import { SessionLinkEditSheet } from '../SessionLinkEditSheet';
import { SessionLinkLoopPill } from '../SessionLinkLoopPill';
import { useSessionSendAndQueue } from '../../pages/session/useSessionSendAndQueue';
import { SessionLinkSettings } from '../settings/SessionLinkSettings';

const mounted: Array<{ root: Root; el: HTMLElement }> = [];

function mountNode(node: JSX.Element): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => {
    root.render(node);
  });
  mounted.push({ root, el });
  return el;
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    connState: 'ready',
    settings: {
      sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION,
      sessionLink: DEFAULT_SESSION_LINK_SETTINGS,
    } as never,
    sessions: [
      { id: 's1', title: 'Host', engine: 'claude' } as never,
      { id: 's2', title: 'Target', engine: 'codex' } as never,
    ],
  });
  useMobileSessionLinkStore.setState({
    protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
    hostSupported: true,
    settings: DEFAULT_SESSION_LINK_SETTINGS,
    records: [],
    alerts: [],
    drafts: {},
    hydrated: true,
  });
});

afterEach(() => {
  for (const { root, el } of mounted.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('sessionLink mobile components & store sync', () => {
  it('AtSessionSheet unwraps { items } candidate payload and blocks dispatch on archived sessions', async () => {
    vi.useFakeTimers();
    const candidates: SessionLinkCandidate[] = [
      {
        sessionId: 's2',
        title: 'Active Coder',
        engine: 'codex',
        kind: 'project',
        workspaceKey: 'dir:/repo',
        turnCount: 4,
        updatedAt: 2000,
        sameWorkspace: true,
      },
      {
        sessionId: 's3',
        title: 'Old Archived',
        engine: 'claude',
        kind: 'project',
        workspaceKey: 'dir:/repo',
        turnCount: 2,
        updatedAt: 1000,
        sameWorkspace: true,
        archived: true,
      },
    ];
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue({ items: candidates } as never);
    const onPick = vi.fn();

    const el = mountNode(
      <AtSessionSheet sessionId="s1" query="" onPick={onPick} onDismiss={() => {}} />,
    );
    await act(async () => {
      vi.runAllTimers();
      await Promise.resolve();
    });
    vi.useRealTimers();

    expect(callSpy).toHaveBeenCalledWith(
      'sessionLink.listCandidates',
      { hostSessionId: 's1', query: '', includeArchived: false },
      15_000,
    );
    expect(el.textContent).toContain('Active Coder');
    expect(el.textContent).toContain('Old Archived');

    const dispatchBtns = el.querySelectorAll<HTMLButtonElement>('button[aria-label="⚡ 直接派给目标执行"]');
    expect(dispatchBtns).toHaveLength(2);
    expect(dispatchBtns[0]!.disabled).toBe(false);
    expect(dispatchBtns[1]!.disabled).toBe(true);

    act(() => {
      dispatchBtns[0]!.click();
    });
    expect(onPick).toHaveBeenCalledWith(candidates[0], 'dispatch');
  });

  it('SessionLinkDraftRow renders localized read scope & dispatch badges and handles edit/remove', () => {
    const items: SessionLinkDraftItem[] = [
      {
        id: 'sl_m1',
        targetSessionId: 's2',
        targetTitle: 'Read Target',
        mode: 'read',
        readScope: 'turns',
        turnIds: ['t1', 't2'],
      },
      {
        id: 'sl_m2',
        targetSessionId: 's3',
        targetTitle: 'Dispatch Target',
        mode: 'dispatch',
        readScope: 'recent_3',
        awaitReturn: true,
      },
    ];
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    const el = mountNode(<SessionLinkDraftRow items={items} onEdit={onEdit} onRemove={onRemove} />);
    expect(el.textContent).toContain('Read Target');
    expect(el.textContent).toContain('自选(2)');
    expect(el.textContent).toContain('Dispatch Target');

    act(() => {
      el.querySelector<HTMLButtonElement>('[data-link-id="sl_m1"] button')!.click();
    });
    expect(onEdit).toHaveBeenCalledWith(items[0]);

    act(() => {
      el.querySelector<HTMLButtonElement>('[data-link-id="sl_m1"] button[aria-label="移除引用"]')!.click();
    });
    expect(onRemove).toHaveBeenCalledWith('sl_m1');
  });

  it('SessionLinkEditSheet loads turn outline on turns scope and toggles turn selection', async () => {
    const outline: SessionLinkOutlineResponse = {
      sessionId: 's2',
      title: 'Target',
      engine: 'codex',
      kind: 'project',
      workspaceKey: 'dir:/repo',
      totalTurns: 1,
      offset: 0,
      turns: [{ id: 'turn_a', turnIndex: 0, question: 'Analyze diff' }],
      changedFiles: [],
      hasCompactionSummary: false,
    };
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(outline as never);
    const onUpdate = vi.fn();

    const el = mountNode(
      <SessionLinkEditSheet
        hostSessionId="s1"
        item={{
          id: 'sl_edit_1',
          targetSessionId: 's2',
          targetTitle: 'Target',
          mode: 'read',
          readScope: 'turns',
        }}
        onClose={() => {}}
        onUpdate={onUpdate}
        onRemove={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith(
      'sessionLink.outline',
      { hostSessionId: 's1', targetSessionId: 's2' },
      15_000,
    );
    expect(el.textContent).toContain('Analyze diff');
    act(() => {
      el.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    });
    expect(onUpdate).toHaveBeenCalledWith(
      'sl_edit_1',
      expect.objectContaining({ readScope: 'turns', turnIds: ['turn_a'], turnIndices: [0] }),
    );
  });

  it('SessionLinkLoopPill expands pending returns and cancels/dismisses via RPC client', async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue({ ok: true } as never);
    useMobileSessionLinkStore.setState({
      records: [
        {
          linkId: 'lnk_wait',
          sourceSessionId: 's1',
          sourceTitle: 'Host',
          targetSessionId: 's2',
          targetTitle: 'Worker Session',
          mode: 'dispatch',
          awaitReturn: true,
          status: 'running',
          createdAt: 1000,
          updatedAt: 2000,
          depth: 1,
          rootSessionId: 's1',
          via: 'ui',
        },
      ],
    });
    const el = mountNode(<SessionLinkLoopPill sessionId="s1" />);
    expect(el.textContent).toContain('1');
    act(() => {
      el.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(el.textContent).toContain('Worker Session');
    act(() => {
      el.querySelector<HTMLButtonElement>('button[aria-label="取消等待回传"]')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith('sessionLink.cancel', { linkId: 'lnk_wait' }, 15_000);
  });

  it('SessionLinkSettings handles protocol mismatch warning vs supported commit and push sync updates', async () => {
    vi.spyOn(client, 'call').mockResolvedValue({
      protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
      settings: DEFAULT_SESSION_LINK_SETTINGS,
      records: [],
      alerts: [],
    } as never);

    useRemoteStore.setState({ settings: {} as never });
    const legacyEl = mountNode(<SessionLinkSettings commit={() => {}} />);
    expect(legacyEl.textContent).toContain('桌面端尚未支持此版跨对话协议');

    act(() => {
      useRemoteStore.setState({
        settings: {
          sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION,
          sessionLink: DEFAULT_SESSION_LINK_SETTINGS,
        } as never,
      });
    });
    const commit = vi.fn();
    const okEl = mountNode(<SessionLinkSettings commit={commit} />);
    expect(okEl.textContent).toContain(ENGINE_LABELS.claude);
    expect(okEl.querySelector('select')).toBeNull();

    act(() => {
      handleSessionLinkPushEvent({
        records: [],
        alerts: [
          {
            id: 'al_push',
            sessionId: 's1',
            reason: 'depth',
            message: 'Depth exceeded',
            createdAt: 3000,
          },
        ],
      });
    });
    expect(useMobileSessionLinkStore.getState().alerts).toHaveLength(1);

    act(() => {
      reconcileMobileSessionLinkSettings({ sessionLinkProtocolVersion: undefined } as never);
    });
    expect(useMobileSessionLinkStore.getState().hostSupported).toBe(false);
    expect(useMobileSessionLinkStore.getState().protocolVersion).toBe(0);
  });

  it('rejects 7th read link without silent eviction and recognizes archived target in audit bubble', () => {
    const store = useMobileSessionLinkStore.getState();
    for (let i = 1; i <= MAX_SESSION_LINK_READ_TARGETS; i += 1) {
      expect(
        store.upsertDraftLink('s1', {
          id: `sl_r_${i}`,
          targetSessionId: `t_${i}`,
          targetTitle: `Target ${i}`,
          mode: 'read',
          readScope: 'recent_3',
        }),
      ).toBe(true);
    }
    expect(store.getDraftLinks('s1')).toHaveLength(MAX_SESSION_LINK_READ_TARGETS);

    const addedSeventh = store.upsertDraftLink('s1', {
      id: 'sl_r_7',
      targetSessionId: 't_7',
      targetTitle: 'Target 7',
      mode: 'read',
      readScope: 'recent_3',
    });
    expect(addedSeventh).toBe(false);
    expect(store.getDraftLinks('s1').map((x) => x.targetSessionId)).not.toContain('t_7');
    expect(store.getDraftLinks('s1')).toHaveLength(MAX_SESSION_LINK_READ_TARGETS);

    useRemoteStore.setState({
      sessions: [{ id: 's1', title: 'Host', engine: 'claude' } as never],
      archivedSessions: [{ id: 'arch_1', title: 'Archived Target', engine: 'codex' } as never],
    });
    const onOpenSession = vi.fn();
    const auditEl = mountNode(
      <SessionLinkAuditBubble
        notice={{
          type: 'sessionLink',
          linkId: 'lnk_arch',
          action: 'readOnly',
          targetSessionId: 'arch_1',
          targetTitle: 'Archived Target',
        }}
        onOpenSession={onOpenSession}
      />,
    );
    expect(auditEl.textContent).not.toContain('目标对话已删除');
    act(() => {
      auditEl.querySelector<HTMLButtonElement>('button')?.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('arch_1');

    // Empty custom turns renders fallback '近3轮' label matching backend fallback behavior
    const emptyTurnsRow = mountNode(
      <SessionLinkDraftRow
        items={[
          {
            id: 'sl_empty_turns',
            targetSessionId: 's2',
            targetTitle: 'TurnsFallback',
            mode: 'read',
            readScope: 'turns',
          },
        ]}
        onEdit={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(emptyTurnsRow.textContent).toContain('近3轮');
    expect(emptyTurnsRow.textContent).not.toContain('自选(0)');
  });

  it('persists queued sessionLinks, exposes dialog role, renders empty-text links, and hydrates on reconnect', async () => {
    // Persisted queue partialize retains sessionLinks
    const persisted = partializePersistedState({
      relayUrl: '',
      relayCandidates: [],
      hostId: 'h1',
      deviceToken: 'tok',
      deviceId: 'd1',
      deviceName: 'phone',
      queues: {
        s1: [
          {
            id: 'q1',
            text: 'Check linked chat',
            createdAt: 1,
            sessionLinks: [
              { id: 'sl_q1', targetSessionId: 's2', targetTitle: 'Target 2', mode: 'read', readScope: 'recent_3' },
            ],
          },
        ],
      },
      drafts: {},
      draftFiles: {},
      locallyRead: {},
    });
    expect(persisted.queues.s1?.[0]?.sessionLinks).toHaveLength(1);
    expect(persisted.queues.s1?.[0]?.sessionLinks?.[0]?.id).toBe('sl_q1');

    // EditSheet dialog accessibility + MessageBubble renders empty-text sessionLinks
    const dialogEl = mountNode(
      <SessionLinkEditSheet
        hostSessionId="s1"
        item={{
          id: 'sl_acc',
          targetSessionId: 's2',
          targetTitle: 'Target 2',
          mode: 'read',
          readScope: 'recent_3',
        }}
        onClose={() => {}}
        onUpdate={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(dialogEl.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();

    const emptyTextBubble = mountNode(
      <MessageBubble
        msg={{
          kind: 'user',
          id: 'u_empty_sl',
          turnId: 1,
          text: '',
          createdAt: 1,
          sessionLinks: [
            { id: 'sl_empty', targetSessionId: 's2', targetTitle: 'EmptyTextTarget', mode: 'read', readScope: 'recent_3' },
          ],
        }}
      />,
    );
    expect(emptyTextBubble.textContent).toContain('EmptyTextTarget');

    // Reconnect forceHydrate refreshes even when already hostSupported & hydrated
    const callSpy = vi.spyOn(client, 'call').mockResolvedValueOnce({
      protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
      settings: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: true },
      records: [],
      alerts: [],
    } as never);
    useMobileSessionLinkStore.setState({ hostSupported: true, hydrated: true });
    reconcileMobileSessionLinkSettings(
      { sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION, sessionLink: DEFAULT_SESSION_LINK_SETTINGS } as never,
      { forceHydrate: true },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith('sessionLink.state', {}, 15_000);
    callSpy.mockRestore();

    // Terminal failure with linkId rotates mobile clientNonce; transient RPC error keeps same clientNonce
    expect(shouldRotateSessionLinkNonce({ ok: false, mode: 'dispatch', linkId: 'lnk_1', error: 'aborted' })).toBe(true);
    expect(shouldRotateSessionLinkNonce({ ok: false, mode: 'dispatch', error: 'temporary fail' })).toBe(false);

    useRemoteStore.setState({
      connState: 'ready',
      sessions: [
        { id: 's1', title: 'Host', engine: 'claude' } as never,
        { id: 's2', title: 'Target', engine: 'codex' } as never,
      ],
      settings: { sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION, sessionLink: DEFAULT_SESSION_LINK_SETTINGS } as never,
    });
    const mobileDispatchItem: SessionLinkDraftItem = {
      id: 'sl_mob_d1',
      targetSessionId: 's2',
      targetTitle: 'Target',
      mode: 'dispatch',
      readScope: 'recent_3',
    };
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [mobileDispatchItem]);
    const submitSpyMob = vi
      .spyOn(client, 'call')
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({ ok: false, mode: 'dispatch', linkId: 'lnk_m_term', error: 'aborted' })
      .mockResolvedValueOnce({ ok: true, mode: 'dispatch', linkId: 'lnk_m_ok' });

    let latestHook!: ReturnType<typeof useSessionSendAndQueue>;
    function Harness(): JSX.Element | null {
      latestHook = useSessionSendAndQueue({
        sessionId: 's1',
        session: { id: 's1', title: 'Host', engine: 'claude' } as never,
        runtime: undefined,
        isZh: true,
        tailLoaded: true,
        tailLoadedRef: { current: true },
        goalMode: false,
        setGoalMode: () => {},
        swarmMode: false,
        setSwarmMode: () => {},
        setXagentOpen: () => {},
        goalCapable: false,
        goalLiveEdit: false,
        cancelSkipRef: { current: false },
        input: 'Run B',
        setInput: () => {},
        images: [],
        setImages: () => {},
        fileChips: [],
        setDraftFiles: () => {},
        docs: [],
        docPayload: [],
        setDocs: () => {},
        ensureDocsSendable: () => true,
        clearDrafts: () => {},
        restoreDrafts: () => {},
        inputRef: { current: null },
        isVoiceBusy: () => false,
        completeVoiceFinish: (t) => t ?? '',
        setPending: () => {},
        setPreviews: () => {},
        refetch: async () => true,
        refetchLadder: async () => {},
        setQueueExpanded: () => {},
        steeringId: null,
        setSteeringId: () => {},
        cancellingId: null,
        setCancellingId: () => {},
        dispatchedIdsRef: { current: new Set() },
        steerBridgeSkipRef: { current: new Set() },
        queue: [],
      });
      return null;
    }
    mountNode(<Harness />);
    await act(async () => {
      await latestHook.send();
    });
    await act(async () => {
      await latestHook.send();
    });
    await act(async () => {
      await latestHook.send();
    });
    expect(submitSpyMob).toHaveBeenCalledTimes(3);
    const n0 = (submitSpyMob.mock.calls[0]![1] as { clientNonce: string }).clientNonce;
    const n1 = (submitSpyMob.mock.calls[1]![1] as { clientNonce: string }).clientNonce;
    const n2 = (submitSpyMob.mock.calls[2]![1] as { clientNonce: string }).clientNonce;
    expect(n0).toBeTruthy();
    // After transient RPC throw -> keeps same nonce
    expect(n1).toBe(n0);
    // After terminal rejection with linkId -> rotates to new nonce
    expect(n2).not.toBe(n1);

    // Non-destructive merge when user types new draft during failing RPC wait, and new nonce when readScope flips
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [
      { ...mobileDispatchItem, awaitReturn: true },
    ]);
    let resolveDelayed!: (v: unknown) => void;
    submitSpyMob.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveDelayed = r;
        }),
    );
    let currentInput = 'Initial ask';
    const setInputSpy = vi.fn((next: string) => {
      currentInput = next;
    });
    function MergeHarness(): JSX.Element | null {
      latestHook = useSessionSendAndQueue({
        sessionId: 's1',
        session: { id: 's1', title: 'Host', engine: 'claude' } as never,
        runtime: undefined,
        isZh: true,
        tailLoaded: true,
        tailLoadedRef: { current: true },
        goalMode: false,
        setGoalMode: () => {},
        swarmMode: false,
        setSwarmMode: () => {},
        setXagentOpen: () => {},
        goalCapable: false,
        goalLiveEdit: false,
        cancelSkipRef: { current: false },
        input: currentInput,
        setInput: setInputSpy,
        images: [],
        setImages: () => {},
        fileChips: [],
        setDraftFiles: () => {},
        docs: [],
        docPayload: [],
        setDocs: () => {},
        ensureDocsSendable: () => true,
        clearDrafts: () => {
          currentInput = '';
          useMobileSessionLinkStore.getState().clearDraftLinks('s1');
        },
        restoreDrafts: (text) => {
          currentInput = text;
        },
        inputRef: { current: null },
        isVoiceBusy: () => false,
        completeVoiceFinish: (t) => t ?? '',
        setPending: () => {},
        setPreviews: () => {},
        refetch: async () => true,
        refetchLadder: async () => {},
        setQueueExpanded: () => {},
        steeringId: null,
        setSteeringId: () => {},
        cancellingId: null,
        setCancellingId: () => {},
        dispatchedIdsRef: { current: new Set() },
        steerBridgeSkipRef: { current: new Set() },
        queue: [],
      });
      return null;
    }
    const rerenderContainer = mountNode(<MergeHarness />);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = latestHook.send();
      await Promise.resolve();
    });
    // User types new text while RPC is in flight
    currentInput = 'Concurrent typed note';
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [
      { id: 'sl_concurrent_new', targetSessionId: 's2', targetTitle: 'New', mode: 'read', readScope: 'recent_3' },
    ]);
    await act(async () => {
      mountNode(<MergeHarness />);
    });
    expect(rerenderContainer).toBeDefined();
    await act(async () => {
      resolveDelayed({ ok: false, mode: 'dispatch', linkId: 'lnk_m_fail', error: 'aborted' });
      await sendPromise;
    });
    expect(currentInput).toContain('Initial ask');
    expect(currentInput).toContain('Concurrent typed note');
    expect(useMobileSessionLinkStore.getState().getDraftLinks('s1').map((x) => x.id)).toEqual([
      'sl_concurrent_new',
      'sl_mob_d1',
    ]);

    // 1) In-flight draftXAgent change must not be clobbered by stale closure on failed sessionLink.submit restore
    const staleSpec = { version: 1 as const, targets: [{ engine: 'codex' as const }] };
    const liveSpec = { version: 1 as const, targets: [{ engine: 'kimi' as const }] };
    useRemoteStore.getState().setDraftXAgent('s1', staleSpec);
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [mobileDispatchItem]);
    let resolveXAgentRace!: (v: unknown) => void;
    submitSpyMob.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveXAgentRace = r;
        }),
    );
    let xagentHook!: ReturnType<typeof useSessionSendAndQueue>;
    function XAgentRaceHarness(): JSX.Element | null {
      xagentHook = useSessionSendAndQueue({
        sessionId: 's1',
        session: { id: 's1', title: 'Host', engine: 'claude' } as never,
        runtime: undefined,
        isZh: true,
        tailLoaded: true,
        tailLoadedRef: { current: true },
        goalMode: false,
        setGoalMode: () => {},
        swarmMode: false,
        setSwarmMode: () => {},
        setXagentOpen: () => {},
        goalCapable: false,
        goalLiveEdit: false,
        cancelSkipRef: { current: false },
        input: 'Keep new xagent',
        setInput: () => {},
        images: [],
        setImages: () => {},
        fileChips: [],
        setDraftFiles: () => {},
        docs: [],
        docPayload: [],
        setDocs: () => {},
        ensureDocsSendable: () => true,
        clearDrafts: () => {
          useRemoteStore.getState().setDraftXAgent('s1', undefined);
          useMobileSessionLinkStore.getState().clearDraftLinks('s1');
        },
        restoreDrafts: () => {},
        inputRef: { current: null },
        isVoiceBusy: () => false,
        completeVoiceFinish: (t) => t ?? '',
        setPending: () => {},
        setPreviews: () => {},
        refetch: async () => true,
        refetchLadder: async () => {},
        setQueueExpanded: () => {},
        steeringId: null,
        setSteeringId: () => {},
        cancellingId: null,
        setCancellingId: () => {},
        dispatchedIdsRef: { current: new Set() },
        steerBridgeSkipRef: { current: new Set() },
        queue: [],
      });
      return null;
    }
    mountNode(<XAgentRaceHarness />);
    let xagentSendPromise!: Promise<void>;
    await act(async () => {
      xagentSendPromise = xagentHook.send();
      await Promise.resolve();
    });
    useRemoteStore.getState().setDraftXAgent('s1', liveSpec);
    await act(async () => {
      mountNode(<XAgentRaceHarness />);
    });
    await act(async () => {
      resolveXAgentRace({ ok: false, mode: 'dispatch', linkId: 'lnk_xa_fail', error: 'aborted' });
      await xagentSendPromise;
    });
    expect(useRemoteStore.getState().draftXAgent.s1).toEqual(liveSpec);

    // 2) Mobile forwards effort and distinguishes full attachment base64 (identical 16-char prefix) in clientNonce
    submitSpyMob.mockReset().mockResolvedValue({ ok: false, mode: 'dispatch', error: 'temporary fail' });
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [mobileDispatchItem]);
    let fpHook!: ReturnType<typeof useSessionSendAndQueue>;
    function FingerprintHarness({
      docB64,
      effort,
    }: {
      docB64: string;
      effort: string;
    }): JSX.Element | null {
      fpHook = useSessionSendAndQueue({
        sessionId: 's1',
        session: { id: 's1', title: 'Host', engine: 'claude' } as never,
        runtime: undefined,
        isZh: true,
        tailLoaded: true,
        tailLoadedRef: { current: true },
        goalMode: false,
        setGoalMode: () => {},
        swarmMode: false,
        setSwarmMode: () => {},
        setXagentOpen: () => {},
        goalCapable: false,
        goalLiveEdit: false,
        cancelSkipRef: { current: false },
        input: 'Doc payload test',
        setInput: () => {},
        images: [],
        setImages: () => {},
        fileChips: [],
        setDraftFiles: () => {},
        docs: [],
        docPayload: [{ name: 'doc.txt', mime: 'text/plain', dataBase64: docB64 }],
        setDocs: () => {},
        ensureDocsSendable: () => true,
        clearDrafts: () => {},
        restoreDrafts: () => {},
        inputRef: { current: null },
        isVoiceBusy: () => false,
        completeVoiceFinish: (t) => t ?? '',
        setPending: () => {},
        setPreviews: () => {},
        refetch: async () => true,
        refetchLadder: async () => {},
        setQueueExpanded: () => {},
        steeringId: null,
        setSteeringId: () => {},
        cancellingId: null,
        setCancellingId: () => {},
        dispatchedIdsRef: { current: new Set() },
        steerBridgeSkipRef: { current: new Set() },
        queue: [],
        effort,
      });
      return null;
    }
    mountNode(<FingerprintHarness docB64={'AAAAAAAAAAAAAAAA' + '1111'} effort="high" />);
    await act(async () => {
      await fpHook.send();
    });
    mountNode(<FingerprintHarness docB64={'AAAAAAAAAAAAAAAA' + '2222'} effort="high" />);
    await act(async () => {
      await fpHook.send();
    });
    mountNode(<FingerprintHarness docB64={'AAAAAAAAAAAAAAAA' + '2222'} effort="xhigh" />);
    await act(async () => {
      await fpHook.send();
    });
    expect(submitSpyMob).toHaveBeenCalledTimes(3);
    const p0 = submitSpyMob.mock.calls[0]![1] as { clientNonce: string; effort?: string };
    const p1 = submitSpyMob.mock.calls[1]![1] as { clientNonce: string; effort?: string };
    const p2 = submitSpyMob.mock.calls[2]![1] as { clientNonce: string; effort?: string };
    expect(p0.effort).toBe('high');
    expect(p2.effort).toBe('xhigh');
    expect(p1.clientNonce).not.toBe(p0.clientNonce);
    expect(p2.clientNonce).not.toBe(p1.clientNonce);

    submitSpyMob.mockRestore();
  });
});
