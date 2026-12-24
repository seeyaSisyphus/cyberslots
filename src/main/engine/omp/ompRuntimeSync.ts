/**
 * ompRuntimeSync —— oh-my-pi 运行时元数据、握手同步、上下文水位、目录与 Goal/Compact 协调器。
 *
 * 从 `OmpAdapter.ts` 拆出的会话同步与控制扩展层：
 *  - `validateModelBeforeSpawn` / `ensureResumeModel` 启动前模型校验与恢复兜底；
 *  - `postSpawnHandshake`（`get_state` 会话锚点 / 恢复 todo 快照 / 订阅子代理事件 / ask 开关 / 命令拉取）；
 *  - `setModel` / `applyThinkingLevel` / `refreshModelCatalog` / `setContextWindow` / `refreshContextUsage`；
 *  - `compact` / `setGoal` / `controlGoal` / `onTodoReminder` / `onCommandOutput` / `onNotice` / `onRpcFrameError`。
 */

import { open, readFile, stat } from 'node:fs/promises';

import type { GoalControlAction, GoalInfo, OmpCatalog, PlanEntry } from '@shared/types';
import { classifyOmpCompactRejection } from '@shared/compaction';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { CanonicalFrameSink } from '../ir';
import { pickReplacementModel } from '../modelHeal';
import type { OmpCompactCards } from './compactCard';
import { isBlockedOmpProvider } from '../ompShared/resolveOmp';
import { fetchOmpCatalogCached, ompAudit, peekOmpCatalogCached } from './identity';
import { decodeOmpModelsFrame, decodeOmpNoticeFrame } from './ompWireDecoder';
import {
  extractOmpCommandsArray,
  extractOmpContextAndWindow,
  extractOmpDataRecord,
  extractOmpGoalRecord,
  extractOmpModelSlugs,
  extractOmpSavedResumeModel,
  extractOmpSubRecord,
} from './dialect/wireParse';
import { OMP_NO_TIMEOUT, type OmpFrame, type OmpTransport } from './rpcTransport';
import {
  CATALOG_REQUEST_TIMEOUT_MS,
  CONTROL_REQUEST_TIMEOUT_MS,
  type ActiveTurn,
  goalInfoFrom,
  mapOmpTodoPhases,
  mapOmpTodos,
  num,
  resumeSessionFileExists,
  splitModelRef,
  str,
} from './ompWire';

const OMP_RESUME_MODEL_TAIL_BYTES = 128 * 1024;

function hasExplicitDefaultModelChange(raw: string): boolean {
  if (!raw.includes('"model_change"')) return false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes('"model_change"')) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (rec.type !== 'model_change' || rec.resolvedModelIsFallback === true) continue;
    const role = typeof rec.role === 'string' && rec.role ? rec.role : 'default';
    if (role !== 'default') continue;
    if (typeof rec.model === 'string' && rec.model) return true;
    if (typeof rec.provider === 'string' && rec.provider && typeof rec.modelId === 'string' && rec.modelId) {
      return true;
    }
  }
  return false;
}

/**
 * 异步从 omp 会话 JSONL 尾部窗口回溯最近一条有效的默认模型引用（大历史零同步阻塞主进程）。
 * 与 `extractOmpSavedResumeModel` 严格等价：只有尾部窗口内存在显式非 fallback default `model_change`
 * 才提前返回（避免窗口外显式 `model_change` 被窗口内 assistant message 误覆盖）；其余情况异步回退全文。
 */
export async function readSavedResumeModelAsync(resumePath: string): Promise<string | undefined> {
  if (!resumeSessionFileExists(resumePath)) return undefined;
  try {
    const info = await stat(resumePath);
    if (info.size <= OMP_RESUME_MODEL_TAIL_BYTES) {
      return extractOmpSavedResumeModel(await readFile(resumePath, 'utf8'));
    }
    const fh = await open(resumePath, 'r');
    try {
      // 多读前 1 字节判断偏移是否恰好落在行首，避免无条件丢弃完整首行。
      const readOffset = info.size - OMP_RESUME_MODEL_TAIL_BYTES - 1;
      const readLen = OMP_RESUME_MODEL_TAIL_BYTES + 1;
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, readOffset);
      if (bytesRead > 1) {
        let start = -1;
        if (buf[0] === 0x0a) {
          start = 1;
        } else {
          // 直接在 Buffer 上跳过半截首行（UTF-8 中 0x0a 永不出现在多字节序列内），避免大字符串切片驻留。
          const nl = buf.indexOf(0x0a, 1);
          if (nl >= 0 && nl + 1 < bytesRead) start = nl + 1;
        }
        if (start >= 0) {
          const tail = buf.toString('utf8', start, bytesRead);
          if (hasExplicitDefaultModelChange(tail)) {
            const fromTail = extractOmpSavedResumeModel(tail);
            if (fromTail) return fromTail;
          }
        }
      }
    } finally {
      await fh.close().catch(() => undefined);
    }
    return extractOmpSavedResumeModel(await readFile(resumePath, 'utf8'));
  } catch {
    return undefined;
  }
}

export interface ValidateModelBeforeSpawnOptions {
  preferredModelId?: string;
  /** 同一启动链内已拉取过的目录，避免恢复+校验重复触发 `omp models --json`。 */
  prefetchedCatalog?: OmpCatalog;
  /** 预拉取目录是否已经过强制刷新。 */
  prefetchedForced?: boolean;
}

/**
 * 启动前校验模型是否在目录里（仅新鲜缓存零阻塞直通；过期/缺席/错误冷却至多强刷一次，回退顺序对齐契约 173）。
 */
export async function validateModelBeforeSpawn(
  modelId: string | undefined,
  sessionId: string,
  opts?: ValidateModelBeforeSpawnOptions,
): Promise<string | undefined> {
  if (!modelId) return undefined;
  try {
    if (!opts?.prefetchedCatalog) {
      const peek = peekOmpCatalogCached?.();
      if (peek && !peek.stale && peek.data.models.some((m) => m.slug === modelId)) {
        return modelId;
      }
    }

    let catalog = opts?.prefetchedCatalog ?? (await fetchOmpCatalogCached(false));
    let forced = opts?.prefetchedForced === true;
    const isUsable = (c: OmpCatalog | undefined): boolean =>
      Boolean(c && !c.error && c.models.length > 0);
    if (!isUsable(catalog)) {
      if (!forced) {
        forced = true;
        const fresh = await fetchOmpCatalogCached(true);
        if (isUsable(fresh)) catalog = fresh;
      }
      if (!isUsable(catalog)) {
        log.warn('engine.omp', 'model validation skipped due to unavailable catalog', {
          sessionId,
          requested: modelId,
          error: catalog?.error || 'empty catalog',
        });
        return modelId;
      }
    }
    let slugs = catalog.models.map((m) => m.slug);
    if (slugs.includes(modelId)) return modelId;

    // 缓存未命中目标模型时仅强刷一次确认是否刚新增；强刷失败或空目录按原样透传。
    if (!forced) {
      forced = true;
      const fresh = await fetchOmpCatalogCached(true);
      if (isUsable(fresh)) {
        catalog = fresh;
        slugs = catalog.models.map((m) => m.slug);
        if (slugs.includes(modelId)) return modelId;
      } else {
        log.warn('engine.omp', 'model validation refresh unavailable; keeping requested model', {
          sessionId,
          requested: modelId,
          error: fresh?.error || 'empty catalog',
        });
        return modelId;
      }
    }

    const replacement = pickReplacementModel(modelId, opts?.preferredModelId, slugs);
    if (replacement) return replacement;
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
  readonly emitFrame: CanonicalFrameSink;
  readonly compactCards: OmpCompactCards;
  getInitialModelId: () => string | undefined;
  getResumeSessionIdOpt: () => string | undefined;
  getReadOnly?: () => boolean;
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
  emitModes?: () => void;
}

const PLAN_MODE_ON_OUTPUT = 'Plan mode on.';
const PLAN_MODE_OFF_OUTPUT = 'Plan mode off.';

export class OmpRuntimeSync {
  overrideResumePath: string | undefined;
  overrideModelId: string | undefined;
  currentModelId: string | undefined;
  modelValues: string[] = [];
  modelEfforts: string[] | undefined;
  currentThinkingLevel = '';
  planMode = false;
  lastDumpTools: string[] | undefined;
  engineContextWindow = 0;
  fallbackContextWindow = 0;
  lastUsage: { used: number; size: number } | undefined;
  manualCompactInFlight = false;
  private contextUsageReadSeq = 0;
  private contextUsageAppliedSeq = 0;
  private planModeReadSeq = 0;
  private planModeAppliedSeq = 0;
  private planModeChain: Promise<void> = Promise.resolve();
  private activePlanModeCapture: string[] | undefined;
  private directoryRefreshInFlight = false;
  private goalKey = '';
  private currentGoal: GoalInfo | null = null;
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

  /**
   * 合并恢复模型解析与启动前模型校验：单次启动链共享同一目录结果，
   * 仅新鲜缓存零子进程直通；过期/缺席/冷却失败至多强刷一次（契约 173）。
   */
  async ensureResumeModel(preferredModelId?: string): Promise<{ prefetchedCatalog?: OmpCatalog; prefetchedForced?: boolean }> {
    const resume = this.overrideResumePath ?? this.host.getResumeSessionIdOpt();
    if (!resume || this.host.getInitialModelId() || this.overrideModelId) return {};
    try {
      const saved = await readSavedResumeModelAsync(resume);
      const validSaved = saved && saved !== 'unknown/unknown' ? saved : undefined;
      const peek = peekOmpCatalogCached?.();
      if (peek && !peek.stale && validSaved && peek.data.models.some((m) => m.slug === validSaved)) {
        this.overrideModelId = validSaved;
        this.currentModelId = validSaved;
        log.info('engine.omp', 'resume model restored from session (swr)', { model: validSaved, resume });
        return { prefetchedCatalog: peek.data, prefetchedForced: false };
      }

      let catalog = await fetchOmpCatalogCached(false);
      let forced = false;
      let models = catalog?.models ?? [];
      const unusable = Boolean(catalog?.error || models.length === 0);
      if (unusable || (validSaved && !models.some((m) => m.slug === validSaved))) {
        const fresh = await fetchOmpCatalogCached(true);
        forced = true;
        if (fresh && !fresh.error && fresh.models.length > 0) {
          catalog = fresh;
          models = fresh.models;
        }
      }
      if (validSaved && models.some((m) => m.slug === validSaved)) {
        this.overrideModelId = validSaved;
        this.currentModelId = validSaved;
        log.info('engine.omp', 'resume model restored from session', { model: validSaved, resume });
        return { prefetchedCatalog: catalog, prefetchedForced: forced };
      }
      const slugs = models.map((m) => m.slug);
      const fallback = pickReplacementModel(validSaved ?? '', preferredModelId, slugs) ?? models[0]?.slug;
      if (!fallback) {
        ompAudit('rejected-method', 'resume-model-fallback', 'catalog empty/unavailable');
        return { prefetchedCatalog: catalog, prefetchedForced: forced };
      }
      this.overrideModelId = fallback;
      this.currentModelId = fallback;
      log.info('engine.omp', 'resume model fallback resolved', { model: fallback, resume });
      return { prefetchedCatalog: catalog, prefetchedForced: forced };
    } catch (err) {
      ompAudit('rejected-method', 'resume-model-fallback', String(err));
      return {};
    }
  }

  /** 重新读取权威 `get_state.dumpTools`；失败/缺字段返回 undefined（不得回退旧缓存）。 */
  async refreshReadOnlyToolFace(): Promise<string[] | undefined> {
    let state: Record<string, unknown>;
    try {
      state = await this.getState();
    } catch {
      return undefined;
    }
    if (!Array.isArray(state.dumpTools)) return undefined;
    const tools = state.dumpTools
      .map((tool) => (tool && typeof tool === 'object' ? str((tool as Record<string, unknown>).name) : undefined))
      .filter((name): name is string => !!name);
    this.lastDumpTools = tools;
    return tools;
  }

  async postSpawnHandshake(): Promise<void> {
    const state = await this.getState();
    if (Array.isArray(state.dumpTools)) {
      this.lastDumpTools = state.dumpTools
        .map((tool) => (tool && typeof tool === 'object' ? str((tool as Record<string, unknown>).name) : undefined))
        .filter((name): name is string => !!name);
    }
    const sessionFile = str(state.sessionFile);
    if (sessionFile) {
      this.host.setEngineSessionId(sessionFile);
    } else {
      const sessionId = str(state.sessionId);
      if (sessionId) this.host.setEngineSessionId(sessionId);
      ompAudit('protocol-mismatch', 'get_state-without-sessionFile', state);
    }

    const expectedModel = this.currentModelId;
    this.applyModelInfo(extractOmpDataRecord(state.model));
    if (!this.currentModelId && this.modelValues.length > 0) this.currentModelId = this.modelValues[0];
    this.planMode = state.planModeEnabled === true;
    const goalState = extractOmpDataRecord(state.goal);
    if (goalState) this.emitGoal(goalInfoFrom(extractOmpGoalRecord(goalState)));

    const todoEntries = mapOmpTodoPhases(state.todoPhases);
    if (todoEntries) this.host.emitPlanUpdate(0, todoEntries, true);

    await Promise.all([
      this.host.requestQuiet({ type: 'set_subagent_subscription', level: 'events' }, 'set_subagent_subscription'),
      this.host.requestQuiet({ type: 'set_ask_dialog', enabled: true }, 'set_ask_dialog'),
    ]);
    // 契约 286：resume 路径引擎可能以持久化旧模型覆盖 `--model`，仅非只读会话主动对齐（失败仅留痕不阻断）。
    if (
      !this.host.getReadOnly?.() &&
      this.host.getResumeSessionIdOpt() &&
      expectedModel &&
      splitModelRef(expectedModel).provider &&
      this.currentModelId &&
      this.currentModelId !== expectedModel
    ) {
      await this.reconcileModelAfterStart(expectedModel);
    }
    void this.refreshCommands();
  }

  private async reconcileModelAfterStart(expectedModel: string): Promise<void> {
    try {
      await this.setModel(expectedModel);
    } catch (err) {
      log.warn('engine.omp', 'post-start resume model reconcile failed', {
        expected: expectedModel,
        actual: this.currentModelId,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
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
    this.applyModelInfo(extractOmpDataRecord(res.data));
    this.host.emitThinkingUpdate(this.currentThinkingLevel, this.modelEfforts ?? [], this.currentModelId);
    this.host.emitFrame(decodeOmpModelsFrame(modelId, this.modelValues));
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
      const dataRec = extractOmpDataRecord(res.data);
      const before = num(dataRec?.tokensBefore);
      const after = await this.host.compactCards.readAfter();
      this.host.compactCards.completeManual(turnId, cardId, before, after);
      closeTurn();
    } finally {
      this.manualCompactInFlight = false;
    }
  }

  async setGoal(objective: string): Promise<void> {
    const replace = this.currentGoal !== null && this.currentGoal.status !== 'paused' && this.currentGoal.status !== 'complete';
    if (replace) {
      const streaming = this.host.getActiveTurn() !== undefined;
      const res = await this.host.requireTransport().request(
        {
          type: 'prompt',
          message: `/goal set ${objective}`,
          ...(streaming ? { streamingBehavior: 'steer' } : {}),
        },
        { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS },
      );
      if (res.success !== true) {
        throw new Error(str(res.error) ?? L('替换目标被引擎拒绝', 'Goal replacement rejected by the engine'));
      }
      const current = await this.goalOp({ op: 'get' });
      if (current.success === true) {
        this.emitGoal(goalInfoFrom(extractOmpGoalRecord(current.data)));
      } else {
        ompAudit('protocol-mismatch', 'goal-live-edit-readback-failed', str(current.error) ?? current);
      }
      return;
    }
    const res = await this.goalOp({ op: 'create', objective });
    if (res.success !== true) {
      throw new Error(str(res.error) ?? L('创建目标被引擎拒绝', 'Goal creation rejected by the engine'));
    }
    this.emitGoal(goalInfoFrom(extractOmpGoalRecord(res.data)));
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
    this.emitGoal(goalInfoFrom(extractOmpGoalRecord(res.data)));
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
      if (res.success === true) {
        const commands = extractOmpCommandsArray(res.data);
        if (commands.length > 0 || (extractOmpDataRecord(res.data)?.commands && Array.isArray(extractOmpDataRecord(res.data)?.commands))) {
          this.host.emitFrame({ kind: 'commands.update', commands });
          this.settleCommandsReady();
        }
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
    const commands = extractOmpCommandsArray({ commands: raw });
    this.host.emitFrame({ kind: 'commands.update', commands });
    this.settleCommandsReady();
  }

  settleCommandsReady(): void {
    if (this.commandsSettled) return;
    this.commandsSettled = true;
    this.resolveCommandsReady?.();
    this.resolveCommandsReady = undefined;
  }

  emitGoal(goal: GoalInfo | null): void {
    this.currentGoal = goal;
    const key = goal ? `${goal.objective}|${goal.status}|${goal.tokensUsed}|${goal.timeUsedSeconds}` : '∅';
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
    const goal = extractOmpDataRecord(frame.goal);
    this.emitGoal(goalInfoFrom(goal));
  }

  onTodoReminder(frame: OmpFrame): void {
    if (!Array.isArray(frame.todos)) return;
    const entries = mapOmpTodos(frame.todos) ?? [];
    const activeTurn = this.host.getActiveTurn();
    if (activeTurn) this.host.emitPlanUpdate(activeTurn.id, entries);
    else this.host.emitPlanUpdate(0, entries, true);
  }

  onTodoUpdated(frame: OmpFrame): void {
    if (!Array.isArray(frame.phases)) return;
    const entries = mapOmpTodoPhases(frame.phases) ?? [];
    const activeTurn = this.host.getActiveTurn();
    if (activeTurn) this.host.emitPlanUpdate(activeTurn.id, entries);
    else this.host.emitPlanUpdate(0, entries, true);
  }

  setPlanMode(active: boolean): Promise<void> {
    const run = this.planModeChain.then(() => this.setPlanModeInner(active));
    this.planModeChain = run.catch(() => undefined);
    return run;
  }

  private async setPlanModeInner(active: boolean): Promise<void> {
    const transport = this.host.requireTransport();
    const captured: string[] = [];
    this.activePlanModeCapture = captured;
    let res: OmpFrame;
    try {
      res = await transport.request(
        { type: 'prompt', message: active ? '/plan on' : '/plan off' },
        { timeoutMs: CONTROL_REQUEST_TIMEOUT_MS },
      );
    } finally {
      if (this.activePlanModeCapture === captured) this.activePlanModeCapture = undefined;
    }
    const flushNonPlanOutput = (): void => {
      for (const text of captured) {
        if (text === PLAN_MODE_ON_OUTPUT || text === PLAN_MODE_OFF_OUTPUT) continue;
        this.host.emitFrame(decodeOmpNoticeFrame(-1, text));
      }
    };
    if (res.success !== true) {
      flushNonPlanOutput();
      throw new Error(str(res.error) ?? L('切换 Plan 模式被引擎拒绝', 'Plan mode toggle rejected by the engine'));
    }
    const readSeq = ++this.planModeReadSeq;
    const state = await this.getState();
    if (this.host.isDisposed()) return;
    if (typeof state.planModeEnabled !== 'boolean') {
      flushNonPlanOutput();
      ompAudit('protocol-mismatch', 'get_state-without-planModeEnabled', state);
      throw new Error(
        L(
          '当前 OMP 版本不支持 RPC Plan 模式（请升级到 19.8.3+）',
          'Current OMP version does not support RPC Plan mode (upgrade to 19.8.3+)',
        ),
      );
    }
    const enabled = state.planModeEnabled;
    if (readSeq >= this.planModeAppliedSeq) {
      this.planModeAppliedSeq = readSeq;
      this.planMode = enabled;
      this.host.emitModes?.();
    }
    if (enabled !== active) {
      const reason = captured
        .filter((text) => text !== PLAN_MODE_ON_OUTPUT && text !== PLAN_MODE_OFF_OUTPUT)
        .join('\n')
        .trim();
      throw new Error(reason || L('引擎未切换 Plan 模式', 'Engine did not switch Plan mode'));
    }
    flushNonPlanOutput();
  }

  async refreshPlanMode(): Promise<boolean | undefined> {
    const transport = this.host.getTransport();
    if (!transport || this.host.isDisposed()) return undefined;
    const readSeq = ++this.planModeReadSeq;
    let state: Record<string, unknown>;
    try {
      state = await this.getState(undefined, transport);
    } catch {
      return undefined;
    }
    if (this.host.getTransport() !== transport || this.host.isDisposed()) return undefined;
    if (typeof state.planModeEnabled !== 'boolean') return undefined;
    if (readSeq < this.planModeAppliedSeq) return this.planMode;
    this.planModeAppliedSeq = readSeq;
    const changed = this.planMode !== state.planModeEnabled;
    this.planMode = state.planModeEnabled;
    if (changed) this.host.emitModes?.();
    return this.planMode;
  }

  onCommandOutput(frame: OmpFrame): void {
    const text = str(frame.text);
    if (!text) return;
    if (this.activePlanModeCapture) {
      this.activePlanModeCapture.push(text);
      return;
    }
    const trimmed = text.trim();
    if (trimmed === PLAN_MODE_ON_OUTPUT || trimmed === PLAN_MODE_OFF_OUTPUT) {
      const next = trimmed === PLAN_MODE_ON_OUTPUT;
      if (this.planMode !== next) {
        this.planModeAppliedSeq = ++this.planModeReadSeq;
        this.planMode = next;
        this.host.emitModes?.();
      }
    }
    this.host.emitFrame(decodeOmpNoticeFrame(-1, text));
  }

  onThinkingLevelChanged(frame: OmpFrame): void {
    const level = str(frame.thinkingLevel);
    if (!level) return;
    this.currentThinkingLevel = level;
    this.host.emitThinkingUpdate(level, this.modelEfforts ?? [], this.currentModelId);
  }

  onConfigUpdate(frame: OmpFrame): void {
    const model = extractOmpDataRecord(frame.model);
    if (model) {
      this.applyModelInfo(model);
      const key = this.modelKeyOf(model);
      if (key) {
        this.currentModelId = key;
        this.host.emitFrame(decodeOmpModelsFrame(key, this.modelValues));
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
    if (title) this.host.emitFrame({ kind: 'session.meta', patch: { title } });
  }

  onNotice(frame: OmpFrame): void {
    const level = str(frame.level) ?? 'info';
    const message = str(frame.message) ?? '';
    if (!message) return;
    if (level === 'error') {
      this.host.emitError('engine', message, 'omp-notice-error');
      return;
    }
    this.host.emitFrame(decodeOmpNoticeFrame(-1, message));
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
    const dataRec = extractOmpDataRecord(res.data);
    if (res.success !== true || !dataRec) {
      throw new Error(str(res.error) ?? L('omp get_state 失败', 'omp get_state failed'));
    }
    return dataRec;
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
      context = extractOmpContextAndWindow(res.data);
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
      context = extractOmpContextAndWindow(state);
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
      const values = extractOmpModelSlugs(res.data, isBlockedOmpProvider);
      if (values.length > 0) {
        this.modelValues = values;
        if (this.currentModelId) {
          this.host.emitFrame(decodeOmpModelsFrame(this.currentModelId, values));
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
    const thinking = extractOmpSubRecord(model, 'thinking');
    const canTurnOff = thinking?.requiresEffort !== true || thinking?.suppressWhenOff === true;
    const efforts =
      thinking && Array.isArray(thinking.efforts)
        ? thinking.efforts
            .filter((e): e is string => typeof e === 'string')
            .filter((effort) => canTurnOff || effort !== 'off')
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
