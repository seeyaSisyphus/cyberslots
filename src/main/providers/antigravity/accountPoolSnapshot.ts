/**
 * accountPoolSnapshot —— Antigravity 账号池快照投影、刷新失败/成功视图归一。
 * 从 accountPool.ts 抽出。
 */
import type {
  AntigravityAccountPoolSnapshot,
  AntigravityAccountSlotId,
  AntigravityAccountView,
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
