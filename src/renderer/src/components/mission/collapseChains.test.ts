import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { collapseChainedAncestors } from './collapseChains';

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
});
