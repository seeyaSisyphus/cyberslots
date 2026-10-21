/**
 * 子代理角色表的跨端增量合并测试（2026-09-16）。
 *
 * 背景：手机端设置页「子代理角色」只提交**自己改的那一个引擎**
 * （`{ 'omp-rpc': [...] }`）。而 settings.set 是整字段覆盖（`{...get(), ...clean}`），
 * 不合并就会把另外几个引擎刚调好的角色表连根洗掉 —— 与 engineDefaults 当年
 * 「部分表写入洗掉其它引擎」同型。
 *
 * 另：合并必须发生在 sanitize **之前**。sanitizeSubagentRoles 会把空数组键丢掉
 * （`if (roles.length) out[id] = roles`），之后就再也分不清「清空该引擎」与
 * 「未提供该引擎」—— 前者必须删除、后者必须保留。
 */

import { describe, expect, it } from 'vitest';

import { changedSubagentRoleEngines, mergeSubagentRolesPatch } from './subagentPresets';
import type { SubagentRole } from './types';

const role = (slug: string, model = 'inherit'): SubagentRole => ({
  slug,
  displayName: slug,
  description: slug,
  prompt: '',
  model,
});

describe('mergeSubagentRolesPatch', () => {
  it('只改一个引擎时其它引擎原样保留', () => {
    const current = { 'omp-rpc': [role('scout', 'a')], codex: [role('explorer', 'b')] };
    const out = mergeSubagentRolesPatch(current, { 'omp-rpc': [role('scout', 'c')] });

    expect(out.codex).toEqual([role('explorer', 'b')]);
    expect(out['omp-rpc']).toEqual([role('scout', 'c')]);
  });

  it('空数组 = 清空该引擎（回落内置），不落空键', () => {
    const out = mergeSubagentRolesPatch({ 'omp-rpc': [role('scout', 'a')], codex: [role('worker')] }, { 'omp-rpc': [] });

    expect('omp-rpc' in out).toBe(false);
    expect(out.codex).toEqual([role('worker')]);
  });

  it('未提供的引擎不受影响', () => {
    const current = { 'omp-rpc': [role('scout', 'a')] };
    expect(mergeSubagentRolesPatch(current, {})).toEqual(current);
  });

  it('无原值时可从空建立', () => {
    expect(mergeSubagentRolesPatch(undefined, { 'omp-rpc': [role('scout', 'x')] })).toEqual({ 'omp-rpc': [role('scout', 'x')] });
  });

  it('非数组值忽略（不破坏现有表）', () => {
    const current = { 'omp-rpc': [role('scout', 'a')] };
    const out = mergeSubagentRolesPatch(current, { 'omp-rpc': 'nope' as unknown as SubagentRole[] });

    expect(out['omp-rpc']).toEqual([role('scout', 'a')]);
  });
});

/**
 * 「待生效」入队只针对真变了的引擎：手机端每次提交都带全量表，
 * 无差别入队会把没改的引擎也挂起一次（白给冷启动 / 共享 server 被无谓重启）。
 */
describe('changedSubagentRoleEngines', () => {
  it('内容变了才算变更（含新增与清空）', () => {
    const before = { 'omp-rpc': [role('scout', 'a')], codex: [role('worker', 'b')] };
    const after = { 'omp-rpc': [role('scout', 'a')], codex: [role('worker', 'c')] };

    expect(changedSubagentRoleEngines(before, after)).toEqual(['codex']);
    expect(changedSubagentRoleEngines(before, { 'omp-rpc': [role('scout', 'a')] })).toEqual(['codex']);
    expect(changedSubagentRoleEngines(before, { ...before, claude: [role('explorer', 'd')] })).toEqual(['claude']);
  });

  it('全量表逐引擎等值 → 空数组（一个都不入队）', () => {
    const table = { 'omp-rpc': [role('scout', 'a')], codex: [role('worker', 'b')] };
    expect(changedSubagentRoleEngines(table, { 'omp-rpc': [role('scout', 'a')], codex: [role('worker', 'b')] })).toEqual([]);
  });
});
