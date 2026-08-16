import type { CodexCatalogModel, CodexConfigSnapshot, CodexMultiAgentVersion } from './types';

/**
 * codex multi-agent 版本解析 —— 与 codex-rs 的判定优先级对齐：
 *  1. features.multi_agent_v2=true（config 级强开）→ v2
 *  2. agents.enabled=false → off
 *  3. 会话粘性版本（resume/fork 旧 thread）→ 沿用
 *  4. 当前模型目录声明的 multi_agent_version → v2/v1/off
 *  5. features.multi_agent=false → off；否则 v1（codex Collab 默认开）
 *
 * 远端 /models 也可能下发模型级 multi_agent_version；本客户端无法读取
 * 远端目录时该输入缺省，只按本地 config + model_catalog_json 预测。
 */
export interface CodexMultiAgentInput {
  config: Pick<CodexConfigSnapshot, 'multiAgentV2' | 'multiAgent' | 'agentsEnabled'>;
  /** 当前会话实际下发的 model slug（meta.modelId / catalog 选中项）。 */
  modelId?: string;
  catalogModels?: readonly CodexCatalogModel[];
  /** 已从引擎事件/持久化 meta 得到的会话粘性版本。 */
  sessionVersion?: CodexMultiAgentVersion;
}

export function resolveCodexMultiAgentVersion(input: CodexMultiAgentInput): CodexMultiAgentVersion {
  // 1. config feature 强开对所有模型/会话生效。
  if (input.config.multiAgentV2 === true) return 'v2';
  // 2. agents 整体关闭时连 v1 工具面都不暴露。
  if (input.config.agentsEnabled === false) return 'off';
  // 3. resume/fork 线程粘性优先于模型目录声明。
  if (input.sessionVersion === 'v2' || input.sessionVersion === 'v1' || input.sessionVersion === 'off') {
    return input.sessionVersion;
  }
  // 4. 模型目录声明（新会话首次 turn 才参与；catalog 值已归一化）。
  const modelVersion = input.catalogModels?.find((m) => m.slug === input.modelId)?.multiAgentVersion;
  if (modelVersion === 'v2' || modelVersion === 'v1' || modelVersion === 'off') return modelVersion;
  // 5. Collab（multi_agent）默认 true → v1。
  return input.config.multiAgent === false ? 'off' : 'v1';
}

/** 归一化 model_catalog_json 的 multi_agent_version 原始值。
 *  codex 的 MultiAgentVersion 为 snake_case：v1/v2/disabled。 */
export function normalizeCodexMultiAgentVersion(value: unknown): CodexMultiAgentVersion | undefined {
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case 'v2':
      return 'v2';
    case 'v1':
      return 'v1';
    case 'disabled':
    case 'off':
      return 'off';
    default:
      return undefined;
  }
}
