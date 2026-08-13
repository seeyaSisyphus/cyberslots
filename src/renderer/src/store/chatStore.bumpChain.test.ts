// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { bumpSessionChain } from './chatStore';

const meta = (id: string, parentId?: string): SessionMeta => ({
  id,
  parentId,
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

const ts = (sessions: SessionMeta[], id: string): number => sessions.find((m) => m.id === id)!.updatedAt;

describe('bumpSessionChain', () => {
  it('bumps the session and every ancestor to the same timestamp, leaving others untouched', () => {
    const grand = meta('g');
    const parent = meta('p', 'g');
    const child = meta('c', 'p');
    const other = meta('o');
    const next = bumpSessionChain([grand, parent, child, other], 'c');

    expect(ts(next, 'c')).toBeGreaterThan(0);
    expect(ts(next, 'p')).toBe(ts(next, 'c'));
    expect(ts(next, 'g')).toBe(ts(next, 'c'));
    expect(ts(next, 'o')).toBe(0);
  });

  it('bumps only the session itself when it has no parent', () => {
    const root = meta('r');
    const other = meta('o');
    const next = bumpSessionChain([root, other], 'r');

    expect(ts(next, 'r')).toBeGreaterThan(0);
    expect(ts(next, 'o')).toBe(0);
  });

  it('stops at a parent missing from the list (archived/deleted)', () => {
    const child = meta('c', 'missing');
    const next = bumpSessionChain([child], 'c');

    expect(ts(next, 'c')).toBeGreaterThan(0);
  });

  it('returns the same array reference when the session is unknown', () => {
    const root = meta('r');
    const sessions = [root];

    expect(bumpSessionChain(sessions, 'nope')).toBe(sessions);
  });
});
