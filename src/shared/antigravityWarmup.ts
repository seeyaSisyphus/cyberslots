/**
 * Antigravity (agy) 周限额预热配置、分桶模型过滤与周刷新判定逻辑（双端与主进程共用 SSOT）。
 *
 * 设计要点：
 * - 按额度通道（thirdParty / gemini）配置模型与思考深度；
 * - Google 账号分级（有的账号无 Claude 桶）：执行时与账号实际拥有的通道求交集，
 *   不支持的通道自动记为 `skipped-tier`，不报错、不阻塞支持的通道；
 * - 配置补丁采用字段级合并，`modelId` / `effort` 传 `null` 或空串时显式清除。
 */

import {
  ANTIGRAVITY_QUOTA_CHANNELS,
  antigravityAccountAvailableChannels,
  antigravityCanonicalModelId,
  antigravityChannelForModel,
  antigravityMultiAccountSupported,
  antigravityRequiredQuotaWindows,
  isAntigravityAccountSlot,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityCatalogModelView,
  type AntigravityQuotaChannel,
} from './antigravity';
import type { ModelOption } from './modelCatalog';

export const DEFAULT_ANTIGRAVITY_WARMUP_PROMPT = 'hi';
export const ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN = 500;
/** 周限额是 7 天滚动窗：兜底巡检放宽至 6 小时（已知到期时刻时由 `nextWakeAt` 定点唤醒，杜绝每 5 分钟后台全槽 `/usage` 轮询风暴）。 */
export const ANTIGRAVITY_WARMUP_INTERVAL_MS = 6 * 3_600_000;
export const ANTIGRAVITY_WARMUP_CHANNELS: readonly AntigravityQuotaChannel[] = ANTIGRAVITY_QUOTA_CHANNELS;

const FULL_WEEKLY_FRACTION = 0.999;
const QUOTA_EXHAUSTED_EPSILON = 0.001;
const DORMANT_WARM_COOLDOWN_MS = 12 * 3_600_000;
const JUST_WARMED_GUARD_MS = 5 * 60_000;
const WEEKLY_CYCLE_MATCH_WINDOW_MS = 7 * 86_400_000 + 3_600_000;
const RESET_TIMESTAMP_JITTER_TOLERANCE_MS = 5 * 60_000;
const DORMANT_PLAN_STALE_MS = 24 * 3_600_000;
const STALE_QUOTA_MS = 6 * 3_600_000;

export const ANTIGRAVITY_WARMUP_DORMANT_COOLDOWN_MS = DORMANT_WARM_COOLDOWN_MS;
export const ANTIGRAVITY_WARMUP_DORMANT_PLAN_STALE_MS = DORMANT_PLAN_STALE_MS;
export const ANTIGRAVITY_WARMUP_STALE_QUOTA_MS = STALE_QUOTA_MS;
export const ANTIGRAVITY_WARMUP_STAGGER_MIN_MS = 30 * 60_000;
export const ANTIGRAVITY_WARMUP_STAGGER_MAX_MS = 3 * 3_600_000;
export const ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MIN_MS = 20 * 60_000;
export const ANTIGRAVITY_WARMUP_CROSS_SLOT_GAP_MAX_MS = 40 * 60_000;
export const ANTIGRAVITY_WARMUP_STARTUP_DELAY_MIN_MS = 2 * 60_000;
export const ANTIGRAVITY_WARMUP_STARTUP_DELAY_MAX_MS = 8 * 60_000;

export interface AntigravityWarmupChannelConfig {
  enabled: boolean;
  modelId?: string;
  effort?: string;
}

export type AntigravityWarmupChannelsConfig = Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelConfig>>;

export interface AntigravityWarmupSettings {
  enabled: boolean;
  slots: AntigravityAccountSlotId[];
  prompt: string;
  channels: AntigravityWarmupChannelsConfig;
}

export interface AntigravityWarmupChannelPatch {
  enabled?: boolean;
  modelId?: string | null;
  effort?: string | null;
}

export interface AntigravityWarmupSettingsPatch {
  enabled?: boolean;
  slots?: AntigravityAccountSlotId[];
  prompt?: string | null;
  channels?: Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelPatch>>;
}

export type AntigravityWarmupChannelOutcome =
  | 'ok'
  | 'skipped-tier'
  | 'skipped-cooldown'
  | 'skipped-no-model'
  | 'error';

export interface AntigravityWarmupChannelResult {
  channel: AntigravityQuotaChannel;
  outcome: AntigravityWarmupChannelOutcome;
  modelId?: string;
  effort?: string;
  weeklyResetsAt?: number;
  at: number;
  error?: string;
}

export interface AntigravityWarmupAccountStatus {
  slot: AntigravityAccountSlotId;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  running?: boolean;
  results?: Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelResult>>;
}

export interface AntigravityWarmupStatus {
  running: boolean;
  activeSlots: AntigravityAccountSlotId[];
  lastRunAt?: number;
  nextCheckAt?: number;
  accounts: AntigravityWarmupAccountStatus[];
}

export interface AntigravityWarmupChannelLedger {
  lastWarmedAt?: number;
  lastWarmedResetsAt?: number;
  lastObservedResetsAt?: number;
  lastObservedRemaining?: number;
  plannedResetAt?: number;
  plannedWakeAt?: number;
  lastResult?: AntigravityWarmupChannelResult;
}

export function antigravityWarmupChannelLabel(channel: AntigravityQuotaChannel): string {
  switch (channel) {
    case 'thirdParty':
      return 'Claude / GPT';
    case 'gemini':
      return 'Gemini';
  }
}

/** 预热账号区展示的分级桶标签（Claude / GPT · Gemini）。 */
export function antigravityWarmupAccountTierLabels(
  account: Pick<AntigravityAccountView, 'quota'> | undefined,
): string[] | undefined {
  const available = antigravityAccountAvailableChannels(account);
  if (!available) return undefined;
  return [...available].map((ch) => antigravityWarmupChannelLabel(ch));
}

export function defaultAntigravityWarmupSettings(): AntigravityWarmupSettings {
  return {
    enabled: false,
    slots: [1],
    prompt: DEFAULT_ANTIGRAVITY_WARMUP_PROMPT,
    channels: {
      thirdParty: { enabled: true },
      gemini: { enabled: true },
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeSlots(raw: unknown, fallback: readonly AntigravityAccountSlotId[]): AntigravityAccountSlotId[] {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set<AntigravityAccountSlotId>();
  for (const item of raw) {
    if (isAntigravityAccountSlot(item)) seen.add(item);
  }
  return [...seen].sort((a, b) => a - b);
}

export function isWarmupModelCompatibleWithChannel(modelId: string, channel: AntigravityQuotaChannel): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const inferred = antigravityChannelForModel(trimmed);
  return inferred === 'unknown' || inferred === channel;
}

function sanitizeModelForChannel(rawModelId: unknown, channel: AntigravityQuotaChannel): string | undefined {
  if (typeof rawModelId !== 'string') return undefined;
  const trimmed = rawModelId.trim().slice(0, 200);
  if (!trimmed || !isWarmupModelCompatibleWithChannel(trimmed, channel)) return undefined;
  return trimmed;
}

function sanitizeChannelConfig(
  channel: AntigravityQuotaChannel,
  raw: unknown,
  fallback: AntigravityWarmupChannelConfig = { enabled: true },
): AntigravityWarmupChannelConfig {
  if (!isRecord(raw)) return { ...fallback };
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled;
  const modelId = sanitizeModelForChannel(raw.modelId, channel);
  const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim().slice(0, 100) : undefined;
  return {
    enabled,
    ...(modelId ? { modelId } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function sanitizeAntigravityWarmup(raw: unknown): AntigravityWarmupSettings {
  const defaults = defaultAntigravityWarmupSettings();
  if (!isRecord(raw)) return defaults;
  const promptRaw = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN) : undefined;
  const rawChannels = isRecord(raw.channels) ? raw.channels : {};
  const channels: AntigravityWarmupChannelsConfig = {};
  for (const channel of ANTIGRAVITY_QUOTA_CHANNELS) {
    channels[channel] = sanitizeChannelConfig(channel, rawChannels[channel], defaults.channels[channel]);
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    slots: sanitizeSlots(raw.slots, defaults.slots),
    prompt: promptRaw !== undefined ? promptRaw : defaults.prompt,
    channels,
  };
}

export function mergeAntigravityWarmupPatch(
  current: AntigravityWarmupSettings | undefined,
  patch: unknown,
): AntigravityWarmupSettings {
  const base = sanitizeAntigravityWarmup(current);
  if (!isRecord(patch)) return base;
  const nextChannels: AntigravityWarmupChannelsConfig = { ...base.channels };
  if (isRecord(patch.channels)) {
    for (const channel of ANTIGRAVITY_QUOTA_CHANNELS) {
      const chPatch = patch.channels[channel];
      if (!isRecord(chPatch)) continue;
      const prev = nextChannels[channel] ?? { enabled: true };
      const merged: AntigravityWarmupChannelConfig = {
        enabled: typeof chPatch.enabled === 'boolean' ? chPatch.enabled : prev.enabled,
        ...(prev.modelId ? { modelId: prev.modelId } : {}),
        ...(prev.effort ? { effort: prev.effort } : {}),
      };
      if (chPatch.modelId !== undefined) {
        if (chPatch.modelId === null || (typeof chPatch.modelId === 'string' && chPatch.modelId.trim() === '')) {
          delete merged.modelId;
        } else if (typeof chPatch.modelId === 'string') {
          const cleanModel = sanitizeModelForChannel(chPatch.modelId, channel);
          if (cleanModel) merged.modelId = cleanModel;
        }
      }
      if (chPatch.effort !== undefined) {
        if (chPatch.effort === null || (typeof chPatch.effort === 'string' && chPatch.effort.trim() === '')) {
          delete merged.effort;
        } else if (typeof chPatch.effort === 'string') {
          merged.effort = chPatch.effort.trim().slice(0, 100);
        }
      }
      nextChannels[channel] = merged;
    }
  }
  let prompt = base.prompt;
  if (patch.prompt !== undefined) {
    if (patch.prompt === null) prompt = DEFAULT_ANTIGRAVITY_WARMUP_PROMPT;
    else if (typeof patch.prompt === 'string') prompt = patch.prompt.trim().slice(0, ANTIGRAVITY_WARMUP_PROMPT_MAX_LEN);
  }
  return {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled,
    slots: patch.slots !== undefined ? sanitizeSlots(patch.slots, base.slots) : base.slots,
    prompt,
    channels: nextChannels,
  };
}

export function effectiveWarmupPrompt(settings: Pick<AntigravityWarmupSettings, 'prompt'> | undefined): string {
  const trimmed = settings?.prompt?.trim();
  return trimmed ? trimmed : DEFAULT_ANTIGRAVITY_WARMUP_PROMPT;
}

export function antigravityModelsForChannel(
  models: readonly AntigravityCatalogModelView[],
  channel: AntigravityQuotaChannel,
): AntigravityCatalogModelView[] {
  return models.filter((model) => antigravityChannelForModel(model.slug) === channel);
}

export function antigravityWarmupModelOptions(
  models: readonly AntigravityCatalogModelView[],
  channel: AntigravityQuotaChannel,
): ModelOption[] {
  return antigravityModelsForChannel(models, channel).map((model) => ({
    value: model.slug,
    label: model.displayName ?? model.slug,
  }));
}

export function resolveWarmupChannelSelection(
  cfg: AntigravityWarmupChannelConfig | undefined,
  models: readonly AntigravityCatalogModelView[],
  channel: AntigravityQuotaChannel,
  hiddenSlugs?: readonly string[],
): { modelId: string; effort?: string; efforts: string[]; explicitModel: boolean } | undefined {
  const available = antigravityModelsForChannel(models, channel);
  const availableSlugs = available.map((model) => model.slug);
  const configured = cfg?.modelId?.trim();
  const canonical = configured ? antigravityCanonicalModelId(configured, availableSlugs) : '';
  const hidden = new Set((hiddenSlugs ?? []).map((id) => antigravityCanonicalModelId(id, availableSlugs)));
  const channelModels = hiddenSlugs
    ? available.filter((model) => model.slug === canonical || !hidden.has(model.slug))
    : available;
  if (configured && antigravityChannelForModel(configured) === channel) {
    const entry = channelModels.find((model) => model.slug === canonical || model.slug === configured);
    const efforts = entry ? [...entry.efforts] : [];
    const configuredEffort = cfg?.effort?.trim();
    const effort = entry
      ? (configuredEffort && efforts.includes(configuredEffort) ? configuredEffort : entry.defaultEffort)
      : configuredEffort;
    return { modelId: entry?.slug ?? canonical, effort, efforts, explicitModel: true };
  }
  const first = channelModels[0];
  if (!first) return undefined;
  const configuredEffort = cfg?.effort?.trim();
  const effort = configuredEffort && first.efforts.includes(configuredEffort) ? configuredEffort : first.defaultEffort;
  return { modelId: first.slug, effort, efforts: [...first.efforts], explicitModel: false };
}

export interface WarmupChannelUiState {
  resolved: ReturnType<typeof resolveWarmupChannelSelection>;
  /** 当前账号可见桶内排第一的模型 ID（空串 = 该桶无可见模型）。 */
  defaultModelId: string;
  /** 解析出的模型是否命中当前账号目录（区分能力已知 vs 缺席/旧自定义模型）。 */
  modelKnownInCatalog: boolean;
  /** 解析模型在目录中的默认思考档位（无声明 = undefined）。 */
  modelDefaultEffort?: string;
  /** 思考档位候选：目录已知时严格取目录 efforts，绝不混入不支持的陈旧 cfg.effort。 */
  effortChoices: string[];
  /** 与运行时一致的有效思考档位（无可靠默认/未设时为 ''）。 */
  effectiveEffort: string;
}

/**
 * 双端 Warmup 通道选择器 UI 状态单一真源：
 * - 展示值与 `resolveWarmupChannelSelection` 严格一致（绝不把不支持的陈旧 effort 当成有效值）；
 * - 暴露 `defaultModelId` / `modelDefaultEffort` 供「选回默认即归空串 `''`」归一化。
 */
export function resolveWarmupChannelUiState(
  cfg: AntigravityWarmupChannelConfig | undefined,
  models: readonly AntigravityCatalogModelView[],
  channel: AntigravityQuotaChannel,
  hiddenSlugs?: readonly string[],
): WarmupChannelUiState {
  const available = antigravityModelsForChannel(models, channel);
  const availableSlugs = available.map((model) => model.slug);
  const hidden = new Set((hiddenSlugs ?? []).map((id) => antigravityCanonicalModelId(id, availableSlugs)));
  const defaultModelId = available.find((model) => !hidden.has(model.slug))?.slug ?? '';
  const resolved = resolveWarmupChannelSelection(cfg, models, channel, hiddenSlugs);
  const catalogEntry = resolved ? available.find((model) => model.slug === resolved.modelId) : undefined;
  const modelKnownInCatalog = Boolean(catalogEntry);
  const effortChoices = catalogEntry
    ? [...catalogEntry.efforts]
    : resolved?.effort
      ? [resolved.effort]
      : [];
  const effectiveEffort =
    resolved?.effort && (effortChoices.length === 0 || effortChoices.includes(resolved.effort))
      ? resolved.effort
      : '';
  return {
    resolved,
    defaultModelId,
    modelKnownInCatalog,
    ...(catalogEntry?.defaultEffort ? { modelDefaultEffort: catalogEntry.defaultEffort } : {}),
    effortChoices,
    effectiveEffort,
  };
}

/** 选回桶内默认首模型时归一为空串 `''`（自动随目录首模型更新）。 */
export function normalizeWarmupChannelModelId(modelId: string, defaultModelId: string): string {
  const clean = modelId.trim();
  if (!clean) return '';
  return defaultModelId && clean === defaultModelId ? '' : clean;
}

/** 选回当前模型默认思考档时归一为空串 `''`（自动随模型默认档位更新）。 */
export function normalizeWarmupChannelEffort(effort: string, modelDefaultEffort?: string): string {
  const clean = effort.trim();
  if (!clean) return '';
  return modelDefaultEffort && clean === modelDefaultEffort ? '' : clean;
}

export type ChannelWarmupEvaluation =
  | { action: 'warm'; nextWakeAt?: number }
  | { action: 'skip'; outcome: 'skipped-tier' | 'skipped-cooldown'; nextWakeAt?: number };

/**
 * 判断观测到的未来 `weekly.resetsAt` 是否归属于上次预热/真实对话已经开启的 7 天周期。
 * - 精准命中 `lastWarmedResetsAt`（含 ±5m 服务端动态计算抖动容差）时直接返回 true；
 * - 若预热或真实对话发生在尚未拿到新 `resetsAt` 的休眠/过期阶段，此后 7 天窗口内
 *   （允许 1h 容差）首次观测到的未来 `resetsAt` 也归属该次起表，免去立即强查 `/usage`。
 */
export function isWarmedInObservedCycle(
  ledger: AntigravityWarmupChannelLedger | undefined,
  weeklyResetsAt: number,
): boolean {
  if (!ledger) return false;
  if (
    ledger.lastWarmedResetsAt !== undefined &&
    Math.abs(ledger.lastWarmedResetsAt - weeklyResetsAt) <= RESET_TIMESTAMP_JITTER_TOLERANCE_MS
  ) {
    return true;
  }
  return (
    ledger.lastWarmedAt !== undefined &&
    (ledger.lastWarmedResetsAt === undefined || ledger.lastWarmedResetsAt <= ledger.lastWarmedAt) &&
    ledger.lastWarmedAt < weeklyResetsAt &&
    weeklyResetsAt - ledger.lastWarmedAt <= WEEKLY_CYCLE_MATCH_WINDOW_MS
  );
}

/**
 * 判断某账号的单个额度通道是否满足「周限额刷新后触发一次预热」条件。
 * - 先检查账号 `/usage` 是否实际拥有该通道（处理谷歌账号分级）；
 * - 若 5h/weekly 任一必需窗口耗尽且未到 reset，记 `skipped-cooldown`；
 * - 若周桶未满（< 99.9%），说明已在滚动消耗中，不重复预热，并预约 `resetsAt` 到期醒来；
 * - 若周桶已满（>= 99.9%）：
 *   - `resetsAt` 缺失或已过期（<= now）：周计时器尚未开始或旧周期刚过 → 触发一次预热
 *     （若缺 `resetsAt` 且无有效 `lastWarmedResetsAt` 且近期已预热，受 12h 冷却保护防死循环）；
 *   - `resetsAt > now`：仅当尚未为这个新 `resetsAt` 预热过、且不在刚预热保护窗内才触发。
 */
export function evaluateChannelWarmupNeed(
  channel: AntigravityQuotaChannel,
  quota: AntigravityAccountQuotaView,
  ledger: AntigravityWarmupChannelLedger | undefined,
  now: number,
): ChannelWarmupEvaluation {
  const channelWindows = quota.windows.filter((win) => win.channel === channel);
  if (channelWindows.length === 0) return { action: 'skip', outcome: 'skipped-tier' };
  const weekly = channelWindows.find((win) => win.window === 'weekly');
  if (!weekly) return { action: 'skip', outcome: 'skipped-tier' };

  const required = antigravityRequiredQuotaWindows(channel);
  const exhaustedWait: number[] = [];
  for (const winId of required) {
    const win = channelWindows.find((item) => item.window === winId);
    if (!win) return { action: 'skip', outcome: 'skipped-tier' };
    if (win.remainingFraction <= QUOTA_EXHAUSTED_EPSILON && (win.resetsAt === undefined || win.resetsAt > now)) {
      if (win.resetsAt !== undefined && win.resetsAt > now) exhaustedWait.push(win.resetsAt);
      else return { action: 'skip', outcome: 'skipped-cooldown' };
    }
  }
  if (exhaustedWait.length > 0) {
    return { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt: Math.min(...exhaustedWait) };
  }

  const futureWeeklyReset = weekly.resetsAt !== undefined && weekly.resetsAt > now ? weekly.resetsAt : undefined;
  if (weekly.remainingFraction < FULL_WEEKLY_FRACTION) {
    return { action: 'skip', outcome: 'skipped-cooldown', ...(futureWeeklyReset ? { nextWakeAt: futureWeeklyReset } : {}) };
  }

  if (futureWeeklyReset !== undefined && isWarmedInObservedCycle(ledger, futureWeeklyReset)) {
    return { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt: futureWeeklyReset };
  }

  if (futureWeeklyReset === undefined) {
    const dormantAlreadyWarmed =
      ledger?.lastWarmedAt !== undefined &&
      (ledger.lastWarmedResetsAt === undefined || ledger.lastWarmedResetsAt <= ledger.lastWarmedAt) &&
      (weekly.resetsAt === undefined || ledger.lastWarmedAt >= weekly.resetsAt);
    if (dormantAlreadyWarmed && now - ledger!.lastWarmedAt! < DORMANT_WARM_COOLDOWN_MS) {
      return { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt: ledger!.lastWarmedAt! + DORMANT_WARM_COOLDOWN_MS };
    }
  }

  if (ledger?.lastWarmedAt !== undefined && now - ledger.lastWarmedAt < JUST_WARMED_GUARD_MS) {
    const guardWakeAt = ledger.lastWarmedAt + JUST_WARMED_GUARD_MS;
    const nextWakeAt = futureWeeklyReset !== undefined ? Math.min(futureWeeklyReset, guardWakeAt) : guardWakeAt;
    return { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt };
  }

  if (futureWeeklyReset === undefined) {
    return { action: 'warm' };
  }

  return { action: 'warm', nextWakeAt: futureWeeklyReset };
}

/** 为单个额度通道写入或维持错峰唤醒计划，返回台账是否发生变更。 */
export function planAntigravityChannelWake(
  chLedger: AntigravityWarmupChannelLedger,
  evalResult: ChannelWarmupEvaluation,
  weeklyResetsAt: number | undefined,
  now: number,
  rollStaggerMs: () => number,
): boolean {
  const effectiveWeeklyReset = weeklyResetsAt !== undefined && weeklyResetsAt > now ? weeklyResetsAt : undefined;
  if (evalResult.action === 'skip') {
    if (evalResult.outcome === 'skipped-tier') {
      if (chLedger.plannedResetAt === undefined && chLedger.plannedWakeAt === undefined) return false;
      delete chLedger.plannedResetAt;
      delete chLedger.plannedWakeAt;
      return true;
    }
    if (evalResult.nextWakeAt !== undefined) {
      const matchesExplicitReset =
        chLedger.plannedResetAt === evalResult.nextWakeAt &&
        chLedger.plannedWakeAt !== undefined &&
        chLedger.plannedWakeAt >= evalResult.nextWakeAt;
      const matchesDormantCooldown =
        effectiveWeeklyReset === undefined &&
        chLedger.plannedResetAt === undefined &&
        chLedger.plannedWakeAt !== undefined &&
        chLedger.plannedWakeAt >= evalResult.nextWakeAt &&
        chLedger.lastWarmedAt !== undefined &&
        evalResult.nextWakeAt === chLedger.lastWarmedAt + DORMANT_WARM_COOLDOWN_MS;
      if (matchesExplicitReset || matchesDormantCooldown) return false;
      chLedger.plannedResetAt = evalResult.nextWakeAt;
      chLedger.plannedWakeAt = evalResult.nextWakeAt + rollStaggerMs();
      return true;
    }
    if (chLedger.plannedWakeAt !== undefined && chLedger.plannedWakeAt > now) return false;
    delete chLedger.plannedResetAt;
    chLedger.plannedWakeAt = now + rollStaggerMs();
    return true;
  }

  const matchingErrorCooldownPlan =
    chLedger.lastResult?.outcome === 'error' &&
    chLedger.plannedWakeAt !== undefined &&
    chLedger.plannedWakeAt > now - DORMANT_PLAN_STALE_MS &&
    chLedger.lastResult.at <= chLedger.plannedWakeAt;
  const matchingResetPlan =
    effectiveWeeklyReset !== undefined &&
    chLedger.plannedResetAt === effectiveWeeklyReset &&
    chLedger.plannedWakeAt !== undefined &&
    (chLedger.lastWarmedAt === undefined || chLedger.lastWarmedAt < effectiveWeeklyReset);
  const matchingDormantPlan =
    effectiveWeeklyReset === undefined &&
    chLedger.plannedResetAt === undefined &&
    chLedger.plannedWakeAt !== undefined &&
    chLedger.plannedWakeAt > now - DORMANT_PLAN_STALE_MS &&
    (chLedger.lastWarmedAt === undefined || chLedger.lastWarmedAt < chLedger.plannedWakeAt);
  if (matchingErrorCooldownPlan || matchingResetPlan || matchingDormantPlan) return false;

  // 若旧周期已到期（plannedResetAt <= now）且错峰唤醒时刻仍有效/刚到期，只清掉过期 reset 标记，不二次叠加 stagger。
  const matchingExpiredResetToDormant =
    effectiveWeeklyReset === undefined &&
    chLedger.plannedResetAt !== undefined &&
    chLedger.plannedResetAt <= now &&
    chLedger.plannedWakeAt !== undefined &&
    chLedger.plannedWakeAt > now - DORMANT_PLAN_STALE_MS &&
    (chLedger.lastWarmedAt === undefined || chLedger.lastWarmedAt < chLedger.plannedWakeAt);
  if (matchingExpiredResetToDormant) {
    delete chLedger.plannedResetAt;
    return true;
  }

  if (effectiveWeeklyReset !== undefined) chLedger.plannedResetAt = effectiveWeeklyReset;
  else delete chLedger.plannedResetAt;
  chLedger.plannedWakeAt = now + rollStaggerMs();
  return true;
}

/** 判断某槽位所有已启用通道是否已在未来 `resetsAt` 周期内滚动（无需周期拉 `/usage`）。 */
export function areAllEnabledWarmupChannelsRolling(
  channelsLedger: Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelLedger>> | undefined,
  quota: AntigravityAccountQuotaView | undefined,
  settings: AntigravityWarmupSettings,
  now: number,
): boolean {
  const enabledChannels = ANTIGRAVITY_WARMUP_CHANNELS.filter((ch) => settings.channels[ch]?.enabled !== false);
  if (enabledChannels.length === 0) return true;
  if (quota && quota.windows.length > 0) {
    for (const ch of enabledChannels) {
      const res = evaluateChannelWarmupNeed(ch, quota, channelsLedger?.[ch], now);
      if (res.action === 'warm') return false;
      if (res.outcome === 'skipped-tier') continue;
      const weekly = quota.windows.find((w) => w.channel === ch && w.window === 'weekly');
      if (!weekly?.resetsAt || weekly.resetsAt <= now) return false;
    }
    return true;
  }
  if (!channelsLedger) return false;
  for (const ch of enabledChannels) {
    const chLedger = channelsLedger[ch];
    if (!chLedger) return false;
    if (chLedger.lastResult?.outcome === 'skipped-tier') continue;
    const knownReset = chLedger.lastObservedResetsAt ?? chLedger.lastWarmedResetsAt;
    if (knownReset === undefined || knownReset <= now) return false;
    const rolling =
      isWarmedInObservedCycle(chLedger, knownReset) ||
      (chLedger.lastObservedResetsAt === knownReset &&
        chLedger.lastObservedRemaining !== undefined &&
        chLedger.lastObservedRemaining < FULL_WEEKLY_FRACTION);
    if (!rolling) return false;
  }
  return true;
}

/** 判断某槽位是否存在已到期的周重置（需强刷 `/usage`）。 */
export function hasDueWarmupChannelReset(
  channelsLedger: Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelLedger>> | undefined,
  quota: AntigravityAccountQuotaView | undefined,
  settings: AntigravityWarmupSettings,
  now: number,
): boolean {
  for (const ch of ANTIGRAVITY_WARMUP_CHANNELS) {
    if (settings.channels[ch]?.enabled === false) continue;
    const chLedger = channelsLedger?.[ch];
    const weekly = quota?.windows.find((w) => w.channel === ch && w.window === 'weekly');
    const resetAt = weekly?.resetsAt ?? chLedger?.lastObservedResetsAt;
    if (resetAt !== undefined && resetAt <= now) {
      if (chLedger?.lastWarmedAt !== undefined && chLedger.lastWarmedAt >= resetAt) continue;
      if (
        quota &&
        quota.queriedAt >= resetAt &&
        (weekly === undefined || weekly.remainingFraction >= FULL_WEEKLY_FRACTION) &&
        now - quota.queriedAt < STALE_QUOTA_MS
      ) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/** 计算单个账号槽位的最早自动唤醒时间点。 */
export function computeWarmupSlotAutoWakeAt(
  channelsLedger: Partial<Record<AntigravityQuotaChannel, AntigravityWarmupChannelLedger>> | undefined,
  nextAutoAt: number | undefined,
  view: AntigravityAccountView | undefined,
  settings: AntigravityWarmupSettings,
  now: number,
  authRecheckAt: number | undefined,
  intervalMs: number,
): number | undefined {
  const enabledChannels = ANTIGRAVITY_WARMUP_CHANNELS.filter((ch) => settings.channels[ch]?.enabled !== false);
  if (enabledChannels.length === 0) return undefined;
  if (view?.status === 'auth-required') {
    return authRecheckAt ?? now + intervalMs;
  }
  if (view?.status === 'ready' && view.quota) {
    const wakes: number[] = [];
    for (const ch of enabledChannels) {
      const evalRes = evaluateChannelWarmupNeed(ch, view.quota, channelsLedger?.[ch], now);
      if (evalRes.action === 'skip' && evalRes.outcome === 'skipped-tier') continue;
      const wake = channelsLedger?.[ch]?.plannedWakeAt;
      if (wake !== undefined) wakes.push(wake);
    }
    return wakes.length > 0 ? Math.min(...wakes) : undefined;
  }
  const wakes: number[] = [];
  let anyUnplanned = false;
  for (const ch of enabledChannels) {
    const chLedger = channelsLedger?.[ch];
    if (chLedger?.lastResult?.outcome === 'skipped-tier') continue;
    const resetAt = chLedger?.lastObservedResetsAt ?? chLedger?.lastWarmedResetsAt;
    const validFutureResetPlan =
      resetAt !== undefined && resetAt > now && chLedger?.plannedResetAt === resetAt && chLedger?.plannedWakeAt !== undefined;
    const validDormantPlan =
      chLedger?.plannedWakeAt !== undefined && chLedger.plannedWakeAt > now - DORMANT_PLAN_STALE_MS;
    if ((validFutureResetPlan || validDormantPlan) && chLedger?.plannedWakeAt !== undefined) {
      wakes.push(chLedger.plannedWakeAt);
    } else {
      anyUnplanned = true;
    }
  }
  if (anyUnplanned && nextAutoAt !== undefined) wakes.push(nextAutoAt);
  if (wakes.length > 0) return Math.min(...wakes);
  return nextAutoAt;
}

/** 将远端 wire 模型条目转为共享 Antigravity 目录视图，供移动端直接复用分桶与默认档位解析。 */
export function antigravityWarmupCatalogFromWire(
  models: ReadonlyArray<{ value: string; label: string; efforts?: readonly string[]; defaultEffort?: string }>,
): AntigravityCatalogModelView[] {
  return models.map((model) => ({
    slug: model.value,
    displayName: model.label,
    efforts: model.efforts ? [...model.efforts] : [],
    ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
  }));
}

/** 过滤出适合在预热账号区展示、可参与预热配置的账号槽位（双端 UI 共用）。 */
export function antigravityWarmupConfiguredAccounts(
  pool: AntigravityAccountPoolSnapshot | undefined,
): AntigravityAccountView[] {
  return (pool?.accounts ?? []).filter((acc) => acc.configured !== false && acc.status !== 'unverified');
}

/** 根据平台多账号能力与用户勾选，计算实际可立即执行预热的就绪账号槽位。 */
export function antigravityWarmupTargetSlots(
  pool: AntigravityAccountPoolSnapshot | undefined,
  selectedSlots: readonly AntigravityAccountSlotId[],
): AntigravityAccountSlotId[] {
  const configured = antigravityWarmupConfiguredAccounts(pool);
  return antigravityMultiAccountSupported(pool)
    ? configured.filter((acc) => acc.status === 'ready' && selectedSlots.includes(acc.slot)).map((acc) => acc.slot)
    : configured.filter((acc) => acc.slot === 1 && acc.status === 'ready').map((acc) => acc.slot);
}

export type AntigravityWarmupOutcomeKey =
  | 'antigravityWarmupOutcomeOk'
  | 'antigravityWarmupOutcomeSkippedTier'
  | 'antigravityWarmupOutcomeSkippedCooldown'
  | 'antigravityWarmupOutcomeSkippedNoModel'
  | 'antigravityWarmupOutcomeError';

export function antigravityWarmupOutcomeMeta(result: AntigravityWarmupChannelResult): {
  key: AntigravityWarmupOutcomeKey;
  className: string;
  suffix?: string;
  rawError?: string;
} {
  switch (result.outcome) {
    case 'ok':
      return {
        key: 'antigravityWarmupOutcomeOk',
        className: 'text-ok',
        ...(result.modelId ? { suffix: result.modelId } : {}),
      };
    case 'skipped-tier':
      return { key: 'antigravityWarmupOutcomeSkippedTier', className: 'text-ink-faint' };
    case 'skipped-cooldown':
      return { key: 'antigravityWarmupOutcomeSkippedCooldown', className: 'text-ink-faint' };
    case 'skipped-no-model':
      return { key: 'antigravityWarmupOutcomeSkippedNoModel', className: 'text-warn' };
    case 'error':
      return {
        key: 'antigravityWarmupOutcomeError',
        className: 'text-err',
        ...(result.error ? { rawError: result.error } : {}),
      };
  }
}
