import type {
  AppSettings,
  EngineId,
  EngineSwitchPlan,
  SessionMeta,
  WorkflowAgentTranscript,
} from '@shared/types';
import { kimiHomeDir } from '../config/engineConfigs';
import { dirKey } from '../trust/trustService';
import { repairCumulativeClaudeUsage } from './claude/cumulativeUsageRepair';
import { readWorkflowAgentTranscript } from './claude/workflowTranscript';
import { ENGINE_REGISTRY, isLiveEngineId, type EngineHostRefs } from './engineRegistry';
import { reconcileOmpToolPlaceholderHistory } from './ompShared/toolPlaceholder';
import type { KimiTrustBridgeLike } from './plugins/types';
import type { ReconcileLoadedHooks } from './session/sessionPersistenceHelpers';

export { baselineSnapshots, cumulativeRowView, diffLedgerRows } from './claude/cumulativeUsageRepair';
export { readClaudeAliasModelMap, resolveClaudeActualModelId } from './claude/resolveClaude';

export interface SessionRegistryOps {
  readHostSubagentTranscript: (
    engine: EngineId,
    parentEngineId: string,
    agentId: string,
  ) => Promise<WorkflowAgentTranscript>;
  stripLegacyStaleCapabilities: (meta: SessionMeta) => boolean;
  tagsUsageRepairedOnWrite: (engine: EngineId | string | undefined) => boolean;
  supportsAgentPreset: (engine: EngineId) => boolean;
  checkTargetModelIssue: (engine: EngineId, modelId: string) => Promise<EngineSwitchPlan['targetModelIssue']>;
  hasNativeAccountRecovery: (engine: EngineId) => boolean;
  isMissingResumeTarget: (engine: EngineId, engineSessionId: string, cwd?: string) => boolean;
  matchesLiveSessionRef: (engine: EngineId, cwd: string, priorId: string, newId: string) => boolean;
  supportsModelNotFoundHeal: (engine: EngineId) => boolean;
  listEngineIds: () => EngineId[];
  attachHostConfigProviders: (
    getSettings: () => AppSettings,
    onApplyChange: (engine: EngineId) => void,
  ) => void;
  restartSharedHostForSubagents: (engine: EngineId) => 'restarted' | 'external-adopted' | undefined;
  subagentApplyDegradedReason: (settings: AppSettings, engine: EngineId) => 'external' | 'residual' | undefined;
  externalEngineRunning: (engine: EngineId) => boolean;
  stopSharedHostSync: (engine: EngineId) => void;
}

/** 将分散的 ENGINE_REGISTRY 能力分发收口为单一接口，供协调器装配使用（按调用现取宿主引用，支持运行期重绑/单测替换）。 */
export function createSessionRegistryOps(getHosts: () => EngineHostRefs): SessionRegistryOps {
  return {
    readHostSubagentTranscript: (engine, parentEngineId, agentId) =>
      ENGINE_REGISTRY[engine]?.readHostSubagentTranscript?.(getHosts().dshHost, parentEngineId, agentId) ??
      Promise.resolve({ entries: [], unavailable: true }),
    stripLegacyStaleCapabilities: (meta) => ENGINE_REGISTRY[meta.engine]?.stripLegacyStaleCapabilities?.(meta) === true,
    tagsUsageRepairedOnWrite: (engine) =>
      typeof engine === 'string' && isLiveEngineId(engine) && ENGINE_REGISTRY[engine].tagsUsageRepairedOnWrite,
    supportsAgentPreset: (engine) => ENGINE_REGISTRY[engine]?.supportsAgentPreset === true,
    checkTargetModelIssue: (engine, modelId) => {
      const hosts = getHosts();
      return (
        ENGINE_REGISTRY[engine]?.checkTargetModelIssue?.(modelId, {
          opencodeHost: hosts.opencodeHost,
          dshCatalog: hosts.dshCatalog,
        }) ?? Promise.resolve(undefined)
      );
    },
    hasNativeAccountRecovery: (engine) => ENGINE_REGISTRY[engine]?.hasNativeAccountRecovery === true,
    isMissingResumeTarget: (engine, engineSessionId, cwd) =>
      ENGINE_REGISTRY[engine]?.isMissingResumeTarget?.(engineSessionId, cwd) === true,
    matchesLiveSessionRef: (engine, cwd, priorId, newId) =>
      Boolean(ENGINE_REGISTRY[engine]?.matchesLiveSessionRef?.(cwd, priorId, newId)),
    supportsModelNotFoundHeal: (engine) => ENGINE_REGISTRY[engine]?.supportsModelNotFoundHeal === true,
    listEngineIds: () => Object.values(ENGINE_REGISTRY).map((desc) => desc.id),
    attachHostConfigProviders: (getSettings, onApplyChange) => {
      const hosts = getHosts();
      for (const desc of Object.values(ENGINE_REGISTRY)) {
        desc.attachConfigProviders?.(hosts, getSettings, () => onApplyChange(desc.id));
      }
    },
    restartSharedHostForSubagents: (engine) => ENGINE_REGISTRY[engine]?.restartSharedHostForSubagents?.(getHosts()),
    subagentApplyDegradedReason: (settings, engine) =>
      ENGINE_REGISTRY[engine]?.subagentApplyDegradedReason?.(settings, getHosts()),
    externalEngineRunning: (engine) => ENGINE_REGISTRY[engine]?.externalEngineRunning?.(getHosts()) === true,
    stopSharedHostSync: (engine) => {
      ENGINE_REGISTRY[engine]?.stopSharedHostSync?.(getHosts());
    },
  };
}

/** 汇总消息加载期整理钩子（由引擎注册表与具体引擎自愈器提供，供 SessionManager 经抽象边界注入）。 */
export function createMessageReconcileHooks(): ReconcileLoadedHooks {
  return {
    repairCumulativeClaudeUsage,
    reconcileOmpToolPlaceholders: reconcileOmpToolPlaceholderHistory,
    reconcileToolHistory: (engine, msgs, sid) =>
      ENGINE_REGISTRY[engine]?.reconcileToolHistory?.(msgs, sid) ?? msgs,
    stripsImplausibleContextUsed: (engine) => ENGINE_REGISTRY[engine]?.stripsImplausibleContextUsed === true,
  };
}

/** 读取 Workflow 子代理逐字转录（避免 SessionManager 直接依赖具体引擎目录）。 */
export function readWorkflowSubagentTranscript(dir: string, agentId: string): Promise<WorkflowAgentTranscript> {
  return readWorkflowAgentTranscript(dir, agentId);
}

/** 构造 kimi 原生工作区信任桥（KAP REST）。 */
export function createKimiTrustBridge(kapHost: EngineHostRefs['kapHost']): KimiTrustBridgeLike {
  const api = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    const home = kimiHomeDir();
    const info = await kapHost.ensure(home);
    const res = await fetch(`${info.origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const env = (await res.json()) as { code: number; msg?: string; data?: T };
    if (!res.ok || env.code !== 0) {
      throw new Error(`KAP ${method} ${path} → ${res.status}/${env.code}${env.msg ? ` ${env.msg}` : ''}`);
    }
    return env.data as T;
  };

  return {
    check: async (cwd: string): Promise<boolean | undefined> => {
      const list = await api<{ items?: Array<{ id: string; root: string }> }>('GET', '/workspaces');
      const key = dirKey(cwd);
      const hit = (list.items ?? []).find((w) => dirKey(w.root) === key);
      // 未注册过的目录不可能有信任记录；check 不做注册副作用
      if (!hit) return false;
      const t = await api<{ trusted: boolean }>('GET', `/workspaces/${encodeURIComponent(hit.id)}/trust`);
      return !!t?.trusted;
    },
    confirm: async (cwd: string): Promise<void> => {
      const key = dirKey(cwd);
      const list = await api<{ items?: Array<{ id: string; root: string }> }>('GET', '/workspaces');
      const hit = (list.items ?? []).find((w) => dirKey(w.root) === key);
      const id = hit?.id ?? (await api<{ id: string }>('POST', '/workspaces', { root: cwd })).id;
      await api('POST', `/workspaces/${encodeURIComponent(id)}/trust`);
    },
  };
}
