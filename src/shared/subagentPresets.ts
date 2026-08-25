import type { SubagentRole } from './types';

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
