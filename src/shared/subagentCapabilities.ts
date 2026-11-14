import type { EngineId, ResolvedSubagentDef } from './types';

/**
 * Subagent capability registry — UI 入口、生效方式、环境覆盖冲突均以此表为
 * 单一真源。后续引擎接入时只在这里注册能力，并在 SessionManager.buildAdapter
 * 接入对应 adapter 的 setSubagentModels。
 */
export type SubagentCapabilityLevel = 'per-role' | 'unified' | 'none';
export type SubagentScope = 'session' | 'global';
export type SubagentRestartScope = 'process' | 'session' | 'server';

export interface SubagentCapability {
  level: SubagentCapabilityLevel;
  /** 作用域：global = 无会话覆盖，仅全局角色表。 */
  scope?: SubagentScope;
  /** 生效边界：process=会话进程重启 / session=新会话 / server=共享 server 重启。 */
  restartScope?: SubagentRestartScope;
  /** true = 回合边界热下发，无需挂起引擎进程（claude 的 initialize.agents）。
   *  缺省 = 改动要靠「挂起/重启引擎」生效，必须等该引擎空闲，
   *  空闲时立即挂起（下次发送懒唤醒并原生续接），忙碌则排队。 */
  hotApply?: boolean;
  /** 存在即压过逐角色配置的全局 env 覆盖（claude: CLAUDE_CODE_SUBAGENT_MODEL）。 */
  globalOverrideEnv?: string;
  /** true = 引擎自带可一键恢复的内置预设角色（仅 claude）。 */
  hasDefaultPresets?: boolean;
  /** true = 子代理可选模型走固定别名槽位（sonnet/opus/...）而非异步目录（仅 claude）。 */
  usesStaticModelSlots?: boolean;
}

export const SUBAGENT_CAPABILITIES: Partial<Record<EngineId, SubagentCapability>> = {
  claude: {
    level: 'per-role',
    scope: 'session',
    restartScope: 'process',
    hotApply: true,
    globalOverrideEnv: 'CLAUDE_CODE_SUBAGENT_MODEL',
    hasDefaultPresets: true,
    usesStaticModelSlots: true,
  },
  opencode: { level: 'per-role', scope: 'global', restartScope: 'server' },
  codex: { level: 'per-role', scope: 'session', restartScope: 'session' },
  // omp：逐角色覆盖经 spawn 级 config overlay（`task.agentModelOverrides`
  // 写成 `--config` 文件）下发，改动要挂起引擎进程（下次发送懒唤醒并原生续接）。
  'omp': { level: 'per-role', scope: 'session', restartScope: 'process' },
  kimi: { level: 'unified', scope: 'global', restartScope: 'server' },
};

/** 已注册子代理能力的引擎名单（遍历/快照的单一真源：别再在手写引擎数组里漏引擎）。 */
export const SUBAGENT_CAPABLE_ENGINES = Object.keys(SUBAGENT_CAPABILITIES) as EngineId[];

/** 引擎子代理能力查表。engine 放宽为 string：移动端 EngineId 是 string 别名
 *  （跨进程协议值不做类型收窄），未知引擎返回 undefined。 */
export function subagentCapability(engine: string | undefined): SubagentCapability | undefined {
  return engine ? (SUBAGENT_CAPABILITIES as Record<string, SubagentCapability | undefined>)[engine] : undefined;
}

/** Claude 子代理模型合法槽位：主模型选择器的 'default' 不适用于 AgentDefinition。 */
export const CLAUDE_SUBAGENT_MODEL_SLUGS = ['sonnet', 'opus', 'haiku', 'fable'] as const;

/** kimi 统一子代理模型的值是**用户自定义别名**（config.toml 里 `[models.<alias>]`
 *  的键），不是引擎模型 id —— 故**不能**套用逐角色那条 id 正则。
 *
 *  实测真别名含斜杠与空格（`wb/deepseek-flash`、`GLM 5.3`、`Kimi K3`）：那条正则
 *  不收空格与斜杠，会把真别名判非法。2026-10-04 事故：手机端下拉原样铺出目录里的
 *  `wb/deepseek-flash`，主进程 `sanitizeKimiSubagentModel` 手写的第二份正则判非法
 *  → RPC 回 -32602 → 用户侧「设置保存失败」。
 *
 *  只排除**真会出事**的形态：控制字符（换行/制表/NUL）与空串/纯空白。该值只作为
 *  JSON 键与 TOML 键下行（TOML 侧由引擎自己给非 bare key 加引号），不进 shell、
 *  不进 env，故空格与斜杠安全。 */
const KIMI_SUBAGENT_ALIAS_RE = /^[^\u0000-\u001F\u007F][^\u0000-\u001F\u007F]{0,127}$/;

/**
 * 完整模型 ID 也允许（AgentDefinition.model 支持），但避免把任意注入字符写进
 * initialize 帧；custom 由主进程解析 ANTHROPIC_CUSTOM_MODEL_OPTION。
 *
 * **准入面单一真源**：UI 候选项过滤（桌面/手机）与全部写入入口
 * （`SettingsStore.set` → `sanitizeKimiSubagentModel`、`setSubagentModel`）都走
 * 这里。任何一端再手写第二份正则都会让「下拉给得出、入口存不下」重现。
 */
const DEFAULT_SUBAGENT_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/\-[\]]{0,127}$/;
const defaultSubagentModelValid = (model: string): boolean => DEFAULT_SUBAGENT_MODEL_RE.test(model);

const SUBAGENT_MODEL_VALIDATORS: Record<EngineId, (model: string) => boolean> = {
  // kimi 判的是别名语法（见上），与逐角色引擎的模型 id 语法是两套。
  kimi: (model) => KIMI_SUBAGENT_ALIAS_RE.test(model.trim()),
  claude: (model) => {
    if (model === 'default') return false;
    if ((CLAUDE_SUBAGENT_MODEL_SLUGS as readonly string[]).includes(model)) return true;
    return defaultSubagentModelValid(model);
  },
  codex: defaultSubagentModelValid,
  opencode: defaultSubagentModelValid,
  dsh: defaultSubagentModelValid,
  omp: defaultSubagentModelValid,
  pi: defaultSubagentModelValid,
  antigravity: defaultSubagentModelValid,
  qoder: defaultSubagentModelValid,
};

export function isValidSubagentModel(engine: EngineId | undefined, model: string): boolean {
  if (!model || model === 'inherit' || model === 'custom') return true;
  if (engine && Object.hasOwn(SUBAGENT_MODEL_VALIDATORS, engine)) {
    return SUBAGENT_MODEL_VALIDATORS[engine](model);
  }
  return defaultSubagentModelValid(model);
}

/** ResolvedSubagentDef 数组的稳定指纹（主进程比较 pending/applied）。 */
export function subagentDefsKey(defs: ResolvedSubagentDef[]): string {
  if (!defs.length) return '';
  return JSON.stringify(defs.map((d) => ({
    slug: d.slug,
    description: d.description,
    prompt: d.prompt ?? '',
    tools: d.tools ?? [],
    model: d.model ?? 'inherit',
  })));
}
