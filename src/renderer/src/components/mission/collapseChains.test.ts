import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { boardSessionLane, collapseChainedAncestors, isBackgroundRunning, selectBoardSessions } from '@shared/boardSessions';

const meta = (id: string, parentId?: string, chained?: boolean): SessionMeta => ({
  id,
  parentId,
  chained,
  engine: 'kimi',
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const ids = (sessions: SessionMeta[]): string[] => sessions.map((s) => s.id);

describe('任务面板共享展示集', () => {
  it('过滤历史赛马角色、临时分支、xagent 派生子会话、无时间戳归档与已被接管的旧会话', () => {
    const sessions: SessionMeta[] = [
      { ...meta('old-racer'), raceId: 'removed-race', status: 'error' },
      { ...meta('sidechat'), sidechat: true, status: 'awaiting' },
      { ...meta('xagent-child', 'actionable'), derivedKind: 'xagent', status: 'error' },
      { ...meta('archived'), archived: true, status: 'error' },
      { ...meta('parent'), status: 'error' },
      { ...meta('current', 'parent', true), status: 'running' },
      { ...meta('actionable'), status: 'error' },
    ];
    expect(ids(selectBoardSessions(sessions))).toEqual(['current', 'actionable']);
  });

  it('不将纯冷启动视作任务，投递中才进入进行中', () => {
    const session = { ...meta('starting'), status: 'starting' as const };
    expect(boardSessionLane(session)).toBeNull();
    expect(boardSessionLane(session, true)).toBe('running');
  });

  it('后台任务仍存活/待接续 → 进行中（有历史 completedAt 也不进已完成）', () => {
    const withHistory = { ...meta('bg'), status: 'idle' as const, completedAt: 500 };
    expect(boardSessionLane(withHistory)).toBe('done');
    expect(boardSessionLane(withHistory, false, true)).toBe('running');
  });

  it('被打断优先于后台存活：保留「继续执行」入口的泳道', () => {
    const interrupted = {
      ...meta('i'),
      status: 'idle' as const,
      interrupted: { at: 1 },
      completedAt: 500,
    };
    expect(boardSessionLane(interrupted, false, true)).toBe('interrupted');
  });

  it('isBackgroundRunning 在 idle/closed/starting 且真实后台工作非零时为真', () => {
    expect(isBackgroundRunning('idle', { alive: 1, pending: 0 })).toBe(true);
    expect(isBackgroundRunning('closed', { alive: 0, pending: 2 })).toBe(true);
    expect(isBackgroundRunning('starting', { alive: 1, pending: 1 })).toBe(true);
    expect(isBackgroundRunning('idle', { alive: 0, pending: 0 })).toBe(false);
    expect(isBackgroundRunning('idle', undefined)).toBe(false);
    expect(isBackgroundRunning('starting', undefined)).toBe(false);
    // 投递在途 = 主进程正在起回合，不算后台挂起
    expect(isBackgroundRunning('idle', { alive: 1, pending: 0 }, true)).toBe(false);
    for (const status of ['running', 'awaiting', 'error'] as const) {
      expect(isBackgroundRunning(status, { alive: 1, pending: 1 })).toBe(false);
    }
  });

  it('keeps a running parent visible after returning from older engine-switch branches', () => {
    const parent = { ...meta('parent'), status: 'running' as const, createdAt: 1, updatedAt: 300 };
    const oldBranch = {
      ...meta('old-branch', 'parent', true),
      status: 'closed' as const,
      createdAt: 2,
      updatedAt: 100,
      completedAt: 100,
    };
    const newerBranch = {
      ...meta('newer-branch', 'parent', true),
      status: 'idle' as const,
      createdAt: 3,
      updatedAt: 200,
      completedAt: 200,
    };

    for (const sessions of [
      [parent, oldBranch, newerBranch],
      [oldBranch, newerBranch, parent],
    ]) {
      const visible = selectBoardSessions(sessions);
      expect(ids(visible)).toEqual(['parent']);
      expect(boardSessionLane(visible[0]!)).toBe('running');
    }
  });

  it('keeps active sibling terminal chains visible instead of selecting only the newest sibling', () => {
    const parent = { ...meta('parent'), updatedAt: 300, completedAt: 300 };
    const left = { ...meta('left', 'parent', true), status: 'running' as const, createdAt: 2, updatedAt: 100 };
    const right = { ...meta('right', 'parent', true), status: 'awaiting' as const, createdAt: 3, updatedAt: 200 };
    const inactive = { ...meta('inactive', 'parent', true), createdAt: 4, updatedAt: 400, completedAt: 400 };
    for (const sessions of [
      [parent, left, right, inactive],
      [inactive, right, left, parent],
    ]) {
      expect(ids(selectBoardSessions(sessions))).toEqual(ids(sessions.filter((s) => s.id === 'left' || s.id === 'right')));
    }
  });

  it('deduplicates an active parent and child on the same terminal chain', () => {
    const parent = { ...meta('parent'), status: 'running' as const, createdAt: 1, updatedAt: 100 };
    const child = { ...meta('child', 'parent', true), status: 'running' as const, createdAt: 2, updatedAt: 200 };
    expect(ids(selectBoardSessions([parent, child]))).toEqual(['child']);
  });

  it('selects only the most recently active member when every chain member is finished', () => {
    const parent = { ...meta('parent'), updatedAt: 100, completedAt: 100 };
    const older = { ...meta('older', 'parent', true), createdAt: 2, updatedAt: 200, completedAt: 200 };
    const newer = { ...meta('newer', 'parent', true), createdAt: 3, updatedAt: 300, completedAt: 300 };
    for (const sessions of [
      [parent, older, newer],
      [parent, newer, older],
    ]) {
      expect(ids(selectBoardSessions(sessions))).toEqual(['newer']);
    }
  });

  it('uses creation time to break activity timestamp ties across sibling branches', () => {
    const parent = { ...meta('parent'), createdAt: 1, updatedAt: 300, completedAt: 300 };
    const older = { ...meta('older', 'parent', true), createdAt: 2, updatedAt: 300, completedAt: 300 };
    const newer = { ...meta('newer', 'parent', true), createdAt: 3, updatedAt: 300, completedAt: 300 };
    for (const sessions of [
      [parent, older, newer],
      [parent, newer, older],
    ]) {
      expect(ids(selectBoardSessions(sessions))).toEqual(['newer']);
    }
  });

  it('does not let an older errored or interrupted parent hide a newer branch', () => {
    const parents = [
      { ...meta('error-parent'), status: 'error' as const, updatedAt: 100 },
      { ...meta('interrupted-parent'), status: 'closed' as const, interrupted: { at: 100 }, updatedAt: 100 },
    ];
    for (const parent of parents) {
      const branch = {
        ...meta('branch', parent.id, true),
        status: 'idle' as const,
        createdAt: 2,
        updatedAt: 200,
        completedAt: 200,
      };
      expect(ids(selectBoardSessions([parent, branch]))).toEqual(['branch']);
    }
  });

  it('does not collapse through a regular fork boundary', () => {
    const root = { ...meta('root'), updatedAt: 100, completedAt: 100 };
    const fork = { ...meta('fork', 'root'), updatedAt: 200, completedAt: 200 };
    const chained = { ...meta('chained', 'fork', true), updatedAt: 300, completedAt: 300 };
    expect(ids(collapseChainedAncestors([root, fork, chained]))).toEqual(['root', 'chained']);
  });
});

describe('collapseChainedAncestors', () => {
  it('hides the parent of a chained branch, keeping the leaf', () => {
    const parent = meta('p');
    const leaf = meta('c', 'p', true);
    expect(ids(collapseChainedAncestors([parent, leaf]))).toEqual(['c']);
  });

  it('hides every ancestor above a chained leaf (multi-level chain)', () => {
    const grand = meta('g');
    const parent = meta('p', 'g', true);
    const leaf = meta('c', 'p', true);
    expect(ids(collapseChainedAncestors([grand, parent, leaf]))).toEqual(['c']);
  });

  it('keeps parents of regular (non-chained) forks', () => {
    const root = meta('r');
    const fork = meta('f', 'r');
    expect(ids(collapseChainedAncestors([root, fork]))).toEqual(['r', 'f']);
  });

  it('keeps the chained leaf when its parent is missing from the list (archived/deleted)', () => {
    const leaf = meta('c', 'missing', true);
    expect(ids(collapseChainedAncestors([leaf]))).toEqual(['c']);
  });

  it('returns the same array reference when nothing is hidden', () => {
    const root = meta('r');
    const sessions = [root];
    expect(collapseChainedAncestors(sessions)).toBe(sessions);
  });

  it('isBackgroundRunning 在 tasks 数组或活跃布尔信号为真时识别后台任务与 XAgent', () => {
    expect(isBackgroundRunning('idle', undefined, false, [{ status: 'running' }])).toBe(true);
    expect(isBackgroundRunning('closed', undefined, false, [{ status: 'completed' }])).toBe(false);
    expect(isBackgroundRunning('idle', undefined, false, true)).toBe(true);
    expect(isBackgroundRunning('idle', undefined, true, true)).toBe(false);
    expect(isBackgroundRunning('running', undefined, false, true)).toBe(false);
  });
});
