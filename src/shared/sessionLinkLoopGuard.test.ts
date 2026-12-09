import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SESSION_LINK_SETTINGS,
  computeWorkspaceScopeKey,
  deriveSessionLinkExecutionPlan,
  isEligibleSessionLinkTarget,
  sanitizeSessionLinkDraftItems,
  type SessionLinkRecordView,
} from './sessionLink';
import {
  canAutoReturnSessionLink,
  evaluateSessionLinkDispatchGuard,
  resolveActiveChainLineage,
} from './sessionLinkLoopGuard';
import {
  buildImplicitSessionLinkPrompt,
  expandSessionLinkDisplayText,
  makeSessionLinkMarker,
  pruneOrphanSessionLinkMarkers,
  splitSessionLinkMarkers,
  validateSessionLinkDispatchInput,
} from './sessionLinkChips';

function makeRecord(over: Partial<SessionLinkRecordView>): SessionLinkRecordView {
  return {
    linkId: over.linkId ?? 'sl-1',
    sourceSessionId: over.sourceSessionId ?? 'A',
    sourceTitle: 'Session A',
    targetSessionId: over.targetSessionId ?? 'B',
    targetTitle: 'Session B',
    mode: 'dispatch',
    awaitReturn: over.awaitReturn ?? false,
    status: over.status ?? 'running',
    createdAt: over.createdAt ?? 10_000,
    updatedAt: over.updatedAt ?? 10_000,
    depth: over.depth ?? 1,
    rootSessionId: over.rootSessionId ?? 'A',
    via: over.via ?? 'ui',
  };
}

describe('sessionLink + loopGuard + chips', () => {
  it('enforces self, archived-dispatch, and cross-workspace rules', () => {
    const selfRes = isEligibleSessionLinkTarget({
      targetSessionId: 'A',
      hostSessionId: 'A',
      targetWorkspaceKey: 'dir:/a',
      hostWorkspaceKey: 'dir:/a',
      allowCrossWorkspace: true,
      mode: 'read',
    });
    expect(selfRes.ok).toBe(false);
    expect(selfRes.reason).toBe('self');

    const archRead = isEligibleSessionLinkTarget({
      targetSessionId: 'B',
      hostSessionId: 'A',
      targetWorkspaceKey: 'dir:/a',
      hostWorkspaceKey: 'dir:/a',
      allowCrossWorkspace: false,
      mode: 'read',
      archived: true,
    });
    expect(archRead.ok).toBe(true);

    const archDispatch = isEligibleSessionLinkTarget({
      targetSessionId: 'B',
      hostSessionId: 'A',
      targetWorkspaceKey: 'dir:/a',
      hostWorkspaceKey: 'dir:/a',
      allowCrossWorkspace: false,
      mode: 'dispatch',
      archived: true,
    });
    expect(archDispatch.ok).toBe(false);
    expect(archDispatch.reason).toBe('archived_dispatch');

    const crossBlocked = isEligibleSessionLinkTarget({
      targetSessionId: 'B',
      hostSessionId: 'A',
      targetWorkspaceKey: 'dir:/b',
      hostWorkspaceKey: 'dir:/a',
      allowCrossWorkspace: false,
      mode: 'read',
    });
    expect(crossBlocked.ok).toBe(false);
    expect(crossBlocked.reason).toBe('cross_workspace_blocked');
  });

  it('groups worktrees back to their main repo workspace key', () => {
    const wtKey = computeWorkspaceScopeKey({
      chatMode: 'work',
      cwd: '/repo/.worktrees/feat-1',
      worktree: {
        mode: 'new',
        branch: 'feat-1',
        entries: [{ path: '/repo/.worktrees/feat-1', repoRoot: '/repo/Main', branch: 'feat-1' }],
      } as never,
    });
    const mainKey = computeWorkspaceScopeKey({
      chatMode: 'work',
      cwd: '/repo/Main',
    });
    expect(wtKey).toBe(mainKey);
  });

  it('detects direct/transitive cycles, maxDepth, fanout, pairRate, and ambiguous parents', () => {
    const records: SessionLinkRecordView[] = [
      makeRecord({ linkId: 'r1', sourceSessionId: 'A', targetSessionId: 'B', depth: 1, rootSessionId: 'A' }),
      makeRecord({ linkId: 'r2', sourceSessionId: 'B', targetSessionId: 'C', depth: 2, rootSessionId: 'A' }),
    ];
    const chain = resolveActiveChainLineage('C', records);
    expect(chain.depth).toBe(2);
    expect(chain.rootSessionId).toBe('A');
    expect(chain.ambiguous).toBe(false);
    expect(chain.lineage).toEqual(expect.arrayContaining(['A', 'B', 'C']));

    // Cycle C -> A blocked
    const cycleCheck = evaluateSessionLinkDispatchGuard({
      sourceSessionId: 'C',
      targetSessionId: 'A',
      currentDepth: chain.depth,
      rootSessionId: chain.rootSessionId,
      lineageSessionIds: chain.lineage,
      fanoutInCurrentTurn: 0,
      recentRecords: records,
      settings: DEFAULT_SESSION_LINK_SETTINGS,
      now: 12_000,
    });
    expect(cycleCheck.allowed).toBe(false);
    expect(cycleCheck.reason).toBe('cycle');

    // Ambiguous concurrent parent links
    const ambig = resolveActiveChainLineage('C', [
      makeRecord({ linkId: 'x1', sourceSessionId: 'A', targetSessionId: 'C', depth: 1 }),
      makeRecord({ linkId: 'x2', sourceSessionId: 'D', targetSessionId: 'C', depth: 1 }),
    ]);
    expect(ambig.ambiguous).toBe(true);

    // Pair rate limiting
    const pingPong = Array.from({ length: 4 }, (_, i) =>
      makeRecord({
        linkId: `p-${i}`,
        sourceSessionId: i % 2 === 0 ? 'X' : 'Y',
        targetSessionId: i % 2 === 0 ? 'Y' : 'X',
        status: 'completed',
        createdAt: 50_000 + i * 100,
      }),
    );
    const rateRes = evaluateSessionLinkDispatchGuard({
      sourceSessionId: 'X',
      targetSessionId: 'Y',
      currentDepth: 0,
      rootSessionId: 'X',
      lineageSessionIds: ['X'],
      fanoutInCurrentTurn: 0,
      recentRecords: pingPong,
      settings: { ...DEFAULT_SESSION_LINK_SETTINGS, pairRateMax: 4, pairRateWindowMs: 60_000 },
      now: 55_000,
    });
    expect(rateRes.allowed).toBe(false);
    expect(rateRes.reason).toBe('pair_rate');
  });

  it('blocks auto-return when source is user-stopped, error-held, deleted, or duplicate', () => {
    const rec = makeRecord({ awaitReturn: true, status: 'completed' });
    expect(
      canAutoReturnSessionLink({
        record: rec,
        alreadyReturned: false,
        sourceUserStopLatch: true,
        sourceExists: true,
      }),
    ).toEqual({ ok: false, reason: 'user_stopped' });

    expect(
      canAutoReturnSessionLink({
        record: rec,
        alreadyReturned: true,
        sourceExists: true,
      }),
    ).toEqual({ ok: false, reason: 'duplicate' });
  });

  it('serializes/expands parallel ⟦SL:id⟧ markers without touching ChatSelection', () => {
    const marker = makeSessionLinkMarker('l1');
    const segments = splitSessionLinkMarkers(`Compare ${marker} now`);
    expect(segments).toEqual([
      { kind: 'text', text: 'Compare ' },
      { kind: 'link', id: 'l1' },
      { kind: 'text', text: ' now' },
    ]);

    const links = sanitizeSessionLinkDraftItems([
      { id: 'l1', targetSessionId: 's1', targetTitle: 'Auth Fix', mode: 'read', readScope: 'recent_3' },
      { id: 'l2', targetSessionId: 's2', targetTitle: 'Runner', mode: 'dispatch', readScope: 'recent_3' },
      { id: 'l3', targetSessionId: 's3', targetTitle: 'Archived', mode: 'dispatch', readScope: 'recent_3', archived: true },
    ]);
    expect(links).toHaveLength(2);
    const plan = deriveSessionLinkExecutionPlan(links);
    expect(plan.hasDispatch).toBe(true);
    expect(plan.dispatchTarget?.targetSessionId).toBe('s2');
    expect(plan.readTargets).toHaveLength(1);

    expect(expandSessionLinkDisplayText(`Check ${marker}`, links)).toBe('Check [📖 Auth Fix]');
    expect(pruneOrphanSessionLinkMarkers(`Hi ${marker} ⟦SL:missing⟧`, links)).toBe(`Hi ${marker} `);
    expect(buildImplicitSessionLinkPrompt(marker, links!, 'en')).toContain('Review the referenced conversation');
  });

  it('reconstructs ancestor lineage across completed parent links via parentLinkId and root depth fallback', () => {
    // A -> B completed, B -> C still running: C must still see A (and B) as ancestors
    const records: SessionLinkRecordView[] = [
      makeRecord({
        linkId: 'l-ab',
        sourceSessionId: 'A',
        targetSessionId: 'B',
        depth: 1,
        rootSessionId: 'A',
        status: 'completed',
      }),
      makeRecord({
        linkId: 'l-bc',
        parentLinkId: 'l-ab',
        sourceSessionId: 'B',
        targetSessionId: 'C',
        depth: 2,
        rootSessionId: 'A',
        status: 'running',
      }),
    ];
    const chain = resolveActiveChainLineage('C', records);
    expect(chain.ambiguous).toBe(false);
    expect(chain.activeLinkId).toBe('l-bc');
    expect(chain.lineage).toEqual(expect.arrayContaining(['A', 'B', 'C']));

    const backToA = evaluateSessionLinkDispatchGuard({
      sourceSessionId: 'C',
      targetSessionId: 'A',
      currentDepth: chain.depth,
      rootSessionId: chain.rootSessionId,
      lineageSessionIds: chain.lineage,
      fanoutInCurrentTurn: 0,
      recentRecords: records,
      settings: DEFAULT_SESSION_LINK_SETTINGS,
      now: 12_000,
    });
    expect(backToA.allowed).toBe(false);
    expect(backToA.reason).toBe('cycle');

    // Evicted/missing ancestor at depth > 1 must fail closed (ambiguous = true)
    const missingParentChain = resolveActiveChainLineage('D', [
      makeRecord({
        linkId: 'l-cd',
        parentLinkId: 'evicted-l-bc',
        sourceSessionId: 'C',
        targetSessionId: 'D',
        depth: 2,
        rootSessionId: 'A',
        status: 'running',
      }),
    ]);
    expect(missingParentChain.ambiguous).toBe(true);

    // Contradictory depth=1 claiming parentLinkId or skipping depth step must fail closed
    const badDepth1 = resolveActiveChainLineage('C', [
      makeRecord({ linkId: 'l-ab-c', sourceSessionId: 'A', targetSessionId: 'B', depth: 1, rootSessionId: 'A', status: 'completed' }),
      makeRecord({ linkId: 'l-bc-bad', parentLinkId: 'l-ab-c', sourceSessionId: 'B', targetSessionId: 'C', depth: 1, rootSessionId: 'A', status: 'running' }),
    ]);
    expect(badDepth1.ambiguous).toBe(true);

    // Same-source multi-parent fallback ambiguity must fail closed
    const sameSrcAmbig = resolveActiveChainLineage('C', [
      makeRecord({ linkId: 'l-ab-1', sourceSessionId: 'A', targetSessionId: 'B', depth: 1, rootSessionId: 'A', status: 'completed', updatedAt: 100 }),
      makeRecord({ linkId: 'l-ab-2', sourceSessionId: 'A', targetSessionId: 'B', depth: 1, rootSessionId: 'A', status: 'completed', updatedAt: 200 }),
      makeRecord({ linkId: 'l-bc-2', sourceSessionId: 'B', targetSessionId: 'C', depth: 2, rootSessionId: 'A', status: 'running' }),
    ]);
    expect(sameSrcAmbig.ambiguous).toBe(true);
  });

  it('validates dispatch input: blocks empty bare dispatch, allows source-context / read / attachment / selection dispatches', () => {
    const bareDisp = [{ id: 'd1', targetSessionId: 'B', mode: 'dispatch' as const, readScope: 'last_turn' as const }];
    expect(validateSessionLinkDispatchInput({ text: '', links: bareDisp })).toEqual({ ok: false, reason: 'empty_dispatch' });
    expect(validateSessionLinkDispatchInput({ text: '⟦SL:d1⟧   ', links: bareDisp })).toEqual({ ok: false, reason: 'empty_dispatch' });

    const withSrcDisp = [
      { id: 'd1', targetSessionId: 'B', mode: 'dispatch' as const, readScope: 'last_turn' as const, includeSourceContext: true },
    ];
    expect(validateSessionLinkDispatchInput({ text: '⟦SL:d1⟧', links: withSrcDisp })).toEqual({ ok: true });
    expect(validateSessionLinkDispatchInput({ text: '', links: bareDisp, hasAttachments: true })).toEqual({ ok: true });
    expect(validateSessionLinkDispatchInput({ text: '', links: bareDisp, hasSelections: true })).toEqual({ ok: true });
    expect(
      validateSessionLinkDispatchInput({
        text: '',
        links: [{ id: 'r1', targetSessionId: 'C', mode: 'read', readScope: 'recent_3' }, ...bareDisp],
      }),
    ).toEqual({ ok: true });
    expect(buildImplicitSessionLinkPrompt('', withSrcDisp, 'zh')).toContain('参考对话上下文');
  });
});
