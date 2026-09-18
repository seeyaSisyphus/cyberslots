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
  // omp 18.x 实际内建 5 个角色（EMBEDDED_AGENT_DEFS）。早先的 librarian /
  // designer 已被上游移除（omp CHANGELOG「Removed the librarian agent」/
  // 「Removed the bundled designer subagent」），列出只会得到永不生效的死配置。
  omp: [
    { slug: 'scout', displayName: 'Scout', icon: '🔍', description: 'omp 内置快速侦察代理。', prompt: '', model: 'inherit' },
    { slug: 'sonic', displayName: 'Sonic', icon: '⚡', description: 'omp 内置极速代理。', prompt: '', model: 'inherit' },
    { slug: 'task', displayName: 'Task', icon: '🛠', description: 'omp 内置任务执行代理。', prompt: '', model: 'inherit' },
    { slug: 'reviewer', displayName: 'Reviewer', icon: '👁', description: 'omp 内置代码审查代理。', prompt: '', model: 'inherit' },
    { slug: 'security-reviewer', displayName: 'Security Reviewer', icon: '🛡', description: 'omp 内置安全审查代理。', prompt: '', model: 'inherit' },
  ],
};

/** 内置角色「不覆盖」时引擎实际用哪个模型（只记与当前主模型**不一致**的）。
 *
 *  omp 的 agent frontmatter 用角色别名而非会话模型：scout/sonic = `@smol`、
 *  reviewer = `@slow`，二者经 `settings.modelRoles` 展开（未配置 smol/slow 时
 *  回落 `modelRoles.default`，即**引擎启动时**的主模型），因此运行时切换主模型
 *  **不会**改变这些子代理的模型 —— 与 task（`@task`，真跟随当前主模型）和
 *  security-reviewer（无 frontmatter，回落当前主模型）语义不同。
 *  见 packages/coding-agent/src/config/model-resolver.ts
 *  `shouldInheritDefaultBeforePriority` 与 prompts/agents/*.md frontmatter。
 *  读法：`BUILTIN_ROLE_INHERIT_PATTERN[engine]?.[slug]`。 */
export const BUILTIN_ROLE_INHERIT_PATTERN: Partial<Record<EngineId, Record<string, string>>> = {
  omp: {
    scout: '@smol',
    sonic: '@smol',
    reviewer: '@slow',
  },
};

/** 逐引擎合并子代理角色表补丁（跨端增量写入）。
 *
 *  `set()` 是整字段覆盖，而各端只提交自己改的那一个引擎 —— 不合并就会把另外几个
 *  引擎的角色表连根洗掉。未提供的引擎保留原值；提供空数组 = 清空该引擎（回落内置）。
 *  与 engineDefaults 同构（合并必须发生在 sanitize 之前：sanitizeSubagentRoles 会
 *  丢掉空数组键，之后就无法区分「清空」与「未提供」）。 */
export function mergeSubagentRolesPatch(
  current: Partial<Record<string, SubagentRole[]>> | undefined,
  patch: Partial<Record<string, SubagentRole[]>> | undefined,
): Partial<Record<string, SubagentRole[]>> {
  const out = { ...(current ?? {}) };
  for (const [engine, roles] of Object.entries(patch ?? {})) {
    if (!Array.isArray(roles)) continue;
    if (roles.length === 0) delete out[engine];
    else out[engine] = roles;
  }
  return out;
}

/** 逐引擎比对两张角色表，返回**内容真的变了**的引擎（入队待生效只针对它们：
 *  手机端每次提交都带全量 subagentRoles，无差别入队会把没改的引擎也挂起/重启）。
 *  engine id 由 settings 侧 sanitize 白名单保证（ENGINE_IDS），此处不再重复校验。 */
export function changedSubagentRoleEngines(
  before: Partial<Record<string, SubagentRole[]>> | undefined,
  after: Partial<Record<string, SubagentRole[]>> | undefined,
): EngineId[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const out: EngineId[] = [];
  for (const key of keys) {
    if (JSON.stringify(before?.[key] ?? []) === JSON.stringify(after?.[key] ?? [])) continue;
    out.push(key as EngineId);
  }
  return out;
}

/** 内置角色「不覆盖」时它实际指向哪个模型别名（无别名 = 真跟随当前主模型）。
 *  桌面与移动端展示 inherit 文案的唯一真源；engine 放宽为 string 同 mergedSubagentRoles。 */
export function builtinRoleInheritAlias(engine: string | undefined, slug: string): string | undefined {
  return engine ? (BUILTIN_ROLE_INHERIT_PATTERN as Record<string, Record<string, string> | undefined>)[engine]?.[slug] : undefined;
}

/** 子代理类别徽标（任务卡卡头用）：按类别 slug 匹配出厂/内置角色表取 emoji 与
 *  显示名；未命中回落 ◇ + 原文，空白值返回 null（调用方不渲染）。专有名词
 *  不走 i18n，中英一致。
 *
 *  `cardTitle` 非空时做**去重**：派发方常常把类别名写进任务描述，卡标题就成了
 *  「impl-review 沙漏翻转增量」这种以类别名开头的串 —— 再挂一枚同字徽标纯属
 *  重复（且会挤掉右侧模型徽标的位置，看着像模型名没显示）。标题首词是类别名
 *  的前缀/全称（≥3 字符）时不渲染徽标；不匹配则照旧渲染。 */
export function subagentRoleBadge(type: string | undefined, cardTitle?: string): { icon: string; label: string } | null {
  const raw = type?.trim();
  if (!raw) return null;
  const slug = raw.toLowerCase();
  const pool = [CLAUDE_SUBAGENT_PRESETS, ...Object.values(BUILTIN_SUBAGENT_ROLES)].flat();
  const hit = pool.find((r) => r.slug.toLowerCase() === slug);
  const badge = hit ? { icon: hit.icon ?? '◇', label: hit.displayName } : { icon: '◇', label: raw };
  if (cardTitle && titleLeadsWithRole(cardTitle, [badge.label, raw, slug])) return null;
  return badge;
}

/** 标题首词是否即类别名（全称，或是类别名的前缀 —— 派发时常把类别名截短写进描述）。
 *  只认单向：首词必须是类别名的前缀。反向（类别名是首词的前缀）不成立 —— 那会把
 *  「Taskbar layout fix」的 `Task` 徽标、「代码审查器崩溃排查」的「代码审查」徽标
 *  一并吞掉：那些首词是普通词/对象名，不是类别。 */
function titleLeadsWithRole(cardTitle: string, labels: string[]): boolean {
  const token = cardTitle.trim().split(/[\s·:：,，|/\\]+/, 1)[0]?.toLowerCase() ?? '';
  if (token.length < 3) return false;
  return labels.some((l) => {
    const label = l.trim().toLowerCase();
    return label.length >= 3 && (label === token || label.startsWith(token));
  });
}

/** 内置角色 ⊕ 用户已保存的角色（模型覆盖优先取保存值）；自定义角色追加在后。
 *  engine 放宽为 string：移动端的 EngineId 是 string 别名（跨进程协议值不做类型
 *  收窄），未知引擎返回空表 —— 桌面传 EngineId 同样适用（子类型）。 */
export function mergedSubagentRoles(engine: string | undefined, stored: SubagentRole[] | undefined): SubagentRole[] {
  const builtins = engine ? ((BUILTIN_SUBAGENT_ROLES as Record<string, SubagentRole[] | undefined>)[engine] ?? []) : [];
  const bySlug = new Map((stored ?? []).map((r) => [r.slug, r]));
  const out: SubagentRole[] = builtins.map((b) => ({ ...b, model: bySlug.get(b.slug)?.model ?? b.model }));
  for (const role of stored ?? []) if (!builtins.some((b) => b.slug === role.slug)) out.push(role);
  return out;
}

