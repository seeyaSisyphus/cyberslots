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

/** omp 18.x 实际内建 5 个角色（EMBEDDED_AGENT_DEFS）。早先的 librarian /
 *  designer 已被上游移除（omp CHANGELOG「Removed the librarian agent」/
 *  「Removed the bundled designer subagent」），列出只会得到永不生效的死配置。
 *  **omp 与 omp-rpc 同一二进制**（不同协议壳），内建角色逐字相同 —— 单一真源共享
 *  同一数组，禁止复制第二份（改一处漏一处的经典坑）。 */
const OMP_BUILTIN_SUBAGENT_ROLES: SubagentRole[] = [
  { slug: 'scout', displayName: 'Scout', icon: '🔍', description: 'omp 内置快速侦察代理。', prompt: '', model: 'inherit' },
  { slug: 'sonic', displayName: 'Sonic', icon: '⚡', description: 'omp 内置极速代理。', prompt: '', model: 'inherit' },
  { slug: 'task', displayName: 'Task', icon: '🛠', description: 'omp 内置任务执行代理。', prompt: '', model: 'inherit' },
  { slug: 'reviewer', displayName: 'Reviewer', icon: '👁', description: 'omp 内置代码审查代理。', prompt: '', model: 'inherit' },
  { slug: 'security-reviewer', displayName: 'Security Reviewer', icon: '🛡', description: 'omp 内置安全审查代理。', prompt: '', model: 'inherit' },
];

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
  omp: OMP_BUILTIN_SUBAGENT_ROLES,
  'omp-rpc': OMP_BUILTIN_SUBAGENT_ROLES,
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
 *  读法：`BUILTIN_ROLE_INHERIT_PATTERN[engine]?.[slug]`。
 *  omp-rpc 与 omp 同一二进制，frontmatter 逐字相同 → 同一份表（见
 *  `OMP_BUILTIN_SUBAGENT_ROLES` 的同源说明）。 */
export const BUILTIN_ROLE_INHERIT_PATTERN: Partial<Record<EngineId, Record<string, string>>> = {
  omp: {
    scout: '@smol',
    sonic: '@smol',
    reviewer: '@slow',
  },
  'omp-rpc': {
    scout: '@smol',
    sonic: '@smol',
    reviewer: '@slow',
  },
};

/** 引擎编译期内置代理台账：模型解析被引擎硬编码，本应用**默认不注册也不覆盖**，
 *  只如实展示；能改写的两条口子都必须显式开启（见下）。
 *
 *  与 `BUILTIN_SUBAGENT_ROLES` 的分工 —— 两者都是「引擎自带角色」，但可写性相反：
 *    · `BUILTIN_SUBAGENT_ROLES`：引擎支持逐角色覆盖模型（codex/opencode/omp），
 *      设置页给模型下拉、由投影层写进引擎配置；
 *    · 本表（引擎内置代理台账）：角色定义编译在引擎二进制里，模型解析链
 *      （别名槽位 / 跟随主模型）默认不可配置 —— 应用侧只如实展示，并提供两条
 *      **默认关闭**的受控口子：`escapeEnv`（引擎侧进程级开关，如让 Explore 跟随
 *      主模型）与 `takeover`（同名接管：把来源角色的定义与模型顶到原生名上注册，
 *      绕过引擎硬编码 cap；代价由设置页逐条明示）。
 *
 *  为什么必须有这张表：2026-09-22 实测 claude 2.1.274 —— 内置 `Explore` 的
 *  AgentDefinition.model 写着 `"inherit"`，但 CLI 内部解析分支把它落到
 *  `inheritCap = "opus"`（真机探针：主模型 sentinel 时子代理请求走 opus 槽位），
 *  而 `Plan` 同为内置却真跟随主模型。应用侧此前完全没有这份台账，于是设置页
 *  对内置代理一律显示「跟随主模型」—— 与引擎实际行为相反，属静默谎言。
 *  引擎升级后该策略可能变化：这张表是**版本相关的观察结论**，改动需同步探针
 *  （scripts/probe-claude-agents-init.mjs 一类）与 docs/features。 */
export interface EngineBuiltinAgent {
  /** 引擎侧真实 agent 名（任务卡 agentType / Task 的 subagent_type 用的就是它）。 */
  id: string;
  displayName: string;
  icon: string;
  description: string;
  /** 模型解析：inherit = 跟随主模型；alias = 引擎硬编码落到该别名槽位。 */
  modelPolicy: { kind: 'inherit' } | { kind: 'alias'; alias: string };
  /** 能改写该策略的**引擎侧**环境变量（存在时设置页给出提示，本应用不代写用户配置）。 */
  escapeEnv?: { name: string; effect: 'inherit' };
  /** **同名接管**可用性（仅当引擎允许按名覆盖内置定义时才登记）：指到本应用的来源角色，
   *  接管即把该角色的 description/prompt/tools/model 顶到原生 agent 名上注册。
   *  2026-09-22 真机实测（claude 2.1.274）：同名注册后 CLI 的内置分支不再参与解析，
   *  内置 Explore 的 opus cap 失效、实际跑我们给的 model；代价是引擎的 omitClaudeMd
   *  隔离与 whenToUse 文案不再生效、只读护栏改由本应用按角色 tools 重建。 */
  takeover?: { appRoleSlug: string };
}

/** omp / omp-rpc **刻意不入本表**：omp 家族的内置角色（scout/sonic/task/reviewer/
 *  security-reviewer）在引擎侧是**可逐角色覆盖模型**的（见 `BUILTIN_SUBAGENT_ROLES`
 *  + `task.agentModelOverrides`），不存在「编译期硬编码模型、只可展示」的内置代理 ——
 *  本表的用途（如实展示不可配置的硬编码解析 + 两条受控改写口子）对它们不成立。 */
export const ENGINE_BUILTIN_AGENTS: Partial<Record<EngineId, EngineBuiltinAgent[]>> = {
  claude: [
    {
      id: 'Explore',
      displayName: 'Explore',
      icon: '🔍',
      description: 'CLI 编译期内置的只读搜索代理（宽泛撒网查代码，不做审查）。',
      modelPolicy: { kind: 'alias', alias: 'opus' },
      escapeEnv: { name: 'CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP', effect: 'inherit' },
      // 唯一值得接管的：Explore 是引擎里**唯一**被硬编码钉住模型的内置代理，
      // 且它对应的正是「深度探索」这个只读角色（Plan 真跟随主模型，接管只增风险）。
      takeover: { appRoleSlug: 'explorer' },
    },
    {
      id: 'Plan',
      displayName: 'Plan',
      icon: '📐',
      description: 'CLI 编译期内置的架构/实施计划代理。',
      modelPolicy: { kind: 'inherit' },
    },
  ],
};

/** 引擎内置代理查表（大小写不敏感：引擎侧 `Explore` 与应用侧小写 slug 会混用）。 */
export function engineBuiltinAgent(engine: string | undefined, id: string | undefined): EngineBuiltinAgent | undefined {
  const list = engine ? (ENGINE_BUILTIN_AGENTS as Record<string, EngineBuiltinAgent[] | undefined>)[engine] : undefined;
  const want = id?.trim().toLowerCase();
  if (!list || !want) return undefined;
  return list.find((a) => a.id.toLowerCase() === want);
}

/** 一批接管键（`<engine>:<AgentId>`）→ 涉及引擎名单（与 builtinAgentSwitchEngines 同构：
 *  桌面 IPC 与手机 RPC 两条写入路径共用同一判定，少一处就会出现单端静默失效）。 */
export function builtinAgentTakeoverEngines(...sets: (readonly string[] | undefined)[]): EngineId[] {
  const out: EngineId[] = [];
  for (const set of sets) {
    for (const key of set ?? []) {
      if (typeof key !== 'string') continue;
      const sep = key.indexOf(':');
      if (sep <= 0) continue;
      const engine = key.slice(0, sep);
      if (out.includes(engine as EngineId)) continue;
      if (!engineBuiltinAgent(engine, key.slice(sep + 1))?.takeover) continue;
      out.push(engine as EngineId);
    }
  }
  return out;
}

/** 某引擎的内置代理清单（未知引擎返回空表，调用方零分支）。 */
export function engineBuiltinAgents(engine: string | undefined): EngineBuiltinAgent[] {
  return engine ? ((ENGINE_BUILTIN_AGENTS as Record<string, EngineBuiltinAgent[] | undefined>)[engine] ?? []) : [];
}

/** 引擎内置代理开关的稳定标识：`<engine>:<AgentId>`（见 `ENGINE_BUILTIN_AGENTS.escapeEnv`）。
 *  设置里只存这个键 —— **环境变量名永远取自代码台账**，用户值不可能携带任意 env 名（防注入）。 */
export function builtinAgentSwitchKey(engine: string, agentId: string): string {
  return engine + ':' + agentId;
}

/** 该引擎是否登记了「可被本应用改写」的引擎侧开关（无 = 设置页不渲染开关行）。 */
export function engineHasBuiltinAgentSwitches(engine: string | undefined): boolean {
  return engineBuiltinAgents(engine).some((a) => !!a.escapeEnv);
}

/** 启用集 → 该引擎子进程要注入的环境变量表（只收台账登记的受控开关）。
 *  **空表 = 不注入**：用户自己在 ~/.claude 等处配的同名变量保持原样，本应用只在
 *  用户显式开启时覆盖（与「零配置零行为变化」一致；CLI 后读 settings.json 的 env
 *  段，用户的显式配置仍然优先）。 */
export function builtinAgentEnvOverrides(
  engine: string | undefined,
  enabled: readonly string[] | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!engine || !enabled?.length) return out;
  const want = new Set(enabled);
  for (const agent of engineBuiltinAgents(engine)) {
    const esc = agent.escapeEnv;
    if (!esc || !want.has(builtinAgentSwitchKey(engine, agent.id))) continue;
    out[esc.name] = '1';
  }
  return out;
}

/** 一批开关集合（通常传「变更前 + 变更后」两态）→ 涉及的引擎名单（去重、稳定顺序）。
 *  桌面 IPC 与手机 RPC 两条写入路径必须共用这一判定 —— 少一处就会出现「手机改了不
 *  生效、桌面改了才生效」的静默分叉。只收**台账里确实登记了开关**的引擎。 */
export function builtinAgentSwitchEngines(...sets: (readonly string[] | undefined)[]): EngineId[] {
  const out: EngineId[] = [];
  for (const set of sets) {
    for (const key of set ?? []) {
      if (typeof key !== 'string') continue;
      const sep = key.indexOf(':');
      if (sep <= 0) continue;
      const engine = key.slice(0, sep);
      if (out.includes(engine as EngineId)) continue;
      if (!engineHasBuiltinAgentSwitches(engine)) continue;
      out.push(engine as EngineId);
    }
  }
  return out;
}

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

/** 徽标匹配池（顺序即优先级）：claude 出厂模板 → 引擎编译期内置代理 →
 *  各引擎可覆盖的内置角色。**引擎内置必须排在别家内置之前** —— 匹配只按 slug
 *  小写全等，`Explore` 曾因此命中 opencode 的 `explore` 条目，把 claude 内置代理
 *  显示成别家的角色名。 */
const ROLE_BADGE_POOL = [
  ...CLAUDE_SUBAGENT_PRESETS,
  // 引擎编译期内置代理以 id 作 slug（台账用 id 而非 slug：那是引擎侧真实 agent 名）。
  // 顺序 = 优先级：claude 内置 `Explore` 必须压过别家同名 `explore`（实测绘错反例）。
  ...Object.values(ENGINE_BUILTIN_AGENTS)
    .flat()
    .map((a) => ({ slug: a.id, icon: a.icon, displayName: a.displayName })),
  ...Object.values(BUILTIN_SUBAGENT_ROLES).flat(),
];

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
  const pool = ROLE_BADGE_POOL;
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

