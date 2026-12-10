import { describe, expect, it } from 'vitest';

import { MCP_TOOL_SUPPORT } from './domain/engine';
import {
  applySessionLinkDraftUpdate,
  applySessionLinkDraftUpdateWithOutcome,
  buildSessionLinkDispatchModelEnvelope,
  buildSessionLinkSubmitFingerprint,
  computeWorkspaceScopeKey,
  createSessionLinkDraftFromCandidate,
  createSessionLinkDraftId,
  DEFAULT_SESSION_LINK_SETTINGS,
  deriveSessionLinkAuditView,
  deriveSessionLinkExecutionPlan,
  formatSessionLinkChipScopeTag,
  formatSessionLinkFlagLabel,
  hasDispatchSessionLinkItems,
  isEligibleSessionLinkTarget,
  isSessionHiddenFromLinkCatalog,
  isSessionLinkMcpCapable,
  previewSessionText,
  pruneTargetFromSessionLinkDrafts,
  reconcileSessionLinkDraftArchiveStates,
  sanitizeSessionLinkDefaultReadScope,
  sanitizeSessionLinkDraftItem,
  sanitizeSessionLinkDraftItems,
  sanitizeSessionLinkPromptMeta,
  sanitizeSessionLinkReadScope,
  sanitizeSessionLinkSettings,
  sanitizeSessionLinkSystemNotice,
  sessionKindForMeta,
  shouldRotateSessionLinkNonce,
  validateRawSessionLinkDispatchRequest,
  type SessionLinkDraftItem,
} from './sessionLink';

function link(over: Partial<SessionLinkDraftItem> = {}): SessionLinkDraftItem {
  return {
    id: 'sl_1',
    targetSessionId: 't1',
    targetTitle: 'Target 1',
    mode: 'read',
    readScope: 'recent_3',
    ...over,
  };
}

describe('sessionLink · 回执 nonce 与草稿归档态', () => {
  it('shouldRotateSessionLinkNonce：成功/无回执保留 nonce，终态失败才旋转', () => {
    expect(shouldRotateSessionLinkNonce(undefined)).toBe(false);
    expect(shouldRotateSessionLinkNonce({ ok: true, mode: 'dispatch' })).toBe(false);
    expect(shouldRotateSessionLinkNonce({ ok: false, mode: 'dispatch', error: 'network down' })).toBe(false);
    expect(shouldRotateSessionLinkNonce({ ok: false, mode: 'dispatch', linkId: 'lnk_1' })).toBe(true);
    expect(shouldRotateSessionLinkNonce({ ok: false, mode: 'dispatch', blockedReason: 'cycle' })).toBe(true);
    expect(shouldRotateSessionLinkNonce({ ok: false, mode: 'dispatch', error: 'Previous dispatch cancelled' })).toBe(true);
    expect(shouldRotateSessionLinkNonce({ ok: false, mode: 'dispatch', error: 'session restarted' })).toBe(true);
  });

  it('reconcileSessionLinkDraftArchiveStates：仅实时状态明确变化时覆写 archived', () => {
    expect(reconcileSessionLinkDraftArchiveStates(undefined, () => true)).toBeUndefined();
    expect(reconcileSessionLinkDraftArchiveStates([], () => true)).toBeUndefined();

    const unchanged = [link({ archived: true })];
    const copied = reconcileSessionLinkDraftArchiveStates(unchanged, () => true);
    expect(copied).toEqual(unchanged);
    expect(copied).not.toBe(unchanged);

    const markArchived = reconcileSessionLinkDraftArchiveStates([link()], () => true);
    expect(markArchived?.[0]?.archived).toBe(true);

    const clearArchived = reconcileSessionLinkDraftArchiveStates([link({ archived: true })], () => false);
    expect(clearArchived?.[0]).not.toHaveProperty('archived');

    const unknown = [link()];
    expect(reconcileSessionLinkDraftArchiveStates(unknown, () => undefined)).toEqual(unknown);
  });
});

describe('sessionLink · 幂等指纹与作用域', () => {
  it('buildSessionLinkSubmitFingerprint：链接范围/等待策略/附件/选区/effort 任一变化即新指纹', () => {
    const base = { text: 'hello', links: [link()] };
    const a = buildSessionLinkSubmitFingerprint(base);
    expect(buildSessionLinkSubmitFingerprint(base)).toBe(a);
    expect(buildSessionLinkSubmitFingerprint({ ...base, text: 'hello2' })).not.toBe(a);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [link({ readScope: 'last_turn' })] }),
    ).not.toBe(a);
    expect(
      buildSessionLinkSubmitFingerprint({ ...base, links: [link({ mode: 'dispatch', awaitReturn: true })] }),
    ).not.toBe(a);
    expect(buildSessionLinkSubmitFingerprint({ ...base, attachmentPaths: ['/a.png'] })).not.toBe(a);
    expect(buildSessionLinkSubmitFingerprint({ ...base, selectionKeys: ['/a.ts:1-2'] })).not.toBe(a);
    expect(buildSessionLinkSubmitFingerprint({ ...base, effort: 'high' })).not.toBe(a);
  });

  it('sessionKindForMeta / computeWorkspaceScopeKey：workspace、worktree 回溯与纯聊天分组', () => {
    expect(sessionKindForMeta({ chatMode: 'work', workspaceId: 'w1' })).toBe('workspace');
    expect(sessionKindForMeta({ chatMode: 'work' })).toBe('project');
    expect(sessionKindForMeta({ chatMode: 'chat' })).toBe('chat');

    expect(computeWorkspaceScopeKey({ chatMode: 'chat', cwd: '/repo' })).toBe('chat');
    expect(
      computeWorkspaceScopeKey({ chatMode: 'work', workspaceId: 'w1', cwd: '/repo' }),
    ).toBe('ws:w1');
    const plain = computeWorkspaceScopeKey({ chatMode: 'work', cwd: '/repo' });
    expect(plain).toMatch(/^dir:[0-9a-f]{16}$/);
    const worktree = computeWorkspaceScopeKey({
      chatMode: 'work',
      cwd: '/repo/wt',
      worktree: { entries: [{ repoRoot: '/repo' }] } as never,
    });
    expect(worktree).toBe(plain);
    expect(computeWorkspaceScopeKey({ chatMode: 'work', cwd: '' })).toBe('chat');
  });

  it('isSessionHiddenFromLinkCatalog / isSessionLinkMcpCapable', () => {
    expect(isSessionHiddenFromLinkCatalog({ sidechat: true })).toBe(true);
    expect(isSessionHiddenFromLinkCatalog({ raceId: 'r1' })).toBe(true);
    expect(isSessionHiddenFromLinkCatalog({ derivedKind: 'xagent' })).toBe(true);
    expect(isSessionHiddenFromLinkCatalog({})).toBe(false);

    expect(isSessionLinkMcpCapable('claude')).toBe(MCP_TOOL_SUPPORT.claude === 'supported');
    expect(isSessionLinkMcpCapable('dsh')).toBe(MCP_TOOL_SUPPORT.dsh === 'supported');
  });
});

describe('sessionLink · 目标资格与读范围', () => {
  const base = {
    targetSessionId: 't1',
    hostSessionId: 'h1',
    targetWorkspaceKey: 'dir:a',
    hostWorkspaceKey: 'dir:a',
    allowCrossWorkspace: false,
    mode: 'read' as const,
  };

  it('isEligibleSessionLinkTarget：self / hidden / 归档派发 / 跨区拦截 / 正常', () => {
    expect(isEligibleSessionLinkTarget({ ...base, targetSessionId: 'h1' })).toEqual({
      ok: false,
      crossWorkspace: false,
      reason: 'self',
    });
    expect(isEligibleSessionLinkTarget({ ...base, targetSessionId: '' })).toMatchObject({
      ok: false,
      reason: 'self',
    });
    expect(isEligibleSessionLinkTarget({ ...base, hidden: true })).toMatchObject({
      ok: false,
      reason: 'hidden',
    });
    expect(
      isEligibleSessionLinkTarget({ ...base, mode: 'dispatch', archived: true }),
    ).toMatchObject({ ok: false, reason: 'archived_dispatch' });
    expect(
      isEligibleSessionLinkTarget({ ...base, targetWorkspaceKey: 'dir:b' }),
    ).toEqual({ ok: false, crossWorkspace: true, reason: 'cross_workspace_blocked' });
    expect(
      isEligibleSessionLinkTarget({ ...base, targetWorkspaceKey: 'dir:b', allowCrossWorkspace: true }),
    ).toEqual({ ok: true, crossWorkspace: true });
    expect(isEligibleSessionLinkTarget(base)).toEqual({ ok: true, crossWorkspace: false });
  });

  it('sanitizeSessionLinkReadScope / Default：非法值回落，turns 不作默认', () => {
    expect(sanitizeSessionLinkReadScope('last_turn')).toBe('last_turn');
    expect(sanitizeSessionLinkReadScope('turns')).toBe('turns');
    expect(sanitizeSessionLinkReadScope('nope')).toBe('recent_3');
    expect(sanitizeSessionLinkReadScope('nope', 'recent_6')).toBe('recent_6');
    expect(sanitizeSessionLinkDefaultReadScope('turns', 'recent_3')).toBe('recent_3');
    expect(sanitizeSessionLinkDefaultReadScope('full_summary')).toBe('full_summary');
  });

  it('sanitizeSessionLinkSettings：缺省、布尔覆盖与整数夹取', () => {
    expect(sanitizeSessionLinkSettings(null)).toEqual(DEFAULT_SESSION_LINK_SETTINGS);
    expect(
      sanitizeSessionLinkSettings({
        enabled: false,
        allowCrossWorkspace: true,
        mcpToolsEnabled: false,
        defaultReadScope: 'turns',
        defaultAwaitReturn: true,
        defaultDispatchIncludeSourceContext: true,
        defaultDispatchSourceScope: 'recent_6',
        maxDepth: 99,
        maxFanoutPerTurn: 0,
        pairRateWindowMs: 1,
        pairRateMax: 999,
      }),
    ).toMatchObject({
      enabled: false,
      allowCrossWorkspace: true,
      mcpToolsEnabled: false,
      defaultReadScope: DEFAULT_SESSION_LINK_SETTINGS.defaultReadScope,
      defaultAwaitReturn: true,
      defaultDispatchIncludeSourceContext: true,
      defaultDispatchSourceScope: 'recent_6',
      maxDepth: 10,
      maxFanoutPerTurn: 1,
      pairRateWindowMs: 10_000,
      pairRateMax: 20,
    });
  });
});

describe('sessionLink · 草稿构造与清洗', () => {
  it('createSessionLinkDraftId / createSessionLinkDraftFromCandidate', () => {
    expect(createSessionLinkDraftId('sess-1')).toMatch(/^sl_sess-1_[a-z0-9]{1,6}$/);
    expect(createSessionLinkDraftId()).toMatch(/^sl_[a-z0-9]+_[a-z0-9]{1,6}$/);
    expect(createSessionLinkDraftId('!!!')).toMatch(/^sl_[a-z0-9]+_[a-z0-9]{1,6}$/);

    const read = createSessionLinkDraftFromCandidate(
      { sessionId: 't1', title: 'T1', engine: 'claude', kind: 'project', workspaceKey: 'dir:a', turnCount: 1, updatedAt: 1, sameWorkspace: false },
      'read',
      { defaultReadScope: 'recent_6', defaultAwaitReturn: true },
    );
    expect(read).toMatchObject({
      targetSessionId: 't1',
      targetTitle: 'T1',
      targetEngine: 'claude',
      targetKind: 'project',
      mode: 'read',
      readScope: 'recent_6',
      crossWorkspace: true,
    });
    expect(read.awaitReturn).toBeUndefined();

    const dispatch = createSessionLinkDraftFromCandidate(
      { sessionId: 't2', title: 'T2', engine: 'codex', kind: 'chat', workspaceKey: 'dir:b', turnCount: 2, updatedAt: 2 },
      'dispatch',
      {
        defaultReadScope: 'recent_3',
        defaultAwaitReturn: true,
        defaultDispatchIncludeSourceContext: true,
        defaultDispatchSourceScope: 'recent_6',
      },
    );
    expect(dispatch).toMatchObject({
      mode: 'dispatch',
      readScope: 'recent_6',
      awaitReturn: true,
      includeSourceContext: true,
    });
  });

  it('sanitizeSessionLinkDraftItem：非法输入丢弃，字段裁剪与去重', () => {
    expect(sanitizeSessionLinkDraftItem(null)).toBeUndefined();
    expect(sanitizeSessionLinkDraftItem({})).toBeUndefined();
    expect(sanitizeSessionLinkDraftItem({ targetSessionId: '   ' })).toBeUndefined();

    const item = sanitizeSessionLinkDraftItem({
      id: ' a:b c ',
      targetSessionId: 't1',
      targetTitle: '  Title  ',
      targetEngine: 'claude',
      targetKind: 'workspace',
      mode: 'dispatch',
      readScope: 'last_turn',
      turnIds: ['x', 'x', '', 1],
      turnIndices: [1, 1, -1, 2],
      awaitReturn: false,
      includeSourceContext: true,
      crossWorkspace: true,
      archived: false,
    });
    expect(item).toMatchObject({
      id: 'a_b_c',
      targetSessionId: 't1',
      targetTitle: 'Title',
      targetEngine: 'claude',
      targetKind: 'workspace',
      mode: 'dispatch',
      readScope: 'last_turn',
      awaitReturn: false,
      includeSourceContext: true,
      crossWorkspace: true,
      archived: false,
    });
    expect(item?.turnIds).toEqual(['x']);
    expect(item?.turnIndices).toEqual([1, 2]);

    const read = sanitizeSessionLinkDraftItem({
      targetSessionId: 't2',
      mode: 'read',
      awaitReturn: true,
      includeSourceContext: true,
    });
    expect(read?.awaitReturn).toBeUndefined();
    expect(read?.includeSourceContext).toBeUndefined();
  });

  it('sanitizeSessionLinkDraftItems：读目标去重、最多 6 个，派发先到先得且归档项跳过', () => {
    expect(sanitizeSessionLinkDraftItems(undefined)).toBeUndefined();
    expect(sanitizeSessionLinkDraftItems([])).toBeUndefined();

    const reads = Array.from({ length: 8 }, (_, i) => ({
      targetSessionId: `t${i}`,
      mode: 'read',
    }));
    const normalized = sanitizeSessionLinkDraftItems([
      ...reads,
      { targetSessionId: 't0', mode: 'read' },
      { targetSessionId: 'd1', mode: 'dispatch' },
      { targetSessionId: 'd2', mode: 'dispatch' },
      { targetSessionId: 'd3', mode: 'dispatch', archived: true },
    ]);
    expect(normalized?.filter((x) => x.mode === 'read')).toHaveLength(6);
    expect(normalized?.filter((x) => x.mode === 'dispatch')).toHaveLength(1);
    expect(normalized?.at(-1)).toMatchObject({ targetSessionId: 'd1', mode: 'dispatch' });
  });

  it('hasDispatchSessionLinkItems / validateRawSessionLinkDispatchRequest', () => {
    expect(hasDispatchSessionLinkItems(undefined)).toBe(false);
    expect(hasDispatchSessionLinkItems([{ mode: 'read' }])).toBe(false);
    expect(hasDispatchSessionLinkItems([{ mode: 'dispatch' }])).toBe(true);
    expect(hasDispatchSessionLinkItems(['x', null])).toBe(false);

    expect(validateRawSessionLinkDispatchRequest(undefined)).toEqual({ ok: true });
    expect(validateRawSessionLinkDispatchRequest('nope')).toEqual({
      ok: false,
      error: 'links must be an array',
    });
    expect(validateRawSessionLinkDispatchRequest([{ mode: 'read' }])).toEqual({ ok: true });
    expect(validateRawSessionLinkDispatchRequest([{ mode: 'dispatch' }])).toEqual({
      ok: false,
      error: 'Dispatch targetSessionId is required',
    });
    expect(
      validateRawSessionLinkDispatchRequest([{ mode: 'dispatch', targetSessionId: 't1' }], () => undefined),
    ).toEqual({ ok: false, error: 'Target session not found: t1' });
    expect(
      validateRawSessionLinkDispatchRequest([{ mode: 'dispatch', targetSessionId: 't1' }], () => ({
        archived: true,
      })),
    ).toEqual({
      ok: false,
      error: 'Archived session is read-only and cannot execute dispatched tasks',
    });
    expect(
      validateRawSessionLinkDispatchRequest(
        [{ mode: 'dispatch', targetSessionId: 't1' }],
        () => ({ archived: false }),
        () => true,
      ),
    ).toEqual({ ok: false, error: 'Target internal derived session cannot be linked' });
    expect(
      validateRawSessionLinkDispatchRequest([{ mode: 'dispatch', targetSessionId: 't1', archived: true }]),
    ).toEqual({
      ok: false,
      error: 'Archived session is read-only and cannot execute dispatched tasks',
    });
    expect(
      validateRawSessionLinkDispatchRequest(
        [{ mode: 'dispatch', targetSessionId: 't1' }],
        () => ({ archived: false }),
        () => false,
      ),
    ).toEqual({ ok: true });
  });
});

describe('sessionLink · 草稿更新收敛', () => {
  it('applySessionLinkDraftUpdateWithOutcome：未命中返回副本，切 dispatch 降级其他派发并补默认', () => {
    const current = [
      link({ id: 'r1', targetSessionId: 't1', mode: 'read' }),
      link({ id: 'd1', targetSessionId: 't2', mode: 'dispatch', awaitReturn: true, includeSourceContext: true }),
      link({ id: 'd2', targetSessionId: 't3', mode: 'dispatch' }),
    ];
    const missing = applySessionLinkDraftUpdateWithOutcome(current, 'nope', { mode: 'dispatch' });
    expect(missing.rejectedReadCap).toBe(false);
    expect(missing.next).toEqual(current);
    expect(missing.next).not.toBe(current);

    const switched = applySessionLinkDraftUpdateWithOutcome(
      current,
      'r1',
      { mode: 'dispatch' },
      'recent_3',
      true,
      true,
      'recent_6',
    );
    expect(switched.rejectedReadCap).toBe(false);
    const target = switched.next?.find((x) => x.id === 'r1');
    expect(target).toMatchObject({
      mode: 'dispatch',
      readScope: 'recent_6',
      awaitReturn: true,
      includeSourceContext: true,
    });
    const demoted = switched.next?.filter((x) => x.mode === 'dispatch') ?? [];
    expect(demoted).toHaveLength(1);
    const oldDispatch = switched.next?.find((x) => x.id === 'd1');
    expect(oldDispatch).toMatchObject({ mode: 'read', readScope: 'recent_3' });
    expect(oldDispatch?.awaitReturn).toBeUndefined();
    expect(oldDispatch?.includeSourceContext).toBeUndefined();
  });

  it('applySessionLinkDraftUpdateWithOutcome：dispatch→read 在 6 个读目标已满时拒绝', () => {
    const current = [
      ...Array.from({ length: 6 }, (_, i) =>
        link({ id: `r${i}`, targetSessionId: `t${i}`, mode: 'read' }),
      ),
      link({ id: 'd1', targetSessionId: 't9', mode: 'dispatch', awaitReturn: true }),
    ];
    const res = applySessionLinkDraftUpdateWithOutcome(current, 'd1', { mode: 'read' });
    expect(res.rejectedReadCap).toBe(true);
    expect(res.next).toEqual(current);
    expect(res.next).not.toBe(current);
  });

  it('applySessionLinkDraftUpdateWithOutcome：切回 read 清等待字段；归档派发被拒', () => {
    const current = [link({ id: 'd1', targetSessionId: 't1', mode: 'dispatch', awaitReturn: true, includeSourceContext: true })];
    const res = applySessionLinkDraftUpdateWithOutcome(current, 'd1', { mode: 'read' });
    const target = res.next?.find((x) => x.id === 'd1');
    expect(target?.awaitReturn).toBeUndefined();
    expect(target?.includeSourceContext).toBeUndefined();

    const archived = applySessionLinkDraftUpdateWithOutcome(
      [link({ id: 'r1', targetSessionId: 't1', mode: 'read' })],
      'r1',
      { mode: 'dispatch', archived: true },
    );
    expect(archived.next?.find((x) => x.id === 'r1')?.mode).toBe('read');
  });

  it('applySessionLinkDraftUpdate 包装返回 next', () => {
    const current = [link({ id: 'r1', targetSessionId: 't1', mode: 'read' })];
    expect(applySessionLinkDraftUpdate(current, 'r1', { readScope: 'last_turn' })?.[0]?.readScope).toBe(
      'last_turn',
    );
    expect(applySessionLinkDraftUpdate([], 'nope', {})).toBeUndefined();
  });
});

describe('sessionLink · 审计视图与执行计划', () => {
  it('deriveSessionLinkAuditView：warning / awaiting / targetLabel', () => {
    expect(
      deriveSessionLinkAuditView({ action: 'loopBlocked', targetSessionId: 't1', targetTitle: 'T1' }),
    ).toEqual({ warning: true, awaiting: false, targetLabel: 'T1' });
    expect(
      deriveSessionLinkAuditView({ action: 'failed', targetSessionId: 't1', targetTitle: '' }),
    ).toEqual({ warning: true, awaiting: false, targetLabel: 't1' });
    expect(
      deriveSessionLinkAuditView(
        { action: 'dispatched', targetSessionId: 't1', targetTitle: 'T1', awaitReturn: true },
        { status: 'running', awaitReturn: true },
      ),
    ).toEqual({ warning: false, awaiting: true, targetLabel: 'T1' });
    expect(
      deriveSessionLinkAuditView(
        { action: 'dispatched', targetSessionId: 't1', targetTitle: 'T1', awaitReturn: true },
        { status: 'completed', awaitReturn: true },
      ),
    ).toMatchObject({ awaiting: false });
    expect(
      deriveSessionLinkAuditView({ action: 'returned', targetSessionId: 't1', targetTitle: 'T1', awaitReturn: true }),
    ).toMatchObject({ awaiting: false });
    expect(
      deriveSessionLinkAuditView(
        { action: 'dispatched', targetSessionId: 't1', targetTitle: 'T1', awaitReturn: true },
        { status: 'pending', awaitReturn: false },
      ),
    ).toMatchObject({ awaiting: false });
  });

  it('deriveSessionLinkExecutionPlan：读目标、派发目标与归档派发拒绝', () => {
    expect(deriveSessionLinkExecutionPlan(undefined)).toEqual({ readTargets: [], hasDispatch: false });
    const plan = deriveSessionLinkExecutionPlan([
      link({ id: 'r1', targetSessionId: 't1', mode: 'read' }),
      link({ id: 'd1', targetSessionId: 't2', mode: 'dispatch' }),
    ]);
    expect(plan.readTargets).toHaveLength(1);
    expect(plan.dispatchTarget?.targetSessionId).toBe('t2');
    expect(plan.hasDispatch).toBe(true);
    expect(plan.rejectedDispatch).toBeUndefined();

    const rejected = deriveSessionLinkExecutionPlan([
      link({ id: 'd1', targetSessionId: 't2', mode: 'dispatch', archived: true }),
    ]);
    expect(rejected.hasDispatch).toBe(true);
    expect(rejected.dispatchTarget).toBeUndefined();
    expect(rejected.rejectedDispatch).toBe(true);
  });
});

describe('sessionLink · 元信息与展示格式', () => {
  it('sanitizeSessionLinkPromptMeta：非法输入丢弃，完整字段裁剪与预算夹取', () => {
    expect(sanitizeSessionLinkPromptMeta(null)).toBeUndefined();
    expect(sanitizeSessionLinkPromptMeta({ version: 2, linkId: 'l', source: { sessionId: 's' } })).toBeUndefined();
    expect(sanitizeSessionLinkPromptMeta({ version: 1, linkId: '', source: { sessionId: 's' } })).toBeUndefined();
    expect(sanitizeSessionLinkPromptMeta({ version: 1, linkId: 'l', source: {} })).toBeUndefined();

    const meta = sanitizeSessionLinkPromptMeta({
      version: 1,
      linkId: 'l1',
      source: {
        sessionId: 's1',
        title: 'Source',
        engine: 'claude',
        messageId: 'm1',
        workspaceKey: 'wk',
        worktreePath: '/wt',
      },
      awaitReturn: true,
      depth: 2,
      rootSessionId: 'root',
      via: 'mcp',
      dispatchReadBudget: 99_999,
    });
    expect(meta).toMatchObject({
      version: 1,
      linkId: 'l1',
      source: {
        sessionId: 's1',
        title: 'Source',
        engine: 'claude',
        messageId: 'm1',
        workspaceKey: 'wk',
        worktreePath: '/wt',
      },
      awaitReturn: true,
      depth: 2,
      rootSessionId: 'root',
      via: 'mcp',
      dispatchReadBudget: 40_000,
    });
    expect(sanitizeSessionLinkPromptMeta({ linkId: 'l1', source: { sessionId: 's1' } })?.version).toBe(1);
  });

  it('sanitizeSessionLinkSystemNotice：非法输入丢弃，完整字段保留', () => {
    expect(sanitizeSessionLinkSystemNotice(null)).toBeUndefined();
    expect(sanitizeSessionLinkSystemNotice({ type: 'other' })).toBeUndefined();
    expect(sanitizeSessionLinkSystemNotice({ type: 'sessionLink', action: 'failed' })).toBeUndefined();
    expect(
      sanitizeSessionLinkSystemNotice({ type: 'sessionLink', linkId: 'l1', targetSessionId: 't1' }),
    ).toBeUndefined();

    const notice = sanitizeSessionLinkSystemNotice({
      type: 'sessionLink',
      linkId: 'l1',
      action: 'returned',
      targetSessionId: 't1',
      targetTitle: 'Target',
      targetEngine: 'codex',
      targetMessageId: 'm1',
      awaitReturn: true,
      summary: 'done',
      summaryTruncated: true,
      error: 'oops',
      reason: 'cycle',
      sourceContextScope: 'last_turn',
      sourceContextTurnCount: 3,
      via: 'ui',
    });
    expect(notice).toMatchObject({
      type: 'sessionLink',
      linkId: 'l1',
      action: 'returned',
      targetSessionId: 't1',
      targetTitle: 'Target',
      targetEngine: 'codex',
      targetMessageId: 'm1',
      awaitReturn: true,
      summary: 'done',
      summaryTruncated: true,
      error: 'oops',
      reason: 'cycle',
      sourceContextScope: 'last_turn',
      sourceContextTurnCount: 3,
      via: 'ui',
    });
    expect(
      sanitizeSessionLinkSystemNotice({
        type: 'sessionLink',
        linkId: 'l1',
        action: 'dispatched',
        targetSessionId: 't1',
      })?.targetTitle,
    ).toBe('t1');
  });

  it('formatSessionLinkFlagLabel / previewSessionText', () => {
    expect(formatSessionLinkFlagLabel(undefined, { fromLabel: 'from {title}' })).toBeUndefined();
    const meta = sanitizeSessionLinkPromptMeta({ linkId: 'l1', source: { sessionId: 's1', title: 'Src' } });
    expect(formatSessionLinkFlagLabel(meta, { fromLabel: 'from {title}' })).toBe('from Src');
    expect(
      formatSessionLinkFlagLabel({ ...meta!, awaitReturn: true }, { fromLabel: 'from {title}', returnLabel: 'return' }),
    ).toBe('from Src · return');
    expect(previewSessionText(undefined)).toBeUndefined();
    expect(previewSessionText('')).toBeUndefined();
    expect(previewSessionText('  ')).toBeUndefined();
    expect(previewSessionText('a\nb')).toBe('a b');
  });

  it('buildSessionLinkDispatchModelEnvelope：中英文、await 属性与 XML 转义', () => {
    expect(buildSessionLinkDispatchModelEnvelope(undefined, 'zh')).toBe('');
    const meta = sanitizeSessionLinkPromptMeta({
      linkId: 'l1',
      source: { sessionId: 's&1', title: 'A <b> "T"' },
      awaitReturn: true,
    })!;
    const zh = buildSessionLinkDispatchModelEnvelope(meta, 'zh');
    expect(zh).toContain('from_session="s&amp;1"');
    expect(zh).toContain('await_return="true"');
    expect(zh).toContain('A &lt;b&gt; &quot;T&quot;');
    expect(zh).toContain('委派任务');
    const en = buildSessionLinkDispatchModelEnvelope({ ...meta, awaitReturn: false }, 'en');
    expect(en).toContain('Delegated task from conversation');
    expect(en).not.toContain('await_return');
  });

  it('formatSessionLinkChipScopeTag：派发未附源上下文不显示，turns 计数与源前缀', () => {
    const labels = {
      lastTurn: 'last',
      recent3: 'recent3',
      recent6: 'recent6',
      full: 'full',
      turns: 'turns {n}',
      sourcePrefix: 'src:',
    };
    expect(formatSessionLinkChipScopeTag({ mode: 'dispatch', readScope: 'recent_3' }, labels)).toBeUndefined();
    expect(formatSessionLinkChipScopeTag({ mode: 'dispatch', readScope: 'recent_3', includeSourceContext: true }, labels)).toBe(
      'src:recent3',
    );
    expect(formatSessionLinkChipScopeTag({ mode: 'read', readScope: 'last_turn' }, labels)).toBe('last');
    expect(formatSessionLinkChipScopeTag({ mode: 'read', readScope: 'recent_6' }, labels)).toBe('recent6');
    expect(formatSessionLinkChipScopeTag({ mode: 'read', readScope: 'full_summary' }, labels)).toBe('full');
    expect(formatSessionLinkChipScopeTag({ mode: 'read', readScope: 'turns', turnIds: ['a', 'b'] }, labels)).toBe(
      'turns 2',
    );
    expect(formatSessionLinkChipScopeTag({ mode: 'read', readScope: 'turns' }, labels)).toBe('recent3');
    expect(formatSessionLinkChipScopeTag({ mode: 'read', readScope: 'recent_3' }, { ...labels, sourcePrefix: undefined })).toBe(
      'recent3',
    );
    expect(formatSessionLinkChipScopeTag({ mode: 'dispatch', readScope: 'recent_3', includeSourceContext: true }, { ...labels, sourcePrefix: undefined })).toBe(
      'recent3',
    );
  });

  it('pruneTargetFromSessionLinkDrafts：删除自身草稿与引用该目标的条目', () => {
    const drafts = {
      t1: [link({ id: 'a', targetSessionId: 'x' })],
      s1: [link({ id: 'b', targetSessionId: 't1' }), link({ id: 'c', targetSessionId: 'x' })],
      s2: [link({ id: 'd', targetSessionId: 'x' })],
      s3: undefined,
    };
    const next = pruneTargetFromSessionLinkDrafts(drafts, 't1', 'recent_3');
    expect(next.t1).toBeUndefined();
    expect(next.s1?.map((x) => x.id)).toEqual(['c']);
    expect(next.s2?.map((x) => x.id)).toEqual(['d']);
    expect(next.s3).toBeUndefined();
    expect(pruneTargetFromSessionLinkDrafts(drafts, '', 'recent_3')).toEqual(drafts);
  });
});
