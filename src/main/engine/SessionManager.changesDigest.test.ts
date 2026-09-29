/**
 * 赛马审计摘要（SessionManager.changesDigest）回归测试 —— 2026-08-19 事故。
 *
 * 事故：一场赛马四轮审计拿到的【改动摘要】逐字节相同、恒为 2 个文件，而
 * Builder 实际写了 +791 行（含一个 700 行新测试）。机制是共享 cwd 下 Builder
 * 的写入被并发会话台账先持有（ledgeredByOther），保守口径恒不认领 → 摘要
 * 残缺 → 审计对缺失主体的证据判 FAIL → 修复回环空转至配额耗尽、终止未交付。
 *
 * 本文件锁住：①取数改走 auditList（宽召回，能列出 Builder 的真实产出）；
 * ②宽召回时如实标注「归属存疑」并带条数；③未宽召回时输出与旧版逐字一致
 * （不引入格式漂移）；④空摘要仍返回空串（runAuditing 的 5s 宽限重取依赖它）。
 */

import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineId, SessionMeta } from '@shared/types';
import type { SessionChangeEntry } from '@shared/ipc';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = join(tmpdir(), `cs-digest-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(state.dir, { recursive: true });
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

/** 注入会话元数据（changesDigest 只读 id 与 cwd）。 */
function injectMeta(sm: SessionManager, id: string, cwd: string): void {
  const meta = {
    engine: 'codex' as EngineId,
    title: id,
    cwd,
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    id,
  } as SessionMeta;
  (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.set(id, { meta });
}

/** 打桩 ChangeTracker.auditList（本测试只验 digest 的取数与格式，不重跑台账）。 */
function stubAuditList(sm: SessionManager, entries: SessionChangeEntry[], widened: number): void {
  (sm as unknown as { changes: { auditList: unknown } }).changes = {
    auditList: async () => ({ entries, widened }),
  };
}

const entry = (path: string, adds: number, dels: number, status: SessionChangeEntry['status'] = 'modified'): SessionChangeEntry => ({
  path,
  name: path.split(/[\\/]/).pop() ?? path,
  adds,
  dels,
  status,
  sessions: 0,
});

describe('SessionManager.changesDigest（赛马审计摘要）', () => {
  it('宽召回时列出全部产出并标注归属存疑（含条数）', async () => {
    const sm = makeSM();
    const cwd = join(state.dir, 'work');
    injectMeta(sm, 'builder-1', cwd);
    stubAuditList(
      sm,
      [entry(join(cwd, 'QuestionPin.tsx'), 5, 12), entry(join(cwd, 'SessionPage.tsx'), 791, 113)],
      1,
    );

    const digest = await sm.changesDigest('builder-1');
    // 事故里缺失的那个主体文件必须在摘要里（否则审计照样判「方案主体缺失」）。
    expect(digest).toContain('SessionPage.tsx');
    expect(digest).toContain('(+791/-113)');
    expect(digest).toContain('QuestionPin.tsx');
    // 归属存疑如实标注，且带**补入**条数供审计员估量自查成本（不能说成
    // 「以上共 N 项」—— 清单总行数 ≥ N，那样会与可见行数矛盾）。
    expect(digest).toContain('归属存疑');
    expect(digest).toContain('有 1 项');
    expect(digest).not.toContain('以上共 1 项');
  });

  it('未宽召回时输出与旧版逐字一致（无格式漂移、无注记）', async () => {
    const sm = makeSM();
    const cwd = join(state.dir, 'work');
    injectMeta(sm, 'builder-2', cwd);
    stubAuditList(sm, [entry(join(cwd, 'a.ts'), 3, 1, 'added')], 0);

    const digest = await sm.changesDigest('builder-2');
    expect(digest).toBe(`A ${join(cwd, 'a.ts')} (+3/-1)`);
    expect(digest).not.toContain('归属存疑');
  });

  it('已接受条目保持 ✓ 与 [已接受] 标记（打底行格式不变）', async () => {
    const sm = makeSM();
    const cwd = join(state.dir, 'work');
    injectMeta(sm, 'builder-3', cwd);
    stubAuditList(sm, [entry(join(cwd, 'b.ts'), 7, 2, 'accepted')], 0);

    await expect(sm.changesDigest('builder-3')).resolves.toBe(`✓ ${join(cwd, 'b.ts')} (+7/-2) [已接受]`);
  });

  it('无改动 / 未知会话 → 空串（runAuditing 的空摘要宽限重取依赖此语义）', async () => {
    const sm = makeSM();
    const cwd = join(state.dir, 'work');
    injectMeta(sm, 'builder-4', cwd);
    stubAuditList(sm, [], 0);
    await expect(sm.changesDigest('builder-4')).resolves.toBe('');
    // 未知会话直接返回空串，不抛错、不建空摘要。
    await expect(sm.changesDigest('nope')).resolves.toBe('');
  });
});
