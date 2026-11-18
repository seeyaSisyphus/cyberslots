/**
 * SubagentRoleAppService — 子代理角色预设、会话模型覆盖与生效进度快照的跨端应用服务。
 */

import { isRemoteEventVisible } from '@shared/remote';
import { subagentCapability } from '@shared/subagentCapabilities';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import type { AppSettings, EngineId, SessionMeta, SubagentApplyStatus, SubagentRole } from '@shared/types';
import { AppCodedError } from './appResult';

export interface SubagentRoleSessionsPort {
  metaOf?(sessionId: string): SessionMeta | undefined;
  list(): SessionMeta[];
  setSubagentModel(sessionId: string, engine: EngineId, slug: string, model: string): Promise<void>;
  subagentApplyStatusSnapshot(): SubagentApplyStatus[];
  subagentApplyPendingFor?(engine: EngineId, sessionId: string): boolean;
  refreshSubagentRoles?(changed?: EngineId[]): void;
  refreshBuiltinAgentOverrides?(changed?: EngineId[]): void;
  requestSubagentApply?(engine: EngineId): void;
}

export interface SubagentRoleAppDeps {
  sessions: SubagentRoleSessionsPort;
  settings: { get(): AppSettings };
}

export interface SetSubagentModelInput {
  sessionId: string;
  engine?: EngineId;
  slug: string;
  model: string;
  /** true = 远端边界校验（检查 isRemoteVisible、perSessionModel 能力并附带即时生效进度）。 */
  enforceRemoteRules?: boolean;
}

export interface SetSubagentModelResult {
  applyStatus?: SubagentApplyStatus;
  sessionPending?: boolean;
}

export class SubagentRoleAppService {
  constructor(private readonly deps: SubagentRoleAppDeps) {}

  private findMeta(sessionId: string): SessionMeta | undefined {
    return this.deps.sessions.metaOf?.(sessionId) ?? this.deps.sessions.list().find((m) => m.id === sessionId);
  }

  rolesForEngine(engine: EngineId): SubagentRole[] {
    return mergedSubagentRoles(engine, this.deps.settings.get().subagentRoles?.[engine]);
  }

  applyStatusSnapshot(): SubagentApplyStatus[] {
    return this.deps.sessions.subagentApplyStatusSnapshot();
  }

  async setSessionModel(input: SetSubagentModelInput): Promise<SetSubagentModelResult> {
    const slug = typeof input.slug === 'string' ? input.slug.trim() : '';
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (!input.sessionId || !slug || !model) {
      throw new AppCodedError('invalid-params', 'invalid_params');
    }

    const meta = this.findMeta(input.sessionId);
    if (input.enforceRemoteRules && (!meta || !isRemoteEventVisible(meta))) {
      throw new AppCodedError('not-found', 'session_not_found');
    }

    const engine = input.engine ?? meta?.engine;
    if (!engine) {
      throw new AppCodedError('not-found', 'session_not_found');
    }

    const cap = subagentCapability(engine);
    if (input.enforceRemoteRules && cap?.scope === 'global') {
      throw new AppCodedError('invalid-params', `invalid_params: ${engine} subagent models are engine-wide`);
    }

    await this.deps.sessions.setSubagentModel(input.sessionId, engine, slug, model);

    // sidechat 分支且无热下发能力时（spawn 级引擎如 codex）恒不挂起，不得虚报 pending 状态。
    if (meta && meta.sidechat && !cap?.hotApply) {
      return {};
    }
    if (meta) {
      const applyStatus = this.deps.sessions.subagentApplyStatusSnapshot().find((s) => s.engine === engine);
      const sessionPending = this.deps.sessions.subagentApplyPendingFor?.(engine, meta.id);
      return {
        ...(applyStatus ? { applyStatus } : {}),
        ...(sessionPending !== undefined ? { sessionPending } : {}),
      };
    }

    return {};
  }

  refreshRoles(changed?: EngineId[]): void {
    this.deps.sessions.refreshSubagentRoles?.(changed);
  }

  refreshBuiltinOverrides(changed?: EngineId[]): void {
    this.deps.sessions.refreshBuiltinAgentOverrides?.(changed);
  }

  requestApply(engine: EngineId): void {
    this.deps.sessions.requestSubagentApply?.(engine);
  }
}
