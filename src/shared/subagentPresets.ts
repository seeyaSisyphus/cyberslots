import type { EngineId, SubagentRole } from './types';

/**
 * Claude 出厂子代理模板。默认设置不自动启用（保持「零配置零行为变化」）；
 * 设置页「恢复出厂模板」会写回这三条。模板全部 inherit，明确选择具体模型后
 * 才会真正改变子代理模型。
 */
export const CLAUDE_SUBAGENT_PRESETS: SubagentRole[] = [
  {
    slug: 'explorer',
    displayName: '深度探索',
    icon: '🔍',
    description: '针对代码库的具体问题做快速只读探索，回答附文件路径与行号证据',
    prompt:
      '你是代码库探索者。只使用只读工具（Read/Grep/Glob）回答代码库的具体问题。\n输出要求：结论简洁，每条结论附文件路径与行号证据；不确定处明确说明。',
    tools: ['Read', 'Grep', 'Glob'],
    model: 'inherit',
  },
  {
    slug: 'reviewer',
    displayName: '代码审查',
    icon: '👁',
    description: '对指定 diff 或模块做正确性/回归风险审查，输出分级问题清单',
    prompt:
      '你是代码审查者。对给定的 diff 或模块做正确性与回归风险审查。\n输出要求：按严重度分级（阻断/主要/次要/建议），每条引用文件与行号；不修改代码。',
    model: 'inherit',
  },
  {
    slug: 'planner',
    displayName: '方案规划',
    icon: '📐',
    description: '为实现类任务产出决策完备的分步实施方案，标注关键文件',
    prompt:
      '你是方案规划者。对实现类任务产出决策完备的分步实施方案。\n输出要求：三段式（现状 → 方案 → 步骤清单），标注关键文件与验证方式；不修改代码。',
    model: 'inherit',
  },
];

export const CLAUDE_SUBAGENT_PRESET_SLUGS = new Set(CLAUDE_SUBAGENT_PRESETS.map((r) => r.slug));

/** 同名覆盖预置、保留用户自建角色。 */
export function restoreClaudeSubagentPresets(existing: SubagentRole[]): SubagentRole[] {
  const bySlug = new Map(existing.map((r) => [r.slug, r]));
  for (const preset of CLAUDE_SUBAGENT_PRESETS) bySlug.set(preset.slug, { ...preset });
  return [...bySlug.values()];
}

/** 引擎内置子代理角色清单：这些角色引擎本身就有，Cyberslots 只补充模型覆盖。
 *  prompt 留空 = 不覆盖引擎内置 system prompt/developer instructions。 */
export const BUILTIN_SUBAGENT_ROLES: Partial<Record<EngineId, SubagentRole[]>> = {
  codex: [
    { slug: 'default', displayName: 'Default', description: 'Codex 内置默认子代理。', prompt: '', model: 'inherit' },
    { slug: 'explorer', displayName: 'Explorer', icon: '🔍', description: 'Codex 内置只读代码库探索者。', prompt: '', model: 'inherit' },
    { slug: 'worker', displayName: 'Worker', icon: '🔧', description: 'Codex 内置执行工作员。', prompt: '', model: 'inherit' },
  ],
  opencode: [
    { slug: 'general', displayName: 'general', description: 'opencode 内置通用子代理。', prompt: '', model: 'inherit' },
    { slug: 'explore', displayName: 'explore', icon: '🔍', description: 'opencode 内置代码库探索者。', prompt: '', model: 'inherit' },
  ],
  omp: [
    { slug: 'scout', displayName: 'Scout', icon: '🔍', description: 'omp 内置快速侦察代理。', prompt: '', model: 'inherit' },
    { slug: 'sonic', displayName: 'Sonic', icon: '⚡', description: 'omp 内置极速代理。', prompt: '', model: 'inherit' },
    { slug: 'task', displayName: 'Task', icon: '🛠', description: 'omp 内置任务执行代理。', prompt: '', model: 'inherit' },
    { slug: 'librarian', displayName: 'Librarian', icon: '📚', description: 'omp 内置知识库代理。', prompt: '', model: 'inherit' },
    { slug: 'reviewer', displayName: 'Reviewer', icon: '👁', description: 'omp 内置代码审查代理。', prompt: '', model: 'inherit' },
    { slug: 'security-reviewer', displayName: 'Security Reviewer', icon: '🛡', description: 'omp 内置安全审查代理。', prompt: '', model: 'inherit' },
    { slug: 'designer', displayName: 'Designer', icon: '🎨', description: 'omp 内置设计代理。', prompt: '', model: 'inherit' },
  ],
};

/** 内置角色 ⊕ 用户已保存的角色（模型覆盖优先取保存值）；自定义角色追加在后。 */
export function mergedSubagentRoles(engine: EngineId | undefined, stored: SubagentRole[] | undefined): SubagentRole[] {
  const builtins = engine ? (BUILTIN_SUBAGENT_ROLES[engine] ?? []) : [];
  const bySlug = new Map((stored ?? []).map((r) => [r.slug, r]));
  const out: SubagentRole[] = builtins.map((b) => ({ ...b, model: bySlug.get(b.slug)?.model ?? b.model }));
  for (const role of stored ?? []) if (!builtins.some((b) => b.slug === role.slug)) out.push(role);
  return out;
}

