/**
 * SessionManager.search 范围过滤测试：新增 sessionIds 后，归档页可以只搜
 * 指定会话，不会因为其他未归档会话占满 limit 而漏掉归档命中。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-search-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return new SessionManager(
    // workspaces 必须存在：构造函数会跑 sweepWorktreeWorkspaceEntities（读其长度）。
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, id: string, title: string, updatedAt: number): void {
  (sm as unknown as { sessions: Map<string, { meta: unknown }> }).sessions.set(id, {
    meta: {
      id,
      engine: 'kimi',
      title,
      cwd: '',
      chatMode: 'chat',
      modelId: 'default',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: updatedAt,
      updatedAt,
      pinned: false,
    },
  });
}

function writeMessages(sessionId: string, text: string): void {
  const dir = join(state.dir, 'messages');
  mkdirSync(dir, { recursive: true });
  const messages = [{ id: 'm-1', kind: 'user', text }] as unknown as UnifiedMessage[];
  writeFileSync(join(dir, `${sessionId}.json`), JSON.stringify(messages), 'utf8');
}

describe('SessionManager.search sessionIds scope', () => {
  it('only scans requested sessions when sessionIds is provided', () => {
    const sm = makeSM();
    injectSession(sm, 's-1', 'Alpha needle title', 300);
    injectSession(sm, 's-2', 'Beta needle title', 200);
    writeMessages('s-1', 's-1 needle content');
    writeMessages('s-2', 's-2 needle content');

    const all = sm.search({ query: 'needle' });
    expect(all.some((h) => h.sessionId === 's-1')).toBe(true);
    expect(all.some((h) => h.sessionId === 's-2')).toBe(true);

    const scoped = sm.search({ query: 'needle', sessionIds: ['s-1'] });
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((h) => h.sessionId === 's-1')).toBe(true);
  });

  it('returns no hits when the requested scope does not match', () => {
    const sm = makeSM();
    injectSession(sm, 's-1', 'needle title', 100);
    expect(sm.search({ query: 'needle', sessionIds: ['missing'] })).toEqual([]);
    expect(sm.search({ query: 'needle', sessionIds: [] })).toEqual([]);
  });
});
