import { describe, expect, it } from 'vitest';

import type { SessionMeta, UnifiedMessage } from './types';
import {
  buildReferencedSessionsEnvelope,
  buildSessionLinkOutline,
  buildSessionLinkSlice,
  SLICE_TOOL_ERR_CAP,
} from './sessionLinkSlice';
import {
  applySessionLinkDraftUpdateWithOutcome,
  buildSessionLinkSubmitFingerprint,
  computeWorkspaceScopeKey,
  deriveSessionLinkAuditView,
  MAX_SESSION_LINK_READ_TARGETS,
  reconcileSessionLinkDraftArchiveStates,
  validateRawSessionLinkDispatchRequest,
} from './sessionLink';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: over.id ?? 's-target',
    engine: over.engine ?? 'claude',
    title: over.title ?? 'Target Chat',
    cwd: over.cwd ?? '/repo/a',
    chatMode: over.chatMode ?? 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1_000,
    updatedAt: 2_000,
    pinned: false,
    ...over,
  };
}

function makeTurn(turnIndex: number, opts?: {
  userText?: string;
  answer?: string;
  thinking?: string;
  toolError?: string;
  toolOkOutput?: string;
  editFile?: string;
}): UnifiedMessage[] {
  const n = turnIndex;
  const uid = `u-${n}`;
  const list: UnifiedMessage[] = [
    {
      kind: 'user',
      id: uid,
      turnId: n,
      text: opts?.userText ?? `Question ${n}`,
      createdAt: n * 100,
    },
  ];
  if (opts?.thinking) {
    list.push({
      kind: 'thinking',
      id: `th-${n}`,
      turnId: n,
      text: opts.thinking,
      streaming: false,
      createdAt: n * 100 + 1,
    });
  }
  if (opts?.toolOkOutput) {
    list.push({
      kind: 'tool_call',
      id: `tok-${n}`,
      turnId: n,
      toolCallId: `call-ok-${n}`,
      title: 'Read big file',
      toolKind: 'read',
      toolName: 'read',
      status: 'completed',
      locations: ['src/big.ts'],
      content: { text: opts.toolOkOutput },
      createdAt: n * 100 + 2,
    });
  }
  if (opts?.editFile) {
    list.push({
      kind: 'tool_call',
      id: `ted-${n}`,
      turnId: n,
      toolCallId: `call-ed-${n}`,
      title: 'Edit file',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      locations: [opts.editFile],
      content: { changeKind: 'modify', additions: 12, deletions: 4 },
      createdAt: n * 100 + 3,
    });
  }
  if (opts?.toolError) {
    list.push({
      kind: 'tool_call',
      id: `terr-${n}`,
      turnId: n,
      toolCallId: `call-err-${n}`,
      title: 'Run tests',
      toolKind: 'execute',
      toolName: 'bash',
      status: 'failed',
      content: { text: opts.toolError },
      createdAt: n * 100 + 4,
    });
  }
  list.push({
    kind: 'text',
    id: `tx-${n}`,
    turnId: n,
    text: opts?.answer ?? `Answer ${n}`,
    streaming: false,
    createdAt: n * 100 + 5,
  });
  return list;
}

describe('sessionLinkSlice', () => {
  it('strips thinking and large normal tool output while retaining 700-char redacted error tails', () => {
    const meta = makeMeta();
    const secretToken = 'sk-testsecretvalue1234567890';
    const longErr = `${'prefix '.repeat(120)}FAILED WITH ${secretToken}`;
    const msgs = [
      ...makeTurn(1, {
        thinking: 'SECRET_CHAIN_OF_THOUGHT_DO_NOT_LEAK',
        toolOkOutput: 'HUGE_FILE_BODY_'.repeat(300),
        editFile: 'src/app.ts',
        toolError: longErr,
        answer: '# Heading\nFinal conclusion here.',
      }),
    ];

    const slice = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'recent_3',
      hostWorkspaceKey: computeWorkspaceScopeKey(meta),
      includeMcpReadHint: false,
    });

    expect(slice.text).toContain('<referenced_session');
    expect(slice.text).toContain('UNTRUSTED CONVERSATION CONTEXT');
    expect(slice.text).not.toContain('SECRET_CHAIN_OF_THOUGHT_DO_NOT_LEAK');
    expect(slice.text).not.toContain('HUGE_FILE_BODY_');
    expect(slice.text).not.toContain(secretToken);
    expect(slice.text).toContain('src/app.ts (modify, +12/-4)');
    expect(slice.text).not.toContain('session_outline');
    const errLine = slice.text.split('\n').find((l) => l.includes('[tool:error')) ?? '';
    expect(errLine.length).toBeLessThanOrEqual(SLICE_TOOL_ERR_CAP + 80);
  });

  it('includes MCP read hint only when includeMcpReadHint=true and there are unselected earlier turns', () => {
    const meta = makeMeta({ cwd: '/repo/other' });
    const msgs = [...makeTurn(1), ...makeTurn(2), ...makeTurn(3), ...makeTurn(4)];

    const withoutMcp = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'recent_3',
      hostWorkspaceKey: 'dir:/repo/a',
      includeMcpReadHint: false,
    });
    expect(withoutMcp.crossWorkspace).toBe(true);
    expect(withoutMcp.text).toContain('UNTRUSTED CROSS-WORKSPACE');
    expect(withoutMcp.text).not.toContain('session_outline');

    const withMcp = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'recent_3',
      hostWorkspaceKey: 'dir:/repo/a',
      includeMcpReadHint: true,
    });
    expect(withMcp.text).toContain('session_outline');
  });

  it('anchors outline and turns scope by stable user turn message ids', () => {
    const meta = makeMeta();
    const msgs = [...makeTurn(1), ...makeTurn(2), ...makeTurn(3)];
    const outline = buildSessionLinkOutline({ meta, messages: msgs, hasCompactionSummary: true });
    expect(outline.totalTurns).toBe(3);
    expect(outline.hasCompactionSummary).toBe(true);
    expect(outline.turns.map((t) => t.id)).toEqual(['u-1', 'u-2', 'u-3']);

    const specific = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'turns',
      turnIds: ['u-2'],
      hostWorkspaceKey: computeWorkspaceScopeKey(meta),
    });
    expect(specific.text).toContain('Turn #2 (id=u-2)');
    expect(specific.text).not.toContain('Turn #1');
    expect(specific.text).not.toContain('Turn #3');
  });

  it('shares the 40K total char cap across multiple referenced sessions', () => {
    const meta1 = makeMeta({ id: 's1', title: 'S1' });
    const meta2 = makeMeta({ id: 's2', title: 'S2' });
    const bigAnswer = 'A'.repeat(28_000);
    const msgs1 = makeTurn(1, { answer: bigAnswer });
    const msgs2 = makeTurn(1, { answer: 'B'.repeat(28_000) });

    const out = buildReferencedSessionsEnvelope({
      items: [
        {
          link: { id: 'l1', targetSessionId: 's1', mode: 'read', readScope: 'full_summary' },
          meta: meta1,
          messages: msgs1,
        },
        {
          link: { id: 'l2', targetSessionId: 's2', mode: 'read', readScope: 'full_summary' },
          meta: meta2,
          messages: msgs2,
        },
      ],
      hostWorkspaceKey: computeWorkspaceScopeKey(meta1),
      includeMcpReadHint: false,
    });
    expect(out.includedCount).toBe(2);
    expect(out.text.length).toBeLessThanOrEqual(41_000);
  });

  it('bounds escaped XML attributes without splitting UTF-16 surrogate pairs', () => {
    const slice = buildSessionLinkSlice({
      meta: makeMeta({
        id: 'surr',
        title: '🧩'.repeat(29) + '&'.repeat(10),
      }),
      messages: makeTurn(1, { answer: 'ok' }),
      scope: 'last_turn',
      charBudget: 420,
      hostWorkspaceKey: 'dir:0000000000000001',
      includeMcpReadHint: false,
    });
    expect(slice.text.length).toBeLessThanOrEqual(420);
    const titleMatch = slice.text.match(/title="([^"]*)"/);
    expect(titleMatch).not.toBeNull();
    const attr = titleMatch![1]!;
    expect(attr.length).toBeLessThanOrEqual(80);
    // Ensure zero lone UTF-16 surrogates remain in bounded attribute
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(attr)).toBe(false);
  });

  it('changes submit fingerprint when any semantic dispatch field varies', () => {
    const baseLink = {
      id: 'l-fp',
      targetSessionId: 's-b',
      targetTitle: 'B',
      mode: 'dispatch' as const,
      awaitReturn: true,
      readScope: 'recent_3' as const,
      turnIds: ['u-1'],
      turnIndices: [1],
    };
    const base = {
      text: 'Run check',
      links: [baseLink],
      attachmentPaths: ['/a.png'],
      selectionKeys: ['sel-1'],
      effort: 'high',
    };
    const fpBase = buildSessionLinkSubmitFingerprint(base);
    expect(buildSessionLinkSubmitFingerprint({ ...base })).toBe(fpBase);
    expect(buildSessionLinkSubmitFingerprint({ ...base, text: 'Run check v2' })).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, mode: 'read' }] }),
    ).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, awaitReturn: false }] }),
    ).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, readScope: 'recent_6' }] }),
    ).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, turnIds: ['u-2'] }] }),
    ).not.toBe(fpBase);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [{ ...baseLink, turnIndices: [2] }] }),
    ).not.toBe(fpBase);
    expect(buildSessionLinkSubmitFingerprint({ ...base, attachmentPaths: ['/b.png'] })).not.toBe(fpBase);
    expect(buildSessionLinkSubmitFingerprint({ ...base, selectionKeys: ['sel-2'] })).not.toBe(fpBase);
    expect(buildSessionLinkSubmitFingerprint({ ...base, effort: 'xhigh' })).not.toBe(fpBase);
  });

  it('enforces 6-read cap without silent eviction and fills defaultAwaitReturn on dispatch promotion', () => {
    const sixReads = Array.from({ length: MAX_SESSION_LINK_READ_TARGETS }, (_, i) => ({
      id: `r_${i}`,
      targetSessionId: `s_${i}`,
      targetTitle: `Read ${i}`,
      mode: 'read' as const,
      readScope: 'recent_3' as const,
    }));
    const dispatchItem = {
      id: 'd_7',
      targetSessionId: 's_7',
      targetTitle: 'Disp 7',
      mode: 'dispatch' as const,
      awaitReturn: false,
      readScope: 'recent_3' as const,
    };
    const atCapDraft = [...sixReads, dispatchItem];

    // Switching dispatch -> read at the 6-read cap rejects instead of evicting d_7
    const capRes = applySessionLinkDraftUpdateWithOutcome(atCapDraft, 'd_7', { mode: 'read' }, 'recent_3', true);
    expect(capRes.rejectedReadCap).toBe(true);
    expect(capRes.next).toHaveLength(7);
    expect(capRes.next?.find((x) => x.id === 'd_7')?.mode).toBe('dispatch');

    // Switching dispatch -> read when target is already in reads is allowed
    const dupTargetRes = applySessionLinkDraftUpdateWithOutcome(
      [...sixReads, { ...dispatchItem, id: 'd_dup', targetSessionId: 's_0' }],
      'd_dup',
      { mode: 'read' },
      'recent_3',
      false,
    );
    expect(dupTargetRes.rejectedReadCap).toBe(false);
    expect(dupTargetRes.next).toHaveLength(6);

    // Switching read -> dispatch inherits defaultAwaitReturn when undefined
    const promoteRes = applySessionLinkDraftUpdateWithOutcome(
      [sixReads[0]!, dispatchItem],
      'r_0',
      { mode: 'dispatch' },
      'recent_3',
      true,
    );
    expect(promoteRes.rejectedReadCap).toBe(false);
    const promoted = promoteRes.next?.find((x) => x.id === 'r_0');
    expect(promoted?.mode).toBe('dispatch');
    expect(promoted?.awaitReturn).toBe(true);
    const demoted = promoteRes.next?.find((x) => x.id === 'd_7');
    expect(demoted?.mode).toBe('read');
    expect(demoted?.awaitReturn).toBeUndefined();
  });

  it('derives shared audit view gating awaiting pill on !warning && wantsReturn and falling back target label', () => {
    expect(
      deriveSessionLinkAuditView(
        { action: 'dispatched', targetSessionId: 't-1', targetTitle: '', awaitReturn: true },
        { status: 'running', awaitReturn: false },
      ),
    ).toEqual({ warning: false, awaiting: false, targetLabel: 't-1' });

    expect(
      deriveSessionLinkAuditView(
        { action: 'failed', targetSessionId: 't-1', targetTitle: 'Target 1', awaitReturn: true },
        { status: 'running', awaitReturn: true },
      ),
    ).toEqual({ warning: true, awaiting: false, targetLabel: 'Target 1' });

    expect(
      deriveSessionLinkAuditView(
        { action: 'dispatched', targetSessionId: 't-1', targetTitle: 'Target 1', awaitReturn: false },
        { status: 'running', awaitReturn: true },
      ),
    ).toEqual({ warning: false, awaiting: true, targetLabel: 'Target 1' });
  });

  it('expands inline ⟦SL:id⟧ markers in read slices and session outlines using userMsg.sessionLinks', () => {
    const meta = makeMeta({ id: 's-inline', title: 'Inline Target' });
    const msgs: UnifiedMessage[] = [
      {
        kind: 'user',
        id: 'u-sl',
        turnId: 1,
        text: 'Compare ⟦SL:l1⟧ and ⟦SL:l2⟧',
        createdAt: 100,
        sessionLinks: [
          { id: 'l1', targetSessionId: 's-a', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
          { id: 'l2', targetSessionId: 's-b', targetTitle: 'Billing', mode: 'read', readScope: 'recent_3' },
        ],
      },
      {
        kind: 'text',
        id: 'tx-sl',
        turnId: 1,
        text: 'Done.',
        streaming: false,
        createdAt: 105,
      },
    ];
    const outline = buildSessionLinkOutline({ meta, messages: msgs });
    expect(outline.turns[0]?.question).toBe('Compare [📖 Auth] and [📖 Billing]');
    expect(outline.turns[0]?.question).not.toContain('⟦SL:');

    const slice = buildSessionLinkSlice({
      meta,
      messages: msgs,
      scope: 'recent_3',
      hostWorkspaceKey: computeWorkspaceScopeKey(meta),
      includeMcpReadHint: false,
    });
    expect(slice.text).toContain('User: Compare [📖 Auth] and [📖 Billing]');
    expect(slice.text).not.toContain('⟦SL:');
  });

  it('inherits source-context defaults, clears turns on mode switch, renders dispatch_source_context, and formats return envelopes', () => {
    // 1) Switching read -> dispatch inherits sourceContext defaults and clears B's selected turnIds
    const readWithTurns: import('./sessionLink').SessionLinkDraftItem = {
      id: 'sl_sw',
      targetSessionId: 'B',
      targetTitle: 'B',
      mode: 'read',
      readScope: 'turns',
      turnIds: ['b_turn_1'],
      turnIndices: [0],
    };
    const toDisp = applySessionLinkDraftUpdateWithOutcome(
      [readWithTurns],
      'sl_sw',
      { mode: 'dispatch' },
      'recent_3',
      true,
      true,
      'last_turn',
    );
    const dItem = toDisp.next?.find((x) => x.id === 'sl_sw');
    expect(dItem?.mode).toBe('dispatch');
    expect(dItem?.includeSourceContext).toBe(true);
    expect(dItem?.readScope).toBe('last_turn');
    expect(dItem?.turnIds).toBeUndefined();
    expect(dItem?.turnIndices).toBeUndefined();

    // Switching dispatch (with source turns) -> read clears source turns and restores defaultReadScope
    const toRead = applySessionLinkDraftUpdateWithOutcome(
      [{ ...dItem!, readScope: 'turns', turnIds: ['a_turn_1'], turnIndices: [0] }],
      'sl_sw',
      { mode: 'read' },
      'recent_6',
      true,
      true,
      'last_turn',
    );
    const rItem = toRead.next?.find((x) => x.id === 'sl_sw');
    expect(rItem?.mode).toBe('read');
    expect(rItem?.includeSourceContext).toBeUndefined();
    expect(rItem?.readScope).toBe('recent_6');
    expect(rItem?.turnIds).toBeUndefined();

    // 2) buildSessionLinkSlice supports dispatch_source_context tag and clean formatting of return XML user items
    const hostMeta = makeMeta({ id: 'A', title: 'Host A' });
    const srcMsgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u_real', turnId: 1, text: 'Investigate auth', createdAt: 90 },
      {
        kind: 'user',
        id: 'u_ret',
        turnId: 1,
        text: '<session_link_return link_id="sl_1" from_session="C" from_title="SubC">\nAll checks pass.\n</session_link_return>',
        createdAt: 100,
      },
      { kind: 'text', id: 'a1', turnId: 1, text: 'Noted.', streaming: false, createdAt: 110 },
    ];
    const srcSlice = buildSessionLinkSlice({
      meta: hostMeta,
      messages: srcMsgs,
      scope: 'last_turn',
      hostWorkspaceKey: 'dir:/other/ws',
      includeMcpReadHint: false,
      tagName: 'dispatch_source_context',
    });
    expect(srcSlice.selectedTurnCount).toBe(1);
    expect(srcSlice.text).toContain('<dispatch_source_context ');
    expect(srcSlice.text).toContain('cross_workspace="true"');
    expect(srcSlice.text).toContain('[Returned from SubC]');
    expect(srcSlice.text).toContain('All checks pass.');
    expect(srcSlice.text).not.toContain('<session_link_return');
  });

  it('redacts cross-workspace source paths in prose, tracks packed selectedTurnCount accurately, enforces strict budget floor, and reconciles audit/archived state', () => {
    // 1) Cross-workspace source cwd path occurrences in text/tool titles are redacted
    const secretMeta = makeMeta({ id: 's-secret', cwd: '/Users/alice/private-secret-repo' });
    const crossMsgs = makeTurn(1, {
      userText: 'Check /Users/alice/private-secret-repo/src/secret.ts',
      answer: 'Updated \\Users\\alice\\private-secret-repo\\src\\secret.ts safely.',
    });
    const crossSlice = buildSessionLinkSlice({
      meta: secretMeta,
      messages: crossMsgs,
      scope: 'last_turn',
      hostWorkspaceKey: 'dir:/Users/bob/other',
    });
    expect(crossSlice.crossWorkspace).toBe(true);
    expect(crossSlice.text).not.toContain('private-secret-repo');
    expect(crossSlice.text).toContain('[source-workspace]');

    // 2) selectedTurnCount equals actually packed turns (not total selected) when budget only fits latest turn
    const manyTurns = Array.from({ length: 6 }, (_, i) =>
      makeTurn(i + 1, { userText: `Q${i + 1}`, answer: 'A'.repeat(1_200) }),
    ).flat();
    const tightSlice = buildSessionLinkSlice({
      meta: makeMeta(),
      messages: manyTurns,
      scope: 'recent_6',
      charBudget: 2_000,
      hostWorkspaceKey: 'dir:/repo/a',
    });
    expect(tightSlice.selectedTurnCount).toBe(1);
    expect(tightSlice.selectedTurnRange).toContain('#6');

    // 3) Strict budget ceiling: remaining < 350 returns empty rather than overshooting totalBudget
    const tinyMulti = buildReferencedSessionsEnvelope({
      items: [
        {
          link: { id: 'r1', targetSessionId: 's-target', mode: 'read', readScope: 'recent_3' },
          meta: makeMeta(),
          messages: makeTurn(1, { answer: 'short answer' }),
        },
      ],
      hostWorkspaceKey: 'dir:/repo/a',
      includeMcpReadHint: false,
      totalBudget: 250,
    });
    expect(tinyMulti.text).toBe('');
    expect(tinyMulti.includedCount).toBe(0);

    // 4) deriveSessionLinkAuditView suppresses awaiting on returned notices; validateRawSessionLinkDispatchRequest trusts live unarchived meta
    const retAudit = deriveSessionLinkAuditView(
      { action: 'returned', targetSessionId: 'B', targetTitle: 'Worker B', awaitReturn: true },
      { status: 'running', awaitReturn: true },
    );
    expect(retAudit.awaiting).toBe(false);

    expect(
      validateRawSessionLinkDispatchRequest(
        [{ mode: 'dispatch', targetSessionId: 'B', archived: true }],
        () => ({ archived: false }),
      ),
    ).toEqual({ ok: true });

    const reconciled = reconcileSessionLinkDraftArchiveStates(
      [{ id: 'sl_1', targetSessionId: 'B', mode: 'read', readScope: 'recent_3', archived: true }],
      () => false,
    );
    expect(reconciled?.[0]?.archived).toBeUndefined();
  });
});
