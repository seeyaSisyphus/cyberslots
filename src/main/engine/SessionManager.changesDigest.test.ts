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

import type { SessionChangeEntry } from '@shared/ipc';

import {
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { SessionManager } from './SessionManager';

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
  return createTestSessionManager(state.dir, { workspaces: [] }).sm;
}

/** 注入会话元数据（changesDigest 只读 id 与 cwd）。 */
function injectMeta(sm: SessionManager, id: string, cwd: string): void {
  const meta = makeTestSessionMeta(id, 'codex', { cwd, chatMode: 'work', modelId: 'm' });
  sessionManagerSeam(sm).sessions.set(id, createTestLiveSession(meta));
}

/** 打桩 ChangeTracker.auditList（本测试只验 digest 的取数与格式，不重跑台账）。 */
function stubAuditList(sm: SessionManager, entries: SessionChangeEntry[], widened: number): void {
  vi.spyOn(sessionManagerSeam(sm).changes, 'auditList').mockResolvedValue({ entries, widened });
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

  it('changesDigestMany 汇总历任执行者改动：保留早任赛前基线 diff、合入新任文件并消去重叠存疑', async () => {
    const sm = makeSM();
    const cwd = join(state.dir, 'work');
    injectMeta(sm, 'builder-1', cwd);
    injectMeta(sm, 'builder-2', cwd);
    const aPath = join(cwd, 'a.ts');
    const bPath = join(cwd, 'b.ts');
    const cPath = join(cwd, 'c.ts');
    const dPath = join(cwd, 'd.ts');
    const ePath = join(cwd, 'e.ts');

    vi.spyOn(sessionManagerSeam(sm).changes, 'auditList').mockImplementation(async (sid) => {
      if (sid === 'builder-1') {
        return {
          entries: [
            entry(aPath, 100, 10, 'modified'), // 重叠文件：早任持有赛前累计 diff
            entry(bPath, 50, 0, 'added'), // 仅早任改动
            entry(dPath, 7, 2, 'accepted'), // 早任已接受，后任再改应采用后任非 accepted 条目
            entry(ePath, 12, 1, 'modified'), // 早任为 widened（尾部 1 条）
          ],
          widened: 1,
        };
      }
      return {
        entries: [
          entry(aPath, 5, 2, 'modified'), // 后任仅含增量 diff
          entry(cPath, 30, 0, 'added'), // 仅后任新增
          entry(dPath, 9, 3, 'modified'), // 后任改写早任已接受文件
          entry(ePath, 4, 0, 'modified'), // 后任直接命中 ePath → 消去 widened 存疑
        ],
        widened: 0,
      };
    });

    const digest = await sm.changesDigestMany(['builder-1', 'deleted-prev', 'builder-2']);
    expect(digest).toContain(`M ${aPath} (+100/-10)`);
    expect(digest).not.toContain(`M ${aPath} (+5/-2)`);
    expect(digest).toContain(`A ${bPath} (+50/-0)`);
    expect(digest).toContain(`A ${cPath} (+30/-0)`);
    expect(digest).toContain(`M ${dPath} (+9/-3)`);
    expect(digest).not.toContain('[已接受]');
    expect(digest).toContain(`M ${ePath} (+12/-1)`);
    // ePath 已被 builder-2 直接命中，不再标注归属存疑
    expect(digest).not.toContain('归属存疑');
  });

  it('changesDigestMany 合并后仍存疑的条目按去重后真实条数标注', async () => {
    const sm = makeSM();
    const cwd = join(state.dir, 'work');
    injectMeta(sm, 'builder-1', cwd);
    injectMeta(sm, 'builder-2', cwd);
    const sharedPath = join(cwd, 'shared.ts');
    vi.spyOn(sessionManagerSeam(sm).changes, 'auditList').mockImplementation(async () => ({
      entries: [entry(sharedPath, 8, 1, 'modified')],
      widened: 1,
    }));

    const digest = await sm.changesDigestMany(['builder-1', 'builder-2']);
    expect(digest).toContain(`M ${sharedPath} (+8/-1)`);
    expect(digest).toContain('有 1 项');
  });
});
