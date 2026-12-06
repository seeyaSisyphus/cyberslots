import { join } from 'node:path';

import { app } from 'electron';

import {
  antigravityAccountPoolSupported,
  isAntigravityAccountSlot,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import { isRemoteEventVisible } from '@shared/remote';
import type { SessionRuntimeFoldState } from '@shared/sessionRuntimeFold';
import type { EngineId, SessionMeta } from '@shared/types';

import { antigravityAccountPool } from '../providers/antigravity/accountPool';
import { settleSegment } from '../engine/engineCatalogFacade';
import { fetchAntigravityAccountCatalogSnapshot } from '../engine/plugins/antigravity.plugin';
import type { RemoteCatalogSlotScope } from './remoteCatalogFallbacks';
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
  // 显式指定会话绑槽时严禁跨槽重定向（避免将他槽模型/思考档串写进原槽缓存桶或绕过 403 熔断）
  if (slot !== undefined) return pool.account(slot);
  if (typeof pool.isSlotUsable === 'function' && typeof pool.pickUsableSlot === 'function') {
    const active = pool.activeSlot;
    const restricted = typeof pool.hasRestrictedSlot === 'function' && pool.hasRestrictedSlot();
    const chosen = pool.isSlotUsable(active) || restricted ? active : (pool.pickUsableSlot() ?? active);
    const acc = pool.account(chosen);
    if (acc.credentialIsolated) return acc;
  }
  return pool.account(pool.activeSlot);
}

export function warmAntigravityAccountCatalog(
  cliPath: string | undefined,
  force: boolean,
  settle: <T>(promise: Promise<T>, budgetMs: number, label: string) => Promise<T | null>,
  slot?: AntigravityAccountSlotId,
) {
  const rootDir = join(app.getPath('userData'), 'antigravity');
  const raw =
    slot !== undefined
      ? fetchAntigravityAccountCatalogSnapshot({ rootDir, cliPath, force, slot })
      : fetchAntigravityAccountCatalogSnapshot({ rootDir, cliPath, force });
  return { raw, settled: settle(raw, 20_000, 'antigravity') };
}

export interface HydratedAntigravityCatalogEntry {
  slug: string;
  displayName?: string;
  efforts?: readonly string[];
  defaultEffort?: string;
}

export async function hydrateAntigravityAccountCatalog(
  cliPath: string | undefined,
  slot: AntigravityAccountSlotId | undefined,
  modelId: string,
  settle: <T>(promise: Promise<T>, budgetMs: number, label: string) => Promise<T | null>,
  effort: (modelId: string, catalogKey: string) => Promise<{ efforts: string[]; defaultEffort?: string } | undefined>,
): Promise<{ efforts?: string[]; defaultEffort?: string; catalog?: ReadonlyArray<HydratedAntigravityCatalogEntry> }> {
  const pool = antigravityAccountPool({ rootDir: join(app.getPath('userData'), 'antigravity'), cliPath });
  const account = antigravityAccountFor(cliPath, slot);
  // 无论显式绑槽还是未绑槽（active），目标槽不可用（未登录/受限/凭据未隔离）时绝不探针或吐出残留缓存
  if (typeof pool.isSlotUsable === 'function' && !pool.isSlotUsable(account.slot)) {
    return {};
  }
  const snapshot = await warmAntigravityAccountCatalog(cliPath, false, settle, account.slot).settled;
  if (!snapshot || snapshot.error) return {};
  const info = await effort(modelId, account.catalogKey);
  return {
    efforts: info?.efforts,
    defaultEffort: info?.defaultEffort,
    catalog: snapshot.models,
  };
}

export interface RemoteAntigravitySlotHydrateHost {
  hasAuthedClient(): boolean;
  hasCatalog(engine: EngineId, scope: RemoteCatalogSlotScope): boolean;
  catalogEpoch(scope?: RemoteCatalogSlotScope): number;
  cliPath(): string | undefined;
  engineEffortsFor(engine: EngineId, modelId: string, catalogKey: string): Promise<{ efforts: string[]; defaultEffort?: string } | undefined>;
  metaOf(sessionId: string): SessionMeta | undefined;
  setThinkingFallback(engine: string, modelId: string, efforts: string[], defaultEffort: string | undefined, scope: RemoteCatalogSlotScope): void;
  setModelLabels(engine: EngineId, labels: Record<string, string>, scope: RemoteCatalogSlotScope): void;
  setModelFallback(engine: EngineId, models: string[], scope: RemoteCatalogSlotScope): void;
  pushRuntime(meta: SessionMeta): void;
  pushRuntimeForScope?(engine: EngineId, scope: RemoteCatalogSlotScope, fallbackSessionId?: string): void;
  hydrate?: typeof hydrateAntigravityAccountCatalog;
  hydrating: Set<string>;
}

/** 对比两次账号池快照，计算需要失效的远端单槽作用域（仅针对失效/变更/降级/切默认槽，冷→热首次补齐不误清）。 */
export function diffAntigravityPoolRemoteInvalidations(
  prev: AntigravityAccountPoolSnapshot,
  next: AntigravityAccountPoolSnapshot,
): 'all' | RemoteCatalogSlotScope[] {
  if (Boolean(prev.cliMissing) !== Boolean(next.cliMissing)) return 'all';
  const scopes = new Set<RemoteCatalogSlotScope>();
  if (prev.activeSlot !== next.activeSlot) scopes.add('active');
  const prevBySlot = new Map(prev.accounts.map((acc) => [acc.slot, acc]));
  const nextBySlot = new Map(next.accounts.map((acc) => [acc.slot, acc]));
  const healthOf = (acc: AntigravityAccountPoolSnapshot['accounts'][number] | undefined): string =>
    acc && acc.configured && (acc.status === 'unknown' || acc.status === 'ready') ? 'ok' : (acc?.status ?? 'missing');
  for (const slot of new Set([...prevBySlot.keys(), ...nextBySlot.keys()])) {
    const p = prevBySlot.get(slot);
    const n = nextBySlot.get(slot);
    const healthChanged = healthOf(p) !== healthOf(n);
    const emailInvalidated = Boolean(p?.email && n?.email !== p.email);
    const tierInvalidated = Boolean(p?.tier?.id && n?.tier?.id !== p.tier.id);
    const modelsInvalidated = Boolean(
      p?.catalogModels?.length &&
        (!n?.catalogModels?.length ||
          p.catalogModels.length !== n.catalogModels.length ||
          p.catalogModels.some((slug, idx) => n.catalogModels![idx] !== slug)),
    );
    if (healthChanged || emailInvalidated || tierInvalidated || modelsInvalidated) {
      scopes.add(slot);
    }
  }
  return [...scopes];
}

/** 清理受 Antigravity 同槽失效/降级/CLI 变更影响的远端 runtimeCache.models & thinking，防止旧 Pro 列表覆盖新目录。 */
export function clearRemoteAntigravityRuntimeModels(
  runtimeCache: Map<string, SessionRuntimeFoldState>,
  sessions: readonly SessionMeta[],
  slot?: RemoteCatalogSlotScope,
): void {
  for (const meta of sessions) {
    if (!antigravityAccountPoolSupported(meta.engine)) continue;
    const scope: RemoteCatalogSlotScope = meta.antigravityAccountSlot ?? 'active';
    if (slot === 'active' ? scope !== 'active' : slot !== undefined && scope !== slot && scope !== 'active') {
      continue;
    }
    const cached = runtimeCache.get(meta.id);
    if (!cached || (cached.models === undefined && cached.thinking === undefined)) continue;
    const next = { ...cached };
    delete next.models;
    delete next.thinking;
    runtimeCache.set(meta.id, next);
  }
}

/** 异步水合受影响 Antigravity 会话单槽目录并补推同作用域全部受观测会话的 runtime（带作用域代次守卫）。 */
export function scheduleRemoteAntigravitySlotHydrate(
  host: RemoteAntigravitySlotHydrateHost,
  meta: SessionMeta,
): void {
  if (!antigravityAccountPoolSupported(meta.engine) || !host.hasAuthedClient()) return;
  const slotScope: RemoteCatalogSlotScope = meta.antigravityAccountSlot ?? 'active';
  if (host.hasCatalog(meta.engine, slotScope)) return;
  const epochAtStart = host.catalogEpoch(slotScope);
  const key = `${slotScope}:${epochAtStart}`;
  if (host.hydrating.has(key)) return;
  host.hydrating.add(key);
  void (host.hydrate ?? hydrateAntigravityAccountCatalog)(
    host.cliPath(),
    meta.antigravityAccountSlot,
    meta.modelId,
    settleSegment,
    (modelId, catalogKey) => host.engineEffortsFor(meta.engine, modelId, catalogKey),
  )
    .then(({ efforts, defaultEffort, catalog }) => {
      if (host.catalogEpoch(slotScope) !== epochAtStart) return;
      if (catalog?.length) {
        const labels: Record<string, string> = {};
        for (const m of catalog) {
          if (m.displayName) labels[m.slug] = m.displayName;
          if (m.efforts?.length) {
            host.setThinkingFallback(meta.engine, m.slug, [...m.efforts], m.defaultEffort, slotScope);
          }
        }
        host.setModelLabels(meta.engine, labels, slotScope);
        host.setModelFallback(meta.engine, catalog.map((m) => m.slug), slotScope);
      }
      if (efforts?.length) {
        host.setThinkingFallback(meta.engine, meta.modelId, efforts, defaultEffort, slotScope);
      }
      if (host.pushRuntimeForScope) {
        host.pushRuntimeForScope(meta.engine, slotScope, meta.id);
        return;
      }
      const latest = host.metaOf(meta.id);
      if (
        !latest ||
        !isRemoteEventVisible(latest) ||
        latest.engine !== meta.engine ||
        latest.antigravityAccountSlot !== meta.antigravityAccountSlot
      ) {
        return;
      }
      host.pushRuntime(latest);
    })
    .catch(() => undefined)
    .finally(() => {
      host.hydrating.delete(key);
    });
}
