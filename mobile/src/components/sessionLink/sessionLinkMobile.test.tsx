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

import { act, useRef, useState } from 'react';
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
import { makeSessionLinkMarker } from '@shared/sessionLinkChips';
import { ENGINE_LABELS } from '@shared/types';
import { useI18nStore } from '../../i18n';
import SessionPage from '../../pages/SessionPage';
import { partializePersistedState } from '../../store/remotePersist';
import { RpcError } from '../../rpc/client';
import { client, useRemoteStore, type QueuedMessage } from '../../store/remoteStore';
import type { RemoteMessage, RemoteQueueConsumedItem } from '../../rpc/protocol';
import { handleSessionLinkPushEvent, reconcileMobileSessionLinkSettings } from '../../store/sessionLinkEvents';
import { useMobileSessionLinkStore } from '../../store/sessionLinkStore';
import { AtSessionSheet, SessionLinkPickerSheet } from '../AtSessionSheet';
import { MessageBubble } from '../MessageBubble';
import { SessionLinkAuditBubble } from '../SessionLinkAuditBubble';
import { SessionLinkDraftRow } from '../SessionLinkDraftRow';
import { SessionLinkEditSheet } from '../SessionLinkEditSheet';
import { SessionLinkLoopPill } from '../SessionLinkLoopPill';
import { formatMobileQueueRowLabel } from '../../pages/session/SessionQueueRows';
import { editQueuedItemAction, steerQueuedItemAction, type SessionQueueActionsHost } from '../../pages/session/sessionQueueActions';
import { useQueueTransitions } from '../../pages/session/useQueueTransitions';
import { useSessionActions, type UseSessionActionsResult } from '../../pages/session/useSessionActions';
import { LOCAL_QUEUE_TICK_MS } from '../../pages/session/sessionScrollHelpers';
import { useSessionSharedRefs } from '../../pages/session/sessionSharedRefs';
import { useSessionSendAndQueue } from '../../pages/session/useSessionSendAndQueue';
import { SessionLinkSettings } from '../settings/SessionLinkSettings';
import { UserMessageFlagBadge } from '../UserMessageFlagBadge';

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
    linkNonces: {},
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

    const dispatchBtns = el.querySelectorAll<HTMLButtonElement>('button[aria-label="直接派给目标执行"]');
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
    expect(el.querySelector('[data-sl-mode-icon="read"] circle')).not.toBeNull();
    expect(el.querySelector('[data-sl-mode-icon="dispatch"]')).not.toBeNull();
    expect(el.textContent).not.toContain('📖');
    expect(el.textContent).not.toContain('⚡');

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

    mountNode(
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
    const sheetRoot = document.body.querySelector<HTMLElement>('[data-sessionlink-edit-sheet]')!;
    expect(sheetRoot).not.toBeNull();
    expect(sheetRoot.textContent).toContain('Analyze diff');
    act(() => {
      sheetRoot.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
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

    // Audit bubble respects !warning && wantsReturn gating and falls back empty title to targetSessionId
    useMobileSessionLinkStore.setState({
      records: [
        {
          linkId: 'lnk_no_return',
          sourceSessionId: 's1',
          sourceTitle: 'Host',
          targetSessionId: 's2',
          targetTitle: 'Target',
          mode: 'dispatch',
          awaitReturn: false,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
          depth: 1,
          rootSessionId: 's1',
          via: 'ui',
        },
        {
          linkId: 'lnk_fail_run',
          sourceSessionId: 's1',
          sourceTitle: 'Host',
          targetSessionId: 's2',
          targetTitle: 'Target',
          mode: 'dispatch',
          awaitReturn: true,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
          depth: 1,
          rootSessionId: 's1',
          via: 'ui',
        },
      ],
    });
    const noAwaitEl = mountNode(
      <SessionLinkAuditBubble
        notice={{
          type: 'sessionLink',
          linkId: 'lnk_no_return',
          action: 'dispatched',
          targetSessionId: 's2',
          targetTitle: '',
          awaitReturn: true,
        }}
      />,
    );
    expect(noAwaitEl.textContent).not.toContain('等待回传');
    expect(noAwaitEl.textContent).toContain('s2');

    const failRunEl = mountNode(
      <SessionLinkAuditBubble
        notice={{
          type: 'sessionLink',
          linkId: 'lnk_fail_run',
          action: 'failed',
          targetSessionId: 's2',
          targetTitle: 'Target',
          awaitReturn: true,
          error: 'boom',
        }}
      />,
    );
    expect(failRunEl.textContent).not.toContain('等待回传');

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

  it('SessionLinkAuditBubble distinguishes block reasons and preserves the fanout quota snapshot', () => {
    const cases = [
      ['cycle', '检测到跨对话互调环路'],
      ['depth', '超过最大链式派发深度'],
      ['pair_rate', '同一会话对互调频率过高'],
      ['duplicate', '重复跨对话派发已阻断'],
      ['user_stopped', '目标对话已手动停止'],
      ['error_hold', '目标对话处于错误锁定状态'],
      ['untrusted', '跨对话派发未通过来源校验'],
    ] as const;
    for (const [reason, title] of cases) {
      const el = mountNode(
        <SessionLinkAuditBubble
          notice={{
            type: 'sessionLink',
            linkId: `lnk_${reason}`,
            action: 'loopBlocked',
            targetSessionId: 's2',
            targetTitle: 'Target',
            reason,
          }}
        />,
      );
      expect(el.textContent).toContain(title);
    }

    const fanoutEl = mountNode(
      <SessionLinkAuditBubble
        notice={{
          type: 'sessionLink',
          linkId: 'lnk_fanout',
          action: 'loopBlocked',
          targetSessionId: 's2',
          targetTitle: 'Target',
          reason: 'fanout',
          fanoutCount: 3,
          fanoutLimit: 3,
        }}
      />,
    );
    expect(fanoutEl.textContent).toContain('单轮派发数量已达上限');
    expect(fanoutEl.textContent).toContain('（3/3）。可在设置中调高，或等待当前回合结束后重试。');
    expect(fanoutEl.textContent).not.toContain('防环路保护');

    const legacyEl = mountNode(
      <SessionLinkAuditBubble
        notice={{
          type: 'sessionLink',
          linkId: 'lnk_fanout_legacy',
          action: 'loopBlocked',
          targetSessionId: 's2',
          targetTitle: 'Target',
          reason: 'fanout',
        }}
      />,
    );
    expect(legacyEl.textContent).toContain('单轮派发数量已达上限。可在设置中调高，或等待当前回合结束后重试。');
    expect(legacyEl.textContent).not.toContain('3/3');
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

    // EditSheet dialog accessibility + portal + dismissable=false + MessageBubble renders empty-text sessionLinks
    const editCloseSpy = vi.fn();
    const editMount = mountNode(
      <SessionLinkEditSheet
        hostSessionId="s1"
        item={{
          id: 'sl_acc',
          targetSessionId: 's2',
          targetTitle: 'Target 2',
          mode: 'read',
          readScope: 'recent_3',
        }}
        onClose={editCloseSpy}
        onUpdate={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(editMount.querySelector('[data-sessionlink-edit-sheet]')).toBeNull();
    const portalSheet = document.body.querySelector<HTMLElement>('[data-sessionlink-edit-sheet][role="dialog"][aria-modal="true"]')!;
    expect(portalSheet).not.toBeNull();
    act(() => {
      portalSheet.click();
    });
    expect(editCloseSpy).not.toHaveBeenCalled();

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
        cancelSkipRef: { current: new Set<string>() },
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

    // Non-destructive merge when user types new draft during failing RPC wait, and new nonce when awaitReturn flips vs n2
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
    let rerenderMerge!: () => void;
    function MergeHarness(): JSX.Element | null {
      const [, forceUpdate] = useState(0);
      rerenderMerge = () => forceUpdate((x) => x + 1);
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
        cancelSkipRef: { current: new Set<string>() },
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
    mountNode(<MergeHarness />);
    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = latestHook.send();
      await Promise.resolve();
    });
    const nonceWithAwaitReturn = (submitSpyMob.mock.calls[submitSpyMob.mock.calls.length - 1]![1] as { clientNonce: string }).clientNonce;
    expect(nonceWithAwaitReturn).not.toBe(n2);
    // User types new text while RPC is in flight and genuine React state update occurs
    currentInput = 'Concurrent typed note';
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [
      { id: 'sl_concurrent_new', targetSessionId: 's2', targetTitle: 'New', mode: 'read', readScope: 'recent_3' },
    ]);
    await act(async () => {
      rerenderMerge();
    });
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

    // 1) Blocking XAgent + dispatch link prevents silent loss of xagentDispatch
    const xagentConflictSpec = { version: 1 as const, targets: [{ engine: 'codex' as const }] };
    useRemoteStore.getState().setDraftXAgent('s1', xagentConflictSpec);
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [mobileDispatchItem]);
    submitSpyMob.mockClear();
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
        cancelSkipRef: { current: new Set<string>() },
        input: 'Conflict guard test',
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
    await act(async () => {
      await xagentHook.send();
    });
    expect(submitSpyMob).not.toHaveBeenCalled();
    expect(useRemoteStore.getState().draftXAgent.s1).toEqual(xagentConflictSpec);
    useRemoteStore.getState().setDraftXAgent('s1', undefined);

    // 2) Cross-session switch isolation (Mobile P1-1 + P2-1 + P2-3): A dispatches -> switches to B -> A's sending doesn't lock B,
    //    and failed restore on A writes to A's store without polluting B or losing unmount nonce
    let resolveSwitchA!: (v: unknown) => void;
    submitSpyMob.mockReset().mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveSwitchA = r;
        }),
    );
    useMobileSessionLinkStore.getState().clearLinkNonce('s1');
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [mobileDispatchItem]);
    useRemoteStore.getState().setDraft('s1', 'Draft in A');
    useRemoteStore.getState().setDraft('s2', 'Draft in B');
    useRemoteStore.getState().setDraftXAgent('s2', { version: 1, targets: [{ engine: 'kimi' }] });
    let activeSid = 's1';
    let switchHook!: ReturnType<typeof useSessionSendAndQueue>;
    function SwitchHarness({ sid }: { sid: string }): JSX.Element | null {
      const storeText = useRemoteStore((s) => s.drafts[sid] ?? '');
      switchHook = useSessionSendAndQueue({
        sessionId: sid,
        session: { id: sid, title: sid, engine: 'claude' } as never,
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
        cancelSkipRef: { current: new Set<string>() },
        input: storeText,
        setInput: (v) => useRemoteStore.getState().setDraft(sid, v),
        images: [],
        setImages: () => {},
        fileChips: [],
        setDraftFiles: () => {},
        docs: [],
        docPayload: [],
        setDocs: () => {},
        ensureDocsSendable: () => true,
        clearDrafts: () => {
          useRemoteStore.getState().setDraft(sid, '');
          useMobileSessionLinkStore.getState().clearDraftLinks(sid);
        },
        restoreDrafts: (text) => {
          useRemoteStore.getState().setDraft(sid, text);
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
    // Single-root rerender across session switches verifies true per-session isolation (OMP R10 P1-1 + P2-3)
    const switchEl = document.createElement('div');
    document.body.appendChild(switchEl);
    const switchRoot = createRoot(switchEl);
    mounted.push({ root: switchRoot, el: switchEl });
    act(() => {
      switchRoot.render(<SwitchHarness sid={activeSid} />);
    });
    let sendPromiseA!: Promise<void>;
    await act(async () => {
      sendPromiseA = switchHook.send();
      await Promise.resolve();
    });
    const nonceAFirst = (submitSpyMob.mock.calls[0]![1] as { clientNonce: string }).clientNonce;
    expect(switchHook.sending).toBe(true);

    // Switch same root to session B while A is in-flight -> B is NOT locked, switching back to A still sees A locked
    activeSid = 's2';
    act(() => {
      switchRoot.render(<SwitchHarness sid={activeSid} />);
    });
    expect(switchHook.sending).toBe(false);
    act(() => {
      switchRoot.render(<SwitchHarness sid="s1" />);
    });
    expect(switchHook.sending).toBe(true);
    act(() => {
      switchRoot.render(<SwitchHarness sid="s2" />);
    });
    expect(switchHook.sending).toBe(false);

    // A fails with transient error while user is viewing B -> A's draft goes back to s1 WITHOUT copying B's draft or clobbering B
    await act(async () => {
      resolveSwitchA({ ok: false, mode: 'dispatch', error: 'temporary fail' });
      await sendPromiseA;
    });
    expect(useRemoteStore.getState().drafts.s1).toBe('Draft in A');
    expect(useRemoteStore.getState().drafts.s2).toBe('Draft in B');
    expect(useRemoteStore.getState().draftXAgent.s2).toEqual({ version: 1, targets: [{ engine: 'kimi' }] });
    expect(useRemoteStore.getState().draftXAgent.s1).toBeUndefined();

    // doSend (session.send) per-session sending lock release on settle must unlock owning s1 without unlocking active s2 (OMP R10 P1-1)
    let resolveDirectS1!: (v: unknown) => void;
    let resolveDirectS2!: (v: unknown) => void;
    let directSendCallIdx = 0;
    submitSpyMob.mockImplementation((method) => {
      if (method === 'session.send') {
        directSendCallIdx += 1;
        if (directSendCallIdx === 1) {
          return new Promise((r) => {
            resolveDirectS1 = r;
          });
        }
        return new Promise((r) => {
          resolveDirectS2 = r;
        });
      }
      return Promise.resolve({ ok: true });
    });
    useRemoteStore.getState().setDraft('s1', 'Direct msg s1');
    useRemoteStore.getState().setDraft('s2', 'Direct msg s2');
    useRemoteStore.getState().setDraftXAgent('s2', undefined);
    useMobileSessionLinkStore.getState().clearDraftLinks('s1');
    useMobileSessionLinkStore.getState().clearDraftLinks('s2');
    act(() => {
      switchRoot.render(<SwitchHarness sid="s1" />);
    });
    let pDirect1!: Promise<void>;
    await act(async () => {
      pDirect1 = switchHook.send();
      await Promise.resolve();
    });
    expect(switchHook.sending).toBe(true);
    act(() => {
      switchRoot.render(<SwitchHarness sid="s2" />);
    });
    expect(switchHook.sending).toBe(false);
    let pDirect2!: Promise<void>;
    await act(async () => {
      pDirect2 = switchHook.send();
      await Promise.resolve();
    });
    expect(switchHook.sending).toBe(true);
    // Settling s1 while viewing s2 clears ONLY s1's lock; s2 stays locked!
    await act(async () => {
      resolveDirectS1({ accepted: true, messageId: 'm_s1_ok' });
      await pDirect1;
    });
    expect(switchHook.sending).toBe(true);
    act(() => {
      switchRoot.render(<SwitchHarness sid="s1" />);
    });
    expect(switchHook.sending).toBe(false);
    act(() => {
      switchRoot.render(<SwitchHarness sid="s2" />);
    });
    await act(async () => {
      resolveDirectS2({ accepted: true, messageId: 'm_s2_ok' });
      await pDirect2;
    });
    expect(switchHook.sending).toBe(false);

    // Failed goal/plain send after switching s1 -> s2 must restore s1's store draft WITHOUT flipping B's goalMode/xagentOpen/queueExpanded (OMP R11 P2)
    let rejectGoalS1!: (e: unknown) => void;
    submitSpyMob.mockImplementation((method) => {
      if (method === 'session.goalSet') {
        return new Promise((_, reject) => {
          rejectGoalS1 = reject;
        });
      }
      return Promise.resolve({ ok: true });
    });
    const goalSpy = vi.fn();
    const xagentSpy = vi.fn();
    const queueExpandSpy = vi.fn();
    let goalHook!: ReturnType<typeof useSessionSendAndQueue>;
    function GoalSwitchHarness({ sid, asGoal }: { sid: string; asGoal: boolean }): JSX.Element | null {
      const txt = useRemoteStore((s) => s.drafts[sid] ?? '');
      goalHook = useSessionSendAndQueue({
        sessionId: sid,
        session: { id: sid, title: sid, engine: 'claude' } as never,
        runtime: undefined,
        isZh: true,
        tailLoaded: true,
        tailLoadedRef: { current: true },
        goalMode: asGoal,
        setGoalMode: goalSpy,
        swarmMode: false,
        setSwarmMode: () => {},
        setXagentOpen: xagentSpy,
        goalCapable: true,
        goalLiveEdit: false,
        cancelSkipRef: { current: new Set<string>() },
        input: txt,
        setInput: (v) => useRemoteStore.getState().setDraft(sid, v),
        images: [],
        setImages: () => {},
        fileChips: [],
        setDraftFiles: () => {},
        docs: [],
        docPayload: [],
        setDocs: () => {},
        ensureDocsSendable: () => true,
        clearDrafts: () => useRemoteStore.getState().setDraft(sid, ''),
        restoreDrafts: (text) => useRemoteStore.getState().setDraft(sid, text),
        inputRef: { current: null },
        isVoiceBusy: () => false,
        completeVoiceFinish: (t) => t ?? '',
        setPending: () => {},
        setPreviews: () => {},
        refetch: async () => true,
        refetchLadder: async () => {},
        setQueueExpanded: queueExpandSpy,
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
    const gEl = document.createElement('div');
    document.body.appendChild(gEl);
    const gRoot = createRoot(gEl);
    mounted.push({ root: gRoot, el: gEl });
    useRemoteStore.getState().setDraft('s1', 'Goal ask in A');
    act(() => {
      gRoot.render(<GoalSwitchHarness sid="s1" asGoal={true} />);
    });
    let pGoal1!: Promise<void>;
    await act(async () => {
      pGoal1 = goalHook.send();
      await Promise.resolve();
    });
    goalSpy.mockClear();
    xagentSpy.mockClear();
    queueExpandSpy.mockClear();
    act(() => {
      gRoot.render(<GoalSwitchHarness sid="s2" asGoal={false} />);
    });
    await act(async () => {
      rejectGoalS1(new RpcError(4003, 'session closed'));
      await pGoal1;
    });
    expect(useRemoteStore.getState().drafts.s1).toBe('Goal ask in A');
    expect(goalSpy).not.toHaveBeenCalled();
    expect(xagentSpy).not.toHaveBeenCalled();
    expect(queueExpandSpy).not.toHaveBeenCalled();
    act(() => {
      gRoot.unmount();
    });

    // Unmount and re-mount back on A -> retry reuses exact persisted nonce from store
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [mobileDispatchItem]);
    useRemoteStore.getState().setDraft('s1', 'Draft in A');
    submitSpyMob.mockResolvedValueOnce({ ok: true, mode: 'dispatch', linkId: 'lnk_s1_ok' });
    act(() => {
      switchRoot.unmount();
    });
    mountNode(<SwitchHarness sid="s1" />);
    await act(async () => {
      await switchHook.send();
    });
    const linkSubmitsAfterSwitch = submitSpyMob.mock.calls.filter((c) => c[0] === 'sessionLink.submit');
    expect((linkSubmitsAfterSwitch[1]![1] as { clientNonce: string }).clientNonce).toBe(nonceAFirst);

    // 3) updateDraftLink demotes prior dispatch link, inherits defaultAwaitReturn, rejects 7th read without eviction,
    //    LoopPill shows failure toast on cancelLink failure, and unsupported host shows localized protocol mismatch toast
    useMobileSessionLinkStore.setState((s) => ({
      ...s,
      settings: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: true, defaultAwaitReturn: true },
    }));
    useMobileSessionLinkStore.getState().setDraftLinks('s_m_dem', [
      { id: 'm_b', targetSessionId: 'sb', targetTitle: 'B', mode: 'read', readScope: 'recent_3' },
      { id: 'm_c', targetSessionId: 'sc', targetTitle: 'C', mode: 'dispatch', readScope: 'recent_3', awaitReturn: true },
    ]);
    expect(useMobileSessionLinkStore.getState().updateDraftLink('s_m_dem', 'm_b', { mode: 'dispatch' })).toBe(true);
    expect(
      useMobileSessionLinkStore
        .getState()
        .getDraftLinks('s_m_dem')
        .map((x) => ({ id: x.id, mode: x.mode, awaitReturn: x.awaitReturn })),
    ).toEqual([
      { id: 'm_c', mode: 'read', awaitReturn: undefined },
      { id: 'm_b', mode: 'dispatch', awaitReturn: true },
    ]);
    const mobSixReads = Array.from({ length: MAX_SESSION_LINK_READ_TARGETS }, (_, i) => ({
      id: `mr_${i}`,
      targetSessionId: `ms_${i}`,
      targetTitle: `Read ${i}`,
      mode: 'read' as const,
      readScope: 'recent_3' as const,
    }));
    useMobileSessionLinkStore.getState().setDraftLinks('s_m_cap', [
      ...mobSixReads,
      { id: 'md_7', targetSessionId: 'ms_7', targetTitle: 'Disp 7', mode: 'dispatch', readScope: 'recent_3', awaitReturn: false },
    ]);
    expect(useMobileSessionLinkStore.getState().updateDraftLink('s_m_cap', 'md_7', { mode: 'read' })).toBe(false);
    expect(useMobileSessionLinkStore.getState().getDraftLinks('s_m_cap')).toHaveLength(7);
    expect(
      useMobileSessionLinkStore
        .getState()
        .getDraftLinks('s_m_cap')
        .find((x) => x.id === 'md_7')?.mode,
    ).toBe('dispatch');

    submitSpyMob.mockRejectedValueOnce(new Error('network fail'));
    useMobileSessionLinkStore.setState({
      hostSupported: true,
      records: [
        {
          linkId: 'm_cancel_f',
          sourceSessionId: 's_pill_err',
          sourceTitle: 'S',
          targetSessionId: 's2',
          targetTitle: 'B',
          mode: 'dispatch',
          awaitReturn: true,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
          depth: 1,
          rootSessionId: 's_pill_err',
          via: 'ui',
        },
      ],
      alerts: [],
    });
    const pillEl = mountNode(<SessionLinkLoopPill sessionId="s_pill_err" />);
    await act(async () => {
      pillEl.querySelector<HTMLButtonElement>('button')?.click();
      await Promise.resolve();
    });
    const pillCancelBtn = pillEl.querySelector<HTMLButtonElement>('button[aria-label]');
    await act(async () => {
      pillCancelBtn?.click();
      await Promise.resolve();
    });
    expect(useRemoteStore.getState().toast?.message).toBe('跨对话操作未能完成，请重试');

    useMobileSessionLinkStore.setState({ hostSupported: false });
    useMobileSessionLinkStore.getState().setDraftLinks('s1', [mobileDispatchItem]);
    useRemoteStore.setState({ settings: { sessionLinkProtocolVersion: 0 } as never });
    submitSpyMob.mockClear();
    mountNode(<SwitchHarness sid="s1" />);
    await act(async () => {
      await switchHook.send();
    });
    expect(submitSpyMob).not.toHaveBeenCalled();
    expect(useRemoteStore.getState().toast?.message).toContain('桌面端尚未支持');

    useMobileSessionLinkStore.setState({ hostSupported: true });
    useRemoteStore.setState({
      settings: { sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION, sessionLink: DEFAULT_SESSION_LINK_SETTINGS } as never,
    });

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
        cancelSkipRef: { current: new Set<string>() },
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

    // 3) Mobile queue row label, steer 4005 fallback, editQueuedItemAction, and queue-transition bridge preserve/expand sessionLinks
    const qLinks: SessionLinkDraftItem[] = [
      { id: 'sl_q_mob', targetSessionId: 's2', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
    ];
    expect(
      formatMobileQueueRowLabel(
        { text: `Check ${makeSessionLinkMarker('sl_q_mob')} now`, sessionLinks: qLinks },
        ((k: string) => k) as never,
      ),
    ).toBe('Check [📖 Auth] now');
    expect(
      formatMobileQueueRowLabel(
        { text: 'Check this', sessionLinks: qLinks },
        ((k: string) => k) as never,
      ),
    ).toBe('📖 Auth Check this');

    // Steer 4005 (not_busy) direct-send fallback forwards q.sessionLinks as 11th arg to doSend
    submitSpyMob.mockRejectedValueOnce(new RpcError(4005, 'not_busy'));
    const doSendMock = vi.fn<SessionQueueActionsHost['doSend']>(async () => ({ ok: true }));
    const steerItem: QueuedMessage = {
      id: 'q-4005',
      text: `Check ${makeSessionLinkMarker('sl_q_mob')} fallback`,
      createdAt: 100,
      sessionLinks: qLinks,
    };
    const qHost: SessionQueueActionsHost = {
      sessionId: 's1',
      session: { id: 's1', title: 'Host', engine: 'claude' } as never,
      runtime: undefined,
      connState: 'ready',
      turnBusy: false,
      goalCapable: false,
      selLabelT: { annBadge: 'ann', selectionSummary: 'sel', raceBadge: 'race' } as never,
      t: ((k: string) => k) as never,
      showToast: vi.fn(),
      removeQueued: vi.fn(),
      moveQueued: vi.fn(),
      setQueuedSteering: vi.fn(),
      setInput: vi.fn(),
      setImages: vi.fn(),
      setDraftFiles: vi.fn(),
      setDraftSelections: vi.fn(),
      setDocs: vi.fn(),
      setGoalMode: vi.fn(),
      setXagentOpen: vi.fn(),
      inputRef: { current: null },
      steeringId: null,
      setSteeringId: vi.fn(),
      cancellingId: null,
      setCancellingId: vi.fn(),
      localDispatchInFlightRef: { current: null },
      localRetryRef: { current: new Map() },
      activeSessionIdRef: { current: 's1' },
      dispatchedIdsRef: { current: new Set() },
      steerBridgeSkipRef: { current: new Set() },
      stillQueued: () => false,
      clearLocalDispatchInFlight: vi.fn(),
      restoreFailedLocalQueueItem: vi.fn(),
      pauseLocalXAgentQueueItem: vi.fn(),
      refreshQueuedSnapshot: async () => {},
      refreshQueuedSnapshotFor: async () => {},
      deleteQueuedItem: async () => {},
      refetch: async () => true,
      doSend: doSendMock,
    };
    await act(async () => {
      await steerQueuedItemAction(qHost, steerItem);
    });
    expect(doSendMock).toHaveBeenCalledTimes(1);
    expect(doSendMock.mock.calls[0]?.[10]).toEqual(qLinks);

    // editQueuedItemAction restores sessionLinks from synced queue item without leaking raw ⟦SL:id⟧
    useMobileSessionLinkStore.getState().clearDraftLinks('s1');
    act(() => {
      editQueuedItemAction(qHost, { ...steerItem, synced: true });
    });
    expect(qHost.setInput).toHaveBeenCalledWith('Check  fallback');
    expect(useMobileSessionLinkStore.getState().getDraftLinks('s1')).toEqual(qLinks);

    // useQueueTransitions preserves sessionLinks on both steer bridge and queueConsumed bridge bubbles
    const bridgedPending: RemoteMessage[] = [];
    function BridgeHarness({
      queue,
      consumed,
    }: {
      queue: QueuedMessage[];
      consumed?: RemoteQueueConsumedItem[];
    }): JSX.Element | null {
      const refs = useSessionSharedRefs('s_br');
      useQueueTransitions({
        sessionId: 's_br',
        queue,
        consumedQueuedList: consumed,
        dismissConsumedQueued: () => {},
        setPending: (updater) => {
          const next = typeof updater === 'function' ? updater(bridgedPending) : updater;
          bridgedPending.splice(0, bridgedPending.length, ...next);
        },
        refs,
        syncState: 'idle',
      });
      return null;
    }
    const brRootEl = document.createElement('div');
    document.body.appendChild(brRootEl);
    const brRoot = createRoot(brRootEl);
    mounted.push({ root: brRoot, el: brRootEl });
    act(() => {
      brRoot.render(
        <BridgeHarness
          queue={[{ id: 'q-steer-br', text: 'Steer bridged', createdAt: 1, steering: true, synced: true, sessionLinks: qLinks }]}
        />,
      );
    });
    act(() => {
      brRoot.render(
        <BridgeHarness
          queue={[]}
          consumed={[{ id: 'q-disp-br', text: 'Consumed bridged', sessionLinks: qLinks }]}
        />,
      );
    });
    const steerBridged = bridgedPending.find(
      (m): m is Extract<RemoteMessage, { kind: 'user' }> => m.kind === 'user' && m.id === 'steer-q-steer-br',
    );
    const dispBridged = bridgedPending.find(
      (m): m is Extract<RemoteMessage, { kind: 'user' }> => m.kind === 'user' && m.id === 'disp-q-disp-br',
    );
    expect(steerBridged?.sessionLinks).toEqual(qLinks);
    expect(dispBridged?.sessionLinks).toEqual(qLinks);

    // 4) MessageBubble long-press onCopy & onUndo expand ⟦SL:id⟧ and include standalone sessionLinks without leaking raw markers
    vi.useFakeTimers();
    const copySpy = vi.fn();
    const undoSpy = vi.fn();
    const msgBubbleEl = mountNode(
      <MessageBubble
        msg={{
          kind: 'user',
          id: 'u_copy_sl',
          turnId: 1,
          text: `Compare ${makeSessionLinkMarker('sl_q_mob')} and ${makeSessionLinkMarker('sl_orphan')}`,
          createdAt: 1,
          sessionLinks: qLinks,
        }}
        onCopyUserPrompt={copySpy}
        onRequestUndo={undoSpy}
      />,
    );
    const bubbleTarget = msgBubbleEl.querySelector<HTMLElement>('.rounded-\\[22px\\]')!;
    act(() => {
      bubbleTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 20, clientY: 20 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    const copyBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('复制'),
    );
    const undoBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('回退'),
    );
    act(() => {
      copyBtn?.click();
    });
    expect(copySpy).toHaveBeenCalledWith('Compare [📖 Auth] and');
    act(() => {
      bubbleTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 20, clientY: 20 }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    act(() => {
      (
        Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes('回退'),
        ) ?? undoBtn
      )?.click();
    });
    expect(undoSpy).toHaveBeenCalledWith('u_copy_sl', 'Compare [📖 Auth] and');
    vi.useRealTimers();

    // 5) Cross-session switch before doSend(..., optimistic=true) runs must NOT inject s1's bubble into s2's pending or call refetchLadder
    let resolveCrossSend!: (v: unknown) => void;
    submitSpyMob.mockImplementation((method) => {
      if (method === 'session.send') {
        return new Promise((r) => {
          resolveCrossSend = r;
        });
      }
      return Promise.resolve({ ok: true });
    });
    const pendingSetSpy = vi.fn();
    const ladderSpy = vi.fn(async () => {});
    let crossSendHook!: ReturnType<typeof useSessionSendAndQueue>;
    function CrossPendingHarness({ sid }: { sid: string }): JSX.Element | null {
      crossSendHook = useSessionSendAndQueue({
        sessionId: sid,
        session: { id: sid, title: sid, engine: 'claude' } as never,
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
        cancelSkipRef: { current: new Set<string>() },
        input: '',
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
        setPending: pendingSetSpy,
        setPreviews: () => {},
        refetch: async () => true,
        refetchLadder: ladderSpy,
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
    const cpEl = document.createElement('div');
    document.body.appendChild(cpEl);
    const cpRoot = createRoot(cpEl);
    mounted.push({ root: cpRoot, el: cpEl });
    act(() => {
      cpRoot.render(<CrossPendingHarness sid="s1" />);
    });
    const staleS1DoSend = crossSendHook.doSend;
    act(() => {
      cpRoot.render(<CrossPendingHarness sid="s2" />);
    });
    pendingSetSpy.mockClear();
    ladderSpy.mockClear();
    let doSendRes!: { ok: boolean };
    await act(async () => {
      const p = staleS1DoSend('Background head from A', undefined, undefined, true, undefined, true, undefined, undefined, undefined, undefined, qLinks);
      await Promise.resolve();
      resolveCrossSend({ accepted: true, messageId: 'm_s1_bg' });
      doSendRes = await p;
    });
    expect(doSendRes.ok).toBe(true);
    expect(pendingSetSpy).not.toHaveBeenCalled();
    expect(ladderSpy).not.toHaveBeenCalled();

    submitSpyMob.mockRestore();
  });

  it('isolates AtSessionSheet candidates, steeringId, cancelSkipRef, and 4005 enqueue fallback drafts across session switches', async () => {
    const qLinks: SessionLinkDraftItem[] = [
      { id: 'sl_f', targetSessionId: 's_auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
    ];
    let resolveS1Cand!: (v: unknown) => void;
    let resolveS2Cand!: (v: unknown) => void;
    let candCall = 0;
    const callSpy = vi.spyOn(client, 'call').mockImplementation((method: string, params?: unknown) => {
      if (method === 'sessionLink.listCandidates') {
        candCall += 1;
        const sid = (params as { hostSessionId?: string })?.hostSessionId;
        return new Promise((r) => {
          if (sid === 's1' && candCall === 1) resolveS1Cand = r;
          else resolveS2Cand = r;
        });
      }
      return Promise.resolve({ ok: true });
    });

    // F6: AtSessionSheet clears stale candidates on session switch and on query=null dismiss
    const sheetEl = document.createElement('div');
    document.body.appendChild(sheetEl);
    const sheetRoot = createRoot(sheetEl);
    mounted.push({ root: sheetRoot, el: sheetEl });
    vi.useFakeTimers();
    try {
      act(() => {
        sheetRoot.render(
          <AtSessionSheet sessionId="s1" query="" onPick={() => {}} onDismiss={() => {}} />,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        resolveS1Cand({
          items: [
            {
              sessionId: 'cand_s1',
              title: 'Candidate From S1',
              engine: 'claude',
              sameWorkspace: true,
              turnCount: 1,
              archived: false,
            },
          ],
        });
        await Promise.resolve();
      });
      expect(sheetEl.textContent).toContain('Candidate From S1');

      // Direct switch from s1 to s2 while query remains non-null: stale S1 candidate must vanish immediately
      act(() => {
        sheetRoot.render(
          <AtSessionSheet sessionId="s2" query="" onPick={() => {}} onDismiss={() => {}} />,
        );
      });
      expect(sheetEl.textContent).not.toContain('Candidate From S1');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        resolveS2Cand({
          items: [
            {
              sessionId: 'cand_s2',
              title: 'Candidate From S2',
              engine: 'codex',
              sameWorkspace: true,
              turnCount: 2,
              archived: false,
            },
          ],
        });
        await Promise.resolve();
      });
      expect(sheetEl.textContent).toContain('Candidate From S2');

      // Dismiss (query=null) and reopen: old S2 candidate is cleared until reloaded
      act(() => {
        sheetRoot.render(
          <AtSessionSheet sessionId="s2" query={null} onPick={() => {}} onDismiss={() => {}} />,
        );
      });
      act(() => {
        sheetRoot.render(
          <AtSessionSheet sessionId="s2" query="" onPick={() => {}} onDismiss={() => {}} />,
        );
      });
      expect(sheetEl.textContent).not.toContain('Candidate From S2');

      // F3: useQueueTransitions resets steeringId on session switch, and old finally does not wipe new session's steeringId
      let resolveSteer1!: (v: unknown) => void;
      let resolveSteer2!: (v: unknown) => void;
      callSpy.mockImplementation((method: string, params?: unknown) => {
        if (method === 'session.steerQueued') {
          const p = params as { sessionId?: string };
          return new Promise((r) => {
            if (p.sessionId === 's1') resolveSteer1 = r;
            else resolveSteer2 = r;
          });
        }
        return Promise.resolve({ ok: true });
      });
      let qTrans!: ReturnType<typeof useQueueTransitions>;
      function SteerHarness({ sid }: { sid: string }): JSX.Element | null {
        const refs = useSessionSharedRefs(sid);
        qTrans = useQueueTransitions({
          sessionId: sid,
          queue: [],
          consumedQueuedList: undefined,
          dismissConsumedQueued: () => {},
          setPending: () => {},
          refs,
          syncState: 'idle',
        });
        return null;
      }
      const steerEl = document.createElement('div');
      document.body.appendChild(steerEl);
      const steerRoot = createRoot(steerEl);
      mounted.push({ root: steerRoot, el: steerEl });
      act(() => {
        steerRoot.render(<SteerHarness sid="s1" />);
      });
      const baseSteerHost = (sid: string): SessionQueueActionsHost => ({
        sessionId: sid,
        session: { id: sid, title: sid, engine: 'claude' } as never,
        runtime: undefined,
        connState: 'ready',
        turnBusy: true,
        goalCapable: false,
        selLabelT: { annBadge: 'ann', selectionSummary: 'sel', raceBadge: 'race' } as never,
        t: ((k: string) => k) as never,
        showToast: vi.fn(),
        removeQueued: vi.fn(),
        moveQueued: vi.fn(),
        setQueuedSteering: vi.fn(),
        setInput: vi.fn(),
        setImages: vi.fn(),
        setDraftFiles: vi.fn(),
        setDocs: vi.fn(),
        setGoalMode: vi.fn(),
        setXagentOpen: vi.fn(),
        inputRef: { current: null },
        steeringId: qTrans.steeringId,
        setSteeringId: qTrans.setSteeringId,
        cancellingId: qTrans.cancellingId,
        setCancellingId: qTrans.setCancellingId,
        localDispatchInFlightRef: { current: null },
        localRetryRef: { current: new Map() },
        activeSessionIdRef: { current: sid },
        dispatchedIdsRef: { current: new Set() },
        steerBridgeSkipRef: { current: new Set() },
        stillQueued: () => false,
        clearLocalDispatchInFlight: vi.fn(),
        restoreFailedLocalQueueItem: vi.fn(),
        pauseLocalXAgentQueueItem: vi.fn(),
        refreshQueuedSnapshot: async () => {},
        refreshQueuedSnapshotFor: async () => {},
        deleteQueuedItem: async () => {},
        refetch: async () => true,
        doSend: vi.fn(async () => ({ ok: true })),
      });
      let steer1Promise!: Promise<void>;
      act(() => {
        steer1Promise = steerQueuedItemAction(baseSteerHost('s1'), { id: 'q_s1_st', text: 'Steer 1', createdAt: 1 });
      });
      expect(qTrans.steeringId).toBe('q_s1_st');
      act(() => {
        steerRoot.render(<SteerHarness sid="s2" />);
      });
      expect(qTrans.steeringId).toBeNull();
      let steer2Promise!: Promise<void>;
      act(() => {
        steer2Promise = steerQueuedItemAction(baseSteerHost('s2'), { id: 'q_s2_st', text: 'Steer 2', createdAt: 2 });
      });
      expect(qTrans.steeringId).toBe('q_s2_st');
      await act(async () => {
        resolveSteer1({ ok: true, steered: true, outcome: 'steered' });
        await steer1Promise;
      });
      expect(qTrans.steeringId).toBe('q_s2_st');
      await act(async () => {
        resolveSteer2({ ok: true, steered: true, outcome: 'steered' });
        await steer2Promise;
      });

      // F1 & F2: Single-root SessionPage hook harness with real Zustand draft/queue stores
      const sendCalls: Array<{ sessionId?: string; text?: string; sessionLinks?: SessionLinkDraftItem[] }> = [];
      let rejectNextEnqueue: ((e: unknown) => void) | undefined;
      callSpy.mockImplementation((method: string, params?: unknown) => {
        if (method === 'session.send') {
          sendCalls.push(params as { sessionId?: string; text?: string; sessionLinks?: SessionLinkDraftItem[] });
          return Promise.resolve({ accepted: true, messageId: `m_${sendCalls.length}` });
        }
        if (method === 'session.enqueue') {
          return new Promise((_res, rej) => {
            rejectNextEnqueue = rej;
          });
        }
        if (method === 'session.cancel') {
          return Promise.resolve({});
        }
        return Promise.resolve({ ok: true });
      });

      useRemoteStore.setState({
        connState: 'ready',
        sessions: [
          { id: 's1', title: 'S1', engine: 'claude', status: 'running' } as never,
          { id: 's2', title: 'S2', engine: 'codex', status: 'idle' } as never,
        ],
        queues: {
          s1: [{ id: 'loc_s1', text: 'Held local on A', createdAt: 1, synced: false }],
          s2: [{ id: 'loc_s2', text: 'Local queue on B', createdAt: 1, synced: false, sessionLinks: qLinks }],
        },
        drafts: {},
        draftImages: {},
        draftFiles: {},
        draftDocs: {},
        draftSelections: {},
        draftXAgent: {},
      });

      let stopSendHook!: ReturnType<typeof useSessionSendAndQueue>;
      let stopActHook!: UseSessionActionsResult;
      let sharedSkipRef!: React.MutableRefObject<Set<string>>;
      function CombinedHarness({ sid }: { sid: string }): JSX.Element | null {
        const session = useRemoteStore((s) => s.sessions.find((x) => x.id === sid));
        const queue = useRemoteStore((s) => s.queues[sid]);
        const draft = useRemoteStore((s) => s.drafts[sid] ?? '');
        const cancelSkipRef = useRef<Set<string>>(new Set());
        sharedSkipRef = cancelSkipRef;
        const refs = useSessionSharedRefs(sid);
        const [goalMode, setGoalMode] = useState(false);
        const [, setXagentOpen] = useState(false);
        const [showEnginePicker, setShowEnginePicker] = useState(false);
        const [, setShowPlanTip] = useState(false);
        const [, setShowGoalTip] = useState(false);
        const [steeringId, setSteeringId] = useState<string | null>(null);
        const [cancellingId, setCancellingId] = useState<string | null>(null);
        const dispatchedIdsRef = useRef(new Set<string>());
        const steerBridgeSkipRef = useRef(new Set<string>());
        const clearDrafts = () => {
          useRemoteStore.getState().setDraft(sid, '');
          useRemoteStore.getState().setDraftXAgent(sid, undefined);
          useMobileSessionLinkStore.getState().clearDraftLinks(sid);
        };
        const restoreDrafts = (txt: string) => {
          useRemoteStore.getState().setDraft(sid, txt);
        };
        stopSendHook = useSessionSendAndQueue({
          sessionId: sid,
          session,
          runtime: undefined,
          isZh: true,
          tailLoaded: true,
          tailLoadedRef: { current: true },
          goalMode,
          setGoalMode,
          setXagentOpen,
          goalCapable: true,
          goalLiveEdit: false,
          cancelSkipRef,
          input: draft,
          setInput: (v) => useRemoteStore.getState().setDraft(sid, v),
          images: [],
          setImages: () => {},
          fileChips: [],
          setDraftFiles: () => {},
          docs: [],
          docPayload: [],
          setDocs: () => {},
          ensureDocsSendable: () => true,
          clearDrafts,
          restoreDrafts,
          inputRef: { current: null },
          isVoiceBusy: () => false,
          completeVoiceFinish: (t) => t ?? '',
          setPending: () => {},
          setPreviews: () => {},
          refetch: async () => true,
          refetchLadder: async () => {},
          setQueueExpanded: () => {},
          steeringId,
          setSteeringId,
          cancellingId,
          setCancellingId,
          dispatchedIdsRef,
          steerBridgeSkipRef,
          queue,
        });
        stopActHook = useSessionActions({
          sessionId: sid,
          isZh: true,
          isPlan: false,
          goalCapable: true,
          goalMode,
          setGoalMode,
          setXagentOpen,
          showEnginePicker,
          setShowEnginePicker,
          headerDshPresetId: '',
          setShowPlanTip,
          setShowGoalTip,
          busy: session?.status === 'running',
          sending: false,
          canFlipStop: false,
          cancelSkipRef,
          refs,
          inputRef: { current: null },
          setInput: (v) => useRemoteStore.getState().setDraft(sid, v),
          commitWindow: () => {},
          syncForeground: async () => true,
          refreshQueuedSnapshot: async () => {},
          send: stopSendHook.send,
        });
        return null;
      }

      const combEl = document.createElement('div');
      document.body.appendChild(combEl);
      const combRoot = createRoot(combEl);
      mounted.push({ root: combRoot, el: combEl });
      act(() => {
        combRoot.render(<CombinedHarness sid="s1" />);
      });

      // Tap Stop on running s1
      await act(async () => {
        await stopActHook.stopTurn();
      });
      expect(sharedSkipRef.current.has('s1')).toBe(true);

      // Switch to idle s2 -> s2's local queue auto-dispatches even though s1 was stopped!
      act(() => {
        combRoot.render(<CombinedHarness sid="s2" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LOCAL_QUEUE_TICK_MS + 10);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(sendCalls).toContainEqual(
        expect.objectContaining({ sessionId: 's2', text: 'Local queue on B', sessionLinks: qLinks }),
      );
      expect(sharedSkipRef.current.has('s1')).toBe(true);

      // Switch back to idle s1 -> s1 still holds its own stop latch and does NOT auto-dispatch loc_s1
      const sendsBeforeS1Return = sendCalls.length;
      useRemoteStore.setState((st) => ({
        sessions: st.sessions.map((s) => (s.id === 's1' ? ({ ...s, status: 'idle' } as never) : s)),
      }));
      await act(async () => {
        combRoot.render(<CombinedHarness sid="s1" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LOCAL_QUEUE_TICK_MS + 10);
        await Promise.resolve();
      });
      expect(sendCalls.length).toBe(sendsBeforeS1Return);

      // F2: Busy s1 session.enqueue in-flight + M2 edited -> 4005 fallback must NOT wipe M2 text or M2 @@ links
      useRemoteStore.setState((st) => ({
        sessions: st.sessions.map((s) => (s.id === 's1' ? ({ ...s, status: 'running' } as never) : s)),
        drafts: { s1: 'First M1' },
      }));
      useMobileSessionLinkStore.getState().setDraftLinks('s1', qLinks);
      act(() => {
        combRoot.render(<CombinedHarness sid="s1" />);
      });
      let enqPromise!: Promise<void>;
      act(() => {
        enqPromise = stopSendHook.send();
      });
      // User starts composing M2 with new @@ link while session.enqueue is in flight
      const m2Link: SessionLinkDraftItem = {
        id: 'sl_m2',
        targetSessionId: 's2',
        targetTitle: 'FollowUp Target',
        mode: 'read',
        readScope: 'recent_3',
      };
      act(() => {
        useRemoteStore.getState().setDraft('s1', 'Typing M2');
        useMobileSessionLinkStore.getState().setDraftLinks('s1', [m2Link]);
        combRoot.render(<CombinedHarness sid="s1" />);
      });
      await act(async () => {
        rejectNextEnqueue?.(new RpcError(4005, 'not_busy'));
        await enqPromise;
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(sendCalls.at(-1)).toMatchObject({ sessionId: 's1', text: 'First M1', sessionLinks: qLinks });
      expect(useRemoteStore.getState().drafts.s1).toBe('Typing M2');
      expect(useMobileSessionLinkStore.getState().getDraftLinks('s1')).toEqual([m2Link]);

      // 4009 failure while M2 is typed -> 现有 M2 在前、失败原文 M1 追加在后，并保留 M2 link
      act(() => {
        useRemoteStore.getState().setDraft('s1', 'Retry M1');
        useMobileSessionLinkStore.getState().clearDraftLinks('s1');
        combRoot.render(<CombinedHarness sid="s1" />);
      });
      act(() => {
        enqPromise = stopSendHook.send();
      });
      act(() => {
        useRemoteStore.getState().setDraft('s1', 'Fresh M2');
        useMobileSessionLinkStore.getState().setDraftLinks('s1', [m2Link]);
        combRoot.render(<CombinedHarness sid="s1" />);
      });
      await act(async () => {
        rejectNextEnqueue?.(new RpcError(4009, 'undoing'));
        await enqPromise;
        await Promise.resolve();
      });
      expect(useRemoteStore.getState().drafts.s1).toBe('Fresh M2\n\nRetry M1');
      expect(useMobileSessionLinkStore.getState().getDraftLinks('s1')).toEqual([m2Link]);
    } finally {
      vi.useRealTimers();
      callSpy.mockRestore();
    }
  });

  it('Audit fixes F4/F5/F7/F8/F9: sendDirect/enqueue error restores rawText without implicit prompt leak, MessageBubble spacing with standalone links, mobile cursor @@ re-eval, deleteArchivedSession pruning, and UI/i18n contract compliance', async () => {
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'session.enqueue') throw new RpcError(4003, 'session_closed');
      if (method === 'session.send') throw new RpcError(4003, 'session_closed');
      if (method === 'session.delete') return { ok: true } as never;
      if (method === 'session.get') return { id: 's1', title: 'Host', engine: 'claude', status: 'idle' } as never;
      if (method === 'session.getRuntime') {
        return {
          models: { current: 'sonnet', available: ['sonnet'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        } as never;
      }
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return { total: 0, items: [] } as never;
      }
      if (method === 'sessionLink.listCandidates') return [] as never;
      return {} as never;
    });
    try {
      // F4: sendDirect & session.enqueue error fallback with empty text + read sessionLinks restores '' (not buildImplicitSessionLinkPrompt)
      useRemoteStore.setState({
        connState: 'ready',
        sessions: [
          { id: 's1', title: 'Host', engine: 'claude', status: 'idle' } as never,
          { id: 's2', title: 'Target', engine: 'codex', status: 'idle' } as never,
        ],
        archivedSessions: [{ id: 's2', title: 'Target', engine: 'codex', status: 'idle' } as never],
        settings: { sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION, sessionLink: DEFAULT_SESSION_LINK_SETTINGS } as never,
        drafts: { s1: '' },
        draftFiles: {},
        draftImages: {},
        draftSelections: {},
      });
      const readLink: SessionLinkDraftItem = {
        id: 'sl_f4_r1',
        targetSessionId: 's2',
        targetTitle: 'Target',
        mode: 'read',
        readScope: 'recent_3',
      };
      let sendApi!: ReturnType<typeof useSessionSendAndQueue>;
      function F4Harness({ sid }: { sid: string }) {
        const session = useRemoteStore((s) => s.sessions.find((x) => x.id === sid));
        const input = useRemoteStore((s) => s.drafts[sid] ?? '');
        const tailLoadedRef = useRef(true);
        const cancelSkipRef = useRef(new Set<string>());
        const inputRef = useRef<HTMLTextAreaElement>(null);
        const [goalMode, setGoalMode] = useState(false);
        const [, setXagentOpen] = useState(false);
        const [docs, setDocs] = useState<never[]>([]);
        const dispatchedIdsRef = useRef(new Set<string>());
        const steerBridgeSkipRef = useRef(new Set<string>());
        sendApi = useSessionSendAndQueue({
          sessionId: sid,
          session,
          runtime: undefined,
          isZh: true,
          tailLoaded: true,
          tailLoadedRef,
          goalMode,
          setGoalMode,
          setXagentOpen,
          goalCapable: true,
          goalLiveEdit: false,
          cancelSkipRef,
          input,
          setInput: (v) => useRemoteStore.getState().setDraft(sid, v),
          images: [],
          setImages: () => {},
          fileChips: [],
          setDraftFiles: () => {},
          docs,
          docPayload: [],
          setDocs: setDocs as never,
          ensureDocsSendable: () => true,
          clearDrafts: () => {
            useRemoteStore.getState().setDraft(sid, '');
            useMobileSessionLinkStore.getState().clearDraftLinks(sid);
          },
          restoreDrafts: (txt) => useRemoteStore.getState().setDraft(sid, txt),
          inputRef,
          isVoiceBusy: () => false,
          completeVoiceFinish: () => '',
          setPending: () => {},
          setPreviews: () => {},
          refetch: async () => true,
          refetchLadder: async () => {},
          setQueueExpanded: () => {},
          steeringId: null,
          setSteeringId: () => {},
          cancellingId: null,
          setCancellingId: () => {},
          dispatchedIdsRef,
          steerBridgeSkipRef,
          queue: undefined,
        });
        return null;
      }
      const f4El = mountNode(<F4Harness sid="s1" />);
      expect(f4El).toBeTruthy();

      // F4a: idle sendDirect failure
      useMobileSessionLinkStore.getState().setDraftLinks('s1', [readLink]);
      await act(async () => {
        await sendApi.send();
        await Promise.resolve();
      });
      expect(useRemoteStore.getState().drafts.s1).toBe('');
      expect(useMobileSessionLinkStore.getState().getDraftLinks('s1')).toEqual([readLink]);

      // F4b: busy session.enqueue failure
      useRemoteStore.setState((st) => ({
        sessions: st.sessions.map((s) => (s.id === 's1' ? ({ ...s, status: 'running' } as never) : s)),
      }));
      await act(async () => {
        await sendApi.send();
        await Promise.resolve();
      });
      expect(useRemoteStore.getState().drafts.s1).toBe('');
      expect(useMobileSessionLinkStore.getState().getDraftLinks('s1')).toEqual([readLink]);

      // F5: Mobile MessageBubble with image placeholder + standalone sessionLinks & empty text gets mb-2
      const imgLinksBubble = mountNode(
        <MessageBubble
          msg={{
            kind: 'user',
            id: 'u_f5_img',
            turnId: 1,
            text: '',
            createdAt: 1,
            imageCount: 1,
            sessionLinks: [readLink],
          }}
        />,
      );
      expect(imgLinksBubble.innerHTML).toContain('mb-2');

      // F7: Mobile SessionPage re-evaluates @@ autocomplete on pure cursor move via onSelect
      useRemoteStore.setState({
        sessionsLoaded: true,
        drafts: { s1: 'check @@ta tail' },
        runtimeBySession: { s1: {} as never },
      });
      const spEl = mountNode(<SessionPage sessionId="s1" />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
      const ta = spEl.querySelector('textarea')!;
      expect(spEl.querySelector('[data-at-session-sheet]')).toBeNull();
      act(() => {
        ta.focus();
        ta.setSelectionRange(10, 10);
        ta.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
      });
      expect(spEl.querySelector('[data-at-session-sheet]')).not.toBeNull();
      expect(spEl.querySelector('[data-at-session-sheet]')?.textContent).toContain('@@ta');

      // F8: Mobile deleteArchivedSession prunes target draft links & nonces
      useMobileSessionLinkStore.getState().setDraftLinks('s1', [readLink]);
      useMobileSessionLinkStore.getState().resolveLinkNonce('s2', 'fp_m_del');
      await act(async () => {
        await useRemoteStore.getState().deleteArchivedSession('s2');
      });
      expect(useMobileSessionLinkStore.getState().getDraftLinks('s1')).toEqual([]);
      expect(useMobileSessionLinkStore.getState().linkNonces.s2).toBeUndefined();

      // F9: Mobile SessionLinkSettings omits (SessionLink) in Chinese & AtSessionSheet has no border-b
      const settingsEl = mountNode(<SessionLinkSettings commit={() => {}} />);
      expect(settingsEl.textContent).toContain('跨对话互读与派发');
      expect(settingsEl.textContent).not.toContain('(SessionLink)');

      const atEl = mountNode(
        <AtSessionSheet sessionId="s1" query="t" onPick={() => {}} onDismiss={() => {}} />,
      );
      expect(atEl.querySelector('[data-at-session-sheet] .border-b')).toBeNull();
    } finally {
      callSpy.mockRestore();
    }
  });

  it('SessionLinkPickerSheet opens from mobile plus menu, searches and picks without altering draft text, and closes cleanly', async () => {
    const candidates: SessionLinkCandidate[] = [
      {
        sessionId: 's2',
        title: 'Backend Refactor',
        engine: 'codex',
        kind: 'chat',
        cwd: '/repo/backend',
        workspaceKey: '/repo/backend',
        turnCount: 4,
        updatedAt: 200,
        sameWorkspace: true,
      },
    ];
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (method) => {
      if (method === 'session.get') return { id: 's1', title: 'Host', engine: 'claude', status: 'idle' } as never;
      if (method === 'session.getRuntime') {
        return {
          models: { current: 'sonnet', available: ['sonnet'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        } as never;
      }
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return { total: 0, items: [] } as never;
      }
      if (method === 'sessionLink.listCandidates') return { items: candidates } as never;
      return {} as never;
    });
    try {
      useRemoteStore.setState({
        connState: 'ready',
        sessionsLoaded: true,
        sessions: [
          { id: 's1', title: 'Host', engine: 'claude', status: 'idle' } as never,
          { id: 's2', title: 'Backend Refactor', engine: 'codex', status: 'idle' } as never,
        ],
        drafts: { s1: 'Keep my draft text' },
        runtimeBySession: { s1: {} as never },
        settings: {
          sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION,
          sessionLink: DEFAULT_SESSION_LINK_SETTINGS,
        } as never,
      });

      const spEl = mountNode(<SessionPage sessionId="s1" />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });

      // 打开手机端 + 菜单 → 点击「关联对话」
      const plusBtn = spEl.querySelector<HTMLButtonElement>('button[aria-label="会话选项"]');
      expect(plusBtn).toBeTruthy();
      act(() => {
        plusBtn!.click();
      });
      const menuBtn = Array.from(spEl.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        (b.textContent ?? '').includes('关联对话'),
      );
      expect(menuBtn).toBeTruthy();
      await act(async () => {
        menuBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const sheet = document.body.querySelector<HTMLElement>('[data-session-link-picker-sheet]');
      expect(sheet).not.toBeNull();
      expect(sheet?.textContent).toContain('Backend Refactor');

      // 点击目标按 read 添加，正文草稿保持原样不变
      const rowBtn = Array.from(sheet!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        (b.textContent ?? '').includes('Backend Refactor'),
      );
      expect(rowBtn).toBeTruthy();
      act(() => {
        rowBtn!.click();
      });

      expect(useMobileSessionLinkStore.getState().getDraftLinks('s1')).toHaveLength(1);
      expect(useMobileSessionLinkStore.getState().getDraftLinks('s1')[0]?.targetSessionId).toBe('s2');
      expect(useRemoteStore.getState().drafts.s1).toBe('Keep my draft text');
    } finally {
      callSpy.mockRestore();
    }
  });

  it('AtSessionSheet displays workspace-first groups, parent-child hierarchy rails, and running PlanetOrbit status', async () => {
    const prevState = useRemoteStore.getState();
    useRemoteStore.setState({
      settings: {
        ...(prevState.settings ?? ({} as never)),
        workspaces: [
          { id: 'ws-curr', name: 'Mobile Current WS', folderCount: 1, folders: ['curr'] },
          { id: 'ws-other', name: 'Mobile Other WS', folderCount: 1, folders: ['other'] },
        ],
      } as never,
      sessions: [
        {
          id: 's1',
          engine: 'claude',
          title: 'Host',
          cwd: '/repo/curr',
          chatMode: 'work',
          workspaceId: 'ws-curr',
          modelId: 'm',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          pinned: false,
          updatedAt: 1000,
        },
        {
          id: 's-parent',
          engine: 'claude',
          title: 'Root Plan',
          cwd: '/repo/curr',
          chatMode: 'work',
          workspaceId: 'ws-curr',
          modelId: 'm',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          pinned: false,
          updatedAt: 200,
        },
        {
          id: 's-child',
          parentId: 's-parent',
          engine: 'codex',
          title: 'Running Subtask',
          cwd: '/repo/curr',
          chatMode: 'work',
          workspaceId: 'ws-curr',
          modelId: 'm',
          permissionMode: 'default',
          planMode: false,
          status: 'running',
          pinned: false,
          updatedAt: 900,
        },
        {
          id: 's-other',
          engine: 'kimi',
          title: 'Cross Hot Chat',
          cwd: '/repo/other',
          chatMode: 'work',
          workspaceId: 'ws-other',
          modelId: 'm',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          pinned: false,
          updatedAt: 9999,
        },
      ],
    });

    vi.useFakeTimers();
    const candidates: SessionLinkCandidate[] = [
      {
        sessionId: 's-other',
        title: 'Cross Hot Chat',
        engine: 'kimi',
        kind: 'workspace',
        workspaceKey: 'ws:ws-other',
        turnCount: 6,
        updatedAt: 9999,
        sameWorkspace: false,
      },
      {
        sessionId: 's-child',
        title: 'Running Subtask',
        engine: 'codex',
        kind: 'workspace',
        cwd: '/repo/curr',
        workspaceKey: 'ws:ws-curr',
        turnCount: 2,
        updatedAt: 900,
        running: true,
        sameWorkspace: true,
      },
      {
        sessionId: 's-parent',
        title: 'Root Plan',
        engine: 'claude',
        kind: 'workspace',
        cwd: '/repo/curr',
        workspaceKey: 'ws:ws-curr',
        turnCount: 4,
        updatedAt: 200,
        sameWorkspace: true,
      },
    ];
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue({ items: candidates } as never);
    try {
      const el = mountNode(
        <AtSessionSheet sessionId="s1" query="" onPick={vi.fn()} onDismiss={vi.fn()} />,
      );
      await act(async () => {
        vi.runAllTimers();
        await Promise.resolve();
        await Promise.resolve();
      });
      vi.useRealTimers();

      expect(el.querySelector('[data-at-session-sheet] .border-b')).toBeNull();
      const groupEls = Array.from(el.querySelectorAll<HTMLElement>('[data-sl-group-kind]'));
      expect(groupEls).toHaveLength(2);
      expect(groupEls[0]?.textContent).toContain('Mobile Current WS');
      expect(groupEls[0]?.textContent).toContain('当前工作区');
      expect(groupEls[1]?.textContent).toContain('Mobile Other WS');

      const childRow = el.querySelector<HTMLElement>('[data-session-id="s-child"]')!;
      expect(childRow).not.toBeNull();
      expect(childRow.style.paddingLeft).toBe('28px');
      expect(childRow.textContent).toContain('⇄');
      expect(childRow.getAttribute('data-running')).toBe('true');
      expect(childRow.querySelector('.engine-orbit-ring')).not.toBeNull();
      expect(el.querySelector('[data-session-id="s-parent"]')?.getAttribute('data-running')).toBeNull();
    } finally {
      vi.useRealTimers();
      callSpy.mockRestore();
      useRemoteStore.setState({ settings: prevState.settings, sessions: prevState.sessions });
    }
  });

  it('supports protocol v1/v2 source-context gating, edit sheet sourceOutline, draft row source scope, empty dispatch guard, and clean return card', async () => {
    const prevState = useRemoteStore.getState();
    const toastSpy = vi.fn();

    try {
      // 1) Protocol version gating: v1 keeps hostSupported=true and sourceContextSupported=false
      useMobileSessionLinkStore.getState().syncHostCapabilities(1, DEFAULT_SESSION_LINK_SETTINGS);
      expect(useMobileSessionLinkStore.getState().hostSupported).toBe(true);
      expect(useMobileSessionLinkStore.getState().sourceContextSupported).toBe(false);
      useMobileSessionLinkStore.getState().syncHostCapabilities(SESSION_LINK_PROTOCOL_VERSION, DEFAULT_SESSION_LINK_SETTINGS);
      expect(useMobileSessionLinkStore.getState().sourceContextSupported).toBe(true);

      // 2) Empty bare dispatch in mobile hook shows warning toast without RPC
      const bareItem: SessionLinkDraftItem = {
        id: 'sl_mob_bare',
        targetSessionId: 's2',
        targetTitle: 'Worker B',
        mode: 'dispatch',
        readScope: 'last_turn',
        includeSourceContext: false,
      };
      useMobileSessionLinkStore.getState().setDraftLinks('s1', [bareItem]);
      useI18nStore.getState().setLocale('zh');
      useRemoteStore.setState({
        connState: 'ready',
        settings: { sessionLinkProtocolVersion: SESSION_LINK_PROTOCOL_VERSION, sessionLink: DEFAULT_SESSION_LINK_SETTINGS } as never,
        sessions: [{ id: 's1', title: 'Host', engine: 'claude' } as never, { id: 's2', title: 'Worker B', engine: 'codex' } as never],
        showToast: toastSpy,
      });
      const callSpy = vi.spyOn(client, 'call').mockResolvedValue({ ok: true, mode: 'dispatch', linkId: 'm_ok' } as never);
      let hookRef!: ReturnType<typeof useSessionSendAndQueue>;
      function GuardHarness(): JSX.Element | null {
        hookRef = useSessionSendAndQueue({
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
          cancelSkipRef: { current: new Set<string>() },
          input: '',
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
          completeVoiceFinish: (v: string) => v ?? '',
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
        } as never);
        return null;
      }
      mountNode(<GuardHarness />);
      await act(async () => {
        await hookRef.send();
      });
      expect(callSpy).not.toHaveBeenCalled();
      expect(toastSpy).toHaveBeenCalledWith('请输入任务内容，或点开胶囊开启「附带当前对话上下文」');

      // 3) Draft row renders scope badge for includeSourceContext dispatch
      const draftRow = mountNode(
        <SessionLinkDraftRow
          items={[{ ...bareItem, includeSourceContext: true, readScope: 'last_turn' }]}
          onEdit={() => {}}
          onRemove={() => {}}
        />,
      );
      expect(draftRow.textContent).toContain('含末轮');

      // 4) Edit sheet shows source-context toggle + calls sessionLink.sourceOutline on turns mode
      callSpy.mockResolvedValueOnce({
        sessionId: 's1',
        title: 'Host',
        engine: 'claude',
        kind: 'project',
        workspaceKey: 'dir:/ws',
        totalTurns: 1,
        offset: 0,
        turns: [{ id: 'u_mob_src_1', turnIndex: 0, question: 'Mobile host question' }],
        changedFiles: [],
        hasCompactionSummary: false,
      } as never);
      mountNode(
        <SessionLinkEditSheet
          hostSessionId="s1"
          item={{ ...bareItem, includeSourceContext: true, readScope: 'turns' }}
          onClose={() => {}}
          onUpdate={() => {}}
          onRemove={() => {}}
        />,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(callSpy).toHaveBeenCalledWith('sessionLink.sourceOutline', { hostSessionId: 's1' }, 15_000);
      expect(document.body.textContent).toContain('Mobile host question');

      // 5) AuditBubble & MessageBubble & UserMessageFlagBadge
      const auditMob = mountNode(
        <SessionLinkAuditBubble
          notice={{
            type: 'sessionLink',
            linkId: 'lnk_mob_r',
            action: 'returned',
            targetSessionId: 's2',
            targetTitle: 'Worker B',
            summary: '第一行摘要\n\n' + '明细内容 '.repeat(25),
          }}
        />,
      );
      expect(auditMob.textContent).toContain('查看回传');
      const expandBtn = Array.from(auditMob.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('查看回传'),
      )!;
      act(() => {
        expandBtn.click();
      });
      expect(auditMob.textContent).toContain('收起');

      const orphanBubble = mountNode(
        <MessageBubble
          msg={{
            id: 'm_orp_1',
            kind: 'user',
            text: '<session_link_return link_id="sl_m1" from_session="s2" from_title="Worker B">\nResult text.\n</session_link_return>',
            turnId: 2,
            createdAt: 100,
          }}
        />,
      );
      expect(orphanBubble.textContent).not.toContain('<session_link_return');
      expect(orphanBubble.textContent).toContain('Worker B 已回传执行结果');

      const badgeMob = mountNode(
        <UserMessageFlagBadge
          sessionLink={{
            version: 1,
            linkId: 'lnk_m_flag',
            source: { sessionId: 's1', title: 'Host' },
            awaitReturn: true,
          }}
        />,
      );
      const badgeMobBtn = badgeMob.querySelector<HTMLButtonElement>('button');
      expect(badgeMobBtn?.textContent).toContain('由 Host 派发');
      act(() => {
        badgeMobBtn?.click();
      });
      expect(window.location.hash).toBe('#session/s1');
      callSpy.mockRestore();
    } finally {
      useRemoteStore.setState(prevState);
    }
  });

  it('jumps archived origins with ?archive=1, shows truncation note, recovers truncated return XML, and unlocks Dispatch when live session unarchived', () => {
    const prevState = useRemoteStore.getState();
    try {
      useRemoteStore.setState({
        sessions: [{ id: 's1', title: 'Host', engine: 'claude', status: 'idle' } as never],
        archivedSessions: [{ id: 's_arch', title: 'Archived Target', engine: 'codex', status: 'idle', archivedAt: 99 } as never],
      } as never);
      const archBadge = mountNode(
        <UserMessageFlagBadge
          sessionLink={{ version: 1, linkId: 'lnk_m_arch', source: { sessionId: 's_arch', title: 'Archived Target' } }}
        />,
      );
      act(() => {
        archBadge.querySelector('button')?.click();
      });
      expect(window.location.hash).toBe('#session/s_arch?archive=1');

      const truncBubble = mountNode(
        <MessageBubble
          msg={{
            id: 'm_trunc_1',
            kind: 'user',
            text: '<session_link_return link_id="sl_mt1" from_session="s1" from_title="Host">\nTruncated mobile body cut short',
            turnId: 3,
            createdAt: 120,
          }}
        />,
      );
      expect(truncBubble.textContent).not.toContain('<session_link_return');
      expect(truncBubble.textContent).toContain('Host 已回传执行结果');

      const condAudit = mountNode(
        <SessionLinkAuditBubble
          notice={{
            type: 'sessionLink',
            linkId: 'lnk_m_cond',
            action: 'returned',
            targetSessionId: 's1',
            targetTitle: 'Host',
            summaryTruncated: true,
            summary: '第一行摘要\n\n' + '明细 '.repeat(40),
          }}
        />,
      );
      const condExpand = Array.from(condAudit.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('查看回传'),
      )!;
      act(() => {
        condExpand.click();
      });
      expect(condAudit.textContent).toContain('中间部分已折叠');

      const editUpdateSpy = vi.fn();
      mountNode(
        <SessionLinkEditSheet
          hostSessionId="s2"
          item={{
            id: 'sl_m_stale',
            targetSessionId: 's1', // Live s.sessions has s1 (unarchived!)
            targetTitle: 'Host',
            mode: 'read',
            readScope: 'recent_3',
            archived: true,
          }}
          onClose={() => {}}
          onUpdate={editUpdateSpy}
          onRemove={() => {}}
        />,
      );
      const mobDispBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('直接派给目标执行'),
      );
      expect(mobDispBtn).toBeTruthy();
      act(() => {
        mobDispBtn?.click();
      });
      expect(editUpdateSpy).toHaveBeenCalledWith('sl_m_stale', { mode: 'dispatch', archived: false });

      window.location.hash = '#session/s1';
      const inlineBubble = mountNode(
        <MessageBubble
          msg={{
            id: 'm_inline_jump',
            kind: 'user',
            text: `Read ${makeSessionLinkMarker('sl_mj_1')} details`,
            turnId: 4,
            createdAt: 130,
            sessionLinks: [
              { id: 'sl_mj_1', targetSessionId: 's_arch', targetTitle: 'Archived Target', mode: 'read', readScope: 'recent_3' },
            ],
          }}
        />,
      );
      act(() => {
        inlineBubble.querySelector<HTMLButtonElement>('button')?.click();
      });
      expect(window.location.hash).toBe('#session/s_arch?archive=1');

      window.location.hash = '#session/s1';
      const standaloneBubble = mountNode(
        <MessageBubble
          msg={{
            id: 'm_stand_jump',
            kind: 'user',
            text: 'Standalone no marker',
            turnId: 5,
            createdAt: 131,
            sessionLinks: [
              { id: 'sl_mj_2', targetSessionId: 's_arch', targetTitle: 'Archived Standalone', mode: 'read', readScope: 'recent_3' },
            ],
          }}
        />,
      );
      act(() => {
        standaloneBubble.querySelector<HTMLButtonElement>('button')?.click();
      });
      expect(window.location.hash).toBe('#session/s_arch?archive=1');

      window.location.hash = '#session/s1';
      const sysAuditBubble = mountNode(
        <MessageBubble
          msg={{
            id: 'm_sys_jump',
            kind: 'system',
            turnId: 6,
            text: 'dispatched',
            notice: {
              type: 'sessionLink',
              linkId: 'lnk_sys_arch',
              action: 'dispatched',
              targetSessionId: 's_arch',
              targetTitle: 'Archived Target',
            },
            createdAt: 132,
          }}
        />,
      );
      const viewTargetBtn = Array.from(sysAuditBubble.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('查看目标对话'),
      );
      act(() => {
        viewTargetBtn?.click();
      });
      expect(window.location.hash).toBe('#session/s_arch?archive=1');

      window.location.hash = '#session/s1';
      const deletedChipBubble = mountNode(
        <MessageBubble
          msg={{
            id: 'm_del_chips',
            kind: 'user',
            text: `See ${makeSessionLinkMarker('sl_del_in')} now`,
            turnId: 7,
            createdAt: 133,
            sessionLinks: [
              { id: 'sl_del_in', targetSessionId: 's_nonexistent', targetTitle: 'Gone Inline', mode: 'read', readScope: 'recent_3' },
              { id: 'sl_del_st', targetSessionId: 's_nonexistent', targetTitle: 'Gone Standalone', mode: 'read', readScope: 'recent_3' },
            ],
          }}
        />,
      );
      expect(deletedChipBubble.querySelectorAll('button')).toHaveLength(0);
      expect(deletedChipBubble.querySelector('[aria-label="Gone Inline · 目标对话已删除"]')).toBeTruthy();
      expect(deletedChipBubble.querySelector('[aria-label="Gone Standalone · 目标对话已删除"]')).toBeTruthy();
      expect(window.location.hash).toBe('#session/s1');
    } finally {
      window.location.hash = '';
      useRemoteStore.setState(prevState);
    }
  });

  it('AtSessionSheet pins same-family group at top including cross-workspace fork and backend sameFamily flag', async () => {
    const prevState = useRemoteStore.getState();
    useRemoteStore.setState({
      settings: {
        ...(prevState.settings ?? {}),
        workspaces: [
          { id: 'ws-curr', name: 'Mobile Current WS', folders: ['/repo/curr'] },
          { id: 'ws-other', name: 'Mobile Other WS', folders: ['/repo/other'] },
        ],
      } as never,
      sessions: [
        { id: 'm-root', engine: 'claude', title: 'Main Edit', cwd: '/repo/curr', chatMode: 'work', workspaceId: 'ws-curr', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 100 },
        { id: 'm-host', parentId: 'm-root', engine: 'claude', title: 'Test Fork Host', cwd: '/repo/curr', chatMode: 'work', workspaceId: 'ws-curr', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 400 },
        { id: 'm-sib', parentId: 'm-root', engine: 'codex', title: 'Test Fork Cross', cwd: '/repo/other', chatMode: 'work', workspaceId: 'ws-other', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 200 },
        { id: 'm-hot', engine: 'kimi', title: 'Hot Unrelated', cwd: '/repo/curr', chatMode: 'work', workspaceId: 'ws-curr', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 9999 },
      ],
      archivedSessions: [],
    });

    vi.useFakeTimers();
    const candidates: SessionLinkCandidate[] = [
      { sessionId: 'm-hot', title: 'Hot Unrelated', engine: 'kimi', kind: 'workspace', cwd: '/repo/curr', workspaceKey: 'ws:ws-curr', turnCount: 6, updatedAt: 9999, sameWorkspace: true },
      { sessionId: 'm-sib', title: 'Test Fork Cross', engine: 'codex', kind: 'workspace', cwd: '/repo/other', workspaceKey: 'ws:ws-other', turnCount: 2, updatedAt: 200, sameWorkspace: false, sameFamily: true },
      { sessionId: 'm-root', title: 'Main Edit', engine: 'claude', kind: 'workspace', cwd: '/repo/curr', workspaceKey: 'ws:ws-curr', turnCount: 5, updatedAt: 100, sameWorkspace: true },
    ];
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue({ items: candidates } as never);
    try {
      const el = mountNode(
        <AtSessionSheet sessionId="m-host" query="" onPick={vi.fn()} onDismiss={vi.fn()} />,
      );
      await act(async () => {
        vi.runAllTimers();
        await Promise.resolve();
        await Promise.resolve();
      });
      vi.useRealTimers();

      const groupEls = Array.from(el.querySelectorAll<HTMLElement>('[data-sl-group-kind]'));
      expect(groupEls.map((g) => g.getAttribute('data-sl-group-kind'))).toEqual(['family', 'workspace']);
      expect(groupEls[0]?.textContent).toContain('同族对话');
      expect(groupEls[0]?.textContent).not.toContain('当前工作区');
      expect(groupEls[0]?.textContent).toContain('Main Edit');
      expect(groupEls[0]?.textContent).toContain('Test Fork Cross');
      expect(groupEls[1]?.textContent).toContain('Mobile Current WS');
      expect(groupEls[1]?.textContent).toContain('Hot Unrelated');

      const sibRow = el.querySelector<HTMLElement>('[data-session-id="m-sib"]')!;
      expect(sibRow.style.paddingLeft).toBe('28px');
      expect(sibRow.textContent).toContain('⇄');
      // 回归 P2-2：移动端跨工作区 fork 归入同族组后仍显式标识「跨工作区」
      expect(sibRow.textContent).toContain('跨工作区');

      // 折叠同族组后隐藏组内行
      act(() => {
        groupEls[0]!.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
      });
      expect(el.querySelector('[data-session-id="m-root"]')).toBeNull();
      expect(el.querySelector('[data-session-id="m-hot"]')).not.toBeNull();

      // SessionLinkPickerSheet（+ -> 关联对话）同样置顶同族组且穿透 archivedSessions 中间层
      useRemoteStore.setState({
        sessions: [
          { id: 'ma-root', engine: 'claude', title: 'Archived Mid Root', cwd: '/repo/curr', chatMode: 'work', workspaceId: 'ws-curr', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 100 },
          { id: 'ma-host', parentId: 'ma-mid', engine: 'claude', title: 'Host After Arch', cwd: '/repo/curr', chatMode: 'work', workspaceId: 'ws-curr', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 400 },
          { id: 'ma-sib', parentId: 'ma-mid', engine: 'codex', title: 'Sib After Arch', cwd: '/repo/curr', chatMode: 'work', workspaceId: 'ws-curr', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 200 },
          { id: 'ma-hot', engine: 'kimi', title: 'Hot Other', cwd: '/repo/curr', chatMode: 'work', workspaceId: 'ws-curr', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 9999 },
        ],
        archivedSessions: [
          { id: 'ma-mid', parentId: 'ma-root', engine: 'claude', title: 'Mid Archived', cwd: '/repo/curr', chatMode: 'work', workspaceId: 'ws-curr', modelId: 'm', permissionMode: 'default', planMode: false, status: 'idle', pinned: false, updatedAt: 150, archivedAt: 160 },
        ],
      });
      callSpy.mockResolvedValue({
        items: [
          { sessionId: 'ma-hot', title: 'Hot Other', engine: 'kimi', kind: 'workspace', cwd: '/repo/curr', workspaceKey: 'ws:ws-curr', turnCount: 5, updatedAt: 9999, sameWorkspace: true },
          { sessionId: 'ma-sib', title: 'Sib After Arch', engine: 'codex', kind: 'workspace', cwd: '/repo/curr', workspaceKey: 'ws:ws-curr', turnCount: 2, updatedAt: 200, sameWorkspace: true },
          { sessionId: 'ma-root', title: 'Archived Mid Root', engine: 'claude', kind: 'workspace', cwd: '/repo/curr', workspaceKey: 'ws:ws-curr', turnCount: 4, updatedAt: 100, sameWorkspace: true },
        ],
      } as never);
      vi.useFakeTimers();
      mountNode(
        <SessionLinkPickerSheet
          sessionId="ma-host"
          open
          onClose={vi.fn()}
          draftLinks={[]}
          onPick={vi.fn()}
          onRemoveLink={vi.fn()}
          onClearLinks={vi.fn()}
        />,
      );
      await act(async () => {
        vi.runAllTimers();
        await Promise.resolve();
        await Promise.resolve();
      });
      vi.useRealTimers();
      const pickerGroups = Array.from(document.body.querySelectorAll<HTMLElement>('[data-session-link-picker-sheet] [data-sl-group-kind]'));
      expect(pickerGroups.map((g) => g.getAttribute('data-sl-group-kind'))).toEqual(['family', 'workspace']);
      expect(pickerGroups[0]?.textContent).toContain('Archived Mid Root');
      expect(pickerGroups[0]?.textContent).toContain('Sib After Arch');
    } finally {
      vi.useRealTimers();
      callSpy.mockRestore();
      useRemoteStore.setState(prevState);
    }
  });
});
