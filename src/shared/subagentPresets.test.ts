import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import { BUILTIN_ROLE_INHERIT_PATTERN, BUILTIN_SUBAGENT_ROLES, builtinAgentEnvOverrides, builtinAgentSwitchEngines, builtinAgentSwitchKey, claudeSubagentPresets, engineBuiltinAgent, engineBuiltinAgents, engineHasBuiltinAgentSwitches, localizedBuiltinRoleDescription, localizedEngineBuiltinAgentDescription, mergedSubagentRoles, subagentRoleBadge } from './subagentPresets';

describe('subagentRoleBadge — 任务卡类别徽标', () => {
  it('命中内置角色表取 emoji 与显示名（大小写不敏感）', () => {
    // `Explore` 是引擎编译期内置代理（claude 真实 agent 名）：必须命中引擎内置台账，
    // 而不是别家同 slug 的 `explore` —— 旧池序把它显示成了 opencode 的角色名。
    expect(subagentRoleBadge('explore')).toEqual({ icon: '🔍', label: 'Explore' });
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
    // 首词 <3 字符（如 UI / QA）但整串同名或以「完整角色名 + 分隔符」起头时，同样必须去重（2026-11-18 真机截图回归）。
    expect(subagentRoleBadge('UI Style & Contract Reviewer', 'UI Style & Contract Reviewer')).toBeNull();
    expect(subagentRoleBadge('UI Style & Contract Reviewer', 'UI Style & Contract Reviewer · Round 2')).toBeNull();
    expect(subagentRoleBadge('QA', 'QA: 登录回归')).toBeNull();
  });

  it('标题不以类别名开头时照常渲染；过短首词不参与去重', () => {
    expect(subagentRoleBadge('explore', '审计代码')).toEqual({ icon: '🔍', label: 'Explore' });
    expect(subagentRoleBadge('explore', '子代理 explore · 盘点')).toEqual({ icon: '🔍', label: 'Explore' });
    // 首词 <3 字符不做前缀匹配（「ex 复核」不该吞掉 explore 徽标）。
    expect(subagentRoleBadge('explore', 'ex 复核')).toEqual({ icon: '🔍', label: 'Explore' });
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

describe('ENGINE_BUILTIN_AGENTS — 引擎编译期内置代理台账', () => {
  it('claude 内置 Explore 固定落 opus 槽位（带引擎侧逃生开关）、Plan 跟随主模型', () => {
    expect(engineBuiltinAgents('claude').map((a) => a.id)).toEqual(['Explore', 'Plan']);
    const explore = engineBuiltinAgent('claude', 'explore'); // 大小写不敏感（引擎侧大小写与应用 slug 混用）
    expect(explore?.modelPolicy).toEqual({ kind: 'alias', alias: 'opus' });
    expect(explore?.escapeEnv?.name).toBe('CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP');
    expect(engineBuiltinAgent('claude', 'Plan')?.modelPolicy).toEqual({ kind: 'inherit' });
  });

  it('未登记引擎 / 未登记 agent 一律返回空：台账不虚构（宁可没有，也不给错的解析结论）', () => {
    expect(engineBuiltinAgents('codex')).toEqual([]);
    expect(engineBuiltinAgents(undefined)).toEqual([]);
    expect(engineBuiltinAgent('claude', 'general-purpose')).toBeUndefined();
    expect(engineBuiltinAgent(undefined, 'Explore')).toBeUndefined();
  });

  it('内置代理徽标取引擎侧真实名（Plan 命中、大小写不敏感）', () => {
    expect(subagentRoleBadge('Plan')).toEqual({ icon: '📐', label: 'Plan' });
    expect(subagentRoleBadge('EXPLORE')).toEqual({ icon: '🔍', label: 'Explore' });
  });
});

describe('引擎内置代理开关（受控 env 注入）', () => {
  it('开关键 → 受控环境变量：只认台账登记且带 escapeEnv 的条目', () => {
    expect(builtinAgentEnvOverrides('claude', ['claude:Explore'])).toEqual({ CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP: '1' });
    // Plan 无 escapeEnv、codex 未登记开关、伪造键（把 env 名当 agent id）一律不产出变量。
    expect(builtinAgentEnvOverrides('claude', ['claude:Plan', 'codex:explorer', 'claude:CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP'])).toEqual({});
    expect(builtinAgentEnvOverrides(undefined, ['claude:Explore'])).toEqual({});
  });

  it('空集合 / 缺省 = 不注入任何变量（零配置零行为变化）', () => {
    expect(builtinAgentEnvOverrides('claude', [])).toEqual({});
    expect(builtinAgentEnvOverrides('claude', undefined)).toEqual({});
    expect(engineHasBuiltinAgentSwitches('claude')).toBe(true);
    expect(engineHasBuiltinAgentSwitches('codex')).toBe(false);
    expect(builtinAgentSwitchKey('claude', 'Explore')).toBe('claude:Explore');
  });
});

describe('内置代理开关 → 涉及引擎（两条写入路径共用判定）', () => {
  it('取变更前后两态的并集；只收台账登记过开关的引擎', () => {
    expect(builtinAgentSwitchEngines(['claude:Explore'], undefined)).toEqual(['claude']);
    expect(builtinAgentSwitchEngines(undefined, ['claude:Explore'])).toEqual(['claude']);
    expect(builtinAgentSwitchEngines(['claude:Explore'], ['claude:Explore'])).toEqual(['claude']);
    // 未登记开关的引擎 / 伪造键 / 非法项都不算（否则会白刷一遍无关引擎）。
    expect(builtinAgentSwitchEngines(['codex:explorer', 'nope', 42 as unknown as string])).toEqual([]);
    expect(builtinAgentSwitchEngines(undefined, undefined)).toEqual([]);
  });
});


describe('subagentPresets (English localization)', () => {
  it('returns English presets and built-in role descriptions when lang is en', () => {
    const enPresets = claudeSubagentPresets('en');
    expect(enPresets.length).toBeGreaterThan(0);
    for (const preset of enPresets) {
      expect(preset.displayName + preset.description + preset.prompt).not.toMatch(/[\u4e00-\u9fff]/);
    }
    expect(localizedBuiltinRoleDescription('codex', 'default', 'fallback', 'en')).toBe('Codex built-in default subagent.');
    expect(localizedBuiltinRoleDescription('codex', 'custom', 'fallback', 'en')).toBe('fallback');
    expect(localizedEngineBuiltinAgentDescription('claude', 'Explore', 'fallback', 'en')).toBe(
      'CLI compiled built-in read-only search agent (broad codebase lookup, no code review).',
    );
  });
});
