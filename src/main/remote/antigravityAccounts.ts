import { join } from 'node:path';

import { app } from 'electron';

import {
  antigravityMultiAccountSupported,
  isAntigravityAccountSlot,
  mergeAntigravityCatalogModels,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';

import { antigravityAccountPool } from '../providers/antigravity/accountPool';
import { getAntigravityCatalog } from '../engine/antigravity/antigravityCatalog';
import { warmAntigravityCatalog, antigravityCatalogSnapshotFromProbe } from '../engine/antigravity/antigravityCatalogProbe';
import { RemoteError } from './deviceRegistry';
import { log } from '../log/logger';

function slotOf(value: unknown): AntigravityAccountSlotId {
  if (!isAntigravityAccountSlot(value)) throw new RemoteError(-32602, 'invalid_params');
  return value;
}

export function antigravityAccountRpc(method: string, params: Record<string, unknown>, cliPath?: string): Promise<AntigravityAccountPoolSnapshot> | AntigravityAccountPoolSnapshot | undefined {
  if (!method.startsWith('antigravity.account')) return undefined;
  return Promise.resolve().then(() => {
    const pool = antigravityAccountPool({ rootDir: join(app.getPath('userData'), 'antigravity'), cliPath });
    const slot = method === 'antigravity.accounts' || method === 'antigravity.accountAdd' ? undefined : slotOf(params.slot);
    log.info('engine.antigravity', 'account RPC', { method, slot });
    switch (method) {
      case 'antigravity.accounts': {
        const prioritySlot = isAntigravityAccountSlot(params.prioritySlot) ? params.prioritySlot : undefined;
        return pool.queryAll(
          params.refresh === true,
          false,
          prioritySlot !== undefined ? { prioritySlot } : undefined,
        );
      }
      case 'antigravity.accountRefresh': return pool.refreshSlot(slot!);
      case 'antigravity.accountAdd': return pool.addSlot();
      case 'antigravity.accountRemove': return pool.removeSlot(slot!);
      case 'antigravity.accountSelect': return pool.setActiveSlot(slot!);
      case 'antigravity.accountLogin': return pool.login(slot!);
      case 'antigravity.accountAuthSubmit':
        if (typeof params.input !== 'string') throw new RemoteError(-32602, 'invalid_params');
        return pool.submitLogin(slot!, params.input);
      case 'antigravity.accountLoginCancel': return pool.cancelLogin(slot!);
      case 'antigravity.accountLogout': return pool.logout(slot!);
      default: throw new RemoteError(-32601, 'method not found');
    }
  }).catch((error: unknown) => {
    log.warn('engine.antigravity', 'account RPC failed', { method, code: error instanceof RemoteError ? error.code : -32602 });
    if (error instanceof RemoteError) throw error;
    throw new RemoteError(-32602, error instanceof Error ? error.message : String(error));
  });
}

export function antigravityAccountFor(cliPath: string | undefined, slot?: AntigravityAccountSlotId) {
  const pool = antigravityAccountPool({ rootDir: join(app.getPath('userData'), 'antigravity'), cliPath });
  if (typeof pool.isSlotUsable === 'function' && typeof pool.pickUsableSlot === 'function') {
    const requested = slot ?? pool.activeSlot;
    const chosen = pool.isSlotUsable(requested)
      ? requested
      : (pool.pickUsableSlot({ excludeSlot: slot }) ?? requested);
    const acc = pool.account(chosen);
    if (acc.credentialIsolated) return acc;
  }
  return pool.account(slot ?? pool.activeSlot);
}

async function warmMergedCatalogForRemote(
  cliPath: string | undefined,
  force: boolean,
) {
  const pool = antigravityAccountPool({ rootDir: join(app.getPath('userData'), 'antigravity'), cliPath });
  const activeAccount = antigravityAccountFor(cliPath);
  const primaryResult = await warmAntigravityCatalog({ cliPath, account: activeAccount, force });
  const primarySnap = antigravityCatalogSnapshotFromProbe(primaryResult);
  const snap = pool.snapshot();
  if (!antigravityMultiAccountSupported(snap) || primarySnap.error) return primarySnap;

  // 仅合并内存/落盘已有的备用槽目录缓存，绝不在后台自动唤醒其他备用账号跑 ACP 探测（防多号同 IP 并发唤醒）
  const collected = [primarySnap.models];
  for (const account of snap.accounts) {
    if (account.slot === activeAccount.slot) continue;
    if (account.configured === false || account.status === 'auth-required' || account.status === 'restricted' || account.status === 'unverified') continue;
    const accEnv = pool.account(account.slot);
    if (!accEnv.credentialIsolated) continue;
    const cached = getAntigravityCatalog(accEnv.catalogKey);
    if (cached?.models.length) {
      collected.push(cached.models);
    }
  }
  return {
    ...primarySnap,
    models: mergeAntigravityCatalogModels(...collected),
  };
}

export function warmAntigravityAccountCatalog(
  cliPath: string | undefined,
  force: boolean,
  settle: <T>(promise: Promise<T>, budgetMs: number, label: string) => Promise<T | null>,
  slot?: AntigravityAccountSlotId,
) {
  const raw = slot !== undefined
    ? Promise.resolve().then(() => antigravityAccountFor(cliPath, slot))
        .then((account) => warmAntigravityCatalog({ cliPath, account, force }))
        .then((result) => antigravityCatalogSnapshotFromProbe(result))
    : warmMergedCatalogForRemote(cliPath, force);
  return { raw, settled: settle(raw, 20_000, 'antigravity') };
}


export async function hydrateAntigravityAccountCatalog(
  cliPath: string | undefined,
  slot: AntigravityAccountSlotId | undefined,
  modelId: string,
  settle: <T>(promise: Promise<T>, budgetMs: number, label: string) => Promise<T | null>,
  effort: (modelId: string, catalogKey: string) => Promise<{ efforts: string[]; defaultEffort?: string } | undefined>,
): Promise<{ efforts?: string[]; defaultEffort?: string; catalog?: ReadonlyArray<{ slug: string; displayName?: string }> }> {
  const account = antigravityAccountFor(cliPath, slot);
  const snapshot = await warmAntigravityAccountCatalog(cliPath, false, settle, account.slot).settled;
  const info = await effort(modelId, account.catalogKey);
  return {
    efforts: info?.efforts,
    defaultEffort: info?.defaultEffort,
    ...(snapshot && !snapshot.error ? { catalog: snapshot.models } : {}),
  };
}
