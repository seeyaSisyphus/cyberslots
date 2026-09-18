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
}

export const SUBAGENT_CAPABILITIES: Partial<Record<EngineId, SubagentCapability>> = {
  claude: { level: 'per-role', scope: 'session', restartScope: 'process', hotApply: true, globalOverrideEnv: 'CLAUDE_CODE_SUBAGENT_MODEL' },
  opencode: { level: 'per-role', scope: 'global', restartScope: 'server' },
  codex: { level: 'per-role', scope: 'session', restartScope: 'session' },
  omp: { level: 'per-role', scope: 'session', restartScope: 'process' },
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

/**
 * 完整模型 ID 也允许（AgentDefinition.model 支持），但避免把任意注入字符写进
 * initialize 帧；custom 由主进程解析 ANTHROPIC_CUSTOM_MODEL_OPTION。
 */
export function isValidSubagentModel(engine: EngineId | undefined, model: string): boolean {
  if (!model || model === 'inherit' || model === 'custom') return true;
  if (engine === 'claude') {
      if (model === 'default') return false;
    if ((CLAUDE_SUBAGENT_MODEL_SLUGS as readonly string[]).includes(model)) return true;
    return /^[A-Za-z0-9][A-Za-z0-9._:/\-[\]]{0,127}$/.test(model);
  }
  return /^[A-Za-z0-9][A-Za-z0-9._:/\-[\]]{0,127}$/.test(model);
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
