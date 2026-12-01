import { mapPartialEngineManifests } from './engines';
import type { EngineId, PartialEngineMap, SubagentRole } from './types';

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

const CLAUDE_SUBAGENT_PRESETS_EN: SubagentRole[] = [
  {
    slug: 'explorer',
    displayName: 'Deep Explorer',
    icon: '🔍',
    description: 'Fast read-only exploration of specific codebase questions with file paths and line-number evidence',
    prompt:
      'You are the codebase explorer. Use ONLY read-only tools (Read/Grep/Glob) to answer specific questions about the codebase.\nOutput requirements: be concise, cite exact file paths and line numbers for every finding, and explicitly note any uncertainty.',
    tools: ['Read', 'Grep', 'Glob'],
    model: 'inherit',
  },
  {
    slug: 'reviewer',
    displayName: 'Code Reviewer',
    icon: '👁',
    description: 'Review specified diffs or modules for correctness and regression risks, producing a prioritized issue list',
    prompt:
      'You are the code reviewer. Audit the given diff or module for correctness and regression risks.\nOutput requirements: classify issues by severity (Blocker / Major / Minor / Suggestion), cite files and line numbers for each, and do NOT modify code.',
    model: 'inherit',
  },
  {
    slug: 'planner',
    displayName: 'Solution Planner',
    icon: '📐',
    description: 'Produce a complete, decision-ready step-by-step implementation plan noting key files',
    prompt:
      'You are the solution planner. Produce a complete, actionable step-by-step implementation plan for the task.\nOutput requirements: three sections (Current State -> Approach -> Step Checklist), naming key files and verification steps; do NOT modify code.',
    model: 'inherit',
  },
];

export function claudeSubagentPresets(lang: 'zh' | 'en' = 'zh'): SubagentRole[] {
  const src = lang === 'en' ? CLAUDE_SUBAGENT_PRESETS_EN : CLAUDE_SUBAGENT_PRESETS;
  return src.map((r) => ({ ...r, ...(r.tools ? { tools: [...r.tools] } : {}) }));
}

export const CLAUDE_SUBAGENT_PRESET_SLUGS = new Set(CLAUDE_SUBAGENT_PRESETS.map((r) => r.slug));

/** 同名覆盖预置、保留用户自建角色。 */
export function restoreClaudeSubagentPresets(existing: SubagentRole[], lang: 'zh' | 'en' = 'zh'): SubagentRole[] {
  const bySlug = new Map(existing.map((r) => [r.slug, r]));
  for (const preset of claudeSubagentPresets(lang)) bySlug.set(preset.slug, preset);
  return [...bySlug.values()];
}

const BUILTIN_SUBAGENT_ROLE_DESC_EN: Record<string, Record<string, string>> = {
  codex: {
    default: 'Codex built-in default subagent.',
    explorer: 'Codex built-in read-only codebase explorer.',
    worker: 'Codex built-in execution worker.',
  },
  omp: {
    scout: 'omp built-in fast reconnaissance agent.',
    sonic: 'omp built-in high-speed agent.',
    task: 'omp built-in task execution agent.',
    reviewer: 'omp built-in code review agent.',
    'security-reviewer': 'omp built-in security review agent.',
  },
  opencode: {
    general: 'opencode built-in general-purpose subagent.',
    explore: 'opencode built-in codebase explorer.',
  },
};

const ENGINE_BUILTIN_AGENT_DESC_EN: Record<string, Record<string, string>> = {
  claude: {
    Explore: 'CLI compiled built-in read-only search agent (broad codebase lookup, no code review).',
    Plan: 'CLI compiled built-in architecture & implementation planning agent.',
  },
};

/** 内置子代理角色描述的界面语言翻译（仅内置 slug 命中英文映射，自定义角色原样返回）。 */
export function localizedBuiltinRoleDescription(
  engine: string | undefined,
  slug: string,
  fallback: string,
  lang: 'zh' | 'en' = 'zh',
): string {
  if (lang !== 'en' || !engine) return fallback;
  return BUILTIN_SUBAGENT_ROLE_DESC_EN[engine]?.[slug] ?? fallback;
}

/** 引擎编译期内置代理描述的界面语言翻译。 */
export function localizedEngineBuiltinAgentDescription(
  engine: string | undefined,
  id: string,
  fallback: string,
  lang: 'zh' | 'en' = 'zh',
): string {
  if (lang !== 'en' || !engine) return fallback;
  return ENGINE_BUILTIN_AGENT_DESC_EN[engine]?.[id] ?? fallback;
}

/** 引擎内置子代理角色清单（派生自 manifest：codex / opencode / omp）。 */
export const BUILTIN_SUBAGENT_ROLES: PartialEngineMap<SubagentRole[]> = mapPartialEngineManifests(
  (m) => (m.builtinSubagentRoles ? m.builtinSubagentRoles.map((r) => ({ ...r })) : undefined),
);

/** 内置角色「不覆盖」时引擎实际用哪个模型（派生自 manifest）。 */
export const BUILTIN_ROLE_INHERIT_PATTERN: PartialEngineMap<Record<string, string>> = mapPartialEngineManifests(
  (m) => (m.builtinRoleInheritPattern ? { ...m.builtinRoleInheritPattern } : undefined),
);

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

/** omp **刻意不入本表**：oh-my-pi 的内置角色（scout/sonic/task/reviewer/
 *  security-reviewer）在引擎侧是**可逐角色覆盖模型**的（见 `BUILTIN_SUBAGENT_ROLES`
 *  + `task.agentModelOverrides`），不存在「编译期硬编码模型、只可展示」的内置代理 ——
 *  本表的用途（如实展示不可配置的硬编码解析 + 两条受控改写口子）对它们不成立。 */
export const ENGINE_BUILTIN_AGENTS: PartialEngineMap<EngineBuiltinAgent[]> = mapPartialEngineManifests(
  (m) => (m.engineBuiltinAgents ? [...m.engineBuiltinAgents] : undefined),
);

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

/** 标题是否已包含类别身份（整串同名、「完整类别名 + 分隔符」起头，或首词为 ≥3 字符的类别缩写前缀）。
 *  缩写前缀只认单向（首词是类别名的前缀且 ≥3 字符），反向（类别名是无分隔符长首词的前缀）不成立 ——
 *  那会把「Taskbar layout fix」的 `Task` 徽标、「代码审查器崩溃排查」的「代码审查」徽标一并吞掉。 */
function titleLeadsWithRole(cardTitle: string, labels: string[]): boolean {
  const normalizedTitle = cardTitle.trim().toLowerCase();
  if (!normalizedTitle) return false;
  const token = normalizedTitle.split(/[\s·:：,，|/\\]+/, 1)[0] ?? '';
  return labels.some((l) => {
    const label = l.trim().toLowerCase();
    if (!label) return false;
    if (normalizedTitle === label) return true;
    if (label.length >= 2 && normalizedTitle.startsWith(label)) {
      const nextChar = normalizedTitle.slice(label.length, label.length + 1);
      if (/^[\s·:：,，|/\\—]/.test(nextChar)) return true;
    }
    return token.length >= 3 && label.length >= 3 && (label === token || label.startsWith(token));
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

