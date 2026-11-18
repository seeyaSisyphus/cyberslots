/**
 * Antigravity (agy) 周限额预热配置、分桶模型过滤与周刷新判定逻辑（双端与主进程共用 SSOT）。
 *
 * 设计要点：
 * - 按额度通道（thirdParty / gemini / argon）配置模型与思考深度；
 * - Google 账号分级（有的账号无 Claude/Argon 桶）：执行时与账号实际拥有的通道求交集，
 *   不支持的通道自动记为 `skipped-tier`，不报错、不阻塞支持的通道；
 * - 配置补丁采用字段级合并，`modelId` / `effort` 传 `null` 或空串时显式清除。
 */

import {
  ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL,
  ANTIGRAVITY_QUOTA_CHANNELS,
  antigravityAccountAvailableChannels,
  antigravityCanonicalModelId,
  antigravityChannelForModel,
  antigravityMultiAccountSupported,
  antigravityQuotaMergesArgonIntoGemini,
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
const DORMANT_WARM_COOLDOWN_MS = 12 * 3_600_000;
const JUST_WARMED_GUARD_MS = 5 * 60_000;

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
  lastResult?: AntigravityWarmupChannelResult;
}

export function antigravityWarmupChannelLabel(channel: AntigravityQuotaChannel): string {
  switch (channel) {
    case 'thirdParty':
      return 'Claude / GPT';
    case 'gemini':
      return 'Gemini';
    case 'argon':
      return 'Gemini Argon';
  }
}

/** 预热账号区展示的分级桶标签（若 Argon 已并入 Gemini 主池，输出 `'Gemini + Argon'`）。 */
export function antigravityWarmupAccountTierLabels(
  account: Pick<AntigravityAccountView, 'quota'> | undefined,
): string[] | undefined {
  const available = antigravityAccountAvailableChannels(account);
  if (!available) return undefined;
  const mergedArgon = antigravityQuotaMergesArgonIntoGemini(account?.quota);
  return [...available].map((ch) =>
    ch === 'gemini' && mergedArgon ? ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL : antigravityWarmupChannelLabel(ch),
  );
}

export function defaultAntigravityWarmupSettings(): AntigravityWarmupSettings {
  return {
    enabled: false,
    slots: [1],
    prompt: DEFAULT_ANTIGRAVITY_WARMUP_PROMPT,
    channels: {
      thirdParty: { enabled: true },
      gemini: { enabled: true },
      argon: { enabled: true },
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
): { modelId: string; effort?: string; efforts: string[]; explicitModel: boolean } | undefined {
  const channelModels = antigravityModelsForChannel(models, channel);
  const channelSlugs = channelModels.map((model) => model.slug);
  const configured = cfg?.modelId?.trim();
  if (configured && antigravityChannelForModel(configured) === channel) {
    const canonical = antigravityCanonicalModelId(configured, channelSlugs);
    const entry = channelModels.find((model) => model.slug === canonical || model.slug === configured);
    const efforts = entry ? [...entry.efforts] : [];
    const configuredEffort = cfg?.effort?.trim();
    const effort = entry
      ? (configuredEffort && efforts.includes(configuredEffort) ? configuredEffort : entry.defaultEffort)
      : configuredEffort;
    return { modelId: entry?.slug ?? configured, effort, efforts, explicitModel: true };
  }
  const first = channelModels[0];
  if (!first) return undefined;
  const configuredEffort = cfg?.effort?.trim();
  const effort = configuredEffort && first.efforts.includes(configuredEffort) ? configuredEffort : first.defaultEffort;
  return { modelId: first.slug, effort, efforts: [...first.efforts], explicitModel: false };
}

export type ChannelWarmupEvaluation =
  | { action: 'warm'; nextWakeAt?: number }
  | { action: 'skip'; outcome: 'skipped-tier' | 'skipped-cooldown'; nextWakeAt?: number };

/**
 * 判断某账号的单个额度通道是否满足「周限额刷新后触发一次预热」条件。
 * - 先检查账号 `/usage` 是否实际拥有该通道（处理谷歌账号分级）；
 * - 若 5h/weekly 任一必需窗口耗尽且未到 reset，记 `skipped-cooldown`；
 * - 若周桶未满（< 99.9%），说明已在滚动消耗中，不重复预热，并预约 `resetsAt` 到期醒来；
 * - 若周桶已满（>= 99.9%）：
 *   - `resetsAt` 缺失或已过期（<= now）：周计时器尚未开始或旧周期刚过 → 触发一次预热
 *     （若缺 `resetsAt` 且无 `lastWarmedResetsAt` 且近期已预热，受 12h 冷却保护防死循环）；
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
    if (win.remainingFraction <= 0 && (win.resetsAt === undefined || win.resetsAt > now)) {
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

  if (ledger?.lastWarmedAt !== undefined && now - ledger.lastWarmedAt < JUST_WARMED_GUARD_MS) {
    return { action: 'skip', outcome: 'skipped-cooldown', ...(futureWeeklyReset ? { nextWakeAt: futureWeeklyReset } : {}) };
  }

  if (weekly.resetsAt === undefined || weekly.resetsAt <= now) {
    const dormantAlreadyWarmed =
      ledger?.lastWarmedAt !== undefined &&
      ledger.lastWarmedResetsAt === undefined &&
      (weekly.resetsAt === undefined || ledger.lastWarmedAt >= weekly.resetsAt);
    if (dormantAlreadyWarmed && now - ledger!.lastWarmedAt! < DORMANT_WARM_COOLDOWN_MS) {
      return { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt: ledger!.lastWarmedAt! + DORMANT_WARM_COOLDOWN_MS };
    }
    return { action: 'warm' };
  }

  if (ledger?.lastWarmedResetsAt === weekly.resetsAt) {
    return { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt: weekly.resetsAt };
  }

  return { action: 'warm', nextWakeAt: weekly.resetsAt };
}

/** 将远端 wire 模型条目转为共享 Antigravity 目录视图，供移动端直接复用分桶与默认档位解析。 */
export function antigravityWarmupCatalogFromWire(
  models: ReadonlyArray<{ value: string; label: string; efforts?: readonly string[] }>,
): AntigravityCatalogModelView[] {
  return models.map((model) => ({
    slug: model.value,
    displayName: model.label,
    efforts: model.efforts ? [...model.efforts] : [],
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
