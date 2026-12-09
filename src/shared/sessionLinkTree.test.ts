import { describe, expect, it } from 'vitest';

import type { SessionLinkCandidate } from './sessionLink';
import {
  prepareSessionLinkTreeMetas,
  promoteCurrentWorkspaceGroups,
  resolveCandidateFallbackFields,
  type SessionLinkTreeMeta,
} from './sessionLinkTree';
import { groupSessionsByPosition } from './sessionTree';

interface TestMeta extends SessionLinkTreeMeta {
  title: string;
  workspaceId?: string;
}

describe('sessionLinkTree', () => {
  it('orders sameWorkspace candidates first, bubbles family timestamps, and promotes host workspace group to front', () => {
    const storeSessions: TestMeta[] = [
      { id: 'host', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 1000, title: 'Host' },
      { id: 'ws-a-parent', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 200, title: 'A Parent' },
      { id: 'ws-a-child', parentId: 'ws-a-parent', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 900, title: 'A Child' },
      { id: 'ws-a-other', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 500, title: 'A Other' },
      { id: 'ws-b-hot', chatMode: 'work', cwd: '/repo/b', workspaceId: 'ws-b', updatedAt: 9999, title: 'B Hot' },
    ];

    const candidates: SessionLinkCandidate[] = [
      {
        sessionId: 'ws-b-hot',
        title: 'B Hot',
        engine: 'codex',
        kind: 'workspace',
        workspaceKey: 'ws:ws-b',
        turnCount: 8,
        updatedAt: 9999,
        sameWorkspace: false,
      },
      {
        sessionId: 'ws-a-other',
        title: 'A Other',
        engine: 'claude',
        kind: 'workspace',
        workspaceKey: 'ws:ws-a',
        turnCount: 2,
        updatedAt: 500,
        sameWorkspace: true,
      },
      {
        sessionId: 'ws-a-parent',
        title: 'A Parent',
        engine: 'claude',
        kind: 'workspace',
        workspaceKey: 'ws:ws-a',
        turnCount: 3,
        updatedAt: 200,
        sameWorkspace: true,
      },
      {
        sessionId: 'ws-a-child',
        title: 'A Child',
        engine: 'codex',
        kind: 'workspace',
        workspaceKey: 'ws:ws-a',
        turnCount: 1,
        updatedAt: 900,
        sameWorkspace: true,
      },
    ];

    const prepared = prepareSessionLinkTreeMetas<TestMeta>({
      candidates,
      storeSessions,
      toFallbackMeta: (c) => ({
        id: c.sessionId,
        title: c.title,
        updatedAt: c.updatedAt,
        ...resolveCandidateFallbackFields(c),
      }),
    });

    // sameWorkspace 全部在跨工作区之前；同组内 ws-a-parent 因 ws-a-child(900) 冒泡排在 ws-a-other(500) 前
    expect(prepared.sortedSessions.map((s) => s.id)).toEqual([
      'ws-a-child',
      'ws-a-parent',
      'ws-a-other',
      'ws-b-hot',
    ]);

    const rawGroups = groupSessionsByPosition(
      prepared.sortedSessions,
      [
        { id: 'ws-a', name: 'Workspace A', folders: ['/repo/a'] },
        { id: 'ws-b', name: 'Workspace B', folders: ['/repo/b'] },
      ],
      { chatLabel: 'Chats' },
    );

    const reversedForPromotionTest = [rawGroups[1]!, rawGroups[0]!];
    const promoted = promoteCurrentWorkspaceGroups(
      reversedForPromotionTest,
      prepared.candidateById,
      {
        hostGroupKey: 'ws:ws-a',
        sameWorkspaceLabel: '当前工作区',
        otherWorkspaceLabel: '其他工作区',
      },
    );

    expect(promoted.map((g) => g.label)).toEqual(['Workspace A', 'Workspace B']);
    expect(promoted[0]?.isCurrentWorkspace).toBe(true);
    expect(promoted[1]?.isCurrentWorkspace).toBe(false);
  });

  it('replaces opaque hash fallback group labels with localized workspace labels', () => {
    const candidate: SessionLinkCandidate = {
      sessionId: 'cross-1',
      title: 'Cross Session',
      engine: 'claude',
      kind: 'project',
      workspaceKey: 'h:12ab34cd',
      turnCount: 1,
      updatedAt: 500,
      sameWorkspace: false,
    };
    const prepared = prepareSessionLinkTreeMetas<TestMeta>({
      candidates: [candidate],
      storeSessions: [],
      toFallbackMeta: (c) => ({
        id: c.sessionId,
        title: c.title,
        updatedAt: c.updatedAt,
        ...resolveCandidateFallbackFields(c),
      }),
    });
    const rawGroups = groupSessionsByPosition(prepared.sortedSessions, [], { chatLabel: 'Chats' });
    const promoted = promoteCurrentWorkspaceGroups(rawGroups, prepared.candidateById, {
      sameWorkspaceLabel: '当前工作区',
      otherWorkspaceLabel: '其他工作区',
    });
    expect(promoted[0]?.label).toBe('其他工作区');
  });
});
