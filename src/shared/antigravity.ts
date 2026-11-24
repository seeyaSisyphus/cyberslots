import { engineManifest } from './engines';
import {
  filterKnownEngineIds,
  type OmpAccountQuota,
  type OmpQuota,
  type OmpQuotaChannel,
  type OmpQuotaWindow,
} from './types';

export function antigravityAccountPoolSupported(engine: string | undefined): boolean {
  return engine !== undefined && filterKnownEngineIds([engine]).some((id) => engineManifest(id)?.antigravityAccountPool === true);
}

export const ANTIGRAVITY_DEFAULT_SLOTS = [1, 2, 3, 4] as const;
export const ANTIGRAVITY_ACCOUNT_SLOTS = ANTIGRAVITY_DEFAULT_SLOTS;
export const ANTIGRAVITY_MAX_SLOT_ID = 9999;
export type AntigravityAccountSlotId = number;
export type AntigravityQuotaChannel = 'argon' | 'gemini' | 'thirdParty';
export type AntigravityQuotaModelChannel = AntigravityQuotaChannel | 'unknown';
export type AntigravityQuotaWindowId = '5h' | 'weekly';

export const ANTIGRAVITY_QUOTA_CHANNELS: readonly AntigravityQuotaChannel[] = ['thirdParty', 'gemini', 'argon'] as const;
export const ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL = 'Gemini + Argon';
/** 额度读数作为「当前权威值」的实时新鲜窗口（30 分钟）；超时后降级为仅作展示参考的历史读数。 */
export const ANTIGRAVITY_QUOTA_TTL_MS = 30 * 60_000;
/** 超过 24 小时的陈旧读数不再展示（防止未装 CLI 或多日离线机器投影过期数据）。 */
export const ANTIGRAVITY_QUOTA_DISPLAY_MAX_MS = 24 * 3_600_000;
/** `queriedAt` 允许领先本机时钟的容差（5 分钟）；超过即视为不可信读数。 */
export const ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS = 5 * 60_000;

export function antigravityChannelForModel(modelId: string): AntigravityQuotaModelChannel {
  const id = modelId.trim().toLowerCase().split('/').at(-1) ?? '';
  if (!id) return 'unknown';
  if (id.includes('argon') || id.includes('orchestrator-g1-pro')) return 'argon';
  if (
    id.includes('claude') ||
    id.includes('sonnet') ||
    id.includes('opus') ||
    id.includes('haiku') ||
    id.includes('gpt-oss') ||
    /^gpt(?:-|$)/.test(id)
  ) {
    return 'thirdParty';
  }
  if (
    id.startsWith('gemini-') ||
    id.startsWith('gemini ') ||
    id.startsWith('gemma-') ||
    id.startsWith('gemma ') ||
    id === 'flash' ||
    id === 'flash_lite' ||
    id === 'flash-lite' ||
    id.includes('hydrogen') ||
    id.includes('neon') ||
    id.includes('orchestrator')
  ) {
    return 'gemini';
  }
  return 'unknown';
}

export function antigravityRequiredQuotaWindows(channel: AntigravityQuotaChannel): readonly AntigravityQuotaWindowId[] {
  return channel === 'argon' ? ['weekly'] : ['5h', 'weekly'];
}

export function isAntigravityAccountSlot(value: unknown): value is AntigravityAccountSlotId {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= ANTIGRAVITY_MAX_SLOT_ID;
}

/** 模型是否仅 Pro / 高阶订阅账号可用（`argon`、`thirdParty` 或 `hydrogen` / `orchestrator` 系列）。 */
export function antigravityModelRequiresPro(modelId: string): boolean {
  const channel = antigravityChannelForModel(modelId);
  if (channel === 'argon' || channel === 'thirdParty') return true;
  const id = modelId.trim().toLowerCase().split('/').at(-1) ?? '';
  return id.includes('hydrogen') || id.includes('orchestrator');
}

const ANTIGRAVITY_EFFORT_SUFFIX = /^(.*)-(low|medium|high|xhigh)$/i;
const ANTIGRAVITY_CANONICAL_SUFFIX_MODELS = /^gpt-oss-\d+[a-z]*-(low|medium|high|xhigh)$/i;
const ANTIGRAVITY_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const;

/** 归一化模型 key（忽略大小写与 vendor 前缀），用于跨处可用性登记与匹配；保留基名自带后缀的型号（如 `gpt-oss-120b-medium`）。 */
export function antigravityModelKey(modelId: string): string {
  const base = modelId.trim().toLowerCase().split('/').at(-1) ?? '';
  if (ANTIGRAVITY_CANONICAL_SUFFIX_MODELS.test(base)) return base;
  const match = ANTIGRAVITY_EFFORT_SUFFIX.exec(base);
  return match?.[1] ?? base;
}

/** 账号是否把 Argon 并入 Gemini 主池计费（无独立 `argon` 桶，但 `Gemini Models` 的 description 包含 Argon）。 */
export function antigravityQuotaMergesArgonIntoGemini(
  quota: AntigravityAccountQuotaView | undefined,
): boolean {
  if (!quota || quota.argonInGemini !== true) return false;
  return (
    !quota.windows.some((item) => item.channel === 'argon') &&
    quota.windows.some((item) => item.channel === 'gemini')
  );
}

/** 将逻辑模型通道映射为该账号实际承接计费的通道（合并池下 `'argon'` 映射至 `'gemini'`）。 */
export function antigravityEffectiveQuotaChannel(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaChannel,
): AntigravityQuotaChannel;
export function antigravityEffectiveQuotaChannel(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaModelChannel,
): AntigravityQuotaModelChannel;
export function antigravityEffectiveQuotaChannel(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaModelChannel,
): AntigravityQuotaModelChannel {
  return channel === 'argon' && antigravityQuotaMergesArgonIntoGemini(quota) ? 'gemini' : channel;
}

/** 账号已有 `/usage` 额度桶但完全不含目标模型通道（如纯 Gemini 免费号没有 `thirdParty` / `argon` 桶）。 */
export function antigravityQuotaLacksChannel(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaModelChannel,
): boolean {
  if (!quota || quota.windows.length === 0 || channel === 'unknown') return false;
  const effective = antigravityEffectiveQuotaChannel(quota, channel);
  return !quota.windows.some((item) => item.channel === effective);
}

/** 账号 `/usage` 额度桶是否包含 Pro 专属通道（`thirdParty` / `argon` / 已并入 Argon 的 `gemini`）。 */
export function antigravityQuotaHasProChannels(
  quota: AntigravityAccountQuotaView | undefined,
): boolean {
  if (!quota || quota.windows.length === 0) return false;
  return (
    antigravityQuotaMergesArgonIntoGemini(quota) ||
    quota.windows.some((item) => item.channel === 'thirdParty' || item.channel === 'argon')
  );
}

/** 账号已有 `/usage` 额度桶但完全不含任何 Pro 专属通道（即已坐实降级为免费 Gemini 账号）。 */
export function antigravityQuotaLacksProChannels(
  quota: AntigravityAccountQuotaView | undefined,
): boolean {
  if (!quota || quota.windows.length === 0) return false;
  return !antigravityQuotaHasProChannels(quota);
}

/** 校验账号已拉取的 `/usage` 是否明确不支持目标模型（缺模型所属具体通道或缺少 Pro 通道）。 */
export function antigravityQuotaLacksModelAccess(
  quota: AntigravityAccountQuotaView | undefined,
  modelId: string | undefined,
): boolean {
  if (!modelId || !quota || quota.windows.length === 0) return false;
  const channel = antigravityChannelForModel(modelId);
  if (antigravityQuotaLacksChannel(quota, channel)) return true;
  return antigravityModelRequiresPro(modelId) && antigravityQuotaLacksProChannels(quota);
}

/** 计算账号在目标通道之外额外拥有多少高阶稀缺通道（`gemini` 时优先消耗纯 Gemini 号、保留 Claude/Argon 号；`argon` 时优先独立周桶）。 */
export function antigravityQuotaExtraHigherChannels(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaModelChannel,
): number {
  if (!quota || quota.windows.length === 0) return 0;
  const hasStandaloneArgon = quota.windows.some((item) => item.channel === 'argon');
  const hasMergedArgon = antigravityQuotaMergesArgonIntoGemini(quota);
  const hasArgon = hasStandaloneArgon || hasMergedArgon;
  let extra = 0;
  if (channel === 'gemini') {
    if (quota.windows.some((item) => item.channel === 'thirdParty')) extra += 1;
    if (hasArgon) extra += 1;
  } else if (channel === 'thirdParty') {
    if (hasArgon) extra += 1;
  } else if (channel === 'argon' && !hasStandaloneArgon && hasMergedArgon) {
    extra += 1;
  }
  return extra;
}

/** 计算候选账号针对指定模型的层级排序代价：Pro 模型优先 Pro 号，普通模型优先消耗纯 Gemini 号。 */
export function antigravityQuotaCandidatePenalty(
  quota: AntigravityAccountQuotaView | undefined,
  modelId: string,
): number {
  const channel = antigravityChannelForModel(modelId);
  if (antigravityModelRequiresPro(modelId)) {
    if (!quota || quota.windows.length === 0) return 5;
    const base = antigravityQuotaHasProChannels(quota) ? 0 : 10;
    return base + antigravityQuotaExtraHigherChannels(quota, channel);
  }
  return antigravityQuotaExtraHigherChannels(quota, channel);
}

/** 同基名的**另一个**思考档是否在场（`gemini-4-argon-low` 的兄弟是
 *  `gemini-4-argon-medium/high/xhigh`）。这是「后缀是档位」与「后缀是模型名的一部分」
 *  的唯一可靠区分：`gpt-oss-120b-medium` 没有 `gpt-oss-120b-low/high` 兄弟，
 *  剥后缀会得到一个不存在的模型。 */
function hasEffortSibling(modelId: string, base: string, available: readonly string[]): boolean {
  return ANTIGRAVITY_EFFORT_LEVELS.some((level) => {
    const sibling = `${base}-${level}`;
    return sibling !== modelId && available.includes(sibling);
  });
}

/** 旧目录把「模型 × 思考深度」暴露成独立 modelId（`gemini-4-argon-high`）。
 *  新目录只保留 canonical 基名；这里把旧 id 归一。**基名缺席但同族档位在场**
 *  时同样折叠（新 agy 的 `availableModels` 就是「只有 variant 矩阵、没有基名」
 *  的形态）；没有任何同族档位的 `gpt-oss-120b-medium` 这类基名自带 medium 的
 *  模型不会被误剥。 */
export function antigravityCanonicalModelId(modelId: string, available: readonly string[]): string {
  if (!modelId) return modelId;
  const match = ANTIGRAVITY_EFFORT_SUFFIX.exec(modelId);
  if (!match) return modelId;
  const base = match[1]!;
  if (available.includes(base)) return base;
  return hasEffortSibling(modelId, base, available) ? base : modelId;
}

/** 旧 modelId 里编码的思考深度（基名存在或同族档位在场时返回）。 */
export function antigravityEffortFromModelId(modelId: string, available: readonly string[]): string | undefined {
  const match = ANTIGRAVITY_EFFORT_SUFFIX.exec(modelId);
  if (!match) return undefined;
  const base = match[1]!;
  if (available.includes(base) || hasEffortSibling(modelId, base, available)) return match[2]!.toLowerCase();
  return undefined;
}

export interface AntigravityQuotaWindowView {
  channel: AntigravityQuotaChannel;
  window: AntigravityQuotaWindowId;
  remainingFraction: number;
  resetsAt?: number;
}

export interface AntigravityAccountQuotaView {
  windows: AntigravityQuotaWindowView[];
  queriedAt: number;
  /** `agy /usage` 未下发独立 Argon 周桶，但 `Gemini Models` 分组 description 明确包含 Argon（与 Gemini 主池共用 5h + 7d）。 */
  argonInGemini?: boolean;
}

export interface AntigravityLoginView {
  status: 'starting' | 'waiting-for-code' | 'finishing' | 'ready' | 'error';
  authorizationUrl?: string;
  error?: string;
}

export interface AntigravityAccountView {
  slot: AntigravityAccountSlotId;
  isolated: boolean;
  status: 'unknown' | 'ready' | 'auth-required' | 'restricted' | 'unverified' | 'error';
  /** 该槽是否已有独立凭据（槽 1 恒为 true）。用量页据此在额度尚未返回时
   *  先画出账号卡，而不是等 `/usage` 查完才整段出现。 */
  configured?: boolean;
  /** 已登录账号的邮箱（来自 agy token 的 id_token_email；拿不到则缺省）。 */
  email?: string;
  quota?: AntigravityAccountQuotaView;
  /** 超出 30m 实时有效窗但仍在 24h 内的最近一次已测额度，仅作 UI 展示参考，绝不参与自动选号/模型权限拦截。 */
  staleQuota?: AntigravityAccountQuotaView;
  error?: string;
  cooldownUntil?: number;
  cooldowns?: Partial<Record<AntigravityQuotaChannel, number>>;
  login?: AntigravityLoginView;
}

export interface AntigravityAccountPoolSnapshot {
  activeSlot: AntigravityAccountSlotId;
  accounts: AntigravityAccountView[];
  queriedAt: number;
  /** 当前主进程账号池实例标识（重启后变化，避免跨重启版本号比对卡死）。 */
  poolId?: string;
  /** 同 `poolId` 内单调递增的快照版本号，供前端共享缓存拦截乱序晚到的旧响应。 */
  revision?: number;
  /** true = 宿主支持多账号隔离与自动切号；false = 共享 OS 凭据，仅默认账号可用。 */
  multiAccountSupported?: boolean;
  /** true = 后台正在刷新额度；前端可据此轮询拿更新，不必阻塞首屏。 */
  refreshing?: boolean;
  /** 刷新作用域：`'single'` 表示仅单槽刷新（不锁死顶部「全部刷新」按钮），`'all'` 或省略表示整轮刷新。 */
  refreshingScope?: 'all' | 'single';
  /** 当前正在排队或执行 `/usage` 探测的槽位列表；刷新收尾时省略。 */
  refreshingSlots?: AntigravityAccountSlotId[];
  /** true = 本机未检测到 agy 可执行文件（且未显式配置路径）；设置页仍保留提示，用量统计自动隐藏该模块。 */
  cliMissing?: boolean;
}

/**
 * 判定当前账号池是否具备多账号能力（双端设置页与额度投影共用真源）。
 * - 快照未加载时返回 false，避免非隔离平台首屏闪出无效开关或未验证槽位；
 * - 优先读取主进程下发的 `multiAccountSupported`；
 * - 若远端旧版主机或测试夹具未带该字段，按「存在任一非 unverified 备用槽」向后兼容。
 */
export function antigravityMultiAccountSupported(
  pool: AntigravityAccountPoolSnapshot | undefined,
): boolean {
  if (!pool) return false;
  if (typeof pool.multiAccountSupported === 'boolean') return pool.multiAccountSupported;
  return pool.accounts.some((account) => account.slot !== 1 && account.status !== 'unverified');
}

/**
 * 返回设置页应展示的账号列表：多账号平台展示全部动态槽位（1..N），
 * 非隔离平台（如 Windows/macOS）收敛为默认账号（槽 1）。
 */
export function antigravityVisibleAccounts(
  pool: AntigravityAccountPoolSnapshot | undefined,
): AntigravityAccountView[] {
  if (!pool) return [];
  if (antigravityMultiAccountSupported(pool)) return pool.accounts;
  const primary = pool.accounts.find((account) => account.slot === 1);
  return primary ? [primary] : pool.accounts.slice(0, 1);
}

/**
 * 提取用量页展示的账号级错误提示（双端 `UsageView` / `UsageStatsTab` 共用真源）。
 * - 本机未装 agy（`cliMissing === true`）时返回空数组，让用量统计自动隐藏整个 Antigravity 模块；
 * - 未配置或已退出登录（`configured === false`）的槽位由设置页账号管理承接，用量页不露出残留报错；
 * - 保留初次失败的已配置槽位（`status === 'error'`）与保留旧额度时的刷新报错（`quota !== undefined`）。
 */
export function antigravityUsageAccountErrors(
  pool: AntigravityAccountPoolSnapshot | undefined,
): AntigravityAccountView[] {
  if (!pool || pool.cliMissing) return [];
  return antigravityVisibleAccounts(pool).filter(
    (account) =>
      account.configured !== false &&
      Boolean(account.error) &&
      (account.status === 'error' || account.quota !== undefined),
  );
}

/**
 * 判断用量统计页是否应展示 Antigravity 模块（双端 `UsageView` / `UsageStatsTab` 共用真源）：
 * - 本机未安装 agy（`pool.cliMissing === true`）时自动隐藏；
 * - 否则在存在可投影账号、账号级真实报错或池级加载报错时按需展示。
 */
export function antigravityUsageModuleVisible(params: {
  pool: AntigravityAccountPoolSnapshot | undefined;
  quota: OmpQuota | undefined;
  error: string | undefined;
}): boolean {
  if (params.pool?.cliMissing) return false;
  return (
    (params.quota?.accounts.length ?? 0) > 0 ||
    params.error !== undefined ||
    antigravityUsageAccountErrors(params.pool).length > 0
  );
}

export interface AntigravityAccountRowActionState {
  active: boolean;
  configured: boolean;
  needsLogin: boolean;
  showSelect: boolean;
  showAuthAction: boolean;
  showRemove: boolean;
}

/** 账号槽是否正处于未完成的交互式登录流程（starting / waiting-for-code / finishing）。 */
export function antigravityLoginInProgress(
  account: Pick<AntigravityAccountView, 'status' | 'login'> | undefined,
): boolean {
  const loginStatus = account?.login?.status;
  return account?.status !== 'ready' && loginStatus !== undefined && loginStatus !== 'ready' && loginStatus !== 'error';
}

/** 统一计算账号行在不同平台能力下的「激活/切换/登录/退出/移除」按钮显隐口径（双端共用）。 */
export function antigravityAccountRowActions(
  account: AntigravityAccountView,
  activeSlot: AntigravityAccountSlotId | undefined,
  multiAccount: boolean,
): AntigravityAccountRowActionState {
  const configured = account.configured ?? account.status === 'ready';
  const loggingIn = antigravityLoginInProgress(account);
  // 槽 1 在冷启动/刷新阶段（unknown）正在校验额度，不闪出「登录」按钮或隐藏当前高亮；
  // 任意槽处于登录中或命中 restricted（永久粘性熔断）均隐藏「切换」并暴露「登录」。
  const needsLogin = loggingIn || (account.slot === 1
    ? account.status === 'auth-required' || account.status === 'restricted' || account.status === 'error'
    : !configured || account.status === 'auth-required' || account.status === 'restricted');
  const active = multiAccount && activeSlot === account.slot;
  const showSelect = multiAccount && configured && !needsLogin;
  const showAuthAction = (multiAccount && account.slot !== 1) || needsLogin;
  const showRemove = multiAccount && account.slot !== 1;
  return { active, configured, needsLogin, showSelect, showAuthAction, showRemove };
}

export interface AntigravityCatalogModelView {
  slug: string;
  displayName?: string;
  description?: string;
  efforts: string[];
  defaultEffort?: string;
  contextWindow?: number;
}

export interface AntigravityConfigSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
  error?: string;
}

// ------------------------------------------------- 只读额度投影（双端同口径）

const ANTIGRAVITY_OMP_CHANNEL: Record<AntigravityQuotaChannel, OmpQuotaChannel> = {
  thirdParty: 'claude',
  gemini: 'gemini',
  argon: 'gemini-argon',
};

const ANTIGRAVITY_CHANNEL_ORDER: Record<AntigravityQuotaChannel, number> = {
  thirdParty: 0,
  gemini: 1,
  argon: 2,
};

const ANTIGRAVITY_WINDOW_ORDER: Record<AntigravityQuotaWindowId, number> = {
  '5h': 0,
  weekly: 1,
};

export interface AntigravityOmpQuotaOptions {
  /** 账号卡片标题（槽位名，如「账号 1」）。不传回落到 `Account N`；
   *  绝不从邮箱或凭据推导 —— 本投影只读快照里的槽位/状态/额度字段。 */
  slotLabel?: (slot: AntigravityAccountSlotId) => string;
  /** 可选当前时间戳（供判定 SWR 占位读数是否已超 30m 实时新鲜窗）。 */
  now?: number;
}

/** 提取用于 UI 展示的账号额度（优先实时 `quota`，缺失时回落 24h 内 `staleQuota`）。 */
export function antigravityDisplayQuota(
  account: (Pick<AntigravityAccountView, 'configured' | 'quota' | 'staleQuota'> & Partial<Pick<AntigravityAccountView, 'status'>>) | undefined,
  now = Date.now(),
): { quota: AntigravityAccountQuotaView; stale: boolean } | undefined {
  if (!account || account.configured === false) return undefined;
  const blockedStatus =
    account.status === 'auth-required' || account.status === 'restricted' || account.status === 'unverified';
  if (account.quota && account.quota.windows.length > 0) {
    if (account.quota.queriedAt > 0) {
      const age = now - account.quota.queriedAt;
      if (age < -ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS || age > ANTIGRAVITY_QUOTA_DISPLAY_MAX_MS) return undefined;
      const stale = age >= ANTIGRAVITY_QUOTA_TTL_MS;
      if (blockedStatus && stale) return undefined;
      return { quota: account.quota, stale };
    }
    return { quota: account.quota, stale: false };
  }
  if (blockedStatus) return undefined;
  if (account.staleQuota && account.staleQuota.windows.length > 0) {
    if (account.staleQuota.queriedAt > 0) {
      const age = now - account.staleQuota.queriedAt;
      if (age < -ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS || age > ANTIGRAVITY_QUOTA_DISPLAY_MAX_MS) return undefined;
    }
    return { quota: account.staleQuota, stale: true };
  }
  return undefined;
}

/**
 * AntigravityAccountPoolSnapshot → OmpQuota 纯只读投影（双端共用）。
 *
 * 通道映射：thirdParty → claude（展示名「Claude / GPT」）、gemini → gemini、
 * argon → gemini-argon。仅保留有真实 `/usage` 数据的账号；不读取凭据，
 * 也不把槽位名塞进 email（由 `label` 承载）。
 */
export function antigravityAccountPoolToOmpQuota(
  snapshot: AntigravityAccountPoolSnapshot,
  options: AntigravityOmpQuotaOptions = {},
): OmpQuota {
  if (snapshot.cliMissing) return { ok: true, accounts: [], queriedAt: snapshot.queriedAt };
  const accounts: OmpAccountQuota[] = [];
  const now = options.now ?? Date.now();
  const hasExplicitSlots = Array.isArray(snapshot.refreshingSlots);
  for (const account of antigravityVisibleAccounts(snapshot)) {
    // 明确未配置的槽不投影（防止删号后残留的额度缓存继续出现在用量页）。
    if (account.configured === false) continue;
    const slotRefreshing =
      snapshot.refreshing === true && (!hasExplicitSlots || snapshot.refreshingSlots!.includes(account.slot));
    const display = antigravityDisplayQuota(account, now);
    const windows = display?.quota.windows;
    if (!windows || windows.length === 0) {
      // 已配置但尚未查回额度的槽先出一张 pending 卡（含后台正在重刷且旧读数已超时的 ready 槽）：
      // 账号名立即可见，额度由后续轮询补齐，避免串行逐槽完成时卡片一个个往外蹦。
      // 已失败/受限/待登录或交互登录中的槽不伪装成「查询中」，交给错误条/设置卡。
      const pendingStatus =
        account.status === 'unknown'
          ? hasExplicitSlots
            ? slotRefreshing
            : snapshot.refreshing !== false
          : slotRefreshing && account.status === 'ready';
      if (account.configured === true && !account.login && pendingStatus) {
        accounts.push({
          slot: account.slot,
          label: account.email ?? options.slotLabel?.(account.slot) ?? `Account ${account.slot}`,
          windows: [],
          pending: true,
          ...(hasExplicitSlots && slotRefreshing ? { refreshing: true } : {}),
        });
      }
      continue;
    }
    const mergedArgon = antigravityQuotaMergesArgonIntoGemini(display!.quota);
    const projected: OmpQuotaWindow[] = windows
      .map((bucket) => {
        const channel = ANTIGRAVITY_OMP_CHANNEL[bucket.channel];
        const channelLabel =
          bucket.channel === 'thirdParty'
            ? 'Claude / GPT'
            : bucket.channel === 'gemini' && mergedArgon
              ? ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL
              : undefined;
        return {
          rank: [ANTIGRAVITY_CHANNEL_ORDER[bucket.channel], ANTIGRAVITY_WINDOW_ORDER[bucket.window]] as const,
          window: {
            family: channel === 'claude' ? 'claude' : 'gemini',
            channel,
            ...(channelLabel ? { channelLabel } : {}),
            windowId: bucket.window,
            windowLabel: bucket.window,
            remainingFraction: bucket.remainingFraction,
            resetsAt: bucket.resetsAt,
            status: bucket.remainingFraction <= 0 ? 'exhausted' : 'ok',
          } satisfies OmpQuotaWindow,
        };
      })
      .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1])
      .map((entry) => entry.window);
    accounts.push({
      slot: account.slot,
      label: account.email ?? options.slotLabel?.(account.slot) ?? `Account ${account.slot}`,
      windows: projected,
      ...(hasExplicitSlots && slotRefreshing ? { refreshing: true } : {}),
      ...(display!.quota.queriedAt > 0 ? { queriedAt: display!.quota.queriedAt } : {}),
      ...(display!.stale ? { stale: true } : {}),
    });
  }
  return { ok: true, accounts, queriedAt: snapshot.queriedAt };
}

/** 获取某个账号实测拥有的独立计费通道集合；`quota` 未拉取或为空时返回 `undefined`（未知分级）。 */
export function antigravityAccountAvailableChannels(
  account: Pick<AntigravityAccountView, 'quota'> | undefined,
): Set<AntigravityQuotaChannel> | undefined {
  const windows = account?.quota?.windows;
  if (!windows || windows.length === 0) return undefined;
  return new Set(windows.map((win) => win.channel));
}

/** 获取某个账号实际可用的模型通道集合（若 Argon 已并入 Gemini 主池，则补全 `'argon'`）。 */
export function antigravityAccountModelChannels(
  account: Pick<AntigravityAccountView, 'quota'> | undefined,
): Set<AntigravityQuotaChannel> | undefined {
  const channels = antigravityAccountAvailableChannels(account);
  if (!channels) return undefined;
  if (antigravityQuotaMergesArgonIntoGemini(account?.quota)) channels.add('argon');
  return channels;
}

export type AntigravityQuotaTone = 'ok' | 'warn' | 'err';

export interface AntigravityChannelQuotaWindowSummary {
  window: AntigravityQuotaWindowId;
  percent: number;
  tone: AntigravityQuotaTone;
}

export interface AntigravityChannelQuotaSummary {
  channel: AntigravityQuotaChannel;
  /** 设置页紧凑展示短名（Claude / Gemini / Argon）。 */
  label: string;
  /** 用量与悬浮提示完整展示名（Claude / GPT / Gemini / Gemini Argon）。 */
  fullLabel: string;
  windows: AntigravityChannelQuotaWindowSummary[];
}

const ANTIGRAVITY_CHANNEL_META: Record<AntigravityQuotaChannel, { label: string; fullLabel: string }> = {
  thirdParty: { label: 'Claude', fullLabel: 'Claude / GPT' },
  gemini: { label: 'Gemini', fullLabel: 'Gemini' },
  argon: { label: 'Argon', fullLabel: 'Gemini Argon' },
};

/** 剩余百分比着色语义（双端共用）：>30% 健康绿，11–30% 警示黄，≤10% 耗尽/危急红。 */
export function antigravityQuotaTone(percent: number): AntigravityQuotaTone {
  if (percent > 30) return 'ok';
  if (percent > 10) return 'warn';
  return 'err';
}

/**
 * 提取单个账号在设置页账号池展示的紧凑三通道 5h/7d 额度摘要（双端共用真源）。
 * - 通道固定按 `thirdParty → gemini → argon` 排序；
 * - 通道内固定按 `5h → weekly` 排序（同窗口去重）；
 * - `configured === false` 或无有效额度数据时返回空数组，不展示残留缓存。
 */
export function antigravityAccountQuotaSummary(
  account: (Pick<AntigravityAccountView, 'configured' | 'quota' | 'staleQuota'> & Partial<Pick<AntigravityAccountView, 'status'>>) | undefined,
  now = Date.now(),
): AntigravityChannelQuotaSummary[] {
  const display = antigravityDisplayQuota(account, now);
  const windows = display?.quota.windows;
  if (!windows || windows.length === 0) return [];

  const byChannel = new Map<AntigravityQuotaChannel, Map<AntigravityQuotaWindowId, number>>();
  for (const bucket of windows) {
    if (!Number.isFinite(bucket.remainingFraction)) continue;
    const percent = Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100)));
    let channelMap = byChannel.get(bucket.channel);
    if (!channelMap) {
      channelMap = new Map();
      byChannel.set(bucket.channel, channelMap);
    }
    channelMap.set(bucket.window, percent);
  }

  const mergedArgon = antigravityQuotaMergesArgonIntoGemini(display!.quota);
  const out: AntigravityChannelQuotaSummary[] = [];
  for (const channel of ANTIGRAVITY_QUOTA_CHANNELS) {
    const channelMap = byChannel.get(channel);
    if (!channelMap || channelMap.size === 0) continue;
    const meta = ANTIGRAVITY_CHANNEL_META[channel];
    const mergedLabel = channel === 'gemini' && mergedArgon ? ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL : undefined;
    const items = [...channelMap.entries()]
      .sort((a, b) => ANTIGRAVITY_WINDOW_ORDER[a[0]] - ANTIGRAVITY_WINDOW_ORDER[b[0]])
      .map(([windowId, percent]) => ({ window: windowId, percent, tone: antigravityQuotaTone(percent) }));
    out.push({
      channel,
      label: mergedLabel ?? meta.label,
      fullLabel: mergedLabel ?? meta.fullLabel,
      windows: items,
    });
  }
  return out;
}

export interface AntigravityPoolChannelItem {
  channel: AntigravityQuotaChannel;
  /** 小窗紧凑短名（Claude / Gemini / Argon；全池合并时收拢为 Gemini+）。 */
  label: string;
  /** 悬浮提示完整通道名（Claude / GPT / Gemini / Gemini Argon / Gemini + Argon）。 */
  fullLabel: string;
  /** 通道总油箱剩余百分比（0–100 整数，拥有该通道的各号木桶余量均值）。 */
  percent: number;
  tone: AntigravityQuotaTone;
  availableAccounts: number;
  totalAccounts: number;
  /** 单账号取瓶颈窗恢复时刻；多账号池取最快恢复的已耗尽/冷却槽位时刻。 */
  resetsAt?: number;
  /** 单账号保留各时间窗明细供悬浮提示展示。 */
  singleAccountWindows?: AntigravityChannelQuotaWindowSummary[];
}

export interface AntigravityPoolQuotaSummary {
  multiAccount: boolean;
  pending: boolean;
  channels: AntigravityPoolChannelItem[];
  /** true = 聚合通道内至少包含一个 24h 内历史参考读数。 */
  stale?: boolean;
  /** 当存在历史参考读数时，取其中最早的采集时间（ms epoch）。 */
  queriedAt?: number;
}

/**
 * 聚合整个 Antigravity 账号池在今日用量悬浮小窗中的通道总油箱摘要（方案 B 三行同轴真源）：
 * - 单号先取木桶余量 `min(5h, 7d)`（受限/未认证或处于该通道 429 冷却的槽有效余量记 0）；
 * - 多账号按拥有该通道的已配置账号集合取均值（纯免费 Gemini 号不计入 Claude/Argon 分母）；
 * - 若全池 Gemini 账号均将 Argon 并入主桶且无独立 Argon 桶，收拢为 `Gemini+` 单行免重复。
 */
export function antigravityPoolQuotaSummary(
  pool: AntigravityAccountPoolSnapshot | undefined,
  now = Date.now(),
): AntigravityPoolQuotaSummary {
  if (!pool || pool.cliMissing) return { multiAccount: false, pending: false, channels: [] };
  const visible = antigravityVisibleAccounts(pool).filter(
    (a) => a.configured !== false && a.status !== 'unverified',
  );
  const multiAccount = antigravityMultiAccountSupported(pool) && visible.length > 1;
  const displayOf = (a: AntigravityAccountView): { quota: AntigravityAccountQuotaView; stale: boolean } | undefined =>
    antigravityDisplayQuota(a, now);
  const displayQuotaOf = (a: AntigravityAccountView): AntigravityAccountQuotaView | undefined => displayOf(a)?.quota;
  const withQuota = visible.filter((a) => (displayQuotaOf(a)?.windows.length ?? 0) > 0);
  if (withQuota.length === 0) {
    const pending =
      Boolean(pool.refreshing) &&
      visible.some((a) => (a.status === 'unknown' || a.status === 'ready') && !a.login);
    return { multiAccount, pending, channels: [] };
  }
  const staleDisplays = withQuota.map((a) => displayOf(a)).filter((d): d is { quota: AntigravityAccountQuotaView; stale: true } => Boolean(d?.stale));
  const anyStale = staleDisplays.length > 0;
  const staleTimes = staleDisplays.map((d) => d.quota.queriedAt).filter((t) => t > 0);
  const oldestStaleAt = staleTimes.length > 0 ? Math.min(...staleTimes) : undefined;

  const hasBucket = (a: AntigravityAccountView, ch: AntigravityQuotaChannel): boolean =>
    Boolean(displayQuotaOf(a)?.windows.some((w) => w.channel === ch && Number.isFinite(w.remainingFraction)));
  const geminiOwners = withQuota.filter((a) => hasBucket(a, 'gemini'));
  const hasStandaloneArgon = withQuota.some((a) => hasBucket(a, 'argon'));
  const collapseMergedArgon =
    !hasStandaloneArgon &&
    geminiOwners.length > 0 &&
    geminiOwners.every((a) => antigravityQuotaMergesArgonIntoGemini(displayQuotaOf(a)));
  const targetChannels: readonly AntigravityQuotaChannel[] = collapseMergedArgon
    ? ['thirdParty', 'gemini']
    : ANTIGRAVITY_QUOTA_CHANNELS;

  const channels: AntigravityPoolChannelItem[] = [];
  for (const channel of targetChannels) {
    let totalAccounts = 0;
    let availableAccounts = 0;
    let sumPercent = 0;
    let singleActiveResetAt: number | undefined;
    let singleAccountWindows: AntigravityChannelQuotaWindowSummary[] | undefined;
    const unavailableRecoveries: number[] = [];

    for (const account of withQuota) {
      const q = displayQuotaOf(account);
      const eff = antigravityEffectiveQuotaChannel(q, channel);
      const byWin = new Map<AntigravityQuotaWindowId, { percent: number; resetsAt?: number }>();
      for (const w of q?.windows ?? []) {
        if (w.channel !== eff || !Number.isFinite(w.remainingFraction)) continue;
        const pct = Math.max(0, Math.min(100, Math.round(w.remainingFraction * 100)));
        byWin.set(w.window, { percent: pct, ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}) });
      }
      if (byWin.size === 0) continue;

      totalAccounts += 1;
      const entries = [...byWin.entries()].sort(
        (a, b) => ANTIGRAVITY_WINDOW_ORDER[a[0]] - ANTIGRAVITY_WINDOW_ORDER[b[0]],
      );
      const rawMin = Math.min(...entries.map(([, v]) => v.percent));
      const statusBlocked = account.status === 'restricted' || account.status === 'auth-required';
      const cdUntil = account.cooldowns ? account.cooldowns[eff] : account.cooldownUntil;
      const cooldownActive = typeof cdUntil === 'number' && cdUntil > now;
      const usable = !statusBlocked && !cooldownActive && rawMin > 0;

      if (usable) {
        availableAccounts += 1;
        sumPercent += rawMin;
        const bottleneckResets = entries
          .filter(([, v]) => v.percent === rawMin && typeof v.resetsAt === 'number' && v.resetsAt > now)
          .map(([, v]) => v.resetsAt!);
        const fallbackResets = entries
          .filter(([, v]) => typeof v.resetsAt === 'number' && v.resetsAt > now)
          .map(([, v]) => v.resetsAt!);
        const pick = bottleneckResets.length > 0 ? bottleneckResets : fallbackResets;
        if (pick.length > 0) singleActiveResetAt = Math.min(...pick);
      } else if (!statusBlocked) {
        const blockEnds: number[] = [];
        if (cooldownActive && cdUntil !== undefined) blockEnds.push(cdUntil);
        for (const [, v] of entries) {
          if (v.percent <= 0 && typeof v.resetsAt === 'number' && v.resetsAt > now) blockEnds.push(v.resetsAt);
        }
        if (blockEnds.length > 0) unavailableRecoveries.push(Math.max(...blockEnds));
      }

      if (!multiAccount && !statusBlocked) {
        singleAccountWindows = entries.map(([windowId, v]) => ({
          window: windowId,
          percent: cooldownActive ? 0 : v.percent,
          tone: antigravityQuotaTone(cooldownActive ? 0 : v.percent),
        }));
      }
    }

    if (totalAccounts === 0) continue;
    const rawAvg = Math.round(sumPercent / totalAccounts);
    const percent = availableAccounts > 0 ? Math.max(1, rawAvg) : 0;
    const meta = ANTIGRAVITY_CHANNEL_META[channel];
    const isCollapsedGemini = collapseMergedArgon && channel === 'gemini';
    const resetsAt = multiAccount
      ? unavailableRecoveries.length > 0
        ? Math.min(...unavailableRecoveries)
        : undefined
      : availableAccounts > 0
        ? singleActiveResetAt
        : unavailableRecoveries[0];

    channels.push({
      channel,
      label: isCollapsedGemini ? 'Gemini+' : meta.label,
      fullLabel: isCollapsedGemini ? ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL : meta.fullLabel,
      percent,
      tone: antigravityQuotaTone(percent),
      availableAccounts,
      totalAccounts,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(!multiAccount && singleAccountWindows ? { singleAccountWindows } : {}),
    });
  }

  return {
    multiAccount,
    pending: false,
    channels,
    ...(anyStale ? { stale: true, ...(oldestStaleAt !== undefined ? { queriedAt: oldestStaleAt } : {}) } : {}),
  };
}

export interface OmpAccountChannelGroup {
  channel: string;
  /** 通道展示名覆盖（如 thirdParty 归入 claude 后展示「Claude / GPT」）。 */
  channelLabel?: string;
  windows: OmpQuotaWindow[];
}

const OMP_CHANNEL_ORDER: Record<string, number> = { claude: 0, gemini: 1, 'gemini-argon': 2 };

/** 判断 OmpQuotaWindow 是否为 7 天（weekly）滚动窗。 */
export function isOmpWeeklyWindow(w: Pick<OmpQuotaWindow, 'windowId' | 'resetsAt'>, now = Date.now()): boolean {
  const lo = w.windowId.toLowerCase();
  if (lo === 'weekly' || lo === '7d' || lo === '7day') return true;
  if (w.resetsAt && w.resetsAt - now > 86_400_000) return true;
  return false;
}

/** 归一化 OmpQuotaWindow 剩余百分比（0–100 整数；无有效值返回 undefined）。 */
export function ompWindowPercent(w: Pick<OmpQuotaWindow, 'remainingFraction'>): number | undefined {
  if (w.remainingFraction == null || !Number.isFinite(w.remainingFraction)) return undefined;
  return Math.max(0, Math.min(100, Math.round(w.remainingFraction * 100)));
}

/** 通道最低剩余比例（统一木桶口径：`min(5h, 7d)`，单窗口通道自然等于自身）。 */
export function ompChannelMinPercent(
  windows: ReadonlyArray<Pick<OmpQuotaWindow, 'remainingFraction'>>,
): number | undefined {
  const remains = windows.map(ompWindowPercent).filter((v): v is number => v !== undefined);
  return remains.length > 0 ? Math.min(...remains) : undefined;
}

/** 账号汇总健康状态（双端共用）：全健康(>30%)→ok、含低余量(≤30%)→warn、全耗尽(≤0%)→err。 */
export function ompAccountStatusTone(
  windows: ReadonlyArray<Pick<OmpQuotaWindow, 'remainingFraction'>>,
): AntigravityQuotaTone | undefined {
  const remains = windows.map(ompWindowPercent).filter((v): v is number => v !== undefined);
  if (remains.length === 0) return undefined;
  if (remains.every((v) => v <= 0)) return 'err';
  if (remains.some((v) => v <= 30)) return 'warn';
  return 'ok';
}

/** 通道紧凑短名（双端用量卡片行首展示：Claude / Gemini / Gemini + Argon / Argon）。 */
export function ompChannelShortName(channel?: string, channelLabel?: string): string {
  if (channel === 'claude') return 'Claude';
  if (channel === 'gemini') {
    return channelLabel === ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL ? ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL : 'Gemini';
  }
  if (channel === 'gemini-argon') return 'Argon';
  return channelLabel ?? (channel ? channel.toUpperCase() : 'Model');
}

/** 通道完整展示名（桌面端悬浮提示用：Claude / GPT、Gemini、Gemini Argon）。 */
export function ompChannelFullName(channel?: string, channelLabel?: string): string {
  if (channelLabel) return channelLabel;
  if (channel === 'claude') return 'Claude';
  if (channel === 'gemini') return 'Gemini';
  if (channel === 'gemini-argon') return 'Gemini Argon';
  return channel ? channel.toUpperCase() : 'Model';
}

/**
 * 按通道分组 OmpQuotaWindow（不是按 family）：argon 与 gemini 主池同属 gemini，
 * 只有 channel 能区分；旧版投影无 channel 时回落 family。
 */
export function groupOmpQuotaWindows(windows: readonly OmpQuotaWindow[]): OmpAccountChannelGroup[] {
  const grouped: Record<string, OmpQuotaWindow[]> = {};
  for (const w of windows) {
    const c = w.channel ?? w.family ?? 'claude';
    (grouped[c] ??= []).push(w);
  }
  return Object.keys(grouped)
    .sort((a, b) => (OMP_CHANNEL_ORDER[a] ?? 99) - (OMP_CHANNEL_ORDER[b] ?? 99))
    .map((channel) => ({
      channel,
      channelLabel: grouped[channel]!.find((w) => w.channelLabel)?.channelLabel,
      windows: grouped[channel]!,
    }));
}

/** 合并多份 Antigravity 模型目录（跨账号去重、补全展示名与思考档位并集）。 */
export function mergeAntigravityCatalogModels(
  ...lists: ReadonlyArray<readonly AntigravityCatalogModelView[] | undefined>
): AntigravityCatalogModelView[] {
  const bySlug = new Map<string, AntigravityCatalogModelView>();
  for (const list of lists) {
    if (!list) continue;
    for (const model of list) {
      if (!model.slug) continue;
      const existing = bySlug.get(model.slug);
      if (!existing) {
        bySlug.set(model.slug, {
          ...model,
          efforts: [...model.efforts],
        });
        continue;
      }
      const effortSet = new Set(existing.efforts);
      for (const effort of model.efforts) effortSet.add(effort);
      bySlug.set(model.slug, {
        ...existing,
        ...(!existing.displayName && model.displayName ? { displayName: model.displayName } : {}),
        ...(!existing.description && model.description ? { description: model.description } : {}),
        ...(!existing.defaultEffort && model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
        ...(!existing.contextWindow && model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        efforts: [...effortSet],
      });
    }
  }
  return [...bySlug.values()];
}

export type AntigravitySessionSwitchDisabledReason =
  | 'current'
  | 'restricted'
  | 'auth-required'
  | 'unverified'
  | 'pro-missing'
  | 'channel-missing';

export interface AntigravitySessionSwitchOption {
  slot: AntigravityAccountSlotId;
  email?: string;
  status: AntigravityAccountView['status'];
  current: boolean;
  /** true = 该账号可作为当前对话手动切号的目标；false = 当前槽或凭据/Pro 权限不可用。 */
  selectable: boolean;
  /** 是否拥有 Pro 专属额度通道（thirdParty/argon）；undefined = 尚未查回额度，未知。 */
  hasPro: boolean | undefined;
  /** 当前模型要求 Pro，且 `/usage` 已坐实该账号仅含免费通道。 */
  proMissingForModel: boolean;
  /** 当前账号缺少目标模型所需的细分额度通道（如仅有 thirdParty 却在跑 argon 模型）。 */
  channelMissingForModel?: boolean;
  disabledReason?: AntigravitySessionSwitchDisabledReason;
  quotaSummary: AntigravityChannelQuotaSummary[];
  /** 展示用额度采集时间（含 24h 内参考缓存）。 */
  quotaQueriedAt?: number;
  /** true = 该账号当前展示的是超出 30m 实时窗的参考缓存。 */
  quotaStale?: boolean;
}

function sessionSwitchOptionGroupRank(opt: AntigravitySessionSwitchOption): number {
  if (opt.selectable) return opt.hasPro === true ? 0 : opt.hasPro === undefined ? 1 : 2;
  if (opt.current) return 3;
  return 4;
}

/**
 * 派生单会话手动切号候选项（双端 `+` 菜单共用真源）。
 * - 非多账号平台只返回空列表（调用方据此隐藏切号入口）；
 * - 排序：可选兼容账号（Pro 优先 → 未知）→ 当前绑定槽 → 不可用/缺 Pro 或缺通道槽，同组按槽位升序；
 * - 若当前模型要求 Pro（`argon`/`thirdParty`/`hydrogen`/`orchestrator`）或具体通道，依据实时 `/usage` 禁选不兼容账号（过期参考读数不锁死切号）。
 */
export function antigravitySessionSwitchOptions(
  pool: AntigravityAccountPoolSnapshot | undefined,
  currentSlot: AntigravityAccountSlotId | undefined,
  modelId: string | undefined,
  now = Date.now(),
): AntigravitySessionSwitchOption[] {
  if (!antigravityMultiAccountSupported(pool) || !pool) return [];
  const resolvedCurrent = currentSlot ?? pool.activeSlot;
  const requiresPro = Boolean(modelId && antigravityModelRequiresPro(modelId));
  const options = antigravityVisibleAccounts(pool).map((account): AntigravitySessionSwitchOption => {
    const current = account.slot === resolvedCurrent;
    const display = antigravityDisplayQuota(account, now);
    const quota = display && !display.stale ? display.quota : undefined;
    const hasPro = quota && quota.windows.length > 0 ? antigravityQuotaHasProChannels(quota) : undefined;
    const proMissingForModel = requiresPro && hasPro === false;
    const lacksAccess = antigravityQuotaLacksModelAccess(quota, modelId);
    const channelMissingForModel = lacksAccess && !proMissingForModel;
    let disabledReason: AntigravitySessionSwitchDisabledReason | undefined;
    if (current) disabledReason = 'current';
    else if (account.status === 'unverified') disabledReason = 'unverified';
    else if (account.status === 'restricted') disabledReason = 'restricted';
    else if (
      antigravityLoginInProgress(account) ||
      account.status === 'auth-required' ||
      (account.slot > 1 && account.configured === false)
    ) {
      disabledReason = 'auth-required';
    } else if (proMissingForModel) {
      disabledReason = 'pro-missing';
    } else if (channelMissingForModel) {
      disabledReason = 'channel-missing';
    }
    return {
      slot: account.slot,
      ...(account.email ? { email: account.email } : {}),
      status: account.status,
      current,
      selectable: disabledReason === undefined,
      hasPro,
      proMissingForModel,
      ...(channelMissingForModel ? { channelMissingForModel: true } : {}),
      ...(disabledReason ? { disabledReason } : {}),
      quotaSummary: antigravityAccountQuotaSummary(account, now),
      ...(display?.quota.queriedAt ? { quotaQueriedAt: display.quota.queriedAt } : {}),
      ...(display?.stale ? { quotaStale: true } : {}),
    };
  });
  return options.sort((a, b) => {
    const rankDiff = sessionSwitchOptionGroupRank(a) - sessionSwitchOptionGroupRank(b);
    return rankDiff !== 0 ? rankDiff : a.slot - b.slot;
  });
}
