/**
 * customAcpControls — CustomAcpAdapter 的控制面子模块（模型 / 思考深度 / 权限模式 / Plan / 初始选择）。
 *
 * 严格约束：
 *  - 零值环（D7）：仅通过窄 Host 接口与 CustomAcpAdapter 协作，不反向 import CustomAcpAdapter；
 *  - 零裸 wire 解析（G6 规则 9）：全部解析经 `./dialect/jsonRpc.ts` 完成；
 *  - 零裸 EngineEvent 字面量（G6 规则 6）：只构造 `CanonicalFrame`（`kind: ...`）。
 */

import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import type { PermissionMode } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { ACP_METHOD, type AcpChannel } from '../acp/acpChannel';
import type { AcpSessionCore } from '../acp/acpSessionCore';
import type { EffortSyncResult } from '../EngineAdapter';
import type { CanonicalFrame } from '../ir';
import type { PendingPermission } from './customAcpInteractions';
import {
  classifyCustomAcpError,
  deriveCustomAcpModelAndEffort,
  findCustomAcpModeConfigOption,
  findCustomAcpModelConfigOption,
  findCustomAcpThoughtConfigOption,
  isPlanModeValue,
  parseControlResponsePayload,
  parseCustomAcpConfigOptions,
  type ParsedCustomAcpConfigOption,
  type ParsedCustomAcpModelsState,
  type ParsedCustomAcpModesState,
  type ParsedCustomAcpSessionOpen,
} from './dialect/jsonRpc';

export interface CustomAcpControlsHost {
  readonly profileId: string;
  readonly readOnly: boolean;
  readonly controlTimeoutMs: number;
  readonly core: AcpSessionCore<PendingPermission, ParsedCustomAcpConfigOption>;
  getChannel(): AcpChannel | undefined;
  getEngineSessionId(): string;
  isDisposed(): boolean;
  isStartCompleted(): boolean;
  isChannelClosedOrDisposed(): boolean;
  redact(text: string): string;
  emitFrames(frames: CanonicalFrame[]): void;
}

export interface CustomAcpControlsInit {
  readonly permissionMode?: PermissionMode;
  readonly initialModel?: string;
  readonly initialEffort?: string;
  readonly initialPlanMode?: boolean;
}

type ModeTarget =
  | { readonly kind: 'config-option'; readonly configId: string; readonly value: string; readonly current?: string }
  | { readonly kind: 'modes'; readonly value: string; readonly current?: string };

interface ControlResponseFallback {
  readonly modelOptionId?: string;
  readonly modelValue?: string;
  readonly thoughtOptionId?: string;
  readonly thoughtValue?: string;
  readonly modeOptionId?: string;
  readonly modeValue?: string;
}

interface ControlSeqSnapshot {
  readonly configSeqBefore: number;
  readonly modeSeqBefore: number;
}

function mergeConfigOptions(
  base: readonly ParsedCustomAcpConfigOption[],
  incoming: readonly ParsedCustomAcpConfigOption[],
  incomingWins: boolean,
): ParsedCustomAcpConfigOption[] {
  if (base.length === 0) return [...incoming];
  if (incoming.length === 0) return [...base];
  if (incomingWins) {
    const incomingMap = new Map(incoming.map((o) => [o.id, o]));
    const merged: ParsedCustomAcpConfigOption[] = [];
    for (const item of incoming) merged.push(item);
    for (const item of base) {
      if (!incomingMap.has(item.id)) merged.push(item);
    }
    return merged;
  }
  const existingIds = new Set(base.map((o) => o.id));
  const additions = incoming.filter((o) => !existingIds.has(o.id));
  return additions.length > 0 ? [...base, ...additions] : [...base];
}

export class CustomAcpControls {
  private permissionMode: PermissionMode;
  private planActive = false;
  private desiredPlanMode: boolean | undefined;
  private prePlanModeTarget: ModeTarget | undefined;
  private hostExitingPlan = false;
  private syncingAfterPlanExit = false;

  private modelsState: ParsedCustomAcpModelsState | undefined;
  private modesState: ParsedCustomAcpModesState | undefined;
  private currentModel = '';
  private currentEffort: string | undefined;
  private desiredInitialModel: string | undefined;
  private desiredInitialEffort: string | undefined;
  private modelControlUnsupported = false;
  private effortControlUnsupported = false;
  private nextTurnModelRequired = false;
  private nextTurnEffortRequired = false;

  private configOptionUpdateSeq = 0;
  private modeUpdateSeq = 0;

  constructor(
    private readonly host: CustomAcpControlsHost,
    init: CustomAcpControlsInit,
  ) {
    this.permissionMode = host.readOnly ? 'default' : (init.permissionMode === 'yolo' ? 'yolo' : 'default');
    this.desiredInitialModel = init.initialModel?.trim() || undefined;
    this.desiredInitialEffort = init.initialEffort?.trim() || undefined;
    // 持久化 meta.planMode 默认为 false：仅 true 表示启动后需主动进 Plan，避免把初始已在 Plan 的 Agent 误踢出（P0-1）。
    this.desiredPlanMode = init.initialPlanMode === true ? true : undefined;
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  getDesiredPlanMode(): boolean | undefined {
    return this.desiredPlanMode;
  }

  /** 在 `acpOpenSession` 前或 `onFallback` 重建前重置控制态与序列号，防跨会话串台。 */
  resetForSessionOpen(): void {
    this.modelsState = undefined;
    this.modesState = undefined;
    this.host.core.setConfigOptions([]);
    this.configOptionUpdateSeq = 0;
    this.modeUpdateSeq = 0;
    this.planActive = false;
    this.prePlanModeTarget = undefined;
  }

  /** 合并 `session/new|load|resume` 响应与早到 `session/update` 推送（H2）。 */
  applySessionOpen(opened: ParsedCustomAcpSessionOpen): void {
    if (opened.models) {
      this.modelsState = opened.models;
    }
    if (opened.modes) {
      const currentModeId = opened.modes.currentModeId ?? this.modesState?.currentModeId;
      const availableModes = opened.modes.availableModes.length > 0
        ? opened.modes.availableModes
        : (this.modesState?.availableModes ?? []);
      this.modesState = {
        ...(currentModeId !== undefined ? { currentModeId } : {}),
        availableModes,
      };
    }
    if (opened.configOptions && opened.configOptions.length > 0) {
      const merged = mergeConfigOptions(this.host.core.configOptions, opened.configOptions, true);
      this.host.core.setConfigOptions(merged);
    }
    this.planActive = this.computePlanActive();
  }

  computePlanActive(): boolean {
    if (this.host.readOnly) return false;
    const modeOption = findCustomAcpModeConfigOption(this.host.core.configOptions);
    if (modeOption?.currentValue !== undefined) {
      return isPlanModeValue(modeOption.currentValue);
    }
    if (this.modesState?.currentModeId !== undefined) {
      return isPlanModeValue(this.modesState.currentModeId);
    }
    return false;
  }

  private currentAgentModeValue(): string | undefined {
    const modeOption = findCustomAcpModeConfigOption(this.host.core.configOptions);
    if (modeOption?.currentValue !== undefined) return modeOption.currentValue;
    return this.modesState?.currentModeId;
  }

  async setModel(modelId: string): Promise<ModelSwitchEffect> {
    const target = modelId.trim();
    this.desiredInitialModel = target || undefined;
    this.nextTurnModelRequired = false;
    const defer = (): ModelSwitchEffect => {
      this.nextTurnModelRequired = true;
      return 'next-turn';
    };
    const channel = this.host.getChannel();
    const sessionId = this.host.getEngineSessionId();
    if (!target || this.host.isDisposed() || !channel || !sessionId || this.modelControlUnsupported) {
      return defer();
    }
    const modelOption = findCustomAcpModelConfigOption(this.host.core.configOptions);
    if (modelOption) {
      const seqs = this.snapshotSeqs();
      try {
        const res = await channel.request(ACP_METHOD.sessionSetConfigOption, {
          sessionId,
          configId: modelOption.id,
          value: target,
        }, this.host.controlTimeoutMs);
        this.applyControlResponse(res, { modelOptionId: modelOption.id, modelValue: target }, seqs);
        this.emitModelAndEffortIfStarted();
        // ACP v1 未规定 session/set_config_option(model) 是否影响在途回合的后续模型调用
        // （如 mcode 0.9.4 在回合开始固化快照）；回读一致仅表示会话级已持久化（无需下轮重发），
        // 生效时机回执保守统一返回 'next-turn'，避免谎报热切。
        if (this.currentModel !== target) return defer();
        return 'next-turn';
      } catch (err) {
        if (classifyCustomAcpError(err).isMethodNotFound) {
          this.modelControlUnsupported = true;
          log.warn('engine.acp-custom', 'Agent does not support session/set_config_option for model', {
            profileId: this.host.profileId,
          });
          return defer();
        }
        throw err;
      }
    }
    if (this.modelsState) {
      const seqs = this.snapshotSeqs();
      try {
        const res = await channel.request(ACP_METHOD.sessionSetModel, {
          sessionId,
          modelId: target,
        }, this.host.controlTimeoutMs);
        this.applyControlResponse(res, { modelValue: target }, seqs);
        this.emitModelAndEffortIfStarted();
        // 同上：session/set_model 回读一致仅确认会话级已持久化，不谎报在途回合热切。
        if (this.currentModel !== target) return defer();
        return 'next-turn';
      } catch (err) {
        if (classifyCustomAcpError(err).isMethodNotFound) {
          this.modelControlUnsupported = true;
          log.warn('engine.acp-custom', 'Agent does not support session/set_model', {
            profileId: this.host.profileId,
          });
          return defer();
        }
        throw err;
      }
    }
    return defer();
  }

  async setEffort(effort: string | undefined): Promise<EffortSyncResult> {
    const target = effort?.trim() || undefined;
    this.desiredInitialEffort = target;
    this.nextTurnEffortRequired = false;
    const defer = (effective: string | undefined): EffortSyncResult => {
      this.nextTurnEffortRequired = true;
      return { effect: 'next-turn', effective };
    };
    const channel = this.host.getChannel();
    const sessionId = this.host.getEngineSessionId();
    if (this.host.isDisposed() || !channel || !sessionId || this.effortControlUnsupported) {
      return defer(target);
    }
    const thoughtOption = findCustomAcpThoughtConfigOption(this.host.core.configOptions);
    if (!thoughtOption || (!target && thoughtOption.options.length === 0)) {
      return defer(target);
    }
    if (target && thoughtOption.options.length > 0 && !thoughtOption.options.some((opt) => opt.value === target)) {
      log.debug('engine.acp-custom', 'Requested effort is not offered by current ACP model', {
        profileId: this.host.profileId,
        requested: target,
        model: this.currentModel || undefined,
      });
      return defer(this.currentEffort);
    }
    const seqs = this.snapshotSeqs();
    try {
      const res = await channel.request(ACP_METHOD.sessionSetConfigOption, {
        sessionId,
        configId: thoughtOption.id,
        value: target ?? '',
      }, this.host.controlTimeoutMs);
      this.applyControlResponse(res, { thoughtOptionId: thoughtOption.id, thoughtValue: target ?? '' }, seqs);
      this.emitModelAndEffortIfStarted();
      const effective = this.currentEffort || undefined;
      // ACP v1 未规定 thought_level 变更是否影响在途回合的后续模型调用（如 mcode 0.9.4 为回合级快照）；
      // 回读一致时清除重发标记，但对宿主回执保守返回 'next-turn'。
      if (target && effective !== target) return defer(effective);
      return { effect: 'next-turn', effective };
    } catch (err) {
      if (classifyCustomAcpError(err).isMethodNotFound) {
        this.effortControlUnsupported = true;
        log.warn('engine.acp-custom', 'Agent does not support session/set_config_option for thought_level', {
          profileId: this.host.profileId,
        });
        return defer(target);
      }
      throw err;
    }
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (this.host.readOnly) {
      this.permissionMode = 'default';
      return;
    }
    const nextMode: PermissionMode = mode === 'yolo' ? 'yolo' : 'default';
    if (this.planActive) {
      // 在途 Plan 期间更新宿主权限与退出恢复目标（不覆盖无法同名映射的异名 prePlanModeTarget），不打断 Plan（H8）。
      this.permissionMode = nextMode;
      const exactNext = this.findExactModeTarget(nextMode);
      if (exactNext) this.prePlanModeTarget = exactNext;
      if (this.host.isStartCompleted()) this.host.emitFrames([this.buildModesFrame()]);
      return;
    }
    await this.syncExactAgentMode(nextMode);
    this.permissionMode = nextMode;
    if (this.host.isStartCompleted()) this.host.emitFrames([this.buildModesFrame()]);
  }

  async setPlanMode(active: boolean): Promise<void> {
    if (this.host.readOnly) {
      this.planActive = false;
      return;
    }
    const targetPlan = Boolean(active);
    this.desiredPlanMode = targetPlan;
    if (this.host.isDisposed() || !this.host.getChannel() || !this.host.getEngineSessionId()) {
      this.planActive = targetPlan;
      return;
    }
    const exactPlan = this.findExactModeTarget('plan');
    if (!exactPlan) {
      // 未暴露原生 plan 模式的 CLI 诚实保持 no-op，避免伪造状态。
      this.planActive = false;
      if (this.host.isStartCompleted()) this.host.emitFrames([this.buildModesFrame()]);
      return;
    }
    if (targetPlan) {
      if (!this.planActive) {
        this.prePlanModeTarget = this.resolvePrePlanTarget(exactPlan);
      }
      const ok = await this.sendExactModeTarget(exactPlan, exactPlan.value);
      this.planActive = ok ? this.computePlanActive() : false;
    } else {
      const restoreTarget = this.prePlanModeTarget ?? this.findExactModeTarget(this.permissionMode);
      this.hostExitingPlan = true;
      try {
        if (restoreTarget) {
          await this.sendExactModeTarget(restoreTarget, restoreTarget.value);
        }
        this.prePlanModeTarget = undefined;
      } finally {
        this.hostExitingPlan = false;
      }
      this.planActive = this.computePlanActive();
    }
    if (this.host.isStartCompleted()) this.host.emitFrames([this.buildModesFrame()]);
  }

  private resolvePrePlanTarget(exactPlan: ModeTarget): ModeTarget | undefined {
    if (exactPlan.current && !isPlanModeValue(exactPlan.current)) {
      return exactPlan.kind === 'config-option'
        ? { kind: 'config-option', configId: exactPlan.configId, value: exactPlan.current }
        : { kind: 'modes', value: exactPlan.current };
    }
    return this.findExactModeTarget(this.permissionMode);
  }

  async syncExactAgentMode(targetMode: PermissionMode): Promise<void> {
    if (this.host.isDisposed() || this.host.readOnly || !this.host.getChannel() || !this.host.getEngineSessionId()) return;
    // 安全红线：仅当 Agent 精确同名暴露 `default` 或 `yolo` mode 时才同步，绝不盲猜异名模式绕过 strictAllowOnceOnly。
    const target = this.findExactModeTarget(targetMode);
    if (!target) return;
    await this.sendExactModeTarget(target, target.value);
  }

  buildModelAndEffortFrames(): CanonicalFrame[] {
    const derived = deriveCustomAcpModelAndEffort({
      models: this.modelsState,
      configOptions: this.host.core.configOptions,
    });
    const frames: CanonicalFrame[] = [];
    if (derived.model) {
      this.currentModel = derived.model.current;
      frames.push({
        kind: 'models.update',
        current: derived.model.current,
        available: derived.model.available,
        ...(derived.model.labels ? { labels: derived.model.labels } : {}),
      });
    }
    if (derived.effort) {
      this.currentEffort = derived.effort.current;
      frames.push({
        kind: 'thinking.update',
        current: derived.effort.current,
        available: derived.effort.available,
        model: this.currentModel,
      });
    }
    return frames;
  }

  buildModesFrame(): CanonicalFrame {
    const planSupported = Boolean(this.findExactModeTarget('plan'));
    return {
      kind: 'modes.update',
      current: this.permissionMode,
      available: ['default', 'yolo'],
      planMode: planSupported && this.planActive,
      planSupported,
    };
  }

  handleConfigOptionsUpdate(rawOptions: unknown): void {
    if (!Array.isArray(rawOptions)) return;
    const wasPlanActive = this.planActive;
    this.configOptionUpdateSeq += 1;
    this.host.core.setConfigOptions(parseCustomAcpConfigOptions(rawOptions));
    this.planActive = this.computePlanActive();
    this.maybeRealignAfterAgentPlanExit(wasPlanActive);
    if (this.host.isStartCompleted()) {
      this.host.emitFrames([this.buildModesFrame(), ...this.buildModelAndEffortFrames()]);
    }
  }

  handleCurrentModeUpdate(modeId: string): void {
    // 仅观测记录 agent 当前 mode，绝不让远端通知把宿主权限从 default 擅自提权为 yolo。
    const wasPlanActive = this.planActive;
    this.modeUpdateSeq += 1;
    this.modesState = {
      currentModeId: modeId,
      availableModes: this.modesState?.availableModes ?? [],
    };
    this.planActive = this.computePlanActive();
    this.maybeRealignAfterAgentPlanExit(wasPlanActive);
    if (this.host.isStartCompleted()) {
      this.host.emitFrames([this.buildModesFrame()]);
    }
  }

  private maybeRealignAfterAgentPlanExit(wasPlanActive: boolean): void {
    if (!wasPlanActive || this.planActive || this.hostExitingPlan) return;
    if (!this.host.isStartCompleted() || this.host.readOnly || this.host.isDisposed()) return;
    this.prePlanModeTarget = undefined;
    if (this.syncingAfterPlanExit) return;
    const expected = this.findExactModeTarget(this.permissionMode);
    const landed = this.currentAgentModeValue();
    if (!expected || landed?.toLowerCase() === expected.value.toLowerCase()) return;
    this.syncingAfterPlanExit = true;
    void this.syncExactAgentMode(this.permissionMode)
      .then(() => {
        if (this.host.isStartCompleted() && !this.host.isDisposed()) {
          this.host.emitFrames([this.buildModesFrame(), ...this.buildModelAndEffortFrames()]);
        }
      })
      .catch((err) => {
        log.warn('engine.acp-custom', 'Failed to realign agent permission mode after agent-initiated plan exit', {
          profileId: this.host.profileId,
          permissionMode: this.permissionMode,
          error: this.host.redact(err instanceof Error ? err.message : String(err)),
        });
      })
      .finally(() => {
        this.syncingAfterPlanExit = false;
      });
  }

  async applyInitialSessionSelections(resumedSuccessfully: boolean): Promise<CanonicalFrame[]> {
    const notices: CanonicalFrame[] = [];
    const modelSourceZh = resumedSuccessfully ? '上次使用的模型' : '自定义默认模型';
    const modelSourceEn = resumedSuccessfully ? 'Previous model' : 'Custom default model';
    const effortSourceZh = resumedSuccessfully ? '上次使用的思考深度' : '自定义默认思考深度';
    const effortSourceEn = resumedSuccessfully ? 'Previous effort level' : 'Custom default effort level';

    if (this.desiredInitialModel) {
      await this.applyInitialModelSelection(
        this.desiredInitialModel,
        resumedSuccessfully,
        modelSourceZh,
        modelSourceEn,
        notices,
      );
    }

    if (this.desiredInitialEffort) {
      await this.applyInitialEffortSelection(
        this.desiredInitialEffort,
        resumedSuccessfully,
        effortSourceZh,
        effortSourceEn,
        notices,
      );
      const actual = deriveCustomAcpModelAndEffort({
        models: this.modelsState,
        configOptions: this.host.core.configOptions,
      });
      notices.unshift({ kind: 'session.meta', patch: { effort: actual.effort?.current } });
    }

    this.nextTurnModelRequired = false;
    this.nextTurnEffortRequired = false;
    return notices;
  }

  private async applyInitialModelSelection(
    wantModel: string,
    resumedSuccessfully: boolean,
    sourceZh: string,
    sourceEn: string,
    notices: CanonicalFrame[],
  ): Promise<void> {
    const derived = deriveCustomAcpModelAndEffort({
      models: this.modelsState,
      configOptions: this.host.core.configOptions,
    });
    if (!derived.model) {
      this.currentModel = '';
      notices.push(
        { kind: 'models.update', current: '', available: [] },
        {
          kind: 'system.notice',
          turnId: 0,
          text: L(
            `${sourceZh}「${wantModel}」无法验证或应用，已回退到 CLI 默认。`,
            `${sourceEn} "${wantModel}" could not be verified or applied; fell back to CLI default.`,
          ),
        },
      );
      return;
    }
    if (derived.model.current === wantModel) return;
    const listed = derived.model.available.length === 0 || derived.model.available.includes(wantModel);
    if (!listed) {
      const fallbackLabel = derived.model.current || 'CLI default';
      log.warn('engine.acp-custom', 'Initial custom ACP model unavailable; falling back to CLI default', {
        profileId: this.host.profileId,
        requested: wantModel,
        fallback: derived.model.current,
        resumed: resumedSuccessfully,
      });
      notices.push({
        kind: 'system.notice',
        turnId: 0,
        text: L(
          `${sourceZh}「${wantModel}」当前不可用，已回退到 CLI 默认「${fallbackLabel}」。`,
          `${sourceEn} "${wantModel}" is unavailable; fell back to CLI default "${fallbackLabel}".`,
        ),
      });
      return;
    }
    try {
      await this.setModel(wantModel);
      if (this.nextTurnModelRequired || this.currentModel !== wantModel) {
        const fallbackLabel = this.currentModel || derived.model.current || 'CLI default';
        notices.push({
          kind: 'system.notice',
          turnId: 0,
          text: L(
            `${sourceZh}「${wantModel}」未能即时应用，已保留 CLI 默认「${fallbackLabel}」。`,
            `${sourceEn} "${wantModel}" could not be applied immediately; keeping CLI default "${fallbackLabel}".`,
          ),
        });
      }
    } catch (err) {
      if (this.host.isChannelClosedOrDisposed()) throw err;
      const fallbackLabel = derived.model.current || 'CLI default';
      log.warn('engine.acp-custom', 'Failed to apply initial custom ACP model; keeping agent default', {
        profileId: this.host.profileId,
        model: wantModel,
        error: this.host.redact(err instanceof Error ? err.message : String(err)),
      });
      notices.push({
        kind: 'system.notice',
        turnId: 0,
        text: L(
          `${sourceZh}「${wantModel}」切换被拒绝，已回退到 CLI 默认「${fallbackLabel}」。`,
          `${sourceEn} "${wantModel}" was rejected; fell back to CLI default "${fallbackLabel}".`,
        ),
      });
    }
  }

  private async applyInitialEffortSelection(
    wantEffort: string,
    resumedSuccessfully: boolean,
    sourceZh: string,
    sourceEn: string,
    notices: CanonicalFrame[],
  ): Promise<void> {
    const derived = deriveCustomAcpModelAndEffort({
      models: this.modelsState,
      configOptions: this.host.core.configOptions,
    });
    if (!derived.effort) {
      this.currentEffort = undefined;
      notices.push(
        { kind: 'thinking.update', current: '', available: [], model: this.currentModel },
        {
          kind: 'system.notice',
          turnId: 0,
          text: L(
            `${sourceZh}「${wantEffort}」无法验证或应用，已回退到 CLI 默认。`,
            `${sourceEn} "${wantEffort}" could not be verified or applied; fell back to CLI default.`,
          ),
        },
      );
      return;
    }
    if (derived.effort.current === wantEffort) return;
    if (!derived.effort.available.includes(wantEffort)) {
      log.warn('engine.acp-custom', 'Initial custom ACP effort unavailable; falling back to CLI default', {
        profileId: this.host.profileId,
        requested: wantEffort,
        fallback: derived.effort.current,
        resumed: resumedSuccessfully,
      });
      notices.push({
        kind: 'system.notice',
        turnId: 0,
        text: L(
          `${sourceZh}「${wantEffort}」当前不可用，已回退到 CLI 默认「${derived.effort.current}」。`,
          `${sourceEn} "${wantEffort}" is unavailable; fell back to CLI default "${derived.effort.current}".`,
        ),
      });
      return;
    }
    try {
      const outcome = await this.setEffort(wantEffort);
      const effectiveEffort = outcome.effective ?? this.currentEffort;
      if (this.nextTurnEffortRequired || effectiveEffort !== wantEffort) {
        const fallbackLabel = effectiveEffort ?? derived.effort.current;
        notices.push({
          kind: 'system.notice',
          turnId: 0,
          text: L(
            `${sourceZh}「${wantEffort}」未能即时应用，已保留 CLI 默认「${fallbackLabel}」。`,
            `${sourceEn} "${wantEffort}" could not be applied immediately; keeping CLI default "${fallbackLabel}".`,
          ),
        });
      }
    } catch (err) {
      if (this.host.isChannelClosedOrDisposed()) throw err;
      log.warn('engine.acp-custom', 'Failed to apply initial custom ACP effort; keeping agent default', {
        profileId: this.host.profileId,
        effort: wantEffort,
        error: this.host.redact(err instanceof Error ? err.message : String(err)),
      });
      notices.push({
        kind: 'system.notice',
        turnId: 0,
        text: L(
          `${sourceZh}「${wantEffort}」切换被拒绝，已回退到 CLI 默认「${derived.effort.current}」。`,
          `${sourceEn} "${wantEffort}" was rejected; fell back to CLI default "${derived.effort.current}".`,
        ),
      });
    }
  }

  async applyNextTurnSelections(): Promise<void> {
    if (this.nextTurnModelRequired) {
      const target = this.desiredInitialModel;
      let applied = false;
      try {
        if (!target) {
          applied = true;
        } else {
          await this.setModel(target);
          applied = !this.nextTurnModelRequired;
        }
      } catch {
        applied = false;
      } finally {
        this.nextTurnModelRequired = false;
      }
      if (!applied) {
        const derived = deriveCustomAcpModelAndEffort({
          models: this.modelsState,
          configOptions: this.host.core.configOptions,
        });
        this.host.emitFrames([
          ...(derived.model ? this.buildModelAndEffortFrames() : [{ kind: 'models.update', current: '', available: [] } as CanonicalFrame]),
          {
            kind: 'system.notice',
            turnId: 0,
            text: L(
              `模型「${target ?? ''}」未能即时应用，已回退到 CLI 当前值「${derived.model?.current ?? 'CLI default'}」。`,
              `Model "${target ?? ''}" could not be applied; fell back to CLI current value "${derived.model?.current ?? 'CLI default'}".`,
            ),
          },
        ]);
      }
    }
    if (this.nextTurnEffortRequired) {
      const target = this.desiredInitialEffort;
      let applied = false;
      try {
        await this.setEffort(target);
        applied = !this.nextTurnEffortRequired;
      } catch {
        applied = false;
      } finally {
        this.nextTurnEffortRequired = false;
      }
      if (!applied) {
        const derived = deriveCustomAcpModelAndEffort({
          models: this.modelsState,
          configOptions: this.host.core.configOptions,
        });
        this.host.emitFrames([
          ...(derived.effort ? this.buildModelAndEffortFrames() : [{ kind: 'thinking.update', current: '', available: [], model: this.currentModel } as CanonicalFrame]),
          { kind: 'session.meta', patch: { effort: derived.effort?.current } },
          {
            kind: 'system.notice',
            turnId: 0,
            text: L(
              `思考深度「${target ?? ''}」未能即时应用，已回退到 CLI 当前值「${derived.effort?.current ?? 'CLI default'}」。`,
              `Effort level "${target ?? ''}" could not be applied; fell back to CLI current value "${derived.effort?.current ?? 'CLI default'}".`,
            ),
          },
        ]);
      }
    }
  }

  private emitModelAndEffortIfStarted(): void {
    const frames = this.buildModelAndEffortFrames();
    if (this.host.isStartCompleted()) {
      this.host.emitFrames(frames);
    }
  }

  private snapshotSeqs(): ControlSeqSnapshot {
    return {
      configSeqBefore: this.configOptionUpdateSeq,
      modeSeqBefore: this.modeUpdateSeq,
    };
  }

  private findExactModeTarget(targetMode: string): ModeTarget | undefined {
    const want = targetMode.toLowerCase();
    const isWantPlan = want === 'plan';
    const matches = (candidate: string): boolean =>
      isWantPlan ? isPlanModeValue(candidate) : candidate.toLowerCase() === want;

    const modeOption = findCustomAcpModeConfigOption(this.host.core.configOptions);
    if (modeOption) {
      const exactOpt = modeOption.options.find((o) => matches(o.value));
      if (exactOpt) {
        return { kind: 'config-option', configId: modeOption.id, value: exactOpt.value, current: modeOption.currentValue };
      }
      return undefined;
    }
    const exactMode = this.modesState?.availableModes.find((m) => matches(m.id));
    if (exactMode) {
      return { kind: 'modes', value: exactMode.id, current: this.modesState?.currentModeId };
    }
    return undefined;
  }

  private async sendExactModeTarget(target: ModeTarget, value: string): Promise<boolean> {
    const channel = this.host.getChannel();
    const sessionId = this.host.getEngineSessionId();
    if (!channel || !sessionId) return false;
    const seqs = this.snapshotSeqs();
    if (target.kind === 'config-option') {
      const res = await channel.request(ACP_METHOD.sessionSetConfigOption, {
        sessionId,
        configId: target.configId,
        value,
      }, this.host.controlTimeoutMs);
      this.applyControlResponse(res, { modeOptionId: target.configId, modeValue: value }, seqs);
    } else {
      await channel.request(ACP_METHOD.sessionSetMode, {
        sessionId,
        modeId: value,
      }, this.host.controlTimeoutMs);
      if (this.modeUpdateSeq === seqs.modeSeqBefore) {
        this.modesState = {
          currentModeId: value,
          availableModes: this.modesState?.availableModes ?? [],
        };
      }
      this.planActive = this.computePlanActive();
    }
    return true;
  }

  private applyControlResponse(
    raw: unknown,
    fallback: ControlResponseFallback,
    seqs: ControlSeqSnapshot,
  ): void {
    const parsed = parseControlResponsePayload(raw);
    const configUnchanged = this.configOptionUpdateSeq === seqs.configSeqBefore;

    if (parsed.configOptions.length > 0) {
      if (configUnchanged) {
        this.host.core.setConfigOptions(parsed.configOptions);
      } else {
        // 在途已收到新推送：以既有已推送项优先，仅补入响应里新增的缺失 id（H2）。
        const merged = mergeConfigOptions(this.host.core.configOptions, parsed.configOptions, false);
        this.host.core.setConfigOptions(merged);
      }
    } else if (configUnchanged) {
      this.patchFallbackConfigOptions(fallback);
    }

    if (parsed.models) {
      const availableModels = parsed.models.availableModels.length > 0
        ? parsed.models.availableModels
        : (this.modelsState?.availableModels ?? []);
      const currentModelId = parsed.models.currentModelId ?? this.modelsState?.currentModelId;
      this.modelsState = {
        ...(currentModelId !== undefined ? { currentModelId } : {}),
        availableModels,
      };
    } else if (fallback.modelValue !== undefined && this.modelsState && !fallback.modelOptionId) {
      this.modelsState = {
        ...this.modelsState,
        currentModelId: fallback.modelValue,
      };
    }

    if (parsed.modes) {
      const availableModes = parsed.modes.availableModes.length > 0
        ? parsed.modes.availableModes
        : (this.modesState?.availableModes ?? []);
      const currentModeId = this.modeUpdateSeq === seqs.modeSeqBefore
        ? (parsed.modes.currentModeId ?? this.modesState?.currentModeId)
        : (this.modesState?.currentModeId ?? parsed.modes.currentModeId);
      this.modesState = {
        ...(currentModeId !== undefined ? { currentModeId } : {}),
        availableModes,
      };
    }

    this.planActive = this.computePlanActive();
  }

  private patchFallbackConfigOptions(fallback: ControlResponseFallback): void {
    const patchOption = (optionId: string, value: string): void => {
      this.host.core.setConfigOptions(
        this.host.core.configOptions.map((opt) =>
          opt.id === optionId ? { ...opt, currentValue: value } : opt,
        ),
      );
    };
    if (fallback.modelOptionId && fallback.modelValue !== undefined) {
      patchOption(fallback.modelOptionId, fallback.modelValue);
    }
    if (fallback.thoughtOptionId && fallback.thoughtValue !== undefined) {
      patchOption(fallback.thoughtOptionId, fallback.thoughtValue);
    }
    if (fallback.modeOptionId && fallback.modeValue !== undefined) {
      patchOption(fallback.modeOptionId, fallback.modeValue);
    }
  }
}
