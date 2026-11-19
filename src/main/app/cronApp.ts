/**
 * CronAppService — 定时任务的列表、增删改启停、立即执行与归属 Rail 表态的跨端应用服务。
 *
 * 注意 D6 依赖约束：`src/main/app/**` 对 `src/main/cron/**` 仅允许 `import type`，
 * 因此 `actCronRail` / `sanitizeCronAgentPreset` / `normalizeCronHandover` 经
 * `CronAppDeps.cronHelpers` 端口注入，由 composition/index 或 transport fallback 传入。
 */

import type { CronRailActResult } from '@shared/ipc';
import type {
  AppSettings,
  CronRailDecision,
  CronRun,
  CronTask,
  SessionMeta,
} from '@shared/types';
import type { CronService } from '../cron/CronService';
import type { CronHandoverNormalized } from '../cron/cronHandover';
import type { SessionManager } from '../engine/SessionManager';
import { log } from '../log/logger';
import { AppCodedError } from './appResult';

const SCOPE = 'app.cron';

export interface CronHelpersPort {
  actRail: (
    sessions: SessionManager,
    cron: CronService,
    sessionId: string,
    decision: CronRailDecision,
  ) => CronRailActResult;
  sanitizeAgentPreset: (task: {
    engine?: unknown;
    switchEngine?: unknown;
    sessionId?: unknown;
    sessionIds?: unknown;
    agentPreset?: unknown;
  }) => string | undefined;
  normalizeHandover: (raw: unknown) => CronHandoverNormalized;
}

export interface CronAppDeps {
  cron: Pick<CronService, 'list' | 'save' | 'delete' | 'runNow' | 'listRuns' | 'cancelRun'>;
  sessions: { list(): SessionMeta[] };
  settings: { get(): AppSettings };
  cronHelpers?: CronHelpersPort;
}

function defaultNormalizeHandover(raw: unknown): CronHandoverNormalized {
  if (raw === 'auto' || raw === 'full-or-fail') return { value: raw, legacyRecent: false };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const recent = (raw as Record<string, unknown>).recent;
    if (typeof recent === 'number' && Number.isFinite(recent)) return { value: undefined, legacyRecent: true };
  }
  return { value: undefined, legacyRecent: false };
}

function taskMatchesSession(task: CronTask, sessionId: string): boolean {
  if (task.sessionId === sessionId) return true;
  return Array.isArray(task.sessionIds) && task.sessionIds.includes(sessionId);
}

export class CronAppService {
  constructor(private readonly deps: CronAppDeps) {}

  list(sessionId?: string): CronTask[] {
    const all = this.deps.cron.list();
    if (!sessionId) return all;
    return all.filter((t) => taskMatchesSession(t, sessionId));
  }

  private normalizeTask(task: CronTask): CronTask {
    const normalizeHandover = this.deps.cronHelpers?.normalizeHandover ?? defaultNormalizeHandover;
    const handover = normalizeHandover(task.handover);
    if (handover.legacyRecent) {
      log.info(SCOPE, 'legacy {recent:N} cron handover normalized to auto', { taskId: task.id });
    }
    const sanitizedPreset = this.deps.cronHelpers
      ? this.deps.cronHelpers.sanitizeAgentPreset({
          engine: task.engine,
          switchEngine: task.switchEngine,
          sessionId: task.sessionId,
          sessionIds: task.sessionIds,
          agentPreset: task.agentPreset,
        })
      : task.agentPreset;

    const dedupIds = Array.isArray(task.sessionIds)
      ? [...new Set(task.sessionIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))]
      : undefined;

    const normalized: CronTask = {
      ...task,
      ...(dedupIds !== undefined ? { sessionIds: dedupIds, ...(dedupIds.length === 1 && !task.sessionId ? { sessionId: dedupIds[0] } : {}) } : {}),
    };
    if (handover.value !== undefined) {
      normalized.handover = handover.value;
    } else {
      delete normalized.handover;
    }
    if (sanitizedPreset !== undefined) {
      normalized.agentPreset = sanitizedPreset;
    } else {
      delete normalized.agentPreset;
    }
    return normalized;
  }

  save(task: CronTask): CronTask[] {
    const normalized = this.normalizeTask(task);
    this.deps.cron.save(normalized);
    return this.deps.cron.list();
  }

  add(task: CronTask): CronTask[] {
    if (!task || !task.id || !task.name?.trim() || !task.prompt?.trim()) {
      throw new AppCodedError('invalid-params', 'invalid_params: task');
    }
    return this.save(task);
  }

  update(id: string, patch: Partial<CronTask>): CronTask[] {
    const cleanId = id.trim();
    if (!cleanId) throw new AppCodedError('invalid-params', 'invalid_params: id');
    const existing = this.deps.cron.list().find((t) => t.id === cleanId);
    if (!existing) throw new AppCodedError('not-found', 'cron_task_not_found');
    return this.save({ ...existing, ...patch, id: cleanId });
  }

  remove(id: string): CronTask[] {
    const cleanId = id.trim();
    if (!cleanId) throw new AppCodedError('invalid-params', 'invalid_params: id');
    this.deps.cron.delete(cleanId);
    return this.deps.cron.list();
  }

  toggle(id: string, enabled?: boolean): CronTask[] {
    const cleanId = id.trim();
    if (!cleanId) throw new AppCodedError('invalid-params', 'invalid_params: id');
    const existing = this.deps.cron.list().find((t) => t.id === cleanId);
    if (!existing) throw new AppCodedError('not-found', 'cron_task_not_found');
    const nextEnabled = enabled !== undefined ? enabled : !existing.enabled;
    return this.save({ ...existing, enabled: nextEnabled });
  }

  runNow(id: string, onlySessionIds?: string[]): void {
    const cleanId = id.trim();
    if (!cleanId) throw new AppCodedError('invalid-params', 'invalid_params: id');
    this.deps.cron.runNow(cleanId, onlySessionIds);
  }

  runsList(taskId?: string): CronRun[] {
    return this.deps.cron.listRuns(taskId);
  }

  cancelRun(runId: string): void {
    const cleanId = runId.trim();
    if (!cleanId) throw new AppCodedError('invalid-params', 'invalid_params: runId');
    this.deps.cron.cancelRun(cleanId);
  }

  railAct(sessionId: string, decision: CronRailDecision): CronRailActResult {
    if (!this.deps.cronHelpers) {
      throw new AppCodedError('internal', 'cronHelpers unavailable');
    }
    return this.deps.cronHelpers.actRail(
      this.deps.sessions as SessionManager,
      this.deps.cron as CronService,
      sessionId,
      decision,
    );
  }
}
