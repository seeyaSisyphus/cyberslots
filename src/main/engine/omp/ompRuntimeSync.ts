/**
 * ompRuntimeSync —— oh-my-pi 运行时元数据、握手同步、上下文水位、目录与 Goal/Compact 协调器。
 *
 * 从 `OmpAdapter.ts` 拆出的会话同步与控制扩展层：
 *  - `validateModelBeforeSpawn` / `ensureResumeModel` 启动前模型校验与恢复兜底；
 *  - `postSpawnHandshake`（`get_state` 会话锚点 / 恢复 todo 快照 / 订阅子代理事件 / ask 开关 / 命令拉取）；
 *  - `setModel` / `applyThinkingLevel` / `refreshModelCatalog` / `setContextWindow` / `refreshContextUsage`；
 *  - `compact` / `setGoal` / `controlGoal` / `onTodoReminder` / `onCommandOutput` / `onNotice` / `onRpcFrameError`。
 */

import { readFileSync } from 'node:fs';

import type { GoalControlAction, GoalInfo, PlanEntry, SlashCommandInfo } from '@shared/types';
import { classifyOmpCompactRejection } from '@shared/compaction';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { CanonicalFrameSink } from '../ir';
import type { OmpCompactCards } from './compactCard';
import { isBlockedOmpProvider } from '../ompShared/resolveOmp';
import { fetchOmpCatalogCached, ompAudit } from './identity';
import { decodeOmpModelsFrame, decodeOmpNoticeFrame } from './ompWireDecoder';
import { OMP_NO_TIMEOUT, type OmpFrame, type OmpTransport } from './rpcTransport';
import {
  CATALOG_REQUEST_TIMEOUT_MS,
  CONTROL_REQUEST_TIMEOUT_MS,
  type ActiveTurn,
  commandInfoFrom,
  goalInfoFrom,
  isRecord,
  mapOmpTodoPhases,
  mapOmpTodos,
  num,
  resumeSessionFileExists,
  splitModelRef,
  str,
} from './ompWire';

/** 从 omp 会话 JSONL 尾部回溯最近一条有效的默认模型引用（供恢复路径保真，不瞎覆盖）。 */
function readSavedResumeModel(resumePath: string): string | undefined {
  if (!resumeSessionFileExists(resumePath)) return undefined;
  try {
    const raw = readFileSync(resumePath, 'utf8');
    let saved: string | undefined;
    let hasExplicitDefault = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(entry)) continue;
      if (entry.type === 'model_change') {
        if (entry.resolvedModelIsFallback === true) continue;
        const role = str(entry.role) ?? 'default';
        if (role !== 'default') continue;
        const explicit = str(entry.model);
        if (explicit) {
          saved = explicit;
          hasExplicitDefault = true;
        } else {
          const provider = str(entry.provider);
          const modelId = str(entry.modelId);
          if (provider && modelId) {
            saved = `${provider}/${modelId}`;
            hasExplicitDefault = true;
          }
        }
      } else if (!hasExplicitDefault && entry.type === 'message' && isRecord(entry.message)) {
        const msg = entry.message;
        if (msg.role !== 'assistant') continue;
        const provider = str(msg.provider);
        const model = str(msg.model);
        if (provider && model && model !== '<synthetic>') {
          saved = `${provider}/${model}`;
        }
      }
    }
    return saved;
  } catch {
    return undefined;
  }
}

/** 启动前校验模型是否在最新的目录里；缺席则自动回退首项（断网/报错按原样透传）。 */
export async function validateModelBeforeSpawn(
  modelId: string | undefined,
  sessionId: string,
): Promise<string | undefined> {
  if (!modelId) return undefined;
  try {
    const catalog = await fetchOmpCatalogCached(true);
    if ('error' in catalog || !catalog) {
      log.warn('engine.omp', 'model validation skipped due to catalog error', {
        sessionId,
        requested: modelId,
        error: catalog?.error || 'catalog not returned',
      });
      return modelId;
    }
    const slugs = catalog.models.map((m) => m.slug);
    if (slugs.includes(modelId)) return modelId;
    const preferred = catalog.models[0]?.slug;
    for (const slug of [preferred, ...slugs]) {
      if (slug && slug !== modelId) return slug;
    }
    log.warn('engine.omp', 'model not found before spawn, no replacement available', {
      sessionId,
      requested: modelId,
    });
    return undefined;
  } catch (err) {
    log.warn('engine.omp', 'model validation skipped due to catalog exception', {
      sessionId,
      requested: modelId,
      error: err instanceof Error ? err.message : String(err),
    });
    return modelId;
  }
}

export interface OmpRuntimeSyncHost {
  readonly ingest: CanonicalFrameSink;
  readonly compactCards: OmpCompactCards;
  getInitialModelId: () => string | undefined;
  getResumeSessionIdOpt: () => string | undefined;
  isDisposed: () => boolean;
  getTransport: () => Pick<OmpTransport, 'request'> | undefined;
  requireTransport: () => Pick<OmpTransport, 'request'>;
  getActiveTurn: () => ActiveTurn | undefined;
  openTurn: (host: boolean) => number;
  settleTurn: (
    stopReason: string,
    extra: { backgroundPending?: boolean; backgroundKind?: 'compact' | 'goal-idle' | 'task'; showStats?: boolean },
  ) => void;
  setEngineSessionId: (id: string) => void;
  requestQuiet: (command: OmpFrame, label: string) => Promise<void>;
  emitError: (source: 'client' | 'engine' | 'provider', message: string, code?: string) => void;
  emitPlanUpdate: (turnId: number, entries: PlanEntry[], sessionLevel?: boolean) => void;
  emitUsageUpdate: (used: number, size: number, origin?: 'model-switch') => void;
  emitGoalUpdate: (goal: GoalInfo | null) => void;
  emitThinkingUpdate: (current: string, available: string[], model?: string) => void;
}

export class OmpRuntimeSync {
  overrideResumePath: string | undefined;
  overrideModelId: string | undefined;
  currentModelId: string | undefined;
  modelValues: string[] = [];
  modelEfforts: string[] | undefined;
  currentThinkingLevel = '';
  engineContextWindow = 0;
  fallbackContextWindow = 0;
  lastUsage: { used: number; size: number } | undefined;
  manualCompactInFlight = false;
  private contextUsageReadSeq = 0;
  private contextUsageAppliedSeq = 0;
  private directoryRefreshInFlight = false;
  private goalKey = '';
  private commandsSettled = false;
  private resolveCommandsReady: (() => void) | undefined;
  readonly commandsReady: Promise<void>;

  constructor(private readonly host: OmpRuntimeSyncHost) {
    this.currentModelId = host.getInitialModelId();
    this.commandsReady = new Promise<void>((resolve) => {
      this.resolveCommandsReady = resolve;
    });
  }

  getEffectiveContextWindow(): number | undefined {
    return this.engineContextWindow || this.fallbackContextWindow || undefined;
  }

  async ensureResumeModel(): Promise<void> {
    const resume = this.overrideResumePath ?? this.host.getResumeSessionIdOpt();
    if (!resume || this.host.getInitialModelId() || this.overrideModelId) return;
    try {
      const catalog = await fetchOmpCatalogCached(true);
      const models = catalog?.models ?? [];
      const saved = readSavedResumeModel(resume);
      if (saved && saved !== 'unknown/unknown' && models.some((m) => m.slug === saved)) {
        this.overrideModelId = saved;
        this.currentModelId = saved;
        log.info('engine.omp', 'resume model restored from session', { model: saved, resume });
        return;
      }
      const first = models[0]?.slug;
      if (!first) {
        ompAudit('rejected-method', 'resume-model-fallback', 'catalog empty/unavailable');
        return;
      }
      this.overrideModelId = first;
      this.currentModelId = first;
      log.info('engine.omp', 'resume model fallback resolved', { model: first, resume });
    } catch (err) {
      ompAudit('rejected-method', 'resume-model-fallback', String(err));
    }
  }

  async postSpawnHandshake(): Promise<void> {
    const state = await this.getState();
    const sessionFile = str(state.sessionFile);
    if (sessionFile) {
      this.host.setEngineSessionId(sessionFile);
    } else {
      const sessionId = str(state.sessionId);
      if (sessionId) this.host.setEngineSessionId(sessionId);
      ompAudit('protocol-mismatch', 'get_state-without-sessionFile', state);
    }

    this.applyModelInfo(isRecord(state.model) ? state.model : undefined);
    if (!this.currentModelId && this.modelValues.length > 0) this.currentModelId = this.modelValues[0];

    const todoEntries = mapOmpTodoPhases(state.todoPhases);
    if (todoEntries) this.host.emitPlanUpdate(0, todoEntries, true);

    await this.host.requestQuiet({ type: 'set_subagent_subscription', level: 'events' }, 'set_subagent_subscription');
    await this.host.requestQuiet({ type: 'set_ask_dialog', enabled: true }, 'set_ask_dialog');
    void this.refreshCommands();
  }

  async applyThinkingLevel(effort: string): Promise<void> {
    if (this.modelEfforts && this.modelEfforts.length > 0 && !this.modelEfforts.includes(effort)) {
      ompAudit('protocol-mismatch', 'thinking-level-silent:out-of-domain', {
        effort,
        available: this.modelEfforts,
      });
    }
    await this.host.requestQuiet({ type: 'set_thinking_level', level: effort }, 'set_thinking_level');
    const state = await this.getState().catch((err: unknown) => {
      ompAudit('protocol-mismatch', 'thinking-level-readback-failed', {
        effort,
        detail: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    });
    const applied = state ? str(state.thinkingLevel) : undefined;
    if (applied !== undefined && applied.toLowerCase() !== effort.toLowerCase()) {
      ompAudit('protocol-mismatch', 'thinking-level-silent:not-applied', { effort, applied });
    }
  }

  async setModel(modelId: string): Promise<void> {
    const transport = this.host.requireTransport();
    const ref = splitModelRef(modelId);
    if (!ref.provider) {
      throw new Error(L(`模型标识须为 provider/modelId：${modelId}`, `Model ref must be provider/modelId: ${modelId}`));
    }
    const res = await transport.request({ type: 'set_model', provider: ref.provider, modelId: ref.modelId });
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('切换模型被引擎拒绝', 'Model switch rejected by the engine'));
    }
    this.currentModelId = modelId;
    this.overrideModelId = modelId;
    this.applyModelInfo(isRecord(res.data) ? res.data : undefined);
    this.host.emitThinkingUpdate(this.currentThinkingLevel, this.modelEfforts ?? [], this.currentModelId);
    this.host.ingest(decodeOmpModelsFrame(modelId, this.modelValues));
    void this.refreshModelCatalog();
    void this.refreshContextUsage('model-switch');
  }

  setContextWindow(size: number): void {
    if (!Number.isFinite(size) || size <= 0) return;
    this.fallbackContextWindow = size;
    if (this.engineContextWindow > 0 || !this.lastUsage) return;
    this.host.emitUsageUpdate(this.lastUsage.used, size);
  }

  async compact(): Promise<void> {
    const transport = this.host.requireTransport();
    const existing = this.host.getActiveTurn();
    const turnId = existing ? existing.id : this.host.openTurn(false);
    const cardId = this.host.compactCards.startManual(turnId);
    const closeTurn = (): void => {
      if (!existing) this.host.settleTurn('background', { backgroundKind: 'compact', backgroundPending: false });
    };
    this.manualCompactInFlight = true;
    try {
      const res = await transport.request({ type: 'compact' }, { timeoutMs: OMP_NO_TIMEOUT }).catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        if (!this.host.isDisposed()) {
          this.host.compactCards.settleManualFailure(turnId, cardId, 'failed', detail);
          closeTurn();
        }
        throw err instanceof Error ? err : new Error(detail);
      });
      if (res.success !== true) {
        const detail = str(res.error) ?? L('压缩失败', 'Compaction failed');
        const rejection = classifyOmpCompactRejection(detail);
        if (rejection.kind !== 'failed') {
          this.host.compactCards.settleManualFailure(
            turnId,
            cardId,
            rejection.kind === 'noop' ? 'noop' : 'canceled',
            L(...rejection.card),
          );
          closeTurn();
          if (rejection.kind === 'noop') throw new Error(L(...rejection.neutral));
          return;
        }
        ompAudit('protocol-mismatch', 'compact-rejected', rejection.detail);
        this.host.compactCards.settleManualFailure(turnId, cardId, 'failed', rejection.detail);
        closeTurn();
        return;
      }
      const before = num(isRecord(res.data) ? res.data.tokensBefore : undefined);
      const after = await this.host.compactCards.readAfter();
      this.host.compactCards.completeManual(turnId, cardId, before, after);
      closeTurn();
    } finally {
      this.manualCompactInFlight = false;
    }
  }

  async setGoal(objective: string): Promise<void> {
    const res = await this.goalOp({ op: 'create', objective });
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('创建目标被引擎拒绝', 'Goal creation rejected by the engine'));
    }
    this.emitGoal(goalInfoFrom(isRecord(res.data) ? (res.data.goal as Record<string, unknown> | undefined) : undefined));
  }

  async controlGoal(action: GoalControlAction): Promise<void> {
    const op = action === 'clear' ? 'drop' : action;
    const res = await this.goalOp({ op });
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('目标操作被引擎拒绝', 'Goal operation rejected by the engine'));
    }
    if (op === 'drop') {
      this.emitGoal(null);
      return;
    }
    this.emitGoal(goalInfoFrom(isRecord(res.data) ? (res.data.goal as Record<string, unknown> | undefined) : undefined));
  }

  async refreshCommands(): Promise<void> {
    const transport = this.host.getTransport();
    if (!transport || this.host.isDisposed()) {
      this.settleCommandsReady();
      return;
    }
    try {
      const res = await transport.request(
        { type: 'get_available_commands' },
        { timeoutMs: CATALOG_REQUEST_TIMEOUT_MS },
      );
      if (res.success === true && isRecord(res.data) && Array.isArray(res.data.commands)) {
        this.emitCommands(res.data.commands);
      } else if (res.success !== true) {
        ompAudit('rejected-method', 'get_available_commands', str(res.error) ?? res);
      }
    } catch (err) {
      ompAudit('parse-error', 'command-catalog-fetch-failed', String(err));
    } finally {
      this.settleCommandsReady();
    }
  }

  emitCommands(raw: unknown[]): void {
    const commands: SlashCommandInfo[] = [];
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const info = commandInfoFrom(item);
      if (info) commands.push(info);
    }
    this.host.ingest({ kind: 'commands.update', commands });
    this.settleCommandsReady();
  }

  settleCommandsReady(): void {
    if (this.commandsSettled) return;
    this.commandsSettled = true;
    this.resolveCommandsReady?.();
    this.resolveCommandsReady = undefined;
  }

  emitGoal(goal: GoalInfo | null): void {
    const key = goal ? `${goal.status}|${goal.tokensUsed}|${goal.timeUsedSeconds}` : '∅';
    if (key === this.goalKey) return;
    this.goalKey = key;
    this.host.emitGoalUpdate(goal);
  }

  onQueueUpdate(frame: OmpFrame): void {
    const steering = Array.isArray(frame.steering) ? frame.steering.length : 0;
    const followUp = Array.isArray(frame.followUp) ? frame.followUp.length : 0;
    log.debug('engine.omp', 'queue_update', { steering, followUp });
  }

  onGoalUpdated(frame: OmpFrame): void {
    const goal = isRecord(frame.goal) ? frame.goal : undefined;
    this.emitGoal(goalInfoFrom(goal));
  }

  onTodoReminder(frame: OmpFrame): void {
    if (!Array.isArray(frame.todos)) return;
    const entries = mapOmpTodos(frame.todos) ?? [];
    const activeTurn = this.host.getActiveTurn();
    if (activeTurn) this.host.emitPlanUpdate(activeTurn.id, entries);
    else this.host.emitPlanUpdate(0, entries, true);
  }

  onCommandOutput(frame: OmpFrame): void {
    const text = str(frame.text);
    if (!text) return;
    this.host.ingest(decodeOmpNoticeFrame(-1, text));
  }

  onThinkingLevelChanged(frame: OmpFrame): void {
    const level = str(frame.thinkingLevel);
    if (!level) return;
    this.currentThinkingLevel = level;
    this.host.emitThinkingUpdate(level, this.modelEfforts ?? [], this.currentModelId);
  }

  onConfigUpdate(frame: OmpFrame): void {
    const model = isRecord(frame.model) ? frame.model : undefined;
    if (model) {
      this.applyModelInfo(model);
      const key = this.modelKeyOf(model);
      if (key) {
        this.currentModelId = key;
        this.host.ingest(decodeOmpModelsFrame(key, this.modelValues));
        void this.refreshContextUsage('model-switch');
      }
    }
    const level = str(frame.thinkingLevel);
    if (level) {
      this.host.emitThinkingUpdate(level, this.modelEfforts ?? [], this.currentModelId);
    }
  }

  onSessionInfoUpdate(frame: OmpFrame): void {
    const title = str(frame.title);
    if (title) this.host.ingest({ kind: 'session.meta', patch: { title } });
  }

  onNotice(frame: OmpFrame): void {
    const level = str(frame.level) ?? 'info';
    const message = str(frame.message) ?? '';
    if (!message) return;
    if (level === 'error') {
      this.host.emitError('engine', message, 'omp-notice-error');
      return;
    }
    this.host.ingest(decodeOmpNoticeFrame(-1, message));
  }

  onExtensionError(frame: OmpFrame): void {
    const message = str(frame.message) ?? str(frame.error) ?? L('引擎扩展报错', 'Engine extension error');
    this.host.emitError('engine', message, 'omp-extension-error');
  }

  onRpcFrameError(frame: OmpFrame): void {
    const message = str(frame.message) ?? str(frame.error) ?? L('RPC 帧错误', 'RPC frame error');
    ompAudit('protocol-mismatch', 'rpc_frame_error', frame);
    this.host.emitError('engine', message, 'omp-frame-error');
  }

  async getState(
    timeoutMs?: number,
    transport?: Pick<OmpTransport, 'request'>,
  ): Promise<Record<string, unknown>> {
    const res = await (transport ?? this.host.requireTransport()).request(
      { type: 'get_state' },
      timeoutMs === undefined ? undefined : { timeoutMs },
    );
    if (res.success !== true || !isRecord(res.data)) {
      throw new Error(str(res.error) ?? L('omp get_state 失败', 'omp get_state failed'));
    }
    return res.data;
  }

  async refreshContextUsage(
    origin: 'model-switch' | undefined,
    timeoutMs?: number,
  ): Promise<number | undefined> {
    const transport = this.host.getTransport();
    if (!transport || this.host.isDisposed()) return undefined;
    const readSeq = ++this.contextUsageReadSeq;
    const reqOpts = timeoutMs === undefined ? undefined : { timeoutMs };
    let context: Record<string, unknown> | undefined;
    try {
      const res = await transport.request({ type: 'get_session_stats' }, reqOpts);
      context = isRecord(res.data) && isRecord(res.data.contextUsage) ? res.data.contextUsage : undefined;
    } catch (err: unknown) {
      if (this.host.getTransport() !== transport || this.host.isDisposed()) return undefined;
      const state = await this.getState(timeoutMs, transport).catch((fallbackErr: unknown) => {
        if (this.host.getTransport() === transport && !this.host.isDisposed()) {
          ompAudit('protocol-mismatch', 'context-usage-unavailable', {
            primary: err instanceof Error ? err.message : String(err),
            fallback: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          });
        }
        return undefined;
      });
      context = state && isRecord(state.contextUsage) ? state.contextUsage : undefined;
    }
    if (!context || this.host.getTransport() !== transport || this.host.isDisposed()) return undefined;
    const tokens = num(context.tokens);
    if (readSeq < this.contextUsageAppliedSeq) return tokens;
    const window = num(context.contextWindow);
    if (window !== undefined && window > 0) this.engineContextWindow = window;
    const size = this.engineContextWindow || this.fallbackContextWindow || 0;
    if (tokens === undefined && size === 0) return undefined;
    this.contextUsageAppliedSeq = readSeq;
    this.lastUsage = { used: tokens ?? this.lastUsage?.used ?? 0, size };
    this.host.emitUsageUpdate(this.lastUsage.used, size, origin);
    return tokens;
  }

  async refreshModelCatalog(): Promise<void> {
    if (this.directoryRefreshInFlight) return;
    this.directoryRefreshInFlight = true;
    try {
      const transport = this.host.getTransport();
      if (!transport || this.host.isDisposed()) return;
      const res = await transport.request({ type: 'get_available_models' }, { timeoutMs: CATALOG_REQUEST_TIMEOUT_MS });
      if (res.success !== true) {
        ompAudit('rejected-method', 'get_available_models', str(res.error) ?? res);
        return;
      }
      const models = isRecord(res.data) && Array.isArray(res.data.models) ? res.data.models : [];
      const values: string[] = [];
      for (const m of models) {
        if (!isRecord(m)) continue;
        const provider = str(m.provider);
        const id = str(m.id);
        const slug = provider && id ? `${provider}/${id}` : id;
        if (slug && !isBlockedOmpProvider(provider, slug)) values.push(slug);
      }
      if (values.length > 0) {
        this.modelValues = values;
        if (this.currentModelId) {
          this.host.ingest(decodeOmpModelsFrame(this.currentModelId, values));
        }
      }
    } catch (err) {
      ompAudit('parse-error', 'model-catalog-fetch-failed', String(err));
    } finally {
      this.directoryRefreshInFlight = false;
    }
  }

  applyModelInfo(model: Record<string, unknown> | undefined): void {
    if (!model) return;
    const key = this.modelKeyOf(model);
    if (key) this.currentModelId = key;
    const thinking = isRecord(model.thinking) ? model.thinking : undefined;
    const efforts =
      thinking && Array.isArray(thinking.efforts)
        ? thinking.efforts.filter((e): e is string => typeof e === 'string')
        : undefined;
    this.modelEfforts = efforts && efforts.length > 0 ? efforts : undefined;
    const window = num(model.contextWindow);
    if (window !== undefined && window > 0) this.engineContextWindow = window;
  }

  private goalOp(payload: OmpFrame): Promise<OmpFrame> {
    const transport = this.host.requireTransport();
    return transport.request({ type: 'goal', ...payload }, { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS });
  }

  private modelKeyOf(model: Record<string, unknown>): string | undefined {
    const provider = str(model.provider);
    const id = str(model.id);
    if (provider && id) return `${provider}/${id}`;
    return id;
  }
}
