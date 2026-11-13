import { join } from 'node:path';

import { app } from 'electron';

import { isAntigravityAccountSlot, type AntigravityAccountPoolSnapshot, type AntigravityAccountSlotId } from '@shared/antigravity';

import { antigravityAccountPool } from '../providers/antigravity/accountPool';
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
    const slot = method === 'antigravity.accounts' ? undefined : slotOf(params.slot);
    log.info('engine.antigravity', 'account RPC', { method, slot });
    switch (method) {
      case 'antigravity.accounts': return pool.queryAll(params.refresh === true);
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
  const account = pool.account(slot ?? pool.activeSlot);
  if (!account.credentialIsolated) throw new Error('当前 agy 使用系统共享凭据，备用槽目录不可用于独立会话');
  return account;
}

export function warmAntigravityAccountCatalog(
  cliPath: string | undefined,
  force: boolean,
  settle: <T>(promise: Promise<T>, budgetMs: number, label: string) => Promise<T | null>,
  slot?: AntigravityAccountSlotId,
) {
  const raw = Promise.resolve().then(() => antigravityAccountFor(cliPath, slot))
    .then((account) => warmAntigravityCatalog({ cliPath, account, force }))
    .then((result) => antigravityCatalogSnapshotFromProbe(result));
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
