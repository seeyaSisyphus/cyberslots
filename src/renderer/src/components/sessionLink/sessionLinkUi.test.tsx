// @vitest-environment jsdom
/**
 * sessionLinkUi — 桌面端 SessionLink UI 组件与交互行为单元测试：
 * - `splitChipMarkers` 独立拆段 `⟦SL:id⟧` 且不混淆普通文件胶囊；
 * - `ChipInput` `@@` 与 `@` 互斥解析、插入 `[data-slid][data-link-id]` 胶囊、零原生 `title` 与点击回调；
 * - `ComposerDropZones` 双落区显示、读/派分流及已归档禁用派发；
 * - `SessionLinkPopover` 基于 `[data-link-id]` 动态锚定、范围切换与按回合加载/勾选；
 * - `SessionLinkAuditCard` / `SessionLinkCardBar` / `SessionLinkLoopRail` / `SettingsSessionLink` 关键渲染与交互。
 */

import { act, createRef, useState } from 'react';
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
import { expandSessionLinkDisplayText, makeSessionLinkMarker } from '@shared/sessionLinkChips';
import { buildSessionLinkSlice } from '@shared/sessionLinkSlice';
import { ENGINE_LABELS, type SessionMeta } from '@shared/types';
import { OutboxIpcTestDouble } from '../../../../../test/helpers/outboxIpcTestDouble';
import { splitChipMarkers } from '../../chipMarkers';
import { setI18nLang } from '../../i18nLang';
import { useChatStore } from '../../store/chatStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { useToastStore } from '../../store/toastStore';
import ChipInput, { type ChipInputHandle } from '../ChipInput';
import { SessionLinkSection } from '../SettingsSessionLink';
import { AtSessionMenu } from './AtSessionMenu';
import { ComposerDropZones, resolveComposerDropZone } from './ComposerDropZones';
import { SessionDragHandle } from './SessionDragHandle';
import { SessionLinkAuditCard } from './SessionLinkAuditCard';
import { SessionLinkCardBar } from './SessionLinkCardBar';
import { SessionLinkLoopRail } from './SessionLinkLoopRail';
import { SessionLinkPopover } from './SessionLinkPopover';
import { UserSessionLinkRow } from './UserSessionLinkRow';
import { applySessionLinkZoomHandover, type ZoomHandoverDraftStore } from '../../utils/sessionDrag';
import { executeComposerSend } from '../composer/composerSendAction';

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
    const dispatchBtns = Array.from(el.querySelectorAll('button')).filter((b) => b.textContent?.includes('⚡'));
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

    useChatStore.setState({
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
    expect(useChatStore.getState().selectSession).toHaveBeenCalledWith('s2');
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

    mountNode(<ControlledEditor />);
    act(() => {
      r8ChipRef.current!.insertSessionLinkChip(r8Link);
      r8ChipRef.current!.insertFileChip('sub.ts', '/sub.ts');
      r8ChipRef.current!.insertSelectionChip({ id: 'sel_sub', fileName: 'sub.ts', rangeLabel: '1-2', path: '/sub.ts' });
      r8ChipRef.current!.insertTextAtCaret('Run dispatch');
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
      r8ChipRef.current!.insertTextAtCaret('Followup');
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
  });
});
