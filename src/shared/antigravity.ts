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
export type AntigravityQuotaChannel = 'gemini' | 'thirdParty';
export type AntigravityQuotaModelChannel = AntigravityQuotaChannel | 'unknown';
export type AntigravityQuotaWindowId = '5h' | 'weekly';

export const ANTIGRAVITY_QUOTA_CHANNELS: readonly AntigravityQuotaChannel[] = ['thirdParty', 'gemini'] as const;
/** 额度读数作为「当前权威值」的实时新鲜窗口（30 分钟）；超时后降级为仅作展示参考的历史读数。 */
export const ANTIGRAVITY_QUOTA_TTL_MS = 30 * 60_000;
/** 超过 24 小时的陈旧读数不再展示（防止未装 CLI 或多日离线机器投影过期数据）。 */
export const ANTIGRAVITY_QUOTA_DISPLAY_MAX_MS = 24 * 3_600_000;
/** `queriedAt` 允许领先本机时钟的容差（5 分钟）；超过即视为不可信读数。 */
export const ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS = 5 * 60_000;

export function antigravityChannelForModel(modelId: string): AntigravityQuotaModelChannel {
  const id = modelId.trim().toLowerCase().split('/').at(-1) ?? '';
  if (!id) return 'unknown';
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
    id.includes('argon') ||
    id.includes('hydrogen') ||
    id.includes('neon') ||
    id.includes('orchestrator')
  ) {
    return 'gemini';
  }
  return 'unknown';
}

export function antigravityRequiredQuotaWindows(_channel: AntigravityQuotaChannel): readonly AntigravityQuotaWindowId[] {
  return ['5h', 'weekly'];
}

export function isAntigravityAccountSlot(value: unknown): value is AntigravityAccountSlotId {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= ANTIGRAVITY_MAX_SLOT_ID;
}

/** 模型是否默认属于 Pro / 高阶订阅通道（`thirdParty` 或 `argon` / `neon` / `carbon` / `orchestrator` 系列；
 *  `hydrogen` / `flash` 等基础 Gemini 模型已全档位开放，不再按字面假定需要 Pro）。 */
export function antigravityModelRequiresPro(modelId: string): boolean {
  const channel = antigravityChannelForModel(modelId);
  if (channel === 'thirdParty') return true;
  const id = modelId.trim().toLowerCase().split('/').at(-1) ?? '';
  return (
    id.includes('argon') ||
    id.includes('neon') ||
    id.includes('carbon') ||
    id.includes('orchestrator')
  );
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

const ANTIGRAVITY_USAGE_IGNORED_TOKENS = new Set([
  'thinking',
  'preview',
  'experimental',
  'beta',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const ANTIGRAVITY_USAGE_OPTIONAL_PREFIX_TOKENS = new Set([
  'gemini',
  'pro',
  'claude',
  'gpt',
  'anthropic',
  'google',
  'openai',
]);

function normalizedModelTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !ANTIGRAVITY_USAGE_IGNORED_TOKENS.has(tok));
}

function usageEntryMatchesTokens(entryTokens: readonly string[], targetTokens: readonly string[]): boolean {
  if (entryTokens.length < 2) return false;
  const entrySet = new Set(entryTokens);
  const targetSet = new Set(targetTokens);
  const firstMatchIdx = targetTokens.findIndex((tok) => entrySet.has(tok));
  return (
    entryTokens.every((tok) => targetSet.has(tok)) &&
    targetTokens.every(
      (tok, idx) => entrySet.has(tok) || (idx < firstMatchIdx && ANTIGRAVITY_USAGE_OPTIONAL_PREFIX_TOKENS.has(tok)),
    )
  );
}

/** 零硬编码：用词元比对判断 `/usage` 某通道的模型清单是否已明确列出目标模型（支持传 `modelDisplayName` 兜底如 `Orchestrator (Carbon)` ↔ `gemini-pro-orchestrator`）。 */
export function antigravityUsageModelsInclude(
  groupModels: Partial<Record<AntigravityQuotaChannel, readonly string[]>> | undefined,
  channel: AntigravityQuotaModelChannel,
  modelId: string | undefined,
  modelDisplayName?: string,
): boolean {
  const list = channel !== 'unknown' && modelId ? groupModels?.[channel] : undefined;
  if (!list?.length) return false;
  const targets = [
    normalizedModelTokens(antigravityModelKey(modelId!)),
    ...(modelDisplayName ? [normalizedModelTokens(modelDisplayName)] : []),
  ].filter((tokens) => tokens.length > 0);
  return list.some((entry) => {
    const entryTokens = normalizedModelTokens(entry);
    return targets.some((targetTokens) => usageEntryMatchesTokens(entryTokens, targetTokens));
  });
}

/** 账号已有 `/usage` 额度桶但完全不含目标模型通道（如纯 Gemini 免费号没有 `thirdParty` 桶）。 */
export function antigravityQuotaLacksChannel(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaModelChannel,
): boolean {
  if (!quota || quota.windows.length === 0 || channel === 'unknown') return false;
  return !quota.windows.some((item) => item.channel === channel);
}

/** 账号 `/usage` 额度桶是否包含 Pro 专属通道（`thirdParty`）。 */
export function antigravityQuotaHasProChannels(
  quota: AntigravityAccountQuotaView | undefined,
): boolean {
  if (!quota || quota.windows.length === 0) return false;
  return quota.windows.some((item) => item.channel === 'thirdParty');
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

/** 计算账号在目标通道之外额外拥有多少高阶稀缺通道（`gemini` 时优先消耗纯 Gemini 号、保留 Claude 号）。 */
export function antigravityQuotaExtraHigherChannels(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaModelChannel,
): number {
  if (!quota || quota.windows.length === 0) return 0;
  return channel === 'gemini' && quota.windows.some((item) => item.channel === 'thirdParty') ? 1 : 0;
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
  /** 官方 ACP `_meta.antigravity.tier`（已探过会话或目录时透传；供切号校验参考）。 */
  tier?: AntigravityAccountTierInfo;
  /** 该槽真实 ACP 目录已知支持的归一化模型 key（如 `gemini-4-hydrogen`）；缺失表示尚未探测目录。 */
  catalogModels?: string[];
  /** `/usage` 各通道 `description` 列出的去重模型名；结合实时额度判断单槽是否支持目标模型。 */
  usageModels?: Partial<Record<AntigravityQuotaChannel, string[]>>;
  /** 本进程已实测返回 model-unavailable 的归一化模型 key。 */
  unavailableModels?: string[];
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
  /** 主进程权威作废提示（仅随变更推送附带，不进签名也不入持久化）：指明本次同步作废的单槽目录与会话运行时模型范围。 */
  invalidatedCatalogScopes?: 'all' | ReadonlyArray<AntigravityAccountSlotId | 'active'>;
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
  if (!pool || !Array.isArray(pool.accounts)) return false;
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
  if (!pool || !Array.isArray(pool.accounts)) return [];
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

/** 比对添加槽位前后快照，返回新增的槽位编号（用于自动滚入视口与高亮提示）。 */
export function antigravityAddedSlot(
  prevPool: AntigravityAccountPoolSnapshot | undefined,
  nextPool: AntigravityAccountPoolSnapshot,
): AntigravityAccountSlotId | undefined {
  if (!prevPool) return undefined;
  const prevSlots = new Set(prevPool.accounts.map((account) => account.slot));
  return nextPool.accounts.find((account) => !prevSlots.has(account.slot))?.slot;
}

export type AntigravityLoginModalPhase = 'preparing' | 'code' | 'finishing' | 'error' | 'completed';

export interface AntigravityLoginModalOptions {
  starting?: boolean;
  rpcError?: string;
  sawActiveLogin?: boolean;
}

export interface AntigravityLoginModalState {
  phase: AntigravityLoginModalPhase;
  authorizationUrl?: string;
  error?: string;
  preparing: boolean;
  canEnterCode: boolean;
  hasActiveLogin: boolean;
}

/** 归一化登录弹层（桌面 DialogFrame / 手机 Sheet）所处阶段与输入可用态（双端共用真源）。 */
export function antigravityLoginModalState(
  account: Pick<AntigravityAccountView, 'status' | 'login'> | undefined,
  options: AntigravityLoginModalOptions = {},
): AntigravityLoginModalState {
  const starting = options.starting === true;
  const rpcError = options.rpcError?.trim() || undefined;
  const sawActiveLogin = options.sawActiveLogin === true;
  const login = account?.login;
  const authorizationUrl = login?.status === 'error' ? undefined : login?.authorizationUrl;

  if (starting) {
    if (login?.status === 'waiting-for-code') {
      return {
        phase: 'code',
        authorizationUrl,
        error: rpcError,
        preparing: false,
        canEnterCode: true,
        hasActiveLogin: true,
      };
    }
    if (login?.status === 'finishing') {
      return {
        phase: 'finishing',
        authorizationUrl,
        error: rpcError,
        preparing: false,
        canEnterCode: false,
        hasActiveLogin: true,
      };
    }
    return {
      phase: 'preparing',
      authorizationUrl,
      preparing: true,
      canEnterCode: false,
      hasActiveLogin: true,
    };
  }

  if (!account || login?.status === 'ready') {
    return {
      phase: 'completed',
      preparing: false,
      canEnterCode: false,
      hasActiveLogin: false,
    };
  }

  if (login?.status === 'error') {
    return {
      phase: 'error',
      error: rpcError ?? login.error,
      preparing: false,
      canEnterCode: false,
      hasActiveLogin: false,
    };
  }

  if (login?.status === 'finishing') {
    return {
      phase: 'finishing',
      authorizationUrl,
      error: rpcError,
      preparing: false,
      canEnterCode: false,
      hasActiveLogin: true,
    };
  }

  if (login?.status === 'waiting-for-code') {
    return {
      phase: 'code',
      authorizationUrl,
      error: rpcError,
      preparing: false,
      canEnterCode: true,
      hasActiveLogin: true,
    };
  }

  if (login?.status === 'starting') {
    return {
      phase: 'code',
      authorizationUrl,
      error: rpcError,
      preparing: !authorizationUrl,
      canEnterCode: true,
      hasActiveLogin: true,
    };
  }

  if (rpcError) {
    return {
      phase: 'error',
      error: rpcError,
      preparing: false,
      canEnterCode: false,
      hasActiveLogin: false,
    };
  }

  if (account.status === 'ready' || sawActiveLogin || !login) {
    return {
      phase: 'completed',
      preparing: false,
      canEnterCode: false,
      hasActiveLogin: false,
    };
  }

  return {
    phase: 'preparing',
    preparing: true,
    canEnterCode: false,
    hasActiveLogin: true,
  };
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

export type AntigravityTierKind = 'ultra' | 'pro' | 'free' | 'enterprise' | 'unknown';

export interface AntigravityAccountTierInfo {
  /** 官方 ACP `_meta.antigravity.tier.id` 原文（如 `g1-pro-tier` / `g1-ultra-tier` / `free-tier`）。 */
  id?: string;
  /** 官方 ACP `_meta.antigravity.tier.name` 原文（如 `Google AI Pro` / `Google AI Ultra`）。 */
  name?: string;
}

function classifyTierText(raw: string | undefined): AntigravityTierKind {
  const norm = raw?.trim().toLowerCase().replace(/[_-]+/g, ' ') ?? '';
  if (!norm) return 'unknown';
  if (/\bultra\b/.test(norm)) return 'ultra';
  if (/\b(?:enterprise|business|workspace)\b/.test(norm)) return 'enterprise';
  if (/\bpro\b.*\btrial\b|\btrial\b.*\bpro\b/.test(norm)) return 'pro';
  if (/\b(?:free|starter|plus|legacy)\b/.test(norm)) return 'free';
  if (/\b(?:pro|standard)\b/.test(norm)) return 'pro';
  return 'unknown';
}

/** 将官方 ACP `_meta.antigravity.tier` 归一为大档位；优先按机器标识 `id` 归类，再回落展示名 `name`，避免展示文案反客为主。 */
export function classifyAntigravityTier(tier: AntigravityAccountTierInfo | undefined): AntigravityTierKind {
  if (!tier) return 'unknown';
  const fromId = classifyTierText(tier.id);
  if (fromId !== 'unknown') return fromId;
  return classifyTierText(tier.name);
}

/** 纯 Gemini 周窗 Free 账号（无 `thirdParty` 桶且全账号无 `5h` 滚动窗，仅含 `gemini:weekly`）。
 *  仅含 `gemini:5h` 而缺 `weekly` 的瞬时残缺响应仍返回 `false`（保持 `unknown`）。 */
export function isAntigravityWeeklyOnlyFreeQuota(
  quota: AntigravityAccountQuotaView | undefined,
): boolean {
  if (!quota || quota.windows.length === 0) return false;
  if (!antigravityQuotaLacksProChannels(quota)) return false;
  const hasAnyFiveHour = quota.windows.some((item) => item.window === '5h');
  const hasGeminiWeekly = quota.windows.some(
    (item) => item.channel === 'gemini' && item.window === 'weekly',
  );
  return !hasAnyFiveHour && hasGeminiWeekly;
}

/** 按具体额度快照返回目标通道实际检查窗口（Pro/Trial 双窗 `5h+weekly`，周窗 Free 仅检查 `weekly`）。 */
export function antigravityEffectiveQuotaWindows(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaChannel,
): readonly AntigravityQuotaWindowId[] {
  if (channel === 'gemini' && isAntigravityWeeklyOnlyFreeQuota(quota)) {
    return ['weekly'];
  }
  return antigravityRequiredQuotaWindows(channel);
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
};

const ANTIGRAVITY_CHANNEL_ORDER: Record<AntigravityQuotaChannel, number> = {
  thirdParty: 0,
  gemini: 1,
};

const ANTIGRAVITY_WINDOW_ORDER: Record<AntigravityQuotaWindowId, number> = {
  '5h': 0,
  weekly: 1,
};

export interface AntigravityOmpQuotaOptions {
  /** 账号卡片标题（槽位名，如「#1」）。不传回落到 `#N`；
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
 * 通道映射：thirdParty → claude（展示名「Claude / GPT」）、gemini → gemini。
 * 仅保留有真实 `/usage` 数据的账号；不读取凭据，
 * 也不把槽位名塞进 email（主标题优先邮箱并在多账号池附带 `slotLabel`）。
 */
export function antigravityAccountPoolToOmpQuota(
  snapshot: AntigravityAccountPoolSnapshot,
  options: AntigravityOmpQuotaOptions = {},
): OmpQuota {
  if (snapshot.cliMissing) return { ok: true, accounts: [], queriedAt: snapshot.queriedAt };
  const accounts: OmpAccountQuota[] = [];
  const now = options.now ?? Date.now();
  const hasExplicitSlots = Array.isArray(snapshot.refreshingSlots);
  const multiAccount = antigravityMultiAccountSupported(snapshot);
  for (const account of antigravityVisibleAccounts(snapshot)) {
    // 明确未配置的槽不投影（防止删号后残留的额度缓存继续出现在用量页）。
    if (account.configured === false) continue;
    const slotRefreshing =
      snapshot.refreshing === true && (!hasExplicitSlots || snapshot.refreshingSlots!.includes(account.slot));
    const email = account.email?.trim() || undefined;
    const resolvedSlotLabel = options.slotLabel?.(account.slot) ?? `#${account.slot}`;
    const slotLabel = multiAccount && email ? resolvedSlotLabel : undefined;
    const label = email ?? resolvedSlotLabel;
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
          ...(slotLabel ? { slotLabel } : {}),
          label,
          windows: [],
          pending: true,
          ...(hasExplicitSlots && slotRefreshing ? { refreshing: true } : {}),
        });
      }
      continue;
    }
    const projected: OmpQuotaWindow[] = windows
      .map((bucket) => {
        const channel = ANTIGRAVITY_OMP_CHANNEL[bucket.channel];
        const channelLabel = bucket.channel === 'thirdParty' ? 'Claude / GPT' : undefined;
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
      ...(slotLabel ? { slotLabel } : {}),
      label,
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

export type AntigravityQuotaTone = 'ok' | 'warn' | 'err';

export interface AntigravityChannelQuotaWindowSummary {
  window: AntigravityQuotaWindowId;
  percent: number;
  tone: AntigravityQuotaTone;
  resetsAt?: number;
}

export interface AntigravityChannelQuotaSummary {
  channel: AntigravityQuotaChannel;
  /** 设置页紧凑展示短名（Claude / Gemini）。 */
  label: string;
  /** 用量与悬浮提示完整展示名（Claude / GPT / Gemini）。 */
  fullLabel: string;
  windows: AntigravityChannelQuotaWindowSummary[];
}

const ANTIGRAVITY_CHANNEL_META: Record<AntigravityQuotaChannel, { label: string; fullLabel: string }> = {
  thirdParty: { label: 'Claude', fullLabel: 'Claude / GPT' },
  gemini: { label: 'Gemini', fullLabel: 'Gemini' },
};

/** 剩余百分比着色语义（双端共用）：>30% 健康绿，11–30% 警示黄，≤10% 耗尽/危急红。 */
export function antigravityQuotaTone(percent: number): AntigravityQuotaTone {
  if (percent > 30) return 'ok';
  if (percent > 10) return 'warn';
  return 'err';
}

/**
 * 提取单个账号在设置页账号池展示的紧凑双通道 5h/7d 额度摘要（双端共用真源）。
 * - 通道固定按 `thirdParty → gemini` 排序；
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

  const byChannel = new Map<AntigravityQuotaChannel, Map<AntigravityQuotaWindowId, { percent: number; resetsAt?: number }>>();
  for (const bucket of windows) {
    if (!Number.isFinite(bucket.remainingFraction)) continue;
    const percent = Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100)));
    let channelMap = byChannel.get(bucket.channel);
    if (!channelMap) {
      channelMap = new Map();
      byChannel.set(bucket.channel, channelMap);
    }
    channelMap.set(bucket.window, {
      percent,
      ...(bucket.resetsAt !== undefined && Number.isFinite(bucket.resetsAt) ? { resetsAt: bucket.resetsAt } : {}),
    });
  }

  const out: AntigravityChannelQuotaSummary[] = [];
  for (const channel of ANTIGRAVITY_QUOTA_CHANNELS) {
    const channelMap = byChannel.get(channel);
    if (!channelMap || channelMap.size === 0) continue;
    const meta = ANTIGRAVITY_CHANNEL_META[channel];
    const items = [...channelMap.entries()]
      .sort((a, b) => ANTIGRAVITY_WINDOW_ORDER[a[0]] - ANTIGRAVITY_WINDOW_ORDER[b[0]])
      .map(([windowId, entry]) => ({
        window: windowId,
        percent: entry.percent,
        tone: antigravityQuotaTone(entry.percent),
        ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
      }));
    out.push({
      channel,
      label: meta.label,
      fullLabel: meta.fullLabel,
      windows: items,
    });
  }
  return out;
}

export interface AntigravityChannelBadgeWindow {
  window: AntigravityQuotaWindowId;
  percent: number;
  tone: AntigravityQuotaTone;
}

export interface AntigravityChannelBadge {
  channel?: AntigravityQuotaChannel;
  percent: number;
  tone: AntigravityQuotaTone;
  /** 该通道实测各时间窗剩余百分比（按 `5h → weekly` 排序；429 冷却期时省略以仅显示 0%）。 */
  windows?: AntigravityChannelBadgeWindow[];
  stale?: boolean;
}

/**
 * 读取指定通道的有效 429 冷却截止时刻：
 * 存在分通道 `cooldowns` 映射时严格按通道键读取（未命中的通道即为无冷却），
 * 仅在完全无 `cooldowns` 时回落旧版账户级 `cooldownUntil`（避免单通道冷却误伤另一通道）。
 */
function antigravityChannelCooldownUntil(
  account: Pick<AntigravityAccountView, 'cooldowns' | 'cooldownUntil'>,
  channel: AntigravityQuotaChannel,
): number | undefined {
  return account.cooldowns ? account.cooldowns[channel] : account.cooldownUntil;
}

/** 归一化菜单入口胶囊要展示的百分比片段（无细分窗口或冷却时回落单值）。 */
export function antigravityChannelBadgeWindows(
  badge: Pick<AntigravityChannelBadge, 'percent' | 'tone' | 'windows'>,
): readonly AntigravityChannelBadgeWindow[] {
  return badge.windows && badge.windows.length > 0
    ? badge.windows
    : [{ window: '5h', percent: badge.percent, tone: badge.tone }];
}

/**
 * 提取当前会话账号在 `+` 菜单胶囊上展示的当前模型通道余量（双端共用真源）：
 * - 已知模型所属通道时，只取该通道（不拿另一通道的满额误导当前模型）；缺通道则返回 undefined；
 * - 保留 5h / weekly 各自百分比与色阶供胶囊直显（`percent` 仍记木桶瓶颈 `min(5h, 7d)`）；
 * - 未知模型时取该号全部可用通道的最小木桶值对应通道；
 * - 若该通道处于 429 冷却期（cooldown），剩余百分比记为 0（红）且不输出窗口拆分；
 * - 受限 / 未登录 / 未验证或无有效读数时不展示百分比。
 */
export function antigravityAccountChannelBadge(
  pool: AntigravityAccountPoolSnapshot | undefined,
  currentSlot: AntigravityAccountSlotId | undefined,
  modelId: string | undefined,
  now = Date.now(),
): AntigravityChannelBadge | undefined {
  if (!pool || pool.cliMissing) return undefined;
  const multiAccount = antigravityMultiAccountSupported(pool);
  const visible = antigravityVisibleAccounts(pool);
  const targetSlot = multiAccount ? (currentSlot ?? pool.activeSlot ?? 1) : (visible[0]?.slot ?? 1);
  const account = visible.find((a) => a.slot === targetSlot);
  if (!account || account.configured === false) return undefined;
  if (account.status === 'restricted' || account.status === 'auth-required' || account.status === 'unverified') {
    return undefined;
  }
  const display = antigravityDisplayQuota(account, now);
  const summary = antigravityAccountQuotaSummary(account, now);
  if (summary.length === 0) return undefined;

  const channelBadgeState = (
    channel: AntigravityQuotaChannel,
    windows: readonly AntigravityChannelQuotaWindowSummary[],
  ): { percent: number; tone: AntigravityQuotaTone; windows?: AntigravityChannelBadgeWindow[] } => {
    const cdUntil = antigravityChannelCooldownUntil(account, channel);
    if (typeof cdUntil === 'number' && cdUntil > now) {
      return { percent: 0, tone: 'err' };
    }
    const percent = antigravityChannelBottleneckPercent(windows);
    return {
      percent,
      tone: antigravityQuotaTone(percent),
      windows: windows.map((w) => ({ window: w.window, percent: w.percent, tone: w.tone })),
    };
  };

  const modelChannel = modelId ? antigravityChannelForModel(modelId) : 'unknown';
  if (modelChannel !== 'unknown') {
    const matched = summary.find((c) => c.channel === modelChannel);
    if (!matched) return undefined;
    const state = channelBadgeState(matched.channel, matched.windows);
    return {
      channel: matched.channel,
      ...state,
      ...(display?.stale ? { stale: true } : {}),
    };
  }

  let weakest = channelBadgeState(summary[0]!.channel, summary[0]!.windows);
  for (let i = 1; i < summary.length; i += 1) {
    const candidate = channelBadgeState(summary[i]!.channel, summary[i]!.windows);
    if (candidate.percent < weakest.percent) weakest = candidate;
  }
  return {
    ...weakest,
    ...(display?.stale ? { stale: true } : {}),
  };
}

export interface AntigravityPoolChannelItem {
  channel: AntigravityQuotaChannel;
  /** 小窗紧凑短名（Claude / Gemini）。 */
  label: string;
  /** 悬浮提示完整通道名（Claude / GPT / Gemini）。 */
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
 * 聚合整个 Antigravity 账号池在今日用量悬浮小窗中的通道总油箱摘要：
 * - 单号先取木桶余量 `min(5h, 7d)`（受限/未认证或处于该通道 429 冷却的槽有效余量记 0）；
 * - 多账号按拥有该通道的已配置账号集合取均值（纯免费 Gemini 号不计入 Claude 分母）。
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

  const channels: AntigravityPoolChannelItem[] = [];
  for (const channel of ANTIGRAVITY_QUOTA_CHANNELS) {
    let totalAccounts = 0;
    let availableAccounts = 0;
    let sumPercent = 0;
    let singleActiveResetAt: number | undefined;
    let singleAccountWindows: AntigravityChannelQuotaWindowSummary[] | undefined;
    const unavailableRecoveries: number[] = [];

    for (const account of withQuota) {
      const q = displayQuotaOf(account);
      const byWin = new Map<AntigravityQuotaWindowId, { percent: number; resetsAt?: number }>();
      for (const w of q?.windows ?? []) {
        if (w.channel !== channel || !Number.isFinite(w.remainingFraction)) continue;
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
      const cdUntil = antigravityChannelCooldownUntil(account, channel);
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
    const resetsAt = multiAccount
      ? unavailableRecoveries.length > 0
        ? Math.min(...unavailableRecoveries)
        : undefined
      : availableAccounts > 0
        ? singleActiveResetAt
        : unavailableRecoveries[0];

    channels.push({
      channel,
      label: meta.label,
      fullLabel: meta.fullLabel,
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

const OMP_CHANNEL_ORDER: Record<string, number> = { claude: 0, gemini: 1, 'gemini-argon': 1 };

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

/** 通道紧凑短名（双端用量卡片行首展示：Claude / Gemini）。 */
export function ompChannelShortName(channel?: string, channelLabel?: string): string {
  if (channel === 'claude') return 'Claude';
  if (channel === 'gemini' || channel === 'gemini-argon') return 'Gemini';
  return channelLabel ?? (channel ? channel.toUpperCase() : 'Model');
}

/** 通道完整展示名（桌面端悬浮提示用：Claude / GPT、Gemini）。 */
export function ompChannelFullName(channel?: string, channelLabel?: string): string {
  if (channel === 'gemini-argon') return 'Gemini';
  if (channelLabel) return channelLabel;
  if (channel === 'claude') return 'Claude';
  if (channel === 'gemini') return 'Gemini';
  return channel ? channel.toUpperCase() : 'Model';
}

/**
 * 按通道分组 OmpQuotaWindow（不是按 family）：旧版 `gemini-argon` 一律并入 `gemini`；
 * 旧版投影无 channel 时回落 family。
 */
export function groupOmpQuotaWindows(windows: readonly OmpQuotaWindow[]): OmpAccountChannelGroup[] {
  const grouped: Record<string, OmpQuotaWindow[]> = {};
  for (const w of windows) {
    const raw: string = w.channel ?? w.family ?? 'claude';
    const c = raw === 'gemini-argon' ? 'gemini' : raw;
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

const ANTIGRAVITY_MERGE_EFFORT_ORDER: Record<string, number> = {
  off: -2,
  none: -1,
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
};

function sortMergedAntigravityEfforts(efforts: Iterable<string>): string[] {
  return [...efforts].sort(
    (a, b) => (ANTIGRAVITY_MERGE_EFFORT_ORDER[a] ?? 99) - (ANTIGRAVITY_MERGE_EFFORT_ORDER[b] ?? 99),
  );
}

/** 将请求思考档夹紧到目标账号槽明确支持的档位（沿档位阶梯取不高于请求的最高档；更低无候选则回落默认档或最低支持档）。 */
export function clampAntigravityEffort(
  requested: string | undefined,
  supported: readonly string[],
  defaultEffort?: string,
): string | undefined {
  if (!requested || supported.length === 0 || supported.includes(requested)) return requested;
  const sorted = sortMergedAntigravityEfforts(new Set(supported));
  const reqOrder = ANTIGRAVITY_MERGE_EFFORT_ORDER[requested];
  const lower =
    reqOrder === undefined
      ? undefined
      : sorted.filter((c) => (ANTIGRAVITY_MERGE_EFFORT_ORDER[c] ?? Infinity) <= reqOrder).at(-1);
  return lower ?? (defaultEffort && sorted.includes(defaultEffort) ? defaultEffort : sorted[0]);
}

function fillMissingCatalogField<K extends 'displayName' | 'description' | 'defaultEffort' | 'contextWindow'>(
  target: AntigravityCatalogModelView,
  source: AntigravityCatalogModelView,
  key: K,
): void {
  if (!target[key] && source[key]) target[key] = source[key];
}

/** 合并多份 Antigravity 模型目录（跨账号按归一化模型身份去重、保留 canonical slug、补全展示名与有序思考档位并集）。 */
export function mergeAntigravityCatalogModels(
  ...lists: ReadonlyArray<readonly AntigravityCatalogModelView[] | undefined>
): AntigravityCatalogModelView[] {
  const byKey = new Map<string, AntigravityCatalogModelView>();
  for (const list of lists) {
    for (const model of list ?? []) {
      const key = antigravityModelKey(model.slug);
      if (!key) continue;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...model, efforts: sortMergedAntigravityEfforts(new Set(model.efforts)) });
        continue;
      }
      // 若既有项是带 vendor 前缀或 effort 后缀的旧 slug，而新项更贴近 canonical 基名，保留更规范的 slug
      const merged: AntigravityCatalogModelView = {
        ...existing,
        slug: model.slug.trim().toLowerCase() === key ? model.slug : existing.slug,
        efforts: sortMergedAntigravityEfforts(new Set([...existing.efforts, ...model.efforts])),
      };
      fillMissingCatalogField(merged, model, 'displayName');
      fillMissingCatalogField(merged, model, 'description');
      fillMissingCatalogField(merged, model, 'defaultEffort');
      fillMissingCatalogField(merged, model, 'contextWindow');
      byKey.set(key, merged);
    }
  }
  return [...byKey.values()];
}

export type AntigravitySessionSwitchDisabledReason =
  | 'current'
  | 'restricted'
  | 'auth-required'
  | 'unverified'
  | 'pro-missing'
  | 'channel-missing'
  | 'model-unsupported';

export type AntigravityModelBlockReason = 'pro-missing' | 'channel-missing' | 'model-unsupported';

export interface AntigravityAccountModelAccessInput {
  modelId: string | undefined;
  modelDisplayName?: string;
  quota?: AntigravityAccountQuotaView;
  tier?: AntigravityAccountTierInfo;
  catalogModels?: readonly string[];
  usageModels?: Partial<Record<AntigravityQuotaChannel, readonly string[]>>;
  unavailableModels?: readonly string[];
  proDowngraded?: boolean;
}

/**
 * 判断单账号是否支持目标模型（双端切号列表与主进程手动校验共用真源）：
 * 1. 先查实时额度通道（缺 `thirdParty` → `pro-missing`，缺 `gemini` → `channel-missing`）；
 * 2. 有实测 ACP 目录时以目录为准；
 * 3. 再查本进程已观察到的 `unavailableModels` 与 `proDowngraded`；
 * 4. 无目录时有 `/usage` 同通道模型清单则做零硬编码词元匹配；
 * 5. 二者皆无且实时额度或 tier 坐实无 Pro 时按默认门禁拦截（`hydrogen`/`flash` 不拦截）。
 */
export function antigravityAccountModelBlockReason(
  input: AntigravityAccountModelAccessInput,
): AntigravityModelBlockReason | undefined {
  const modelId = input.modelId;
  if (!modelId) return undefined;
  const modelKey = antigravityModelKey(modelId);
  const channel = antigravityChannelForModel(modelId);
  const quota = input.quota && input.quota.windows.length > 0 ? input.quota : undefined;
  const hasPro = quota ? antigravityQuotaHasProChannels(quota) : undefined;
  const requiresPro = antigravityModelRequiresPro(modelId);
  const tierIsFree = classifyAntigravityTier(input.tier) === 'free';
  const proDenied = (): AntigravityModelBlockReason =>
    requiresPro && (hasPro === false || (hasPro !== true && tierIsFree)) ? 'pro-missing' : 'model-unsupported';

  if (quota && channel !== 'unknown' && antigravityQuotaLacksChannel(quota, channel)) {
    return channel === 'thirdParty' ? 'pro-missing' : 'channel-missing';
  }

  if (input.catalogModels && input.catalogModels.length > 0 && modelKey) {
    const supported = input.catalogModels.some((slug) => antigravityModelKey(slug) === modelKey);
    if (!supported) return proDenied();
    if (input.unavailableModels?.some((slug) => antigravityModelKey(slug) === modelKey)) {
      return 'model-unsupported';
    }
    return undefined;
  }

  if (modelKey && input.unavailableModels?.some((slug) => antigravityModelKey(slug) === modelKey)) {
    return proDenied();
  }
  if (input.proDowngraded && channel === 'thirdParty') {
    return 'pro-missing';
  }

  const hasUsageChannelList =
    quota !== undefined && channel !== 'unknown' && Boolean(input.usageModels?.[channel]?.length);
  if (hasUsageChannelList) {
    if (antigravityUsageModelsInclude(input.usageModels, channel, modelId, input.modelDisplayName)) {
      return undefined;
    }
    return proDenied();
  }

  if (requiresPro && (hasPro === false || (hasPro !== true && tierIsFree))) {
    return 'pro-missing';
  }
  return undefined;
}

export interface AntigravitySessionSwitchOption {
  slot: AntigravityAccountSlotId;
  email?: string;
  status: AntigravityAccountView['status'];
  current: boolean;
  /** true = 该账号可作为当前对话手动切号的目标；false = 当前槽或凭据/Pro 权限不可用。 */
  selectable: boolean;
  /** 是否拥有 Pro 专属额度通道（thirdParty）；undefined = 尚未查回额度，未知。 */
  hasPro: boolean | undefined;
  /** 当前模型要求 Pro，且 `/usage` 已坐实该账号仅含免费通道。 */
  proMissingForModel: boolean;
  /** 当前账号缺少目标模型所需的细分额度通道（如仅有 thirdParty 却在跑 gemini 模型）。 */
  channelMissingForModel?: boolean;
  disabledReason?: AntigravitySessionSwitchDisabledReason;
  quotaSummary: AntigravityChannelQuotaSummary[];
  /** 展示用额度采集时间（含 24h 内参考缓存）。 */
  quotaQueriedAt?: number;
  /** true = 该账号当前展示的是超出 30m 实时窗的参考缓存。 */
  quotaStale?: boolean;
}

function buildSessionAccountOption(
  account: AntigravityAccountView,
  resolvedCurrent: AntigravityAccountSlotId,
  modelId: string | undefined,
  modelDisplayName: string | undefined,
  now: number,
): AntigravitySessionSwitchOption {
  const current = account.slot === resolvedCurrent;
  const display = antigravityDisplayQuota(account, now);
  const quota = display && !display.stale ? display.quota : undefined;
  const hasPro = quota && quota.windows.length > 0 ? antigravityQuotaHasProChannels(quota) : undefined;
  const blockReason = antigravityAccountModelBlockReason({
    modelId,
    modelDisplayName,
    quota,
    tier: account.tier,
    catalogModels: account.catalogModels,
    usageModels: account.usageModels,
    unavailableModels: account.unavailableModels,
  });
  const proMissingForModel = blockReason === 'pro-missing';
  const channelMissingForModel = blockReason === 'channel-missing';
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
  } else if (blockReason) {
    disabledReason = blockReason;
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
}

export interface AntigravitySessionSwitchOptionsArg {
  now?: number;
  modelDisplayName?: string;
}

function resolveSwitchOptionsArg(arg: number | AntigravitySessionSwitchOptionsArg | undefined): {
  now: number;
  modelDisplayName: string | undefined;
} {
  if (typeof arg === 'number') return { now: arg, modelDisplayName: undefined };
  return { now: arg?.now ?? Date.now(), modelDisplayName: arg?.modelDisplayName };
}

/**
 * 派生单会话手动切号候选项（双端 `+` 菜单共用真源）。
 * - 非多账号平台只返回空列表（调用方据此隐藏切号入口）；
 * - 排序：始终按槽位号升序排列（与设置页一致，不因 30m 参考缓存、当前绑定或禁用状态重排导致列表跳位）；
 * - 依据实测 ACP 目录、`/usage` 分组模型清单与实时通道权限禁选不兼容账号（过期参考读数不锁死切号）。
 */
export function antigravitySessionSwitchOptions(
  pool: AntigravityAccountPoolSnapshot | undefined,
  currentSlot: AntigravityAccountSlotId | undefined,
  modelId: string | undefined,
  nowOrOptions?: number | AntigravitySessionSwitchOptionsArg,
): AntigravitySessionSwitchOption[] {
  if (!antigravityMultiAccountSupported(pool) || !pool) return [];
  const resolvedCurrent = currentSlot ?? pool.activeSlot;
  const { now, modelDisplayName } = resolveSwitchOptionsArg(nowOrOptions);
  const options = antigravityVisibleAccounts(pool).map((account) =>
    buildSessionAccountOption(account, resolvedCurrent, modelId, modelDisplayName, now),
  );
  return options.sort((a, b) => a.slot - b.slot);
}

export const ANTIGRAVITY_CHANNEL_DOT_CLASS: Record<AntigravityQuotaChannel, string> = {
  thirdParty: 'bg-amber-500',
  gemini: 'bg-blue-500',
};

export const ANTIGRAVITY_TONE_TEXT_CLASS: Record<AntigravityQuotaTone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  err: 'text-err',
};

export const ANTIGRAVITY_DISABLED_REASON_I18N: Record<
  Exclude<AntigravitySessionSwitchDisabledReason, 'current'>,
  | 'antigravitySessionSwitchProMissing'
  | 'antigravitySessionSwitchChannelMissing'
  | 'antigravitySessionSwitchModelUnsupported'
  | 'antigravityAccountRestricted'
  | 'antigravityAccountAuthRequired'
  | 'antigravityAccountUnverified'
> = {
  'pro-missing': 'antigravitySessionSwitchProMissing',
  'channel-missing': 'antigravitySessionSwitchChannelMissing',
  'model-unsupported': 'antigravitySessionSwitchModelUnsupported',
  restricted: 'antigravityAccountRestricted',
  'auth-required': 'antigravityAccountAuthRequired',
  unverified: 'antigravityAccountUnverified',
};

/** 账号邮箱展示归一化（去掉常见 `@gmail.com` 后缀，保留其余域名）。 */
export function formatAntigravityAccountEmail(email: string | undefined): string | undefined {
  const trimmed = email?.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/@gmail\.com$/i, '');
  return stripped || trimmed;
}

/** 格式化 Antigravity 账号展示标识（如 `#3 (user@example.com)`，无邮箱时为 `#3`）。 */
export function formatAntigravityAccountLabel(
  slot: AntigravityAccountSlotId,
  email?: string,
): string {
  const trimmed = email?.trim();
  return trimmed ? `#${slot} (${trimmed})` : `#${slot}`;
}

/** 该账号槽位是否允许在对话界面点击「刷新此账号额度」。 */
export function antigravityRefreshableAccount(
  opt: Pick<AntigravitySessionSwitchOption, 'status' | 'disabledReason'>,
): boolean {
  const blocked = (v: string | undefined): boolean =>
    v === 'unverified' || v === 'restricted' || v === 'auth-required';
  return !blocked(opt.status) && !blocked(opt.disabledReason);
}

/** 解析当前对话实际归属的账号槽位（多账号取会话槽→激活槽→1，单账号取唯一可见槽）。 */
export function antigravityResolvedSessionSlot(
  pool: AntigravityAccountPoolSnapshot | undefined,
  sessionSlot: AntigravityAccountSlotId | undefined,
): AntigravityAccountSlotId {
  if (antigravityMultiAccountSupported(pool)) {
    return sessionSlot ?? pool?.activeSlot ?? 1;
  }
  return antigravityVisibleAccounts(pool)[0]?.slot ?? 1;
}

export const ANTIGRAVITY_QUOTA_COUNTDOWN_MAX_PERCENT = 30;

/** 计算单条通道木桶瓶颈余量（5h 与 7d 必须同时够用，取 `min(5h, 7d)`）。 */
export function antigravityChannelBottleneckPercent(
  windows: readonly Pick<AntigravityChannelQuotaWindowSummary, 'percent'>[],
): number {
  return windows.length > 0 ? Math.min(...windows.map((w) => w.percent)) : 0;
}

export interface AntigravityQuotaWindowViewLine {
  window: AntigravityQuotaWindowId;
  label: string;
  percent: number;
  tone: AntigravityQuotaTone;
  resetsText?: string;
}

export interface AntigravityQuotaChannelViewLine {
  key: string;
  dotClass: string;
  label: string;
  highlight: boolean;
  percent: number;
  tone: AntigravityQuotaTone;
  resetsText?: string;
  windows: AntigravityQuotaWindowViewLine[];
}

function pickLowQuotaResetsAt(windows: readonly AntigravityChannelQuotaWindowSummary[]): number | undefined {
  const candidates = windows.filter(
    (w) => w.percent <= ANTIGRAVITY_QUOTA_COUNTDOWN_MAX_PERCENT && w.resetsAt !== undefined,
  );
  if (candidates.length === 0) return undefined;
  const zeroWeekly = candidates.find((w) => w.window === 'weekly' && w.percent === 0);
  if (zeroWeekly) return zeroWeekly.resetsAt;
  const zeroAny = candidates.find((w) => w.percent === 0);
  if (zeroAny) return zeroAny.resetsAt;
  let lowest = candidates[0]!;
  for (const w of candidates) {
    if (w.percent < lowest.percent) lowest = w;
  }
  return lowest.resetsAt;
}

/**
 * 将账号通道额度摘要转换为跨端菜单通道与 5h/7d 窗口明细视图模型：
 * - 通道级 `percent` 取木桶瓶颈 `min(5h, 7d)`（供搜索摘要/兼容回退与单值对比）；
 * - `windows` 保留每个窗口（`5h` / `weekly`）各自的剩余百分比、色阶及恢复倒计时（有未来 `resetsAt` 即展示）。
 */
export function antigravityQuotaSummaryChannels(
  summary: readonly AntigravityChannelQuotaSummary[],
  activeChannel: AntigravityQuotaModelChannel,
  formatResets: (resetsAt?: number) => string | undefined,
  formatWindowLabel: (win: AntigravityQuotaWindowId) => string = (w) => (w === 'weekly' ? '7d' : '5h'),
): AntigravityQuotaChannelViewLine[] {
  return summary.map((q) => {
    const percent = antigravityChannelBottleneckPercent(q.windows);
    const resetsText = formatResets(pickLowQuotaResetsAt(q.windows));
    const windows: AntigravityQuotaWindowViewLine[] = q.windows.map((w) => {
      const winResetsText = formatResets(w.resetsAt);
      return {
        window: w.window,
        label: formatWindowLabel(w.window),
        percent: w.percent,
        tone: w.tone,
        ...(winResetsText ? { resetsText: winResetsText } : {}),
      };
    });
    return {
      key: q.channel,
      dotClass: ANTIGRAVITY_CHANNEL_DOT_CLASS[q.channel],
      label: q.label,
      highlight: activeChannel !== 'unknown' && q.channel === activeChannel,
      percent,
      tone: antigravityQuotaTone(percent),
      ...(resetsText ? { resetsText } : {}),
      windows,
    };
  });
}

/**
 * 派生对话内账号查看/切号列表（覆盖单账号只读检查与多账号切换，双端共用真源）：
 * - 多账号平台直接复用 `antigravitySessionSwitchOptions`（始终按槽位升序排列）；
 * - 单账号平台（且本机已装 agy）返回默认账号只读项供对话中查看 5h/7d 余额与刷新。
 */
export function antigravitySessionInspectOptions(
  pool: AntigravityAccountPoolSnapshot | undefined,
  currentSlot: AntigravityAccountSlotId | undefined,
  modelId: string | undefined,
  nowOrOptions?: number | AntigravitySessionSwitchOptionsArg,
): AntigravitySessionSwitchOption[] {
  if (!pool || pool.cliMissing) return [];
  if (antigravityMultiAccountSupported(pool)) {
    return antigravitySessionSwitchOptions(pool, currentSlot, modelId, nowOrOptions);
  }
  const primary = antigravityVisibleAccounts(pool)[0];
  if (!primary) return [];
  const { now, modelDisplayName } = resolveSwitchOptionsArg(nowOrOptions);
  return [buildSessionAccountOption(primary, primary.slot, modelId, modelDisplayName, now)];
}
