import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import { BUILTIN_ROLE_INHERIT_PATTERN, BUILTIN_SUBAGENT_ROLES, mergedSubagentRoles, subagentRoleBadge } from './subagentPresets';

describe('subagentRoleBadge — 任务卡类别徽标', () => {
  it('命中内置角色表取 emoji 与显示名（大小写不敏感）', () => {
    expect(subagentRoleBadge('explore')).toEqual({ icon: '🔍', label: 'explore' });
    expect(subagentRoleBadge('Task')).toEqual({ icon: '🛠', label: 'Task' });
    expect(subagentRoleBadge('REVIEWER')).toEqual({ icon: '👁', label: '代码审查' }); // claude 预设优先
  });

  it('未命中回落 ◇ + 原文；空白值返回 null（不渲染）', () => {
    expect(subagentRoleBadge('my-custom-agent')).toEqual({ icon: '◇', label: 'my-custom-agent' });
    expect(subagentRoleBadge('general-purpose')).toEqual({ icon: '◇', label: 'general-purpose' });
    expect(subagentRoleBadge('  ')).toBeNull();
    expect(subagentRoleBadge(undefined)).toBeNull();
  });

  it('卡标题已以类别名开头时不重复渲染徽标', () => {
    // 派发描述常写成「<类别> <题目>」：标题里已有类别名，再挂同字徽标纯重复
    //（实测：implementation review 的卡标题以 impl-review 开头，徽标又是
    // impl-reviewer —— 看着像模型徽标位显示错了）。
    expect(subagentRoleBadge('impl-reviewer', 'impl-review 沙漏翻转增量')).toBeNull();
    expect(subagentRoleBadge('explore', 'explore · 盘点 shared 层')).toBeNull();
    expect(subagentRoleBadge('my-custom-agent', 'my-custom-agent 复核')).toBeNull();
    expect(subagentRoleBadge('Task', 'Task 派发复核')).toBeNull();
  });

  it('标题不以类别名开头时照常渲染；过短首词不参与去重', () => {
    expect(subagentRoleBadge('explore', '审计代码')).toEqual({ icon: '🔍', label: 'explore' });
    expect(subagentRoleBadge('explore', '子代理 explore · 盘点')).toEqual({ icon: '🔍', label: 'explore' });
    // 首词 <3 字符不做前缀匹配（「ex 复核」不该吞掉 explore 徽标）。
    expect(subagentRoleBadge('explore', 'ex 复核')).toEqual({ icon: '🔍', label: 'explore' });
  });

  it('去重只认单向前缀：首词是普通词/更长对象名时徽标照常显示', () => {
    // 反向匹配（类别名是首词的前缀）会把普通首词当成类别名 —— 实测反例：
    expect(subagentRoleBadge('Task', 'Taskbar layout fix')).toEqual({ icon: '🛠', label: 'Task' });
    expect(subagentRoleBadge('reviewer', '代码审查器崩溃排查')).toEqual({ icon: '👁', label: '代码审查' });
  });
});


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
