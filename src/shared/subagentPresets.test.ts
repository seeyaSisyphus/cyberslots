import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import { BUILTIN_ROLE_INHERIT_PATTERN, BUILTIN_SUBAGENT_ROLES, mergedSubagentRoles } from './subagentPresets';

describe('mergedSubagentRoles', () => {
  it('codex/opencode/omp 默认展示引擎内置角色，模型 inherit', () => {
    expect(mergedSubagentRoles('codex', undefined).map((r) => r.slug)).toEqual(['default', 'explorer', 'worker']);
    expect(mergedSubagentRoles('opencode', undefined).map((r) => r.slug)).toEqual(['general', 'explore']);
    expect(mergedSubagentRoles('omp', undefined).map((r) => r.slug)).toEqual(['scout', 'sonic', 'task', 'reviewer', 'security-reviewer']);
    expect(mergedSubagentRoles('omp', undefined).every((r) => r.model === 'inherit')).toBe(true);
  });

  // 上游移除角色后若只删清单、忘了别名表，会留下指向不存在 agent 的死覆盖。
  it('别名表只覆盖确实存在的内置角色', () => {
    for (const [engine, patterns] of Object.entries(BUILTIN_ROLE_INHERIT_PATTERN)) {
      const roles = BUILTIN_SUBAGENT_ROLES[engine as EngineId] ?? [];
      for (const slug of Object.keys(patterns ?? {})) expect(roles.some((r) => r.slug === slug)).toBe(true);
    }
  });

  it('保存的内置角色模型覆盖生效，prompt 留空不覆盖内置定义', () => {
    const rows = mergedSubagentRoles('omp', [{ slug: 'scout', displayName: 'Scout', description: 'x', prompt: '', model: 'openrouter/stealth/ox-alpha' }]);
    expect(rows.find((r) => r.slug === 'scout')?.model).toBe('openrouter/stealth/ox-alpha');
    expect(rows.find((r) => r.slug === 'scout')?.prompt).toBe('');
  });

  it('自定义角色追加在内置角色之后', () => {
    const rows = mergedSubagentRoles('codex', [{ slug: 'my-agent', displayName: 'My', description: 'x', prompt: 'p', model: 'inherit' }]);
    expect(rows.map((r) => r.slug).slice(-1)).toEqual(['my-agent']);
  });

  it('claude 无内置清单（只走自定义模板）', () => {
    expect(BUILTIN_SUBAGENT_ROLES.claude ?? []).toHaveLength(0);
  });
});
