/**
 * shadowGitObserver 单测：**落盘格式与采样闸**的唯一真源。
 * 契约 501：影子 git 台账保活与基线自愈的可观测面（显式字段白名单 + 采样闸）。
 *
 * 钉住语义（旧实现真红过）：
 *  ① 明细字段（keptRefs / skippedHashes / durationMs / error / staleBaseline …）必须原样落盘，
 *     且**绝不出现字符索引键**（`{"0":"a","1":"b"}`）—— 旧实现用
 *     `...(event.hash || event.durationMs || event.error || {})` 展开字符串，明细全丢且行结构被污染，
 *     诊断脚本读到的恒为空（2026-10-31 实测）；
 *  ② `skippedHashes` 只留前 20 条样本（行宽有界），总数由 `skippedCount` 表达；
 *  ③ `root` 只落 basename，日志不暴露用户目录结构；
 *  ④ 高频 `diff` 的 start / 快速成功只进指标不落盘；失败（`ok=false`）、慢样本（≥ 2000ms）必须落盘。
 */
import { describe, expect, it } from 'vitest';

import type { ShadowGitAllEvent } from './shadowGitObserver';
import { projectShadowLogLine, shouldPersistShadowLog, SLOW_DIFF_MS } from './shadowGitObserver';

const base = {
  timestamp: 1_700_000_000_000,
  traceId: 'trace-1',
  root: '/home/user/project/',
  scope: 'gc',
  phase: 'createRefs',
  status: 'success',
} as const;

function lineOf(event: ShadowGitAllEvent): Record<string, unknown> {
  return projectShadowLogLine(event);
}

describe('projectShadowLogLine', () => {
  it('① 明细字段原样落盘，不出现字符索引键', () => {
    const line = lineOf({
      ...base,
      keptRefs: 12,
      skippedCount: 2,
      skippedHashes: ['abcdef12... (non-existent)', 'cafe3456... (update-ref failed)'],
      durationMs: 42,
      error: 'boom',
    });

    expect(line).toMatchObject({
      ts: 1_700_000_000_000,
      traceId: 'trace-1',
      root: 'project',
      scope: 'gc',
      phase: 'createRefs',
      status: 'success',
      keptRefs: 12,
      skippedCount: 2,
      durationMs: 42,
      error: 'boom',
    });
    expect(line.skippedHashes).toEqual(['abcdef12... (non-existent)', 'cafe3456... (update-ref failed)']);
    // 旧实现的字符串展开会把每个字符变成 `0`/`1`/`2`… 键
    for (const key of Object.keys(line)) expect(/^\d+$/.test(key)).toBe(false);
  });

  it('② skippedHashes 截断到 20 条样本，空数组整键省略', () => {
    const many = Array.from({ length: 30 }, (_, i) => `hash${i}... (non-existent)`);
    const line = lineOf({ ...base, skippedHashes: many, skippedCount: 30 });
    expect((line.skippedHashes as string[]).length).toBe(20);
    expect(line.skippedCount).toBe(30);

    const empty = lineOf({ ...base, skippedHashes: [] });
    expect('skippedHashes' in empty).toBe(false);
  });

  it('③ root 只落 basename（空 root 不产生 undefined）', () => {
    expect(lineOf({ ...base, root: 'C:\\Users\\u\\repo\\' }).root).toBe('repo');
    expect(lineOf({ ...base, root: '' }).root).toBe('');
  });

  it('④ 未给值的明细字段不进行（不写 undefined/null/空串）', () => {
    const line = lineOf({ ...base });
    expect('error' in line).toBe(false);
    expect('hash' in line).toBe(false);
    expect('durationMs' in line).toBe(false);
  });

  it('⑤ heal 事件带 staleBaseline / newBaseline', () => {
    const line = lineOf({
      ...base,
      scope: 'heal',
      phase: 'reset',
      staleBaseline: 'aaaa1111...',
      newBaseline: 'bbbb2222...',
    });
    expect(line).toMatchObject({ scope: 'heal', phase: 'reset', staleBaseline: 'aaaa1111...', newBaseline: 'bbbb2222...' });
  });

  it('⑥ maintain 事件带 readiness、删除开关、数量与仓库名', () => {
    const repoName = 'a'.repeat(40);
    const line = lineOf({
      ...base,
      scope: 'maintain',
      phase: 'clean',
      sessionCatalogReady: true,
      orphanRemovalEnabled: false,
      removedRepos: 1,
      removedTmpPacks: 2,
      removedRepoNames: [repoName],
      freedBytes: 123,
    });
    expect(line).toMatchObject({
      sessionCatalogReady: true,
      orphanRemovalEnabled: false,
      removedRepos: 1,
      removedTmpPacks: 2,
      removedRepoNames: [repoName],
      freedBytes: 123,
    });
  });
});

describe('shouldPersistShadowLog', () => {
  it('高频 diff：start 与快速成功不落盘', () => {
    expect(shouldPersistShadowLog({ ...base, scope: 'diff', phase: 'diffStat', status: 'start' })).toBe(false);
    expect(
      shouldPersistShadowLog({ ...base, scope: 'diff', phase: 'diffStat', status: 'success', ok: true, durationMs: 10 }),
    ).toBe(false);
  });

  it('高频 diff：ok=false / error / 慢样本必须落盘', () => {
    expect(
      shouldPersistShadowLog({ ...base, scope: 'diff', phase: 'diffStat', status: 'success', ok: false, durationMs: 10 }),
    ).toBe(true);
    expect(
      shouldPersistShadowLog({ ...base, scope: 'diff', phase: 'diffStat', status: 'error', durationMs: 5 }),
    ).toBe(true);
    expect(
      shouldPersistShadowLog({
        ...base,
        scope: 'diff',
        phase: 'diffStat',
        status: 'success',
        ok: true,
        durationMs: SLOW_DIFF_MS,
      }),
    ).toBe(true);
  });

  it('非 diff 作用域一律落盘（gc / snapshot / refuse / heal / maintain）', () => {
    for (const scope of ['gc', 'snapshot', 'refuse', 'heal', 'maintain'] as const) {
      expect(shouldPersistShadowLog({ ...base, scope, phase: 'finish' } as ShadowGitAllEvent)).toBe(true);
    }
  });
});
