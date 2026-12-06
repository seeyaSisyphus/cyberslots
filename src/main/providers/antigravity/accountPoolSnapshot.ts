/**
 * accountPoolSnapshot —— Antigravity 账号池快照投影、刷新失败/成功视图归一。
 * 从 accountPool.ts 抽出。
 */
import {
  antigravityChannelForModel,
  antigravityModelKey,
  antigravityModelRequiresPro,
  antigravityQuotaLacksProChannels,
  classifyAntigravityTier,
  isAntigravityWeeklyOnlyFreeQuota,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountTierInfo,
  type AntigravityAccountView,
  type AntigravityCatalogModelView,
  type AntigravityLoginView,
  type AntigravityQuotaChannel as KnownQuotaChannel,
} from '@shared/antigravity';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { antigravityDiagnostic as diagnostic } from '../../engine/antigravity/antigravityProtocol';
import { antigravityCliMissing, antigravityCliMissingMessage } from '../../engine/antigravity/resolveAntigravity';
import type { AntigravityLoginProcess } from './accountLogin';
import { classifyAntigravityAccountError } from './antigravityQuota';
import { quotaIsCurrent, type PoolState } from './accountPoolStore';

export type SharedCredentialAction = 'add' | 'remove' | 'select' | 'query' | 'login' | 'start';

const SHARED_CREDENTIAL_TEXT: Record<SharedCredentialAction, () => string> = {
  add: () => L(
    '当前 agy 使用系统共享凭据，不支持新增独立账号槽位',
    'agy currently uses shared system credentials; adding isolated account slots is not supported',
  ),
  remove: () => L(
    '当前 agy 使用系统共享凭据，不支持移除备用槽',
    'agy currently uses shared system credentials; removing backup slots is not supported',
  ),
  select: () => L(
    '当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止选择',
    'agy currently uses shared system credentials; backup slot is not a verified isolated account',
  ),
  query: () => L(
    '当前 agy 使用系统共享凭据，此槽不是已验证的独立账号',
    'agy currently uses shared system credentials; this slot is not a verified isolated account',
  ),
  login: () => L(
    '当前 agy 使用系统共享凭据，备用槽登录会覆盖默认账号，已阻止以避免串号',
    'agy currently uses shared system credentials; logging into a backup slot would overwrite the default account, blocked to prevent cross-account contamination',
  ),
  start: () => L(
    '当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止启动以避免串号',
    'agy currently uses shared system credentials and the backup slot is not a verified isolated account; startup was blocked to prevent cross-account contamination',
  ),
};

/** 账号池已关闭时的统一错误文案。 */
export function poolClosedText(): string {
  return L('账号池已关闭', 'Account pool is closed');
}

/** 构造“账号池已关闭”错误实例。 */
export function poolClosedError(): Error {
  return new Error(poolClosedText());
}

/** 构造查询被更新请求取代时的错误视图。 */
export function supersededView(slot: AntigravityAccountSlotId): AntigravityAccountView {
  return {
    slot,
    isolated: slot !== 1,
    status: 'error',
    error: L('额度查询已被更新请求取代', 'Quota query superseded by a newer request'),
  };
}

/** 当前使用系统共享凭据时按动作返回统一的拒绝文案。 */
export function sharedCredentialSlotText(kind: SharedCredentialAction): string {
  return SHARED_CREDENTIAL_TEXT[kind]();
}

export function computeAccountStatus(input: {
  slot: AntigravityAccountSlotId;
  configured: boolean;
  view: AntigravityAccountView | undefined;
  missingCliError: string | undefined;
  credentialIsolated: boolean;
  loggedOut: boolean;
  restricted: boolean;
}): AntigravityAccountView['status'] {
  if (!input.credentialIsolated) return 'unverified';
  if (input.loggedOut) return 'auth-required';
  if (input.restricted) return 'restricted';
  if (input.missingCliError) return 'error';
  if (input.view?.status === 'restricted') return 'unknown';
  return input.view?.status ?? (input.configured ? 'unknown' : 'auth-required');
}

export function buildAccountPoolSnapshot(input: {
  now: number;
  cliPath: string | undefined;
  state: PoolState;
  managedSlots: readonly AntigravityAccountSlotId[];
  views: Map<AntigravityAccountSlotId, AntigravityAccountView>;
  loggedOut: Set<AntigravityAccountSlotId>;
  logins: Map<AntigravityAccountSlotId, AntigravityLoginProcess>;
  queriedAt: number;
  refreshing: boolean;
  credentialIsolated: (slot: AntigravityAccountSlotId) => boolean;
  hasStoredCredentials: (slot: AntigravityAccountSlotId) => boolean;
  restricted: (slot: AntigravityAccountSlotId) => boolean;
  accountEmail: (slot: AntigravityAccountSlotId) => string | undefined;
}): AntigravityAccountPoolSnapshot {
  const cliMissing = antigravityCliMissing(input.cliPath);
  const cliMissingError = cliMissing ? antigravityCliMissingMessage(input.cliPath) : undefined;
  return {
    activeSlot: input.state.activeSlot,
    multiAccountSupported: input.credentialIsolated(2),
    accounts: input.managedSlots.map((slot) => {
      const persisted = input.state.accounts[slot];
      const configured = input.hasStoredCredentials(slot);
      const view = input.views.get(slot);
      const email = configured ? input.accountEmail(slot) : undefined;
      const storedQuota = view?.quota;
      const quota = storedQuota && quotaIsCurrent(storedQuota, input.now) ? storedQuota : undefined;
      const missingCliError = configured && quota === undefined ? cliMissingError : undefined;
      const login = input.logins.get(slot)?.state ?? view?.login;
      return {
        slot,
        isolated: slot !== 1,
        configured,
        ...(email ? { email } : {}),
        status: computeAccountStatus({
          slot,
          configured,
          view,
          missingCliError,
          credentialIsolated: input.credentialIsolated(slot),
          loggedOut: input.loggedOut.has(slot),
          restricted: input.restricted(slot),
        }),
        ...(quota ? { quota: { ...quota, windows: quota.windows.map((window) => ({ ...window })) } } : {}),
        ...(view?.error && !(slot > 1 && !configured && input.loggedOut.has(slot))
          ? { error: view.error }
          : missingCliError
            ? { error: missingCliError }
            : {}),
        ...(persisted?.cooldownUntil ? { cooldownUntil: persisted.cooldownUntil } : {}),
        ...(persisted?.cooldowns ? { cooldowns: { ...persisted.cooldowns } } : {}),
        ...(login ? { login: { ...login } } : {}),
      };
    }),
    queriedAt: input.queriedAt,
    refreshing: input.refreshing,
    ...(cliMissing ? { cliMissing: true } : {}),
  };
}

export function buildFailedAccountView(input: {
  slot: AntigravityAccountSlotId;
  error: unknown;
  now: number;
  state: PoolState;
  views: Map<AntigravityAccountSlotId, AntigravityAccountView>;
  loggedOut: Set<AntigravityAccountSlotId>;
  hasStoredCredentials: (slot: AntigravityAccountSlotId) => boolean;
  markAuthRequired: (slot: AntigravityAccountSlotId) => void;
  persist: () => void;
}): AntigravityAccountView {
  const kind = classifyAntigravityAccountError(diagnostic(input.error));
  if (kind === 'restricted') {
    input.state.accounts[input.slot] = { ...input.state.accounts[input.slot], restrictedAt: input.now };
    log.warn('engine.antigravity', 'account restricted', { slot: input.slot });
  }
  const unconfiguredIsolatedAuth =
    kind === 'auth-required' && input.slot > 1 && !input.hasStoredCredentials(input.slot);
  if (kind === 'auth-required') {
    if (unconfiguredIsolatedAuth) {
      input.loggedOut.add(input.slot);
      input.state.accounts[input.slot] = {
        ...input.state.accounts[input.slot],
        authRequiredAt: input.now,
        loggedOutAt: input.now,
      };
      input.persist();
      log.warn('engine.antigravity', 'unconfigured slot failed auth; marked logged-out', { slot: input.slot });
    } else {
      input.markAuthRequired(input.slot);
    }
  }
  const previous = input.views.get(input.slot);
  const previousQuota = previous?.quota;
  const retainedQuota = previousQuota && quotaIsCurrent(previousQuota, input.now) ? previousQuota : undefined;
  const view: AntigravityAccountView = {
    slot: input.slot,
    isolated: input.slot !== 1,
    status: kind === 'restricted' ? 'restricted' : kind === 'auth-required' ? 'auth-required' : 'error',
    ...(!unconfiguredIsolatedAuth ? { error: diagnostic(input.error) } : {}),
    ...(retainedQuota ? { quota: retainedQuota } : {}),
  };
  input.views.set(input.slot, view);
  if (kind === 'restricted') input.persist();
  return view;
}

export interface AntigravitySessionSlotResolverPool {
  readonly activeSlot: AntigravityAccountSlotId;
  credentialIsolated(slot: AntigravityAccountSlotId): boolean;
  isSlotUsable(slot: AntigravityAccountSlotId): boolean;
  hasRestrictedSlot(): boolean;
  isSlotModelUnavailable(slot: AntigravityAccountSlotId, modelId: string): boolean;
  catalogSupportForSlot(slot: AntigravityAccountSlotId, modelId: string): 'yes' | 'no' | 'unknown';
  hasConfirmedModelSlot(modelId: string, excludeSlot?: AntigravityAccountSlotId): boolean;
  pickBalancedSlot(options?: {
    modelId?: string;
    preferredSlot?: AntigravityAccountSlotId;
    excludeSlot?: AntigravityAccountSlotId;
    requireCatalogConfirmed?: boolean;
    recordLease?: boolean;
  }): AntigravityAccountSlotId | undefined;
  pickUsableSlot(options?: {
    excludeSlot?: AntigravityAccountSlotId;
    modelId?: string;
    requireCatalogConfirmed?: boolean;
  }): AntigravityAccountSlotId | undefined;
}

/**
 * 为会话启动解析实际绑定的 Antigravity 账号槽位：
 * - 已显式指定 `slot`：槽可用则沿用；不可用（已删/登出/受限）且未触发 403 全池熔断时按 `modelId` 回退到可用槽；
 * - 未显式指定 `slot`：
 *   1. 若存在 403/ToS 受限槽（全池熔断），严禁跨槽自动路由兜底，直接沿用 `activeSlot`；
 *   2. 活跃槽显式三态：`yes` 保留活跃槽；`no`（或额度/Pro 不足）重调度到支持槽；
 *      `unknown` 仅在全池无其他明确 `yes` 槽时保留活跃槽，有其他健康隔离槽明确 `yes` 时优先调度过去（纯读缓存不唤醒备用槽）。
 */
export function hasRestrictedAntigravitySlot(
  slots: readonly AntigravityAccountSlotId[],
  isLoggedOut: (slot: AntigravityAccountSlotId) => boolean,
  credentialIsolated: (slot: AntigravityAccountSlotId) => boolean,
  isRestricted: (slot: AntigravityAccountSlotId) => boolean,
): boolean {
  return slots.some((s) => !isLoggedOut(s) && credentialIsolated(s) && isRestricted(s));
}

export function hasConfirmedAntigravityModelSlot(
  slots: readonly AntigravityAccountSlotId[],
  excludeSlot: AntigravityAccountSlotId | undefined,
  isSlotUsable: (slot: AntigravityAccountSlotId) => boolean,
  catalogSupport: (slot: AntigravityAccountSlotId) => 'yes' | 'no' | 'unknown',
  isSlotModelUnavailable: (slot: AntigravityAccountSlotId) => boolean,
): boolean {
  return slots.some(
    (s) =>
      s !== excludeSlot &&
      isSlotUsable(s) &&
      catalogSupport(s) === 'yes' &&
      !isSlotModelUnavailable(s),
  );
}

/** 实时 `/usage` 明确不含 Pro 通道时，检测缓存目录是否仍残留 Pro/thirdParty 旧条目（跨重启降级 Pro→Free 时立即清旧缓存）。 */
export function shouldInvalidateCatalogOnLiveQuota(
  catalog:
    | {
        models: readonly Pick<AntigravityCatalogModelView, 'slug'>[];
        tier?: AntigravityAccountTierInfo;
      }
    | undefined,
  quota: AntigravityAccountQuotaView,
  standaloneTier?: AntigravityAccountTierInfo,
): boolean {
  if (!antigravityQuotaLacksProChannels(quota)) return false;
  if (catalog?.models.some((m) => antigravityChannelForModel(m.slug) === 'thirdParty')) return true;
  if (!isAntigravityWeeklyOnlyFreeQuota(quota)) return false;
  if (catalog?.models.some((m) => antigravityModelRequiresPro(m.slug))) return true;
  const tierKind = classifyAntigravityTier(catalog?.tier ?? standaloneTier);
  return tierKind === 'pro' || tierKind === 'ultra' || tierKind === 'enterprise';
}

export function resolveSessionAccountSlot(
  pool: AntigravitySessionSlotResolverPool,
  requested: AntigravityAccountSlotId | undefined,
  rawModelId: string | undefined,
): AntigravityAccountSlotId {
  if (requested !== undefined && requested > 1 && !pool.credentialIsolated(requested)) {
    throw new Error(sharedCredentialSlotText('start'));
  }
  const modelId = rawModelId?.trim() || undefined;
  if (requested !== undefined) {
    if (pool.isSlotUsable(requested)) return requested;
    // 403/ToS 全池熔断下禁止从不可用已绑槽跨号绕过熔断
    const fallback = pool.hasRestrictedSlot()
      ? undefined
      : pool.pickUsableSlot({ excludeSlot: requested, modelId });
    if (fallback === undefined) {
      throw new Error(
        L(
          `Antigravity 账号槽 ${requested} 不可用或已被移除，且没有其他可用账号`,
          `Antigravity account slot ${requested} is unavailable or was removed, and no other usable accounts are available`,
        ),
      );
    }
    return fallback;
  }
  const active = pool.activeSlot;
  // 403 / ToS 受限全池熔断：禁止在未显式绑槽启动路径借道 pickUsableSlot 跨号绕过熔断。
  if (pool.hasRestrictedSlot()) return active;
  const activeUsable = pool.isSlotUsable(active);
  if (!activeUsable) {
    return pool.pickUsableSlot({ modelId }) ?? active;
  }
  if (!modelId) return active;
  const activeLacksModel = pool.isSlotModelUnavailable(active, modelId);
  const activeSupport = pool.catalogSupportForSlot(active, modelId);
  const activeUnknownYieldsToConfirmed =
    !activeLacksModel && activeSupport === 'unknown' && pool.hasConfirmedModelSlot(modelId, active);
  if (!activeLacksModel && !activeUnknownYieldsToConfirmed) return active;

  const isAcceptableTarget = (candidate: AntigravityAccountSlotId): boolean => {
    if (pool.isSlotModelUnavailable(candidate, modelId)) return false;
    return !activeUnknownYieldsToConfirmed || pool.catalogSupportForSlot(candidate, modelId) === 'yes';
  };
  const balanced = pool.pickBalancedSlot({
    modelId,
    preferredSlot: active,
    ...(activeUnknownYieldsToConfirmed ? { excludeSlot: active, requireCatalogConfirmed: true } : {}),
    recordLease: false,
  });
  if (balanced !== undefined && isAcceptableTarget(balanced)) return balanced;
  // 仅因当前槽目录冷态（unknown）向已实证槽让位时，若全部实证槽均在冷却/耗尽/登录中，保留健康的 active 槽，不降级路由到冷却/耗尽槽
  if (activeUnknownYieldsToConfirmed) return active;
  const usable = pool.pickUsableSlot({
    excludeSlot: active,
    modelId,
  });
  return usable !== undefined && isAcceptableTarget(usable) ? usable : active;
}

export function buildAccountSnapshotCatalogExtras(params: {
  blockedAccount: boolean;
  catalog: { models: readonly Pick<AntigravityCatalogModelView, 'slug'>[]; tier?: AntigravityAccountTierInfo } | undefined;
  standaloneTier: AntigravityAccountTierInfo | undefined;
  quota: AntigravityAccountQuotaView | undefined;
  rawUsageModels: Partial<Record<KnownQuotaChannel, string[]>> | undefined;
  rawUnavailable: ReadonlySet<string> | undefined;
  viewError: string | undefined;
  suppressUnconfiguredError: boolean;
  missingCliError: string | undefined;
  cooldownUntil: number | undefined;
  cooldowns: Partial<Record<KnownQuotaChannel, number>> | undefined;
  login: AntigravityLoginView | undefined;
}): Pick<
  AntigravityAccountPoolSnapshot['accounts'][number],
  'error' | 'cooldownUntil' | 'cooldowns' | 'login' | 'tier' | 'catalogModels' | 'usageModels' | 'unavailableModels'
> {
  const tier = !params.blockedAccount ? (params.catalog?.tier ?? params.standaloneTier) : undefined;
  const catalogModels =
    !params.blockedAccount && params.catalog && params.catalog.models.length > 0
      ? [...new Set(params.catalog.models.map((m) => antigravityModelKey(m.slug)).filter(Boolean))]
      : undefined;
  const rawUsageModels = !params.blockedAccount && params.quota ? params.rawUsageModels : undefined;
  const usageModels: Partial<Record<KnownQuotaChannel, string[]>> | undefined =
    rawUsageModels && Object.keys(rawUsageModels).length > 0
      ? Object.fromEntries(Object.entries(rawUsageModels).map(([ch, list]) => [ch, [...(list ?? [])]]))
      : undefined;
  const rawUnavailable = !params.blockedAccount ? params.rawUnavailable : undefined;
  const unavailableModels = rawUnavailable && rawUnavailable.size > 0 ? [...rawUnavailable] : undefined;
  const error =
    params.viewError && !params.suppressUnconfiguredError ? params.viewError : params.missingCliError;
  return {
    ...(error ? { error } : {}),
    ...(params.cooldownUntil ? { cooldownUntil: params.cooldownUntil } : {}),
    ...(params.cooldowns ? { cooldowns: { ...params.cooldowns } } : {}),
    ...(params.login ? { login: { ...params.login } } : {}),
    ...(tier ? { tier } : {}),
    ...(catalogModels && catalogModels.length > 0 ? { catalogModels } : {}),
    ...(usageModels && Object.keys(usageModels).length > 0 ? { usageModels } : {}),
    ...(unavailableModels ? { unavailableModels } : {}),
  };
}
