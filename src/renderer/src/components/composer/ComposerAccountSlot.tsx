import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import { accountPoolKind, type AccountPoolKind } from '@shared/engines';
import type { SessionMeta } from '@shared/types';

import {
  AntigravityAccountSubmenu,
  AntigravityAddMenuRow,
  useAntigravityMenuPool,
} from './AntigravityAccountMenu';

export interface ComposerAccountSlotState {
  poolKind: AccountPoolKind;
  pool: AntigravityAccountPoolSnapshot | undefined;
  refreshing: boolean;
  refresh: (force?: boolean) => Promise<void>;
  switching: boolean;
  switchingLabel: string | undefined;
}

/**
 * 统一账号槽位端口（通过 `@shared/engines` 清单能力 `accountPoolKind` 分发，
 * 避免 `Composer.tsx` 直接依赖具体引擎 UI 子模块）。
 */
export function useComposerAccountSlot(
  meta: SessionMeta | undefined,
  menuOpen: boolean,
  sessionId?: string,
): ComposerAccountSlotState {
  const poolKind = accountPoolKind(meta?.engine);
  const state = useAntigravityMenuPool(
    poolKind === 'antigravity',
    menuOpen,
    meta?.antigravityAccountSlot,
    sessionId ?? meta?.id,
  );
  return {
    poolKind,
    pool: state.pool,
    refreshing: state.refreshing,
    refresh: state.refresh,
    switching: state.switching,
    switchingLabel: state.switchingLabel,
  };
}

export function ComposerAccountAddMenuRow({
  meta,
  poolKind,
  pool,
  onOpenAccounts,
}: {
  meta: SessionMeta | undefined;
  poolKind: AccountPoolKind;
  pool: AntigravityAccountPoolSnapshot | undefined;
  onOpenAccounts: () => void;
}): JSX.Element | null {
  if (poolKind !== 'antigravity') return null;
  return (
    <AntigravityAddMenuRow
      meta={meta}
      pool={pool}
      onOpenAccounts={onOpenAccounts}
    />
  );
}

export function ComposerAccountSubmenu({
  sessionId,
  meta,
  poolKind,
  pool,
  refreshing,
  onRefresh,
  onBack,
  onClose,
}: {
  sessionId: string;
  meta: SessionMeta | undefined;
  poolKind: AccountPoolKind;
  pool: AntigravityAccountPoolSnapshot | undefined;
  refreshing: boolean;
  onRefresh: () => Promise<void>;
  onBack: () => void;
  onClose: () => void;
}): JSX.Element | null {
  if (poolKind !== 'antigravity') return null;
  return (
    <AntigravityAccountSubmenu
      sessionId={sessionId}
      meta={meta}
      pool={pool}
      refreshing={refreshing}
      onRefresh={onRefresh}
      onBack={onBack}
      onClose={onClose}
    />
  );
}
