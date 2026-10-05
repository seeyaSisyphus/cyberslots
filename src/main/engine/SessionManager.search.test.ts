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
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, id: string, title: string, updatedAt: number): void {
  // 测试直触私有 sessions 表（无公开注入通道）：具名断言，经编译器不可见的内部结构
  const internals = sm as unknown as { sessions: Map<string, { meta: unknown }> };
  internals.sessions.set(id, {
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
  it('only scans requested sessions when sessionIds is provided', async () => {
    const sm = makeSM();
    injectSession(sm, 's-1', 'Alpha needle title', 300);
    injectSession(sm, 's-2', 'Beta needle title', 200);
    writeMessages('s-1', 's-1 needle content');
    writeMessages('s-2', 's-2 needle content');

    const all = await sm.search({ query: 'needle' });
    expect(all.some((h) => h.sessionId === 's-1')).toBe(true);
    expect(all.some((h) => h.sessionId === 's-2')).toBe(true);

    const scoped = await sm.search({ query: 'needle', sessionIds: ['s-1'] });
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((h) => h.sessionId === 's-1')).toBe(true);
  });

  it('returns no hits when the requested scope does not match', async () => {
    const sm = makeSM();
    injectSession(sm, 's-1', 'needle title', 100);
    expect(await sm.search({ query: 'needle', sessionIds: ['missing'] })).toEqual([]);
    expect(await sm.search({ query: 'needle', sessionIds: [] })).toEqual([]);
  });

  it('★ 未驻留会话的磁盘快照里，加载期已剥的瞬态公告不再被搜到（搜得到→点进去没有 的跨面不一致）', async () => {
    const sm = makeSM();
    injectSession(sm, 's-1', '标题', 100);
    const dir = join(state.dir, 'messages');
    mkdirSync(dir, { recursive: true });
    const messages = [
      { id: 'm-user', kind: 'user', turnId: 1, text: '请把结果导出到文件', createdAt: 1 },
      // 磁盘上残留的历史瞬态行（剥离只标脏不等写盘，文件里仍在）。
      { id: 'm-legacy-export', kind: 'system', turnId: -1, text: '已导出到：D:/tmp/chat.md', createdAt: 2 },
      { id: 'm-legacy-link', kind: 'system', turnId: -1, text: '在工作区内找不到文件: a.ts', createdAt: 3 },
      // 会话事实类公告必须照常可搜（保留面）。
      { id: 'm-fact', kind: 'system', turnId: -1, text: '赛马成果已人工放行交付（最终方案 v1）。', createdAt: 4 },
    ] as unknown as UnifiedMessage[];
    writeFileSync(join(dir, 's-1.json'), JSON.stringify(messages), 'utf8');

    // 未驻留（没走过 load）→ 搜索直读磁盘快照。
    const exportHits = await sm.search({ query: '已导出到' });
    expect(exportHits).toEqual([]);
    const linkHits = await sm.search({ query: '在工作区内找不到文件' });
    expect(linkHits).toEqual([]);
    // 保留面不受影响。
    const factHits = await sm.search({ query: '人工放行交付' });
    expect(factHits.map((h) => h.messageId)).toEqual(['m-fact']);
    // 用户正文照常可搜。
    const userHits = await sm.search({ query: '导出到文件' });
    expect(userHits.map((h) => h.messageId)).toEqual(['m-user']);
  });
});
