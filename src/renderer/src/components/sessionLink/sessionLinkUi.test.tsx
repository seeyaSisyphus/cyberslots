// @vitest-environment jsdom
/**
 * sessionLinkUi — 桌面端 SessionLink UI 组件与交互行为单元测试：
 * - `splitChipMarkers` 独立拆段 `⟦SL:id⟧` 且不混淆普通文件胶囊；
 * - `ChipInput` `@@` 与 `@` 互斥解析、插入 `[data-slid][data-link-id]` 胶囊、零原生 `title` 与点击回调；
 * - `ComposerDropZones` 双落区显示、读/派分流及已归档禁用派发；
 * - `SessionLinkPopover` 基于 `[data-link-id]` 动态锚定、范围切换与按回合加载/勾选；
 * - `SessionLinkAuditCard` / `SessionLinkCardBar` / `SessionLinkLoopRail` / `SettingsSessionLink` 关键渲染与交互。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createRef, useState, type DragEvent as ReactDragEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_SESSION_LINK_SETTINGS,
  MAX_SESSION_LINK_READ_TARGETS,
  SESSION_LINK_PROTOCOL_VERSION,
  computeWorkspaceScopeKey,
  sanitizeSessionLinkDraftItem,
  type SessionLinkCandidate,
  type SessionLinkDraftItem,
  type SessionLinkOutlineResponse,
} from '@shared/sessionLink';
import { expandSessionLinkDisplayText, makeSessionLinkMarker, SESSION_LINK_MODE_SVG_ELEMENTS } from '@shared/sessionLinkChips';
import { buildSessionLinkSlice } from '@shared/sessionLinkSlice';
import { ENGINE_LABELS, type SessionMeta } from '@shared/types';
import { OutboxIpcTestDouble } from '../../../../../test/helpers/outboxIpcTestDouble';
import { splitChipMarkers } from '../../chipMarkers';
import { setI18nLang } from '../../i18nLang';
import { rlog } from '../../log/logger';
import { useChatStore } from '../../store/chatStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { useToastStore } from '../../store/toastStore';
import ChipInput, { type ChipInputHandle } from '../ChipInput';
import { SessionLinkSection } from '../SettingsSessionLink';
import { UserMessageFlagBadge } from '../UserMessageFlagBadge';
import MessageItem from '../MessageItem';
import { composerPlaceholderText } from '../composer/composerHelpers';
import { AtSessionMenu } from './AtSessionMenu';
import { SessionLinkPickerPopover } from './SessionLinkPickerPopover';
import { ComposerDropZones, resolveComposerDropZone } from './ComposerDropZones';
import { SessionDragHandle } from './SessionDragHandle';
import { SessionLinkAuditCard } from './SessionLinkAuditCard';
import { SessionLinkCardBar } from './SessionLinkCardBar';
import { SessionLinkLoopRail } from './SessionLinkLoopRail';
import { SessionLinkPopover } from './SessionLinkPopover';
import { openLinkedSessionTarget } from './sessionLinkJump';
import { UserSessionLinkRow } from './UserSessionLinkRow';
import {
  applySessionLinkZoomHandover,
  buildSessionDragPayload,
  resolveDroppedSessionLinkDraft,
  type ZoomHandoverDraftStore,
} from '../../utils/sessionDrag';
import { useMissionCardSessionLink } from './useMissionCardSessionLink';
import { buildQuestionCopyHtml, buildQuestionCopyPlainText, UserBubble } from '../stream/leaves/UserBubble';
import { executeComposerSend, registerActiveComposerReconcile } from '../composer/composerSendAction';

if (typeof globalThis.ResizeObserver === 'undefined') {
  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
}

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

function baseSession(id: string, title: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'claude',
    title,
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    ...extra,
  };
}

let dbl: OutboxIpcTestDouble | undefined;

beforeEach(() => {
  setI18nLang('zh');
  useToastStore.getState().dismiss();
  dbl = new OutboxIpcTestDouble();
  dbl.installOnWindow();
  Object.assign(window.cyberslots, {
    sessionLinkState: vi.fn(async () => ({
      protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
      settings: DEFAULT_SESSION_LINK_SETTINGS,
      records: [],
      alerts: [],
    })),
    sessionLinkCancel: vi.fn(async () => true),
    sessionLinkDismissAlerts: vi.fn(async () => undefined),
    sessionLinkOutline: vi.fn(async () => ({
      sessionId: 's2',
      title: 'Target Chat',
      engine: 'claude',
      kind: 'project',
      workspaceKey: 'dir:/repo',
      totalTurns: 2,
      offset: 0,
      turns: [
        { id: 'u1', turnIndex: 0, question: 'First question' },
        { id: 'u2', turnIndex: 1, question: 'Second question' },
      ],
      changedFiles: [],
      hasCompactionSummary: false,
    })),
    sessionLinkSubmit: vi.fn(async () => ({ ok: true, mode: 'dispatch', linkId: 'lnk_1', targetSessionId: 's2' })),
  });
  useSessionLinkStore.setState({
    protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
    settings: DEFAULT_SESSION_LINK_SETTINGS,
    records: [],
    alerts: [],
    drafts: {},
    linkNonces: {},
    hydrated: true,
  });
  useChatStore.setState({
    sessions: [baseSession('s1', 'Host Session'), baseSession('s2', 'Target Chat')],
    selections: {},
    activeSessionId: 's1',
  } as never);
});

afterEach(() => {
  for (const { root, el } of mounted.splice(0)) {
    act(() => root.unmount());
    el.remove();
  }
  document.body.innerHTML = '';
  dbl?.dispose();
  dbl = undefined;
  vi.restoreAllMocks();
});

describe('sessionLink desktop UI & chip primitives', () => {
  it('splitChipMarkers isolates sessionLink markers from plain text', () => {
    const link: SessionLinkDraftItem = {
      id: 'sl_1',
      targetSessionId: 's2',
      targetTitle: 'Target Chat',
      targetEngine: 'claude',
      mode: 'read',
      readScope: 'recent_3',
    };
    const segs = splitChipMarkers(`请看 ${makeSessionLinkMarker('sl_1')} 的结论`, undefined, undefined, (k) => String(k), [link]);
    expect(segs).toEqual([
      { type: 'text', text: '请看 ' },
      { type: 'sessionLink', id: 'sl_1', targetSessionId: 's2', title: 'Target Chat', mode: 'read' },
      { type: 'text', text: ' 的结论' },
    ]);
  });

  it('ChipInput separates @@ session trigger from @ file trigger and emits clickable [data-link-id] chips without title=', () => {
    const ref = createRef<ChipInputHandle>();
    const onLinksChange = vi.fn();
    const onLinkClick = vi.fn();
    const el = mountNode(
      <ChipInput
        ref={ref}
        value=""
        onChange={() => {}}
        onSessionLinksChange={onLinksChange}
        onSessionLinkClick={onLinkClick}
      />,
    );
    const editor = el.querySelector<HTMLElement>('[contenteditable]')!;
    editor.textContent = '对比 @@tar';
    const textNode = editor.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, textNode.textContent!.length);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    expect(ref.current!.atMentionQuery()).toBeNull();
    expect(ref.current!.atSessionQuery()).toEqual({ query: 'tar' });

    const draft: SessionLinkDraftItem = {
      id: 'sl_chip_1',
      targetSessionId: 's2',
      targetTitle: 'Target Chat',
      targetEngine: 'claude',
      mode: 'dispatch',
      readScope: 'recent_3',
      awaitReturn: true,
    };
    act(() => {
      ref.current!.completeAtMentionSession(draft);
    });

    const chip = editor.querySelector<HTMLElement>('[data-slid="sl_chip_1"]');
    expect(chip).not.toBeNull();
    expect(chip!.getAttribute('data-link-id')).toBe('sl_chip_1');
    expect(chip!.hasAttribute('title')).toBe(false);
    expect(onLinksChange).toHaveBeenLastCalledWith(['sl_chip_1']);

    act(() => {
      chip!.click();
    });
    expect(onLinkClick).toHaveBeenCalledWith('sl_chip_1');
  });

  it('ComposerDropZones routes left=read, right=dispatch, and disables dispatch for archived sources', () => {
    const onDropZone = vi.fn();
    const el = mountNode(
      <ComposerDropZones
        visible
        activeZone="dispatch"
        dispatchDisabled
        onDropZone={onDropZone}
      />,
    );
    const readZone = el.querySelector<HTMLElement>('[data-drop-zone="read"]')!;
    const dispatchZone = el.querySelector<HTMLElement>('[data-drop-zone="dispatch"]')!;
    expect(dispatchZone.getAttribute('aria-disabled')).toBe('true');

    const fakeDrop = new Event('drop', { bubbles: true, cancelable: true });
    act(() => {
      dispatchZone.dispatchEvent(fakeDrop);
    });
    expect(onDropZone).not.toHaveBeenCalled();

    act(() => {
      readZone.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    });
    expect(onDropZone).toHaveBeenCalledWith('read', expect.anything());

    const fakeContainer = { getBoundingClientRect: () => ({ left: 0, width: 200 }) } as HTMLElement;
    expect(resolveComposerDropZone({ clientX: 50 }, fakeContainer)).toBe('read');
    expect(resolveComposerDropZone({ clientX: 160 }, fakeContainer)).toBe('dispatch');
  });

  it('AtSessionMenu separates workspace groups and disables dispatch for archived candidates', () => {
    const onPick = vi.fn();
    const items: SessionLinkCandidate[] = [
      {
        sessionId: 's2',
        title: 'Same WS Chat',
        engine: 'claude',
        kind: 'project',
        workspaceKey: 'dir:/repo',
        turnCount: 3,
        updatedAt: 2000,
        sameWorkspace: true,
      },
      {
        sessionId: 's3',
        title: 'Archived Cross Chat',
        engine: 'codex',
        kind: 'project',
        workspaceKey: 'dir:/other',
        turnCount: 5,
        updatedAt: 1000,
        sameWorkspace: false,
        archived: true,
      },
    ];
    const el = mountNode(
      <AtSessionMenu query="" items={items} active={0} loading={false} onActiveChange={() => {}} onPick={onPick} />,
    );
    expect(el.textContent).toContain('Same WS Chat');
    expect(el.textContent).toContain('Archived Cross Chat');
    const dispatchBtns = Array.from(el.querySelectorAll('button[aria-label="直接派给目标执行"]'));
    expect(dispatchBtns).toHaveLength(2);
    expect((dispatchBtns[0] as HTMLButtonElement).disabled).toBe(false);
    expect((dispatchBtns[1] as HTMLButtonElement).disabled).toBe(true);

    act(() => {
      (dispatchBtns[0] as HTMLButtonElement).click();
    });
    expect(onPick).toHaveBeenCalledWith(items[0], 'dispatch');
  });

  it('SessionLinkPopover anchors via [data-link-id], toggles scopes, loads turn outline, and removes chip', async () => {
    const anchor = document.createElement('span');
    anchor.setAttribute('data-link-id', 'sl_pop_1');
    document.body.appendChild(anchor);
    const loadOutline = vi.fn<() => Promise<SessionLinkOutlineResponse>>(async () => ({
      sessionId: 's2',
      title: 'Target Chat',
      engine: 'claude',
      kind: 'project',
      workspaceKey: 'dir:/repo',
      totalTurns: 1,
      offset: 0,
      turns: [{ id: 'turn_u1', turnIndex: 0, question: 'Explain bug root cause' }],
      changedFiles: [],
      hasCompactionSummary: false,
    }));
    const onUpdate = vi.fn();
    const onRemove = vi.fn();
    const item: SessionLinkDraftItem = {
      id: 'sl_pop_1',
      targetSessionId: 's2',
      targetTitle: 'Target Chat',
      targetEngine: 'claude',
      mode: 'read',
      readScope: 'turns',
    };
    mountNode(
      <SessionLinkPopover
        hostSessionId="s1"
        item={item}
        open
        onOpenChange={() => {}}
        onUpdate={onUpdate}
        onRemove={onRemove}
        loadOutline={loadOutline}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadOutline).toHaveBeenCalledWith('s2', 's1');
    expect(document.body.textContent).toContain('Explain bug root cause');
    const turnCheckbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => {
      turnCheckbox.click();
    });
    expect(onUpdate).toHaveBeenCalledWith(
      'sl_pop_1',
      expect.objectContaining({ readScope: 'turns', turnIds: ['turn_u1'], turnIndices: [0] }),
    );
    const removeBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="移除引用"]')!;
    act(() => {
      removeBtn.click();
    });
    expect(onRemove).toHaveBeenCalledWith('sl_pop_1');
  });

  it('SessionLinkAuditCard, SessionLinkCardBar, SessionDragHandle, SessionLinkLoopRail, and SettingsSessionLink render and wire correctly', () => {
    const onOpenSession = vi.fn();
    const auditEl = mountNode(
      <SessionLinkAuditCard
        notice={{
          type: 'sessionLink',
          linkId: 'lnk_1',
          action: 'loopBlocked',
          targetSessionId: 's2',
          targetTitle: 'Target Chat',
          reason: '检测到互调环路',
        }}
        onOpenSession={onOpenSession}
      />,
    );
    expect(auditEl.textContent).toContain('检测到互调环路');
    act(() => {
      auditEl.querySelector<HTMLButtonElement>('button')?.click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('s2');

    const onExpandZoom = vi.fn();
    const barEl = mountNode(
      <SessionLinkCardBar
        sessionId="s1"
        draftLinks={[
          {
            id: 'sl_bar_1',
            targetSessionId: 's2',
            targetTitle: 'Target Chat',
            targetEngine: 'claude',
            mode: 'read',
            readScope: 'recent_3',
          },
        ]}
        onInspectLink={() => {}}
        onExpandZoom={onExpandZoom}
        onDismiss={() => {}}
      />,
    );
    const input = barEl.querySelector<HTMLInputElement>('input')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'keep my draft text');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      barEl.querySelector<HTMLButtonElement>('[data-sessionlink-expand-zoom]')!.click();
    });
    expect(onExpandZoom).toHaveBeenCalledWith('keep my draft text');

    const handleEl = mountNode(<SessionDragHandle meta={baseSession('s1', 'Host Session')} displayTitle="Host Session" />);
    const dragBtn = handleEl.querySelector<HTMLButtonElement>('[data-session-drag-handle]')!;
    expect(dragBtn.hasAttribute('title')).toBe(false);
    act(() => {
      dragBtn.click();
    });
    expect(useToastStore.getState().active?.message).toBeTruthy();

    act(() => {
      useSessionLinkStore.setState({
        alerts: [
          {
            id: 'al_1',
            sessionId: 's1',
            reason: 'cycle',
            message: '检测到互调环路',
            createdAt: 1000,
          },
        ],
      });
    });
    const railEl = mountNode(<SessionLinkLoopRail sessionId="s1" />);
    expect(railEl.textContent).toContain('1');
    act(() => {
      railEl.querySelector<HTMLButtonElement>('button[aria-label="清除提示"]')?.click();
    });
    expect(window.cyberslots.sessionLinkDismissAlerts).toHaveBeenCalledWith('s1');

    const commit = vi.fn();
    const settingsEl = mountNode(
      <SessionLinkSection settings={{ sessionLink: DEFAULT_SESSION_LINK_SETTINGS } as never} commit={commit} />,
    );
    expect(settingsEl.querySelector('select')).toBeNull();
    expect(settingsEl.textContent).toContain(ENGINE_LABELS.claude);
    expect(settingsEl.textContent).toContain(ENGINE_LABELS.kimi);
  });

  it('preserves newlines/code indent, turns scope, workspace key hash, Zoom handover, and standalone UserSessionLinkRow', () => {
    const raw = `Line 1 ${makeSessionLinkMarker('l1')}\n    indented code()\n  next`;
    const expanded = expandSessionLinkDisplayText(raw, [
      { id: 'l1', targetSessionId: 's2', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
    ]);
    expect(expanded).toBe('Line 1 [📖 Auth]\n    indented code()\n  next');

    const turnsDraft = sanitizeSessionLinkDraftItem(
      { id: 'l2', targetSessionId: 's2', mode: 'read', readScope: 'turns' },
      'recent_3',
    );
    expect(turnsDraft?.readScope).toBe('turns');

    const key = computeWorkspaceScopeKey({ chatMode: 'work', cwd: '/Users/dev/secret-repo' });
    expect(key).toMatch(/^dir:[0-9a-f]{16}$/);
    expect(key).not.toContain('secret-repo');

    const prevSessions = useChatStore.getState().sessions;
    const prevSelectSession = useChatStore.getState().selectSession;
    try {
      useChatStore.setState({
        sessions: [baseSession('s2', 'Target 2')],
        drafts: {},
        draftSegments: { s1: { text: 'stale', segments: [] } },
        selectSession: vi.fn(),
      } as never);
      applySessionLinkZoomHandover(
        's1',
        'from card bar',
        useChatStore as unknown as ZoomHandoverDraftStore,
      );
      expect(useChatStore.getState().drafts.s1).toBe('from card bar');
      expect(useChatStore.getState().draftSegments.s1).toBeUndefined();

      const rowEl = mountNode(
        <UserSessionLinkRow
          sessionLinks={[
            { id: 'sl_1', targetSessionId: 's2', targetTitle: 'Target 2', mode: 'read', readScope: 'recent_3' },
          ]}
          text="no inline markers"
        />,
      );
      expect(rowEl.textContent).toContain('Target 2');
      act(() => {
        rowEl.querySelector<HTMLButtonElement>('button')?.click();
      });
      expect(useChatStore.getState().selectSession).toHaveBeenCalledWith('s2', { restoreRace: false });
    } finally {
      useChatStore.setState({ sessions: prevSessions, selectSession: prevSelectSession } as never);
    }
  });

  it('keeps replaced dispatch chip in store+DOM, enforces read cap, skips swarm prefix, preserves nonce, blocks goal+links, and enforces strict slice budget', async () => {
    // 1) Replace flow (OMP P1-1): ChipInput + real store prune must keep newly replaced chip
    const ref = createRef<ChipInputHandle>();
    const el = mountNode(
      <ChipInput
        ref={ref}
        value=""
        onChange={() => {}}
        onSessionLinksChange={(ids) => {
          const st = useSessionLinkStore.getState();
          const cur = st.getDraftLinks('s1');
          const keep = cur.filter((x) => ids.includes(x.id));
          if (keep.length !== cur.length) st.setDraftLinks('s1', keep);
        }}
      />,
    );
    const store = useSessionLinkStore.getState();
    const firstDisp: SessionLinkDraftItem = {
      id: 'sl_d1',
      targetSessionId: 's2',
      targetTitle: 'Worker B',
      mode: 'dispatch',
      readScope: 'recent_3',
    };
    const secondDisp: SessionLinkDraftItem = {
      id: 'sl_d2',
      targetSessionId: 's3',
      targetTitle: 'Worker C',
      mode: 'dispatch',
      readScope: 'recent_3',
    };
    act(() => {
      expect(store.upsertDraftLink('s1', firstDisp)).toBe(true);
      ref.current!.insertSessionLinkChip(firstDisp);
    });
    act(() => {
      const prevIds = new Set(store.getDraftLinks('s1').map((x) => x.id));
      expect(store.upsertDraftLink('s1', secondDisp)).toBe(true);
      const nextIds = new Set(store.getDraftLinks('s1').map((x) => x.id));
      ref.current!.insertSessionLinkChip(secondDisp);
      for (const oldId of prevIds) {
        if (oldId !== secondDisp.id && !nextIds.has(oldId)) {
          ref.current!.removeSessionLinkChip(oldId, true);
        }
      }
    });
    expect(useSessionLinkStore.getState().getDraftLinks('s1').map((x) => x.id)).toEqual(['sl_d2']);
    expect(el.querySelector('[data-slid="sl_d2"]')).not.toBeNull();
    expect(el.querySelector('[data-slid="sl_d1"]')).toBeNull();

    // 2) Desktop read cap refuses 7th read link without silent eviction
    for (let i = 1; i <= MAX_SESSION_LINK_READ_TARGETS; i++) {
      expect(
        store.upsertDraftLink('s_cap', {
          id: `sl_cap_${i}`,
          targetSessionId: `t_${i}`,
          mode: 'read',
          readScope: 'recent_3',
        }),
      ).toBe(true);
    }
    expect(
      store.upsertDraftLink('s_cap', {
        id: 'sl_cap_7',
        targetSessionId: 't_7',
        mode: 'read',
        readScope: 'recent_3',
      }),
    ).toBe(false);
    expect(store.getDraftLinks('s_cap')).toHaveLength(MAX_SESSION_LINK_READ_TARGETS);

    // 3) executeComposerSend: skips swarm prefix, reuses clientNonce across retry, and blocks Goal + links
    const clearLinks = vi.fn();
    executeComposerSend({
      sessionId: 's_goal',
      archived: false,
      chipRef: { current: null },
      text: 'Goal prompt',
      attachments: [],
      selections: [],
      goalMode: true,
      inFlight: false,
      undoing: false,
      goalLiveEdit: false,
      ctxFull: false,
      injectable: false,
      setText: vi.fn(),
      setAttachments: vi.fn(),
      setGoalMode: vi.fn(),
      setCtxFullOpen: vi.fn(),
      collapseExpanded: vi.fn(),
      sessionLinks: [firstDisp],
      clearSessionLinks: clearLinks,
      t: (k) => String(k),
    });
    expect(clearLinks).not.toHaveBeenCalled();

    const submitMock = vi
      .spyOn(window.cyberslots, 'sessionLinkSubmit')
      .mockResolvedValueOnce({ ok: false, mode: 'dispatch', error: 'temporary fail' })
      .mockResolvedValueOnce({ ok: true, mode: 'dispatch', linkId: 'lnk_ok', targetSessionId: 's2' });

    const sendCtx = {
      sessionId: 's_retry',
      archived: false,
      chipRef: { current: null },
      text: 'Run task B',
      attachments: [],
      selections: [],
      goalMode: false,
      swarmMode: true,
      inFlight: false,
      undoing: false,
      goalLiveEdit: false,
      ctxFull: false,
      injectable: false,
      setText: vi.fn(),
      setAttachments: vi.fn(),
      setGoalMode: vi.fn(),
      setSwarmMode: vi.fn(),
      setCtxFullOpen: vi.fn(),
      collapseExpanded: vi.fn(),
      sessionLinks: [firstDisp],
      clearSessionLinks: vi.fn(),
      t: (k: unknown) => String(k),
    };
    executeComposerSend(sendCtx);
    await act(async () => {
      await Promise.resolve();
    });
    executeComposerSend(sendCtx);
    await act(async () => {
      await Promise.resolve();
    });
    expect(submitMock).toHaveBeenCalledTimes(2);
    expect(submitMock.mock.calls[0]![0].text).toBe('Run task B');
    expect(submitMock.mock.calls[0]![0].clientNonce).toBeTruthy();
    expect(submitMock.mock.calls[0]![0].clientNonce).toBe(submitMock.mock.calls[1]![0].clientNonce);

    // 4) buildSessionLinkSlice strictly respects small budget & bounds '&' attribute expansion while keeping valid XML
    const slice = buildSessionLinkSlice({
      meta: { ...baseSession('very-long-session-id-' + '&'.repeat(90), 'T'.repeat(200)), title: '&'.repeat(90) },
      messages: [
        { kind: 'user', id: 'u1', turnId: 1, text: 'Hello ' + 'Y'.repeat(500), createdAt: 1 },
        { kind: 'text', id: 'a1', turnId: 1, text: 'Reply ' + 'Z'.repeat(500), streaming: false, createdAt: 2 },
      ],
      scope: 'last_turn',
      charBudget: 350,
      hostWorkspaceKey: 'dir:0000000000000001',
      includeMcpReadHint: false,
    });
    expect(slice.text.length).toBeLessThanOrEqual(350);
    expect(slice.text.startsWith('<referenced_session ')).toBe(true);
    expect(slice.text.endsWith('</referenced_session>')).toBe(true);

    // 5) Silent insertSessionLinkChip / removeSessionLinkChip keeps data-empty in sync (placeholder visibility)
    expect(el.querySelector('[data-slid="sl_d2"]')?.closest('[data-empty]')?.getAttribute('data-empty')).toBe('false');
    act(() => {
      ref.current!.removeSessionLinkChip('sl_d2', true);
    });
    expect(el.querySelector('[contenteditable]')?.getAttribute('data-empty')).toBe('true');

    // 6) executeComposerSend strips orphan ⟦SL:id⟧ markers & blocks rejected archived dispatch without falling back to host
    const deliverSpy = vi.fn().mockResolvedValue('sent');
    useChatStore.setState({ deliverOrQueuePrompt: deliverSpy as never });
    const orphanMarker = makeSessionLinkMarker('sl_ghost_missing');
    act(() => {
      ref.current!.setPlainText(`Hello ${orphanMarker}`);
    });
    executeComposerSend({
      ...sendCtx,
      chipRef: ref,
      swarmMode: false,
      sessionLinks: undefined,
      clearSessionLinks: vi.fn(),
    });
    expect(deliverSpy).toHaveBeenCalledTimes(1);
    expect(deliverSpy.mock.calls[0]![1].text).toBe('Hello');

    const prevSubmitCalls = submitMock.mock.calls.length;
    executeComposerSend({
      ...sendCtx,
      sessionLinks: [{ id: 'sl_arch_disp', targetSessionId: 's_arch', targetTitle: 'Arch', mode: 'dispatch', readScope: 'recent_3', archived: true }],
    });
    expect(deliverSpy).toHaveBeenCalledTimes(1);
    expect(submitMock).toHaveBeenCalledTimes(prevSubmitCalls);

    // 7) SessionLinkCardBar disabled prop locks submission under host race lock / archive
    const cardBarDis = mountNode(
      <SessionLinkCardBar
        sessionId="s_host"
        disabled
        draftLinks={[firstDisp]}
        onInspectLink={() => {}}
        onExpandZoom={() => {}}
        onDismiss={() => {}}
      />,
    );
    const barInput = cardBarDis.querySelector('input');
    expect(barInput?.disabled).toBe(true);
    const barBtns = Array.from(cardBarDis.querySelectorAll<HTMLButtonElement>('button'));
    expect(barBtns[barBtns.length - 1]?.disabled).toBe(true);

    // 8) Terminal persisted error (with linkId) rotates clientNonce; in-flight user edits survive ack.ok clear
    let resolveInFlight!: (v: { ok: boolean; mode: 'dispatch'; linkId?: string; error?: string }) => void;
    const submitSpy2 = vi
      .spyOn(window.cyberslots, 'sessionLinkSubmit')
      .mockReset()
      .mockResolvedValueOnce({ ok: false, mode: 'dispatch', linkId: 'lnk_term_1', error: 'aborted' })
      .mockResolvedValueOnce({ ok: true, mode: 'dispatch', linkId: 'lnk_rot_ok' })
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveInFlight = r;
          }),
      );
    const rotateCtx = {
      ...sendCtx,
      sessionId: 's_rot',
      chipRef: { current: null },
      setText: vi.fn(),
      setAttachments: vi.fn(),
      clearSessionLinks: vi.fn(),
    };
    executeComposerSend(rotateCtx);
    await act(async () => {
      await Promise.resolve();
    });
    executeComposerSend(rotateCtx);
    await act(async () => {
      await Promise.resolve();
    });
    expect(submitSpy2).toHaveBeenCalledTimes(2);
    expect(submitSpy2.mock.calls[0]![0].clientNonce).not.toBe(submitSpy2.mock.calls[1]![0].clientNonce);

    // User types new text & inserts a new draft link while second submit is in flight
    const liveChipRef = createRef<ChipInputHandle>();
    const liveEl = mountNode(
      <ChipInput ref={liveChipRef} value="" onChange={() => {}} placeholder="type" />,
    );
    const link1: SessionLinkDraftItem = {
      id: 'sl_inflight_1',
      targetSessionId: 's2',
      targetTitle: 'B',
      mode: 'dispatch',
      readScope: 'recent_3',
      includeSourceContext: true,
    };
    const link2: SessionLinkDraftItem = {
      id: 'sl_inflight_2',
      targetSessionId: 's3',
      targetTitle: 'C',
      mode: 'read',
      readScope: 'recent_3',
    };
    useSessionLinkStore.getState().setDraftLinks('s_edit_race', [link1]);
    act(() => {
      liveChipRef.current!.insertSessionLinkChip(link1);
    });
    const setTextRace = vi.fn();
    const clearRace = vi.fn();
    executeComposerSend({
      ...sendCtx,
      sessionId: 's_edit_race',
      chipRef: liveChipRef,
      text: '',
      setText: setTextRace,
      sessionLinks: [link1],
      clearSessionLinks: clearRace,
    });
    await act(async () => {
      await Promise.resolve();
    });
    // Simulate user editing while in-flight
    useSessionLinkStore.getState().setDraftLinks('s_edit_race', [link1, link2]);
    act(() => {
      liveChipRef.current!.insertSessionLinkChip(link2);
      const editable = liveEl.querySelector('[contenteditable]');
      if (editable) editable.appendChild(document.createTextNode('New draft while waiting'));
    });
    resolveInFlight({ ok: true, mode: 'dispatch', linkId: 'lnk_ok_2' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(setTextRace).not.toHaveBeenCalled();
    expect(clearRace).not.toHaveBeenCalled();
    expect(useSessionLinkStore.getState().getDraftLinks('s_edit_race').map((x) => x.id)).toEqual(['sl_inflight_2']);
    expect(liveChipRef.current!.getSerializedText()).toContain('New draft while waiting');
    expect(liveEl.querySelector('[data-slid="sl_inflight_1"]')).toBeNull();
    expect(liveEl.querySelector('[data-slid="sl_inflight_2"]')).not.toBeNull();

    // 9) In-flight selection/XAgent preservation, plain prefix stripping, full intent fingerprint, and CardBar nonce + drop safety
    let resolveSelFlight!: (v: { ok: boolean; mode: 'dispatch'; linkId?: string }) => void;
    submitSpy2
      .mockReset()
      .mockResolvedValueOnce({ ok: false, mode: 'dispatch', error: 'temporary' })
      .mockResolvedValueOnce({ ok: true, mode: 'dispatch', linkId: 'lnk_fp_2' })
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveSelFlight = r;
          }),
      )
      .mockResolvedValueOnce({ ok: false, mode: 'dispatch', linkId: 'lnk_cb_term', error: 'aborted' })
      .mockResolvedValueOnce({ ok: true, mode: 'dispatch', linkId: 'lnk_cb_ok' });

    // Fingerprint changes when readScope flips (last_turn -> recent_6) even while prior transient nonce is cached
    executeComposerSend({
      ...sendCtx,
      sessionId: 's_fp_scope',
      sessionLinks: [{ ...firstDisp, readScope: 'last_turn' }],
    });
    await act(async () => {
      await Promise.resolve();
    });
    executeComposerSend({
      ...sendCtx,
      sessionId: 's_fp_scope',
      sessionLinks: [{ ...firstDisp, readScope: 'recent_6' }],
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(submitSpy2.mock.calls[0]![0].clientNonce).not.toBe(submitSpy2.mock.calls[1]![0].clientNonce);

    // Surgical selection removal, new XAgent preservation, and leading plain text strip on in-flight edit
    const selChipRef = createRef<ChipInputHandle>();
    mountNode(<ChipInput ref={selChipRef} value="" onChange={() => {}} placeholder="type" />);
    const dispOnly: SessionLinkDraftItem = {
      id: 'sl_sel_1',
      targetSessionId: 's2',
      targetTitle: 'B',
      mode: 'dispatch',
      readScope: 'recent_3',
    };
    const selSub = { id: 'sel_sub', path: '/a.ts', fileName: 'a.ts', ext: 'ts', startLine: 1, endLine: 2, text: 'a' };
    useChatStore.setState({
      selections: {
        s_sel_race: [selSub],
      },
    });
    useSessionLinkStore.getState().setDraftLinks('s_sel_race', [dispOnly]);
    act(() => {
      selChipRef.current!.setPlainText('Run dispatch');
      selChipRef.current!.insertSessionLinkChip(dispOnly);
    });
    const clearXAgentMock = vi.fn();
    executeComposerSend({
      ...sendCtx,
      sessionId: 's_sel_race',
      chipRef: selChipRef,
      selections: [selSub],
      xagentDispatch: undefined,
      clearXAgentDraft: clearXAgentMock,
      sessionLinks: [dispOnly],
    });
    // Add new selection & append follow-up text while in-flight
    useChatStore.setState((st) => ({
      selections: {
        ...st.selections,
        s_sel_race: [
          ...(st.selections.s_sel_race ?? []),
          { id: 'sel_new', path: '/b.ts', fileName: 'b.ts', ext: 'ts', startLine: 3, endLine: 4, text: 'b' },
        ],
      },
    }));
    act(() => {
      const ed = selChipRef.current;
      ed?.setPlainText('Run dispatchFollowup msg');
    });
    resolveSelFlight({ ok: true, mode: 'dispatch', linkId: 'lnk_sel_ok' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(clearXAgentMock).not.toHaveBeenCalled();
    expect(useChatStore.getState().selections.s_sel_race?.map((x) => x.id)).toEqual(['sel_new']);
    expect(selChipRef.current!.getSerializedText()).toBe('Followup msg');

    // SessionLinkCardBar rotates clientNonce on terminal rejection and preserves in-flight newly dropped links
    const cbLink1: SessionLinkDraftItem = {
      id: 'sl_cb_1',
      targetSessionId: 's2',
      targetTitle: 'B',
      mode: 'dispatch',
      readScope: 'recent_3',
      includeSourceContext: true,
    };
    const cbLink2: SessionLinkDraftItem = {
      id: 'sl_cb_2',
      targetSessionId: 's3',
      targetTitle: 'C',
      mode: 'read',
      readScope: 'recent_3',
    };
    let resolveCardBarOk!: (v: { ok: boolean; mode: 'dispatch'; linkId?: string }) => void;
    submitSpy2.mockReset()
      .mockResolvedValueOnce({ ok: false, mode: 'dispatch', linkId: 'lnk_cb_term', error: 'aborted' })
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveCardBarOk = r;
          }),
      );
    useSessionLinkStore.getState().setDraftLinks('s_cb', [cbLink1]);
    const cbEl = mountNode(
      <SessionLinkCardBar
        sessionId="s_cb"
        draftLinks={[cbLink1]}
        onInspectLink={() => {}}
        onExpandZoom={() => {}}
        onDismiss={() => {}}
      />,
    );
    const cbBtns = Array.from(cbEl.querySelectorAll<HTMLButtonElement>('button'));
    const cbSend = cbBtns[cbBtns.length - 1]!;
    await act(async () => {
      cbSend.click();
      await Promise.resolve();
    });
    await act(async () => {
      cbSend.click();
      await Promise.resolve();
    });
    useSessionLinkStore.getState().setDraftLinks('s_cb', [cbLink1, cbLink2]);
    await act(async () => {
      resolveCardBarOk({ ok: true, mode: 'dispatch', linkId: 'lnk_cb_ok' });
      await Promise.resolve();
    });
    expect(submitSpy2.mock.calls[0]![0].clientNonce).toBeTruthy();
    expect(submitSpy2.mock.calls[1]![0].clientNonce).not.toBe(submitSpy2.mock.calls[0]![0].clientNonce);
    expect(useSessionLinkStore.getState().getDraftLinks('s_cb').map((x) => x.id)).toEqual(['sl_cb_2']);

    // Controlled ChipInput preserves concurrent in-flight selection & file chips (with real onSelChipsChange/onFileChipsChange),
    // forwards effort, keeps newly toggled swarmMode untouched across both textUnchanged and !textUnchanged, and CardBar rotates nonce on effort change
    let resolveControlled!: (v: { ok: boolean; mode: 'dispatch'; linkId?: string }) => void;
    submitSpy2.mockReset().mockImplementation(
      () =>
        new Promise((r) => {
          resolveControlled = r;
        }),
    );
    const r8ChipRef = createRef<ChipInputHandle>();
    let liveFiles: string[] = ['/sub.ts'];
    let liveSelCallbacks: string[] = ['sel_sub'];
    let latestControlledText = '';
    const r8SelSub = { id: 'sel_sub', path: '/sub.ts', fileName: 'sub.ts', ext: 'ts', startLine: 1, endLine: 2, text: 'a' };
    const r8SelNew = { id: 'sel_new', path: '/new.ts', fileName: 'new.ts', ext: 'ts', startLine: 5, endLine: 8, text: 'b' };
    useChatStore.setState({
      selections: { s_ctrl: [r8SelSub] },
    });
    const r8Link: SessionLinkDraftItem = {
      id: 'sl_ctrl_1',
      targetSessionId: 's2',
      targetTitle: 'B',
      mode: 'dispatch',
      readScope: 'recent_3',
      includeSourceContext: true,
    };
    useSessionLinkStore.getState().setDraftLinks('s_ctrl', [r8Link]);

    function ControlledEditor(): JSX.Element {
      const [val, setVal] = useState('');
      latestControlledText = val;
      return (
        <ChipInput
          ref={r8ChipRef}
          value={val}
          onChange={setVal}
          onSelChipsChange={(ids) => {
            liveSelCallbacks = ids;
            const cur = useChatStore.getState().selections.s_ctrl ?? [];
            for (const s of cur) {
              if (!ids.includes(s.id)) useChatStore.getState().removeSelection('s_ctrl', s.id);
            }
          }}
          onFileChipsChange={(refs) => {
            liveFiles = refs.map((r) => r.path);
          }}
          placeholder="type"
        />
      );
    }

    const ctrlEl = mountNode(<ControlledEditor />);
    const ctrlEditable = ctrlEl.querySelector<HTMLElement>('[contenteditable]')!;
    act(() => {
      r8ChipRef.current!.insertSessionLinkChip(r8Link);
      r8ChipRef.current!.insertFileChip('sub.ts', '/sub.ts');
      r8ChipRef.current!.insertSelectionChip({ id: 'sel_sub', fileName: 'sub.ts', rangeLabel: '1-2', path: '/sub.ts' });
      ctrlEditable.appendChild(document.createTextNode('Run dispatch'));
      ctrlEditable.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const setSwarmSpy = vi.fn();
    const setAttachmentsSpy = vi.fn();
    executeComposerSend({
      ...sendCtx,
      sessionId: 's_ctrl',
      chipRef: r8ChipRef,
      text: latestControlledText,
      attachments: [{ path: '/sub.ts', name: 'sub.ts', isImage: false }],
      selections: [r8SelSub],
      swarmMode: false,
      effort: 'xhigh',
      setSwarmMode: setSwarmSpy,
      setAttachments: setAttachmentsSpy,
      sessionLinks: [r8Link],
    });
    expect(submitSpy2).toHaveBeenLastCalledWith(expect.objectContaining({ effort: 'xhigh' }));

    // User adds new selection + file chip + follow-up text while dispatch is in-flight
    useChatStore.getState().addSelection('s_ctrl', r8SelNew);
    act(() => {
      r8ChipRef.current!.insertSelectionChip({ id: 'sel_new', fileName: 'new.ts', rangeLabel: '5-8', path: '/new.ts' });
      r8ChipRef.current!.insertFileChip('new.ts', '/new.ts');
      ctrlEditable.appendChild(document.createTextNode('Followup'));
      ctrlEditable.dispatchEvent(new Event('input', { bubbles: true }));
    });
    resolveControlled({ ok: true, mode: 'dispatch', linkId: 'lnk_ctrl_ok' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(setSwarmSpy).not.toHaveBeenCalled();
    expect(liveSelCallbacks).toEqual(['sel_new']);
    expect(useChatStore.getState().selections.s_ctrl?.map((x) => x.id)).toEqual(['sel_new']);
    expect(liveFiles).toEqual(['/new.ts']);
    const afterSerialized = r8ChipRef.current!.getSerializedText();
    expect(afterSerialized).toContain('new.ts(/new.ts)');
    expect(afterSerialized).toContain('Followup');
    expect(afterSerialized).not.toContain('sub.ts(/sub.ts)');
    expect(afterSerialized).not.toContain('Run dispatch');

    // textUnchanged with submittedHadSwarm === false must NOT reset swarmMode
    let resolveUnchanged!: (v: { ok: boolean; mode: 'dispatch'; linkId?: string }) => void;
    submitSpy2.mockReset().mockImplementation(
      () =>
        new Promise((r) => {
          resolveUnchanged = r;
        }),
    );
    const unchangedChipRef = createRef<ChipInputHandle>();
    mountNode(<ChipInput ref={unchangedChipRef} value="" onChange={() => {}} placeholder="type" />);
    useSessionLinkStore.getState().setDraftLinks('s_swarm_keep', [r8Link]);
    act(() => {
      unchangedChipRef.current!.insertSessionLinkChip(r8Link);
    });
    const keepSwarmSpy = vi.fn();
    executeComposerSend({
      ...sendCtx,
      sessionId: 's_swarm_keep',
      chipRef: unchangedChipRef,
      text: '',
      attachments: [],
      selections: [],
      swarmMode: false,
      setSwarmMode: keepSwarmSpy,
      sessionLinks: [r8Link],
    });
    resolveUnchanged({ ok: true, mode: 'dispatch', linkId: 'lnk_keep_ok' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(keepSwarmSpy).not.toHaveBeenCalled();

    // SessionLinkCardBar forwards effort & generates distinct nonces across effort values
    submitSpy2.mockReset().mockResolvedValue({ ok: false, mode: 'dispatch', error: 'temporary fail' });
    useSessionLinkStore.getState().setDraftLinks('s_cb_eff', [cbLink1]);
    const cbEffHigh = mountNode(
      <SessionLinkCardBar
        sessionId="s_cb_eff"
        draftLinks={[cbLink1]}
        effort="high"
        onInspectLink={() => {}}
        onExpandZoom={() => {}}
        onDismiss={() => {}}
      />,
    );
    await act(async () => {
      const btns = Array.from(cbEffHigh.querySelectorAll<HTMLButtonElement>('button'));
      btns[btns.length - 1]!.click();
      await Promise.resolve();
    });
    const cbEffXHigh = mountNode(
      <SessionLinkCardBar
        sessionId="s_cb_eff"
        draftLinks={[cbLink1]}
        effort="xhigh"
        onInspectLink={() => {}}
        onExpandZoom={() => {}}
        onDismiss={() => {}}
      />,
    );
    await act(async () => {
      const btns = Array.from(cbEffXHigh.querySelectorAll<HTMLButtonElement>('button'));
      btns[btns.length - 1]!.click();
      await Promise.resolve();
    });
    expect(submitSpy2).toHaveBeenNthCalledWith(1, expect.objectContaining({ effort: 'high' }));
    expect(submitSpy2).toHaveBeenNthCalledWith(2, expect.objectContaining({ effort: 'xhigh' }));
    expect(submitSpy2.mock.calls[0]![0].clientNonce).not.toBe(submitSpy2.mock.calls[1]![0].clientNonce);

    // Round 9 Desktop fixes:
    // 1) resolveDroppedSessionLinkDraft rejects disabled cross-workspace & hidden sessions identically to paste
    const hostWsMeta = baseSession('h1', 'HostWS', { cwd: '/ws/one', chatMode: 'work' });
    const otherWsMeta = baseSession('o1', 'OtherWS', { cwd: '/ws/two', chatMode: 'work' });
    const hiddenRaceMeta = baseSession('r_hid', 'Hidden', { cwd: '/ws/one', chatMode: 'work', raceId: 'race_1' });
    expect(
      resolveDroppedSessionLinkDraft(buildSessionDragPayload(otherWsMeta, 'OtherWS', 'mission-card'), hostWsMeta, 'read', {
        defaultReadScope: 'recent_3',
        defaultAwaitReturn: false,
        allowCrossWorkspace: false,
        targetMeta: otherWsMeta,
      }),
    ).toEqual({ ok: false, reason: 'cross_workspace' });
    expect(
      resolveDroppedSessionLinkDraft(buildSessionDragPayload(hiddenRaceMeta, 'Hidden', 'sidebar'), hostWsMeta, 'read', {
        defaultReadScope: 'recent_3',
        defaultAwaitReturn: false,
        allowCrossWorkspace: true,
        targetMeta: hiddenRaceMeta,
      }),
    ).toEqual({ ok: false, reason: 'hidden' });

    // 2) Switching a read link to dispatch demotes any prior dispatch link to read cleanly, populates defaultAwaitReturn,
    //    and rejects switching dispatch -> read when 6 distinct read links already exist without dropping the edited link
    useSessionLinkStore.setState((s) => ({
      ...s,
      settings: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: true, defaultAwaitReturn: false },
    }));
    useSessionLinkStore.getState().setDraftLinks('s_demote', [
      { id: 'sl_b', targetSessionId: 'sb', targetTitle: 'B', mode: 'read', readScope: 'recent_3' },
      { id: 'sl_c', targetSessionId: 'sc', targetTitle: 'C', mode: 'dispatch', readScope: 'recent_3', awaitReturn: true },
    ]);
    expect(useSessionLinkStore.getState().updateDraftLink('s_demote', 'sl_b', { mode: 'dispatch' })).toBe(true);
    const demotedList = useSessionLinkStore.getState().getDraftLinks('s_demote');
    expect(demotedList.map((x) => ({ id: x.id, mode: x.mode, awaitReturn: x.awaitReturn }))).toEqual([
      { id: 'sl_c', mode: 'read', awaitReturn: undefined },
      { id: 'sl_b', mode: 'dispatch', awaitReturn: false },
    ]);

    useSessionLinkStore.setState((s) => ({
      ...s,
      settings: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: true, defaultAwaitReturn: true },
    }));
    expect(useSessionLinkStore.getState().updateDraftLink('s_demote', 'sl_c', { mode: 'dispatch' })).toBe(true);
    expect(
      useSessionLinkStore
        .getState()
        .getDraftLinks('s_demote')
        .find((x) => x.id === 'sl_c')?.awaitReturn,
    ).toBe(true);

    const sixReads = Array.from({ length: MAX_SESSION_LINK_READ_TARGETS }, (_, i) => ({
      id: `sl_r_${i}`,
      targetSessionId: `sr_${i}`,
      targetTitle: `Read ${i}`,
      mode: 'read' as const,
      readScope: 'recent_3' as const,
    }));
    useSessionLinkStore.getState().setDraftLinks('s_cap_upd', [
      ...sixReads,
      { id: 'sl_d_7', targetSessionId: 'sr_7', targetTitle: 'Disp 7', mode: 'dispatch', readScope: 'recent_3', awaitReturn: false },
    ]);
    expect(useSessionLinkStore.getState().updateDraftLink('s_cap_upd', 'sl_d_7', { mode: 'read' })).toBe(false);
    expect(useSessionLinkStore.getState().getDraftLinks('s_cap_upd')).toHaveLength(7);
    expect(
      useSessionLinkStore
        .getState()
        .getDraftLinks('s_cap_upd')
        .find((x) => x.id === 'sl_d_7')?.mode,
    ).toBe('dispatch');

    // 3) useMissionCardSessionLink clears slInspectId when composer opens and clears slDragOver + lease even if child drop calls stopPropagation
    const cardHostMeta = baseSession('card_h', 'CardH', { cwd: '/ws/one', chatMode: 'work' });
    const cardOtherMeta = baseSession('card_o', 'CrossCard', { cwd: '/ws/two', chatMode: 'work' });
    useChatStore.setState({ sessions: [cardHostMeta, cardOtherMeta] });
    useSessionLinkStore.setState((s) => ({
      ...s,
      settings: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: true, allowCrossWorkspace: false },
    }));
    const leaseOnDropSpy = vi.fn();
    let hookRes!: ReturnType<typeof useMissionCardSessionLink>;
    function CardDropHarness({ suppress }: { suppress: boolean }): JSX.Element {
      hookRes = useMissionCardSessionLink({
        meta: cardHostMeta,
        leaseHandlers: { onDragLeave: vi.fn(), onDrop: leaseOnDropSpy },
        suppressInspect: suppress,
      });
      return (
        <div
          data-card="1"
          data-dragover={String(hookRes.slDragOver)}
          data-inspect={hookRes.slInspectId ?? ''}
          onDragOver={hookRes.onSessionLinkDragOver}
          onDrop={hookRes.onSessionLinkDrop}
        >
          <div
            data-child-composer="1"
            onDrop={(ev) => {
              ev.stopPropagation();
            }}
          />
        </div>
      );
    }
    useSessionLinkStore.getState().setDraftLinks('card_h', [
      { id: 'sl_old', targetSessionId: 'card_o', targetTitle: 'CrossCard', mode: 'read', readScope: 'recent_3' },
    ]);
    const cardDropEl = mountNode(<CardDropHarness suppress={false} />);
    act(() => {
      hookRes.setSlInspectId('sl_old');
    });
    expect(cardDropEl.querySelector('[data-card]')?.getAttribute('data-inspect')).toBe('sl_old');
    // Opening embedded composer clears stale slInspectId
    mountNode(<CardDropHarness suppress={true} />);
    expect(hookRes.slInspectId).toBeNull();
    // Simulate dragover with session transfer then capture drop inside child calling stopPropagation
    const fakeDt = {
      types: ['application/x-cyberslots-session'],
      dropEffect: 'none',
      getData: () => JSON.stringify(buildSessionDragPayload(cardOtherMeta, 'CrossCard', 'mission-card')),
    } as unknown as DataTransfer;
    act(() => {
      hookRes.onSessionLinkDragOver({
        dataTransfer: fakeDt,
        preventDefault: () => {},
      } as unknown as ReactDragEvent<HTMLDivElement>);
    });
    expect(hookRes.slDragOver).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('drop', { bubbles: true }));
    });
    expect(hookRes.slDragOver).toBe(false);
    expect(leaseOnDropSpy).toHaveBeenCalled();

    // Cross-workspace drop shows toast when disabled in settings
    useToastStore.setState({ active: null });
    act(() => {
      hookRes.onSessionLinkDrop({
        dataTransfer: fakeDt,
        preventDefault: () => {},
        stopPropagation: () => {},
      } as unknown as ReactDragEvent<HTMLDivElement>);
    });
    expect(useToastStore.getState().active?.message).toBe('已关闭跨工作区联动，无法关联其他工作区对话');
    useSessionLinkStore.setState((s) => ({
      ...s,
      settings: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: true, allowCrossWorkspace: true },
    }));

    // 4) SessionLinkAuditCard omits awaiting-return badge when awaitReturn=false or action is failed/loopBlocked
    useSessionLinkStore.setState({
      records: [
        {
          linkId: 'lnk_no_ret',
          sourceSessionId: 's1',
          sourceTitle: 'A',
          targetSessionId: 's2',
          targetTitle: 'B',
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
          linkId: 'lnk_fail_ret',
          sourceSessionId: 's1',
          sourceTitle: 'A',
          targetSessionId: 's2',
          targetTitle: '',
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
    const noRetAudit = mountNode(
      <SessionLinkAuditCard
        notice={{ type: 'sessionLink', linkId: 'lnk_no_ret', action: 'dispatched', targetSessionId: 's2', targetTitle: 'B', awaitReturn: false }}
      />,
    );
    expect(noRetAudit.textContent).not.toContain('等待回传');
    expect(noRetAudit.textContent).not.toContain('Awaiting return');
    const warnAudit = mountNode(
      <SessionLinkAuditCard
        notice={{ type: 'sessionLink', linkId: 'lnk_fail_ret', action: 'failed', targetSessionId: 's2', targetTitle: '', awaitReturn: true, error: 'boom' }}
      />,
    );
    expect(warnAudit.textContent).not.toContain('等待回传');
    expect(warnAudit.textContent).toContain('s2');

    // 5) UserSessionLinkRow avoids duplicating already-expanded `[📖 Target]` in text & falls back to targetSessionId
    const dedupeRow = mountNode(
      <UserSessionLinkRow
        text="Review [📖 Spec] and apply"
        sessionLinks={[
          { id: 'l_dup', targetSessionId: 's_spec', targetTitle: 'Spec', mode: 'read', readScope: 'recent_3' },
          { id: 'l_meta', targetSessionId: 's_mob_id', targetTitle: '', mode: 'read', readScope: 'recent_3' },
        ]}
      />,
    );
    expect(dedupeRow.textContent).not.toContain('Spec');
    expect(dedupeRow.textContent).toContain('s_mob_id');

    // 6) UserBubble copy helpers expand ⟦SL:id⟧ in text/plain and preserve metadata-only links in HTML + plainFallback
    const plainExpanded = buildQuestionCopyPlainText(
      {
        kind: 'user',
        text: `Compare ${makeSessionLinkMarker('l_inline')} now`,
        sessionLinks: [{ id: 'l_inline', targetSessionId: 's_in', targetTitle: 'InlineRef', mode: 'read', readScope: 'recent_3' }],
      },
      'en',
    );
    expect(plainExpanded).toContain('[📖 InlineRef]');
    expect(plainExpanded).not.toContain('⟦SL:');

    const metaLinks: SessionLinkDraftItem[] = [
      { id: 'l_mob_only', targetSessionId: 's_mob', targetTitle: 'MobRef', mode: 'dispatch', readScope: 'recent_3' },
    ];
    expect(buildQuestionCopyPlainText({ kind: 'user', text: 'Run this', sessionLinks: metaLinks }, 'en')).toBe(
      '⚡ MobRef Run this',
    );
    const metaCopyHtml = await buildQuestionCopyHtml('Run this', undefined, undefined, ((k: string) => k) as never, metaLinks);
    expect(metaCopyHtml).toContain('data-slid="l_mob_only"');
    expect(metaCopyHtml).toContain('data-sltarget="s_mob"');

    // 7) SettingsSessionLink merges rapid sequential commits without stale render-closure snapback
    const commitSpy = vi.fn();
    const sEl = mountNode(
      <SessionLinkSection
        settings={{ language: 'zh', sessionLink: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: true, defaultReadScope: 'recent_3' } } as never}
        commit={commitSpy}
      />,
    );
    const sButtons = Array.from(sEl.querySelectorAll<HTMLElement>('button'));
    const enableToggle = sEl.querySelector<HTMLButtonElement>('button[aria-label]')!;
    const lastTurnBtn = sButtons.find((b) => b.textContent?.includes('末轮'))!;
    act(() => {
      enableToggle.click();
      lastTurnBtn.click();
    });
    expect(commitSpy).toHaveBeenCalledTimes(2);
    expect(commitSpy.mock.calls[1]![0].sessionLink.enabled).toBe(false);
    expect(commitSpy.mock.calls[1]![0].sessionLink.defaultReadScope).toBe('last_turn');

    // 8) SessionLinkLoopRail shows warning toast when cancelLink / dismissAlerts fails
    useToastStore.setState({ active: null });
    vi.spyOn(window.cyberslots, 'sessionLinkCancel').mockResolvedValueOnce(false as never);
    useSessionLinkStore.setState({
      records: [
        {
          linkId: 'lnk_cancel_fail',
          sourceSessionId: 's_rail_fail',
          sourceTitle: 'A',
          targetSessionId: 's2',
          targetTitle: 'B',
          mode: 'dispatch',
          awaitReturn: true,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
          depth: 1,
          rootSessionId: 's_rail_fail',
          via: 'ui',
        },
      ],
      alerts: [],
    });
    const railEl = mountNode(<SessionLinkLoopRail sessionId="s_rail_fail" />);
    await act(async () => {
      railEl.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click();
      await Promise.resolve();
    });
    const cancelBtn = railEl.querySelector<HTMLButtonElement>('button:not([aria-expanded])');
    await act(async () => {
      cancelBtn?.click();
      await Promise.resolve();
    });
    expect(useToastStore.getState().active?.message).toBe('跨对话操作未能完成，请重试');

    // 9) chatStore.sendPromptTo expands ⟦SL:id⟧ before auto-titling and chatStore.retryLast preserves sessionLinks
    const renameSpy = vi.fn(async () => undefined);
    const titleGenSpy = vi.fn(async () => 'Auth Check Summary');
    const titleLinks: SessionLinkDraftItem[] = [
      { id: 'sl_title', targetSessionId: 's_auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
    ];
    const retryMessages = [
      {
        kind: 'user' as const,
        id: 'u-err-sl',
        turnId: 1,
        text: `${makeSessionLinkMarker('sl_title')} 检查鉴权`,
        sessionLinks: titleLinks,
        createdAt: 1,
      },
      { kind: 'error' as const, id: 'e-sl', turnId: 1, message: 'boom', createdAt: 2 },
    ];
    dbl?.installOnWindow({
      sessionRename: renameSpy,
      titleGenerate: titleGenSpy,
      sessionMessagesGet: vi.fn(async () => retryMessages),
    });
    useChatStore.setState({
      settings: { language: 'zh', titleGen: { mode: 'ai', baseUrl: '', apiKey: '', model: '' } } as never,
      sessions: [baseSession('s_title_sl', '新会话')],
      ui: { s_title_sl: { hydrated: true, messages: retryMessages } as never },
    });
    await act(async () => {
      await useChatStore.getState().sendPromptTo(
        's_title_sl',
        `${makeSessionLinkMarker('sl_title')} 检查鉴权`,
        undefined,
        undefined,
        undefined,
        undefined,
        'user',
        undefined,
        undefined,
        titleLinks,
      );
    });
    expect(titleGenSpy).toHaveBeenCalledWith('[📖 Auth] 检查鉴权');
    expect(renameSpy).not.toHaveBeenCalledWith('s_title_sl', expect.stringContaining('⟦SL:'));

    dbl!.promptMock.mockClear();
    await act(async () => {
      await useChatStore.getState().retryLast('s_title_sl');
    });
    const lastPromptCall = dbl!.promptMock.mock.calls.at(-1);
    expect(lastPromptCall?.[0]?.sessionLinks).toEqual(titleLinks);

    // 10) SessionLinkCardBar resets input text on dismiss, last-chip removal, QuickZoom expand, and sessionId switch
    const cbExpandSpy = vi.fn();
    const EMPTY_CB_LINKS: SessionLinkDraftItem[] = [];
    function CardBarResetHarness(): JSX.Element {
      const [sid, setSid] = useState('mc_r1');
      const drafts = useSessionLinkStore((st) => st.drafts[sid]);
      return (
        <div>
          <button type="button" data-switch-sid="" onClick={() => setSid('mc_r2')}>
            switch
          </button>
          <SessionLinkCardBar
            sessionId={sid}
            draftLinks={drafts ?? EMPTY_CB_LINKS}
            onInspectLink={() => {}}
            onExpandZoom={cbExpandSpy}
            onDismiss={() => useSessionLinkStore.getState().clearDraftLinks(sid)}
          />
        </div>
      );
    }
    const cbResetLink1: SessionLinkDraftItem = {
      id: 'cb_r_l1',
      targetSessionId: 's_auth',
      targetTitle: 'Auth',
      mode: 'read',
      readScope: 'recent_3',
    };
    const cbResetLink2: SessionLinkDraftItem = {
      id: 'cb_r_l2',
      targetSessionId: 's_pay',
      targetTitle: 'Pay',
      mode: 'read',
      readScope: 'recent_3',
    };
    useSessionLinkStore.getState().setDraftLinks('mc_r1', [cbResetLink1]);
    useSessionLinkStore.getState().setDraftLinks('mc_r2', [cbResetLink2]);
    const cbResetEl = mountNode(<CardBarResetHarness />);

    const setCardBarInput = (val: string) => {
      const input = cbResetEl.querySelector<HTMLInputElement>('input')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    // (a) Dismiss resets text (via dismiss button & Escape)
    act(() => setCardBarInput('stale dismiss draft'));
    expect(cbResetEl.querySelector<HTMLInputElement>('input')?.value).toBe('stale dismiss draft');
    const dismissBtn = cbResetEl
      .querySelector<HTMLButtonElement>('[data-sessionlink-expand-zoom]')!
      .closest('div')!
      .querySelectorAll<HTMLButtonElement>('button')!;
    const lastTopBtn = dismissBtn[dismissBtn.length - 1]!;
    act(() => lastTopBtn.click());
    act(() => useSessionLinkStore.getState().setDraftLinks('mc_r1', [cbResetLink1]));
    expect(cbResetEl.querySelector<HTMLInputElement>('input')?.value).toBe('');

    // (b) Remove last chip resets text
    act(() => setCardBarInput('stale chip draft'));
    const removeChipBtn = cbResetEl.querySelector<HTMLButtonElement>(
      '[data-sessionlink-card-bar] [data-link-id] button:last-of-type',
    )!;
    act(() => removeChipBtn.click());
    act(() => useSessionLinkStore.getState().setDraftLinks('mc_r1', [cbResetLink1]));
    expect(cbResetEl.querySelector<HTMLInputElement>('input')?.value).toBe('');

    // (c) QuickZoom expand hands off text and clears bar input
    act(() => setCardBarInput('move to quickzoom'));
    act(() => cbResetEl.querySelector<HTMLButtonElement>('[data-sessionlink-expand-zoom]')?.click());
    expect(cbExpandSpy).toHaveBeenCalledWith('move to quickzoom');
    expect(cbResetEl.querySelector<HTMLInputElement>('input')?.value).toBe('');

    // (d) sessionId switch clears input
    act(() => setCardBarInput('draft on mc_r1'));
    act(() => cbResetEl.querySelector<HTMLButtonElement>('[data-switch-sid]')?.click());
    expect(cbResetEl.querySelector<HTMLInputElement>('input')?.value).toBe('');
  });

  it('Audit fixes F2/F3/F6/F7/F8: scoped Popover anchor, unmounted composerSendAction store cleanup, disabled DropZone cancel, ChipInput selectionchange, and deleteSession pruning', async () => {
    // F2: SessionLinkPopover with anchorScopeRef anchors exclusively inside its own scope despite duplicate [data-link-id]
    const scopeA = createRef<HTMLDivElement>();
    const scopeB = createRef<HTMLDivElement>();
    const scopedItem: SessionLinkDraftItem = {
      id: 'dup_link_id',
      targetSessionId: 's2',
      targetTitle: 'Target Chat',
      mode: 'read',
      readScope: 'recent_3',
    };
    const onOpenChange = vi.fn();
    const popHost = mountNode(
      <div>
        <div ref={scopeA} data-host="a">
          <span data-link-id="dup_link_id" data-testid="chip-a">
            A chip
          </span>
        </div>
        <div ref={scopeB} data-host="b">
          <span data-link-id="dup_link_id" data-testid="chip-b">
            B chip
          </span>
        </div>
        <SessionLinkPopover
          hostSessionId="s1"
          item={scopedItem}
          open={true}
          anchorScopeRef={scopeB}
          onOpenChange={onOpenChange}
          onUpdate={vi.fn()}
          onRemove={vi.fn()}
        />
      </div>,
    );
    const chipA = popHost.querySelector<HTMLElement>('[data-testid="chip-a"]')!;
    const chipB = popHost.querySelector<HTMLElement>('[data-testid="chip-b"]')!;
    const rectSpyB = vi.spyOn(chipB, 'getBoundingClientRect');
    const rectSpyA = vi.spyOn(chipA, 'getBoundingClientRect');
    rectSpyA.mockClear();
    rectSpyB.mockClear();
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    // Clicking chipB (inside scopeB) must NOT dismiss; clicking chipA (outside scopeB) MUST dismiss
    act(() => {
      chipB.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    act(() => {
      chipA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // F3: Unmounted Composer dispatch clears useChatStore drafts/draftAttachments/draftSegments & notifies remounted listener
    let resolveUnmountedSubmit!: (v: { ok: true; mode: 'dispatch'; linkId: string; targetSessionId: string }) => void;
    vi.spyOn(window.cyberslots, 'sessionLinkSubmit').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUnmountedSubmit = resolve;
        }),
    );
    const dispDraft: SessionLinkDraftItem = {
      id: 'sl_unmount_1',
      targetSessionId: 's2',
      targetTitle: 'Target Chat',
      mode: 'dispatch',
      readScope: 'recent_3',
    };
    useSessionLinkStore.getState().setDraftLinks('s1', [dispDraft]);
    useChatStore.setState({
      drafts: { s1: 'Dispatched text' },
      draftAttachments: { s1: [{ path: '/tmp/a.png', name: 'a.png', isImage: true }] },
      draftSegments: {
        s1: {
          text: 'Dispatched text',
          segments: [
            { type: 'text', text: 'Dispatched text' },
            { type: 'sessionLink', id: 'sl_unmount_1', targetSessionId: 's2', title: 'Target Chat', mode: 'dispatch' },
          ],
        },
      },
    } as never);
    const unmountedChipRef = { current: null as ChipInputHandle | null };
    const remountListener = vi.fn();
    const unregRemount = registerActiveComposerReconcile('s1', remountListener);
    executeComposerSend({
      sessionId: 's1',
      archived: false,
      chipRef: unmountedChipRef,
      text: `${makeSessionLinkMarker('sl_unmount_1')} Dispatched text`,
      attachments: [{ path: '/tmp/a.png', name: 'a.png', isImage: true }],
      selections: [],
      goalMode: false,
      inFlight: false,
      undoing: false,
      goalLiveEdit: false,
      ctxFull: false,
      injectable: false,
      setText: vi.fn(),
      setAttachments: vi.fn(),
      setGoalMode: vi.fn(),
      setCtxFullOpen: vi.fn(),
      collapseExpanded: vi.fn(),
      sessionLinks: [dispDraft],
      clearSessionLinks: vi.fn(),
      t: (k) => String(k),
    });
    await act(async () => {
      resolveUnmountedSubmit({ ok: true, mode: 'dispatch', linkId: 'lnk_um', targetSessionId: 's2' });
      await Promise.resolve();
    });
    unregRemount();
    expect(useChatStore.getState().drafts.s1).toBe('');
    expect(useChatStore.getState().draftAttachments.s1).toEqual([]);
    expect(useChatStore.getState().draftSegments.s1).toBeUndefined();
    expect(remountListener).toHaveBeenCalledTimes(1);

    // F6: ComposerDropZones calls onCancelDrop when dropping on disabled dispatch zone
    const cancelDropSpy = vi.fn();
    const dzEl = mountNode(
      <ComposerDropZones
        visible={true}
        activeZone="read"
        dispatchDisabled={true}
        onCancelDrop={cancelDropSpy}
      />,
    );
    const dispZone = dzEl.querySelector<HTMLElement>('[data-drop-zone="dispatch"]')!;
    act(() => {
      dispZone.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    });
    expect(cancelDropSpy).toHaveBeenCalledTimes(1);

    // F7: ChipInput invokes onSelectionChange when selectionchange fires inside editor
    const selChangeSpy = vi.fn();
    const chipRefSel = createRef<ChipInputHandle>();
    const chipEl = mountNode(
      <ChipInput ref={chipRefSel} value="" onChange={() => {}} onSelectionChange={selChangeSpy} />,
    );
    const editable = chipEl.querySelector<HTMLElement>('[contenteditable]')!;
    editable.textContent = 'hello @@au';
    const textNode = editable.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 10);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    act(() => {
      document.dispatchEvent(new Event('selectionchange'));
    });
    expect(selChangeSpy).toHaveBeenCalled();
    expect(chipRefSel.current?.atSessionQuery()).toEqual({ query: 'au' });

    // F8: deleteSession prunes sessionLinkStore drafts, linkNonces, and target references in other sessions
    Object.assign(window.cyberslots, { sessionDelete: vi.fn(async () => {}) });
    useSessionLinkStore.getState().setDraftLinks('s2', [
      { id: 'sl_own', targetSessionId: 's1', targetTitle: 'Host', mode: 'read', readScope: 'recent_3' },
    ]);
    useSessionLinkStore.getState().setDraftLinks('s1', [
      { id: 'sl_ref_del', targetSessionId: 's2', targetTitle: 'Target Chat', mode: 'dispatch', readScope: 'recent_3' },
    ]);
    useSessionLinkStore.getState().resolveLinkNonce('s2', 'fp_del');
    await act(async () => {
      await useChatStore.getState().deleteSession('s2');
    });
    expect(useSessionLinkStore.getState().getDraftLinks('s2')).toEqual([]);
    expect(useSessionLinkStore.getState().getDraftLinks('s1')).toEqual([]);
    expect(useSessionLinkStore.getState().linkNonces.s2).toBeUndefined();
  });

  it('uses distinct Eye/Send SVG mode icons (no emoji/Zap/BookOpen) and restores cursor:pointer on ChipInput stickers', () => {
    const css = readFileSync(resolve(__dirname, '../../styles/index.css'), 'utf8');
    expect(css).toMatch(/\.oc-file-chip\.cursor-pointer[\s\S]*\.oc-file-chip\.oc-sl-chip[\s\S]*cursor:\s*pointer;/);
    expect(css).toMatch(/\.oc-file-chip\.oc-sl-chip\.cursor-default,\s*\.oc-file-chip\.oc-sl-chip\.cursor-default \*\s*\{\s*cursor:\s*default;\s*\}/);

    const ref = createRef<ChipInputHandle>();
    const el = mountNode(<ChipInput ref={ref} value="" onChange={() => {}} />);
    act(() => {
      ref.current!.insertSessionLinkChip({
        id: 'sl_svg_read',
        targetSessionId: 's2',
        targetTitle: 'Read Target',
        mode: 'read',
        readScope: 'recent_3',
      });
      ref.current!.insertSessionLinkChip({
        id: 'sl_svg_dispatch',
        targetSessionId: 's3',
        targetTitle: 'Dispatch Target',
        mode: 'dispatch',
        readScope: 'recent_3',
      });
    });

    const readChip = el.querySelector<HTMLElement>('[data-slid="sl_svg_read"]')!;
    const dispatchChip = el.querySelector<HTMLElement>('[data-slid="sl_svg_dispatch"]')!;
    expect(readChip.className).toContain('cursor-pointer');
    expect(dispatchChip.className).toContain('cursor-pointer');
    expect(readChip.textContent).not.toContain('📖');
    expect(dispatchChip.textContent).not.toContain('⚡');
    expect(readChip.querySelector('.oc-sl-icon svg circle')?.getAttribute('r')).toBe('3');
    expect(dispatchChip.querySelector('.oc-sl-icon svg path')?.getAttribute('d')).toBe(
      SESSION_LINK_MODE_SVG_ELEMENTS.dispatch[0]!.attrs.d,
    );

    const rowEl = mountNode(
      <UserSessionLinkRow
        sessionLinks={[
          { id: 'sl_row_r', targetSessionId: 's2', targetTitle: 'Row Read', mode: 'read', readScope: 'recent_3' },
          { id: 'sl_row_d', targetSessionId: 's3', targetTitle: 'Row Dispatch', mode: 'dispatch', readScope: 'recent_3' },
        ]}
      />,
    );
    expect(rowEl.querySelector('[data-sl-mode-icon="read"] circle')).not.toBeNull();
    expect(rowEl.querySelector('[data-sl-mode-icon="dispatch"] path')?.getAttribute('d')).toBe(
      SESSION_LINK_MODE_SVG_ELEMENTS.dispatch[0]!.attrs.d,
    );
    expect(rowEl.textContent).not.toContain('📖');
    expect(rowEl.textContent).not.toContain('⚡');
  });

  it('SessionLinkPopover resolves chip anchor synchronously and re-anchors across delayed mount & chip DOM rebuild', async () => {
    const scopeRef = createRef<HTMLDivElement>();
    const fallbackRef = createRef<HTMLDivElement>();
    const item: SessionLinkDraftItem = {
      id: 'sl_rebind_1',
      targetSessionId: 's2',
      targetTitle: 'Rebind Target',
      mode: 'read',
      readScope: 'recent_3',
    };

    mountNode(
      <div>
        <div ref={scopeRef} data-scope>
          <div ref={fallbackRef} data-fallback />
        </div>
      </div>,
    );
    const scopeEl = scopeRef.current!;
    const fallbackEl = fallbackRef.current!;
    vi.spyOn(fallbackEl, 'getBoundingClientRect').mockReturnValue({
      left: 60,
      top: 520,
      right: 600,
      bottom: 620,
      width: 540,
      height: 100,
      x: 60,
      y: 520,
      toJSON: () => ({}),
    } as DOMRect);

    // 1. 胶囊尚在 useEffect 延迟插入之前：先落到 fallback，待 MutationObserver 捕获插入后立即纠偏到真实胶囊
    const popHost = mountNode(
      <SessionLinkPopover
        hostSessionId="s1"
        item={item}
        open={true}
        anchorScopeRef={scopeRef}
        fallbackAnchorRef={fallbackRef}
        onOpenChange={() => {}}
        onUpdate={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(popHost).toBeDefined();
    const getPanel = () => document.body.querySelector<HTMLElement>('[data-airspace-popover]')!;
    expect(getPanel()).not.toBeNull();
    expect(getPanel().style.left).toBe('60px');

    const chip1 = document.createElement('span');
    chip1.setAttribute('data-link-id', 'sl_rebind_1');
    vi.spyOn(chip1, 'getBoundingClientRect').mockReturnValue({
      left: 340,
      top: 540,
      right: 450,
      bottom: 564,
      width: 110,
      height: 24,
      x: 340,
      y: 540,
      toJSON: () => ({}),
    } as DOMRect);
    await act(async () => {
      scopeEl.appendChild(chip1);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPanel().style.left).toBe('340px');
    expect(getPanel().style.bottom).toBe(`${window.innerHeight - (540 - 8)}px`);

    // 2. 模拟 ChipInput 重建 DOM（旧节点拆离、新节点插入另一位置）：必须自动重绑到新胶囊而不返回 {0,0,0,0}
    const chip2 = document.createElement('span');
    chip2.setAttribute('data-link-id', 'sl_rebind_1');
    vi.spyOn(chip1, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(chip2, 'getBoundingClientRect').mockReturnValue({
      left: 480,
      top: 500,
      right: 590,
      bottom: 524,
      width: 110,
      height: 24,
      x: 480,
      y: 500,
      toJSON: () => ({}),
    } as DOMRect);
    await act(async () => {
      chip1.remove();
      scopeEl.appendChild(chip2);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPanel().style.left).toBe('480px');
    expect(getPanel().style.bottom).toBe(`${window.innerHeight - (500 - 8)}px`);
  });

  it('AtSessionMenu reuses Cron tree hierarchy, shows PlanetOrbit running state, promotes current workspace first, and supports focus-safe collapse', async () => {
    const prevSettings = useChatStore.getState().settings;
    useChatStore.setState({
      settings: {
        ...(prevSettings ?? {}),
        workspaces: [
          { id: 'ws-curr', name: 'Current WS', folders: ['/repo/curr'] },
          { id: 'ws-other', name: 'Other WS', folders: ['/repo/other'] },
        ],
      } as never,
      sessions: [
        baseSession('s-host', 'Host Session', { workspaceId: 'ws-curr', cwd: '/repo/curr', updatedAt: 1000 }),
        baseSession('s-parent', 'Parent Flow', {
          workspaceId: 'ws-curr',
          cwd: '/repo/curr',
          engine: 'claude',
          status: 'idle',
          updatedAt: 200,
        }),
        baseSession('s-child', 'Child Worker', {
          parentId: 's-parent',
          workspaceId: 'ws-curr',
          cwd: '/repo/curr',
          engine: 'codex',
          status: 'running',
          updatedAt: 900,
        }),
        baseSession('s-cross', 'Hot Other WS', {
          workspaceId: 'ws-other',
          cwd: '/repo/other',
          engine: 'kimi',
          status: 'idle',
          updatedAt: 9999,
        }),
      ],
      activeSessionId: 's-host',
    } as never);

    try {
      const candidates: SessionLinkCandidate[] = [
        {
          sessionId: 's-cross',
          title: 'Hot Other WS',
          engine: 'kimi',
          kind: 'workspace',
          workspaceKey: 'ws:ws-other',
          turnCount: 8,
          updatedAt: 9999,
          sameWorkspace: false,
        },
        {
          sessionId: 's-child',
          title: 'Child Worker',
          engine: 'codex',
          kind: 'workspace',
          cwd: '/repo/curr',
          workspaceKey: 'ws:ws-curr',
          turnCount: 1,
          updatedAt: 900,
          running: true,
          sameWorkspace: true,
        },
        {
          sessionId: 's-parent',
          title: 'Parent Flow',
          engine: 'claude',
          kind: 'workspace',
          cwd: '/repo/curr',
          workspaceKey: 'ws:ws-curr',
          turnCount: 3,
          updatedAt: 200,
          sameWorkspace: true,
        },
      ];

      const onPick = vi.fn();
      const el = mountNode(
        <AtSessionMenu
          hostSessionId="s-host"
          query=""
          items={candidates}
          active={0}
          loading={false}
          onActiveChange={vi.fn()}
          onPick={onPick}
        />,
      );

      // 本工作区（ws-curr）必须排在跨工作区（ws-other）之前，即便跨工作区时间戳更高且在输入首项
      const groupEls = Array.from(el.querySelectorAll<HTMLElement>('[data-sl-group-kind]'));
      expect(groupEls).toHaveLength(2);
      expect(groupEls[0]?.textContent).toContain('Current WS');
      expect(groupEls[0]?.textContent).toContain('当前工作区');
      expect(groupEls[1]?.textContent).toContain('Other WS');

      // 层级与顺序：Parent Flow (idx 0, depth 0) -> Child Worker (idx 1, depth 1 marginLeft 22px, ⇄ 跨引擎)
      const indexedRows = Array.from(el.querySelectorAll<HTMLElement>('[data-idx]'));
      expect(indexedRows.map((r) => r.querySelector('[data-session-id]')?.getAttribute('data-session-id'))).toEqual([
        's-parent',
        's-child',
        's-cross',
      ]);
      const childRow = el.querySelector<HTMLElement>('[data-session-id="s-child"]')!;
      expect(childRow.textContent).toContain('⇄');
      const childCard = childRow.children[1] as HTMLElement;
      expect(childCard.style.marginLeft).toBe('22px');

      // 运行中状态：Child Worker 显示 PlanetOrbit 星轨（s-parent 无）
      expect(childRow.querySelector('[data-running="true"] .engine-orbit-ring')).not.toBeNull();
      expect(el.querySelector('[data-session-id="s-parent"] [data-running="true"]')).toBeNull();

      // mousedown 不抢占输入框焦点
      const mousedownEv = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      childRow.dispatchEvent(mousedownEv);
      expect(mousedownEv.defaultPrevented).toBe(true);

      // 收起父分支后，Child Worker 隐藏且后续索引顺延
      const collapseBtn = el.querySelector<HTMLButtonElement>('[data-session-id="s-parent"] button[aria-label="折叠分支"]')!;
      expect(collapseBtn).not.toBeNull();
      act(() => {
        collapseBtn.click();
      });
      expect(el.querySelector('[data-session-id="s-child"]')).toBeNull();
      const collapsedRows = Array.from(el.querySelectorAll<HTMLElement>('[data-idx]'));
      expect(collapsedRows.map((r) => r.querySelector('[data-session-id]')?.getAttribute('data-session-id'))).toEqual([
        's-parent',
        's-cross',
      ]);

      // + -> 关联对话选择器同样按树形顺序绑定 ArrowDown/Enter 键盘选择（不按原始候选下标误选）
      const pickerPick = vi.fn();
      const pickerAnchor = document.createElement('button');
      document.body.appendChild(pickerAnchor);
      const listCandSpy = vi.fn(async () => candidates);
      (window.cyberslots as unknown as Record<string, unknown>).sessionLinkListCandidates = listCandSpy;
      mountNode(
        <SessionLinkPickerPopover
          hostSessionId="s-host"
          open={true}
          onOpenChange={() => {}}
          anchorRef={{ current: pickerAnchor }}
          draftLinks={[]}
          onPick={pickerPick}
          onRemoveLink={() => {}}
          onClearLinks={() => {}}
        />,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      const pickerInput = document.body.querySelector<HTMLInputElement>('[data-testid="session-link-picker-popover"] input')!;
      expect(pickerInput).not.toBeNull();
      // 视觉第 0 项是 Current WS 的 s-parent（原始数组第 0 项为 s-cross），Enter 应选中 s-parent
      act(() => {
        pickerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      // ArrowDown 移动至视觉第 1 项 s-child，Enter 应选中 s-child
      act(() => {
        pickerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      });
      act(() => {
        pickerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(pickerPick).toHaveBeenCalledTimes(2);
      expect(pickerPick.mock.calls[0]?.[0]?.sessionId).toBe('s-parent');
      expect(pickerPick.mock.calls[1]?.[0]?.sessionId).toBe('s-child');
      pickerAnchor.remove();
    } finally {
      useChatStore.setState({ settings: prevSettings } as never);
    }
  });

  it('supports dispatch source-context toggles/turns, empty-dispatch guard toast, scope subtags, clickable source badge, and clean return milestone cards', async () => {
    setI18nLang('zh');
    const prevSettings = useChatStore.getState().settings;
    const prevSessions = useChatStore.getState().sessions;
    useToastStore.setState({ active: null });

    try {
      // 1) Empty bare dispatch blocks both Composer send and CardBar send with warning toast
      const bareLink: SessionLinkDraftItem = {
        id: 'sl_bare_d',
        targetSessionId: 's_b',
        targetTitle: 'Worker B',
        mode: 'dispatch',
        readScope: 'last_turn',
        includeSourceContext: false,
      };
      const emptyChipRef = createRef<ChipInputHandle>();
      mountNode(<ChipInput ref={emptyChipRef} value="" onChange={() => {}} placeholder="type" />);
      useSessionLinkStore.getState().setDraftLinks('s_empty_guard', [bareLink]);
      act(() => {
        emptyChipRef.current!.insertSessionLinkChip(bareLink);
      });
      const submitGuardSpy = vi.spyOn(window.cyberslots, 'sessionLinkSubmit').mockResolvedValue({ ok: true, mode: 'dispatch', linkId: 'x' });
      executeComposerSend({
        sessionId: 's_empty_guard',
        chipRef: emptyChipRef,
        text: '',
        attachments: [],
        selections: [],
        archived: false,
        hostLocked: false,
        goalMode: false,
        goalLiveEdit: false,
        inFlight: false,
        undoing: false,
        ctxFull: false,
        injectable: false,
        setText: () => {},
        setAttachments: () => {},
        setGoalMode: () => {},
        setCtxFullOpen: () => {},
        collapseExpanded: () => {},
        sessionLinks: [bareLink],
        t: (k) => (k === 'sessionLinkEmptyDispatchToast' ? '请输入任务内容' : String(k)),
      });
      expect(submitGuardSpy).not.toHaveBeenCalled();
      expect(useToastStore.getState().active?.message).toBe('请输入任务内容');

      useToastStore.setState({ active: null });
      const cbBare = mountNode(
        <SessionLinkCardBar
          sessionId="s_empty_guard"
          draftLinks={[bareLink]}
          onInspectLink={() => {}}
          onExpandZoom={() => {}}
          onDismiss={() => {}}
        />,
      );
      expect(cbBare.querySelector('input')?.placeholder).toBe('输入要直接交给 Worker B 执行的完整指令…');
      await act(async () => {
        const btns = Array.from(cbBare.querySelectorAll<HTMLButtonElement>('button'));
        btns[btns.length - 1]!.click();
        await Promise.resolve();
      });
      expect(submitGuardSpy).not.toHaveBeenCalled();
      expect(useToastStore.getState().active?.kind).toBe('warn');

      // 2) composerPlaceholderText reflects dispatch + sourceContext state even when inFlight
      const dispPhNoCtx = composerPlaceholderText(((k: string, p?: Record<string, string | number>) => `${k}:${p?.title ?? ''}`) as never, {
        archived: false,
        goalMode: false,
        dispatchTargetTitle: 'Worker B',
        dispatchHasSourceContext: false,
        isPlan: false,
        inFlight: true,
        starting: false,
        bgRunning: false,
        sendKey: 'enter',
      });
      expect(dispPhNoCtx).toBe('sessionLinkDispatchPlaceholder:Worker B');
      const dispPhWithCtx = composerPlaceholderText(((k: string, p?: Record<string, string | number>) => `${k}:${p?.title ?? ''}`) as never, {
        archived: false,
        goalMode: false,
        dispatchTargetTitle: 'Worker B',
        dispatchHasSourceContext: true,
        isPlan: false,
        inFlight: false,
        starting: false,
        bgRunning: false,
        sendKey: 'enter',
      });
      expect(dispPhWithCtx).toBe('sessionLinkDispatchPlaceholderWithCtx:Worker B');

      // 3) ChipInput renders scope subtag (.oc-sl-scope) for read & includeSourceContext dispatch
      const chipWrapRef = createRef<ChipInputHandle>();
      const chipWrap = mountNode(<ChipInput ref={chipWrapRef} value="" onChange={() => {}} placeholder="type" />);
      act(() => {
        chipWrapRef.current!.insertSessionLinkChip({
          ...bareLink,
          includeSourceContext: true,
          readScope: 'last_turn',
        });
      });
      expect(chipWrap.querySelector('.oc-sl-scope')?.textContent).toBe('含末轮');

      // 4) SessionLinkPopover renders includeSourceContext toggle + loads sourceOutline when scope is turns
      const popAnchor = document.createElement('button');
      popAnchor.setAttribute('data-link-id', 'sl_pop_src');
      document.body.appendChild(popAnchor);
      const srcOutlineSpy = vi.fn(async (): Promise<SessionLinkOutlineResponse> => ({
        sessionId: 's_host_pop',
        title: 'Host',
        engine: 'claude',
        kind: 'project',
        workspaceKey: 'dir:/ws',
        totalTurns: 1,
        offset: 0,
        turns: [{ id: 'u_src_turn_1', turnIndex: 0, question: 'Origin turn question' }],
        changedFiles: [],
        hasCompactionSummary: false,
      }));
      const onPopUpdate = vi.fn();
      mountNode(
        <SessionLinkPopover
          hostSessionId="s_host_pop"
          item={{
            id: 'sl_pop_src',
            targetSessionId: 's_b',
            targetTitle: 'Worker B',
            mode: 'dispatch',
            readScope: 'turns',
            includeSourceContext: true,
            awaitReturn: true,
          }}
          open={true}
          onOpenChange={() => {}}
          onUpdate={onPopUpdate}
          onRemove={() => {}}
          loadSourceOutline={srcOutlineSpy}
        />,
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(document.body.textContent).toContain('附带当前对话上下文');
      expect(srcOutlineSpy).toHaveBeenCalledWith('s_host_pop');
      expect(document.body.textContent).toContain('Origin turn question');
      popAnchor.remove();

      // 5) UserMessageFlagBadge navigates back to origin A when A exists
      const selectSpy = vi.fn();
      useChatStore.setState({
        sessions: [baseSession('s_origin', 'Origin A')],
        selectSession: selectSpy,
      } as never);
      const badgeEl = mountNode(
        <UserMessageFlagBadge
          sessionLink={{
            version: 1,
            linkId: 'lnk_b',
            source: { sessionId: 's_origin', title: 'Origin A' },
            awaitReturn: true,
          }}
        />,
      );
      const badgeBtn = badgeEl.querySelector<HTMLButtonElement>('button');
      expect(badgeBtn?.textContent).toContain('由 Origin A 派发');
      act(() => {
        badgeBtn?.click();
      });
      expect(selectSpy).toHaveBeenCalledWith('s_origin', { restoreRace: false });

      // 6) SessionLinkAuditCard displays sourceContextScope tag on dispatched & expandable Markdown body on returned; MessageItem intercepts orphan XML
      const retBody = '第一行结论摘要说明已完成\n\n- 修改了认证模块\n- 测试全部通过 ' + 'x'.repeat(80);
      const dispCard = mountNode(
        <SessionLinkAuditCard
          notice={{
            type: 'sessionLink',
            linkId: 'lnk_aud_d',
            action: 'dispatched',
            targetSessionId: 's_origin',
            targetTitle: 'Worker B',
            sourceContextScope: 'last_turn',
          }}
        />,
      );
      expect(dispCard.textContent).toContain('含本对话 · 末轮');

      const retCard = mountNode(
        <SessionLinkAuditCard
          notice={{
            type: 'sessionLink',
            linkId: 'lnk_aud_r',
            action: 'returned',
            targetSessionId: 's_origin',
            targetTitle: 'Worker B',
            summary: retBody,
          }}
        />,
      );
      expect(retCard.textContent).toContain('Worker B 已回传执行结果');
      expect(retCard.textContent).toContain('查看回传');
      const expandBtn = Array.from(retCard.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('查看回传'),
      )!;
      act(() => {
        expandBtn.click();
      });
      expect(retCard.textContent).toContain('收起');
      expect(retCard.textContent).toContain('修改了认证模块');

      const orphanMsgEl = mountNode(
        <MessageItem
          sessionId="s_origin"
          msg={{
            kind: 'user',
            id: 'u_orphan_ret',
            turnId: 9,
            text: `<session_link_return link_id="sl_orp_1" from_session="s_origin" from_title="Worker B">\n${retBody}\n</session_link_return>`,
            createdAt: 10,
          }}
        />,
      );
      expect(orphanMsgEl.textContent).not.toContain('<session_link_return');
      expect(orphanMsgEl.textContent).toContain('Worker B 已回传执行结果');
    } finally {
      useChatStore.setState({ settings: prevSettings, sessions: prevSessions } as never);
    }
  });

  it('hardens AuditCard MdLink/condensation/awaiting-exclusion, truncated XML fallback, read-only empty send, race/archived jump, and live unarchived unlock', async () => {
    const prevSettings = useChatStore.getState().settings;
    const prevSessions = useChatStore.getState().sessions;
    const prevRecords = useSessionLinkStore.getState().records;
    try {
      const { useRaceStore } = await import('../../store/raceStore');
      const prevRaceState = useRaceStore.getState();
      const openRaceSpy = vi.fn();
      const selectSpy = vi.fn();
      useChatStore.setState({
        settings: {
          ...(prevSettings ?? {}),
          language: 'zh',
          browser: { urlOpenPreference: 'internal' },
        } as never,
        homeView: 'dashboard',
        sessions: [
          baseSession('s1', 'Host S1'),
          baseSession('s2', 'Target Live', { archived: false }),
          baseSession('s_arch', 'Archived Target', { archived: true }),
          baseSession('s_side', 'Sidechat', { sidechat: true }),
          baseSession('s_race', 'Race Role', { raceId: 'race_99' }),
          baseSession('s_race_missing', 'Race Missing Snap', { raceId: 'race_missing' }),
        ],
        selectSession: selectSpy,
        requestSidebarReveal: vi.fn(),
        closeNavigationOverlays: vi.fn(),
      } as never);
      useRaceStore.setState({
        races: { race_99: { id: 'race_99', parentSessionId: 's1', sessions: {} } as never },
        openRace: openRaceSpy,
      } as never);
      useSessionLinkStore.setState({
        records: [
          {
            linkId: 'lnk_ret_done',
            sourceSessionId: 's1',
            sourceTitle: 'Host S1',
            targetSessionId: 's2',
            targetTitle: 'Target Live',
            mode: 'dispatch',
            awaitReturn: true,
            status: 'running', // Stale running status must never render awaiting spinner on returned notice
            createdAt: 1,
            updatedAt: 2,
            depth: 1,
            rootSessionId: 's1',
            via: 'ui',
          },
        ],
      });

      // 1) AuditCard: no awaiting tag on returned, MdLink handles web links (preventDefault + _blank), and summaryTruncated shows note
      const cardEl = mountNode(
        <SessionLinkAuditCard
          sessionId="s1"
          notice={{
            type: 'sessionLink',
            linkId: 'lnk_ret_done',
            action: 'returned',
            targetSessionId: 's2',
            targetTitle: 'Target Live',
            awaitReturn: true,
            summaryTruncated: true,
            summary: '结论见 [Docs](https://example.com) 与 `code()`。\n\n' + '明细 '.repeat(40),
          }}
        />,
      );
      expect(cardEl.textContent).not.toContain('等待回传');
      const expandBtn = Array.from(cardEl.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('查看回传'),
      )!;
      act(() => {
        expandBtn.click();
      });
      expect(cardEl.textContent).toContain('查看目标对话');
      expect(cardEl.textContent).toContain('中间部分已折叠');
      const link = cardEl.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')!;
      expect(link).toBeTruthy();
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noreferrer');
      const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true });
      act(() => {
        link.dispatchEvent(clickEv);
      });
      expect(clickEv.defaultPrevented).toBe(true);

      // 2) MessageItem recovers truncated unclosed <session_link_return> XML without exposing XML tags
      const truncMsgEl = mountNode(
        <MessageItem
          sessionId="s1"
          msg={{
            kind: 'user',
            id: 'u_trunc_1',
            turnId: 5,
            text: '<session_link_return link_id="sl_tr_1" from_session="s2" from_title="Target Live">\nPartial body cut mid-turn',
            createdAt: 50,
          }}
        />,
      );
      expect(truncMsgEl.textContent).not.toContain('<session_link_return');
      expect(truncMsgEl.textContent).toContain('Target Live 已回传执行结果');

      // 3) Sidechat origin cannot render broken jump button; Race origin opens race view; Archived skips reveal & opens
      const sideBadge = mountNode(
        <UserMessageFlagBadge
          sessionLink={{ version: 1, linkId: 'f_side', source: { sessionId: 's_side', title: 'Side' } }}
        />,
      );
      expect(sideBadge.querySelector('button')).toBeNull();

      const raceBadge = mountNode(
        <UserMessageFlagBadge
          sessionLink={{ version: 1, linkId: 'f_race', source: { sessionId: 's_race', title: 'Race Role' } }}
        />,
      );
      act(() => {
        raceBadge.querySelector('button')?.click();
      });
      expect(selectSpy).toHaveBeenCalledWith('s1', { restoreRace: false });
      expect(openRaceSpy).toHaveBeenCalledWith('race_99');

      // 3b) openLinkedSessionTarget passes { restoreRace: false }, skips reveal on archived/missing-race fallback, and distinguishes hidden vs deleted target
      const revealSpy = useChatStore.getState().requestSidebarReveal as ReturnType<typeof vi.fn>;
      revealSpy.mockClear();
      selectSpy.mockClear();
      expect(openLinkedSessionTarget('s2')).toBe(true);
      expect(selectSpy).toHaveBeenLastCalledWith('s2', { restoreRace: false });
      expect(revealSpy).toHaveBeenCalledWith('s2');

      revealSpy.mockClear();
      expect(openLinkedSessionTarget('s_arch')).toBe(true);
      expect(selectSpy).toHaveBeenLastCalledWith('s_arch', { restoreRace: false });
      expect(revealSpy).not.toHaveBeenCalled();

      const warnSpy = vi.spyOn(rlog, 'warn').mockImplementation(() => {});
      revealSpy.mockClear();
      expect(openLinkedSessionTarget('s_race_missing')).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        'chat',
        'sessionLink: race snapshot missing, fallback to session',
        { targetSessionId: 's_race_missing', raceId: 'race_missing' },
      );
      expect(selectSpy).toHaveBeenLastCalledWith('s_race_missing', { restoreRace: false });
      expect(revealSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();

      const hiddenTargetCard = mountNode(
        <SessionLinkAuditCard
          notice={{
            type: 'sessionLink',
            linkId: 'lnk_hidden_t',
            action: 'dispatched',
            targetSessionId: 's_side',
            targetTitle: 'Sidechat',
          }}
        />,
      );
      expect(hiddenTargetCard.textContent).toContain('目标不可跳转');

      const deletedTargetCard = mountNode(
        <SessionLinkAuditCard
          notice={{
            type: 'sessionLink',
            linkId: 'lnk_deleted_t',
            action: 'dispatched',
            targetSessionId: 's_nonexistent',
            targetTitle: 'Gone Chat',
          }}
        />,
      );
      expect(deletedTargetCard.textContent).toContain('目标对话已删除');

      const jumpableNoHandlerCard = mountNode(
        <SessionLinkAuditCard
          notice={{
            type: 'sessionLink',
            linkId: 'lnk_no_cb',
            action: 'dispatched',
            targetSessionId: 's2',
            targetTitle: 'Target Live',
          }}
        />,
      );
      expect(jumpableNoHandlerCard.textContent).not.toContain('目标对话已删除');

      selectSpy.mockClear();
      revealSpy.mockClear();
      const bubbleInlineEl = mountNode(
        <UserBubble
          sessionId="s1"
          msg={{
            kind: 'user',
            id: 'u_inline_sl',
            turnId: 6,
            text: `Compare ${makeSessionLinkMarker('sl_ub_1')} now`,
            createdAt: 60,
            sessionLinks: [
              { id: 'sl_ub_1', targetSessionId: 's2', targetTitle: 'Target Live', mode: 'read', readScope: 'recent_3' },
            ],
          }}
        />,
      );
      const inlineBtn = Array.from(bubbleInlineEl.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('Target Live'),
      );
      expect(inlineBtn).toBeTruthy();
      act(() => {
        inlineBtn?.click();
      });
      expect(selectSpy).toHaveBeenCalledWith('s2', { restoreRace: false });
      expect(revealSpy).toHaveBeenCalledWith('s2');

      const blockedRowEl = mountNode(
        <UserSessionLinkRow
          sessionLinks={[
            { id: 'sl_del_r', targetSessionId: 's_nonexistent', targetTitle: 'Gone Row', mode: 'read', readScope: 'recent_3' },
            { id: 'sl_side_r', targetSessionId: 's_side', targetTitle: 'Side Row', mode: 'read', readScope: 'recent_3' },
          ]}
          text="no markers"
        />,
      );
      expect(blockedRowEl.querySelectorAll('button')).toHaveLength(0);
      expect(blockedRowEl.textContent).toContain('Gone Row');
      expect(blockedRowEl.textContent).toContain('Side Row');
      expect(blockedRowEl.querySelectorAll('span.oc-sl-chip')).toHaveLength(2);

      const deletedInlineBubble = mountNode(
        <UserBubble
          sessionId="s1"
          msg={{
            kind: 'user',
            id: 'u_del_inline',
            turnId: 7,
            text: `Compare ${makeSessionLinkMarker('sl_ub_del')} now`,
            createdAt: 61,
            sessionLinks: [
              { id: 'sl_ub_del', targetSessionId: 's_nonexistent', targetTitle: 'Gone Inline', mode: 'read', readScope: 'recent_3' },
            ],
          }}
        />,
      );
      expect(
        Array.from(deletedInlineBubble.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes('Gone Inline'),
        ),
      ).toBeUndefined();
      expect(deletedInlineBubble.querySelector('span.oc-sl-chip')?.textContent).toContain('Gone Inline');

      // 4) Empty read-only send enriches prompt with buildImplicitSessionLinkPrompt (preserve marker + implicit text)
      const sendSpy = vi.fn(async () => 'sent' as const);
      useChatStore.setState({ deliverOrQueuePrompt: sendSpy } as never);
      const readChipRef = createRef<ChipInputHandle>();
      const readItem: SessionLinkDraftItem = {
        id: 'sl_ro_1',
        targetSessionId: 's2',
        targetTitle: 'Target Live',
        mode: 'read',
        readScope: 'recent_3',
      };
      mountNode(<ChipInput ref={readChipRef} value="" onChange={() => {}} placeholder="type" />);
      useSessionLinkStore.getState().setDraftLinks('s1', [readItem]);
      act(() => {
        readChipRef.current!.insertSessionLinkChip(readItem);
      });
      executeComposerSend({
        sessionId: 's1',
        archived: false,
        chipRef: readChipRef,
        text: '',
        attachments: [],
        selections: [],
        goalMode: false,
        inFlight: false,
        undoing: false,
        goalLiveEdit: false,
        ctxFull: false,
        injectable: false,
        setText: () => {},
        setAttachments: () => {},
        setGoalMode: () => {},
        setCtxFullOpen: () => {},
        collapseExpanded: () => {},
        sessionLinks: [readItem],
        t: (k) => String(k),
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const sentPayload = (sendSpy.mock.calls[0] as unknown[])[1] as { text: string; sessionLinks?: SessionLinkDraftItem[] };
      expect(sentPayload.text).toContain(makeSessionLinkMarker('sl_ro_1'));
      expect(sentPayload.text).toContain('引用的对话上下文');

      // 5) SessionLinkPopover uses live unarchived state even when draft item cached archived=true
      const updateSpy = vi.fn();
      const staleAnchor = document.createElement('button');
      document.body.appendChild(staleAnchor);
      const popRoot = mountNode(
        <SessionLinkPopover
          hostSessionId="s1"
          open={true}
          onOpenChange={() => {}}
          fallbackAnchorRef={{ current: staleAnchor }}
          item={{
            id: 'sl_stale_arch',
            targetSessionId: 's2', // Live store has archived=false!
            targetTitle: 'Target Live',
            mode: 'read',
            readScope: 'recent_3',
            archived: true,
          }}
          onUpdate={updateSpy}
          onRemove={() => {}}
        />,
      );
      const dispatchSegBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('直接派给目标执行'),
      );
      expect(dispatchSegBtn).toBeTruthy();
      act(() => {
        dispatchSegBtn?.click();
      });
      expect(updateSpy).toHaveBeenCalledWith('sl_stale_arch', { mode: 'dispatch', archived: false });
      expect(popRoot).toBeTruthy();

      useRaceStore.setState(prevRaceState);
    } finally {
      useChatStore.setState({ settings: prevSettings, sessions: prevSessions } as never);
      useSessionLinkStore.setState({ records: prevRecords });
    }
  });
});
