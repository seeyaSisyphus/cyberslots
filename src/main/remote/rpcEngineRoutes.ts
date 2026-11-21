/**
 * Engine discovery, catalog, Antigravity account pool/warmup, usage & quota RPC route definitions.
 */

import type { EngineInfo, RemoteEngineSettingsCatalog } from '@shared/remote';
import { queryOmpQuota } from '../usage/ompQuota';
import { getProviderQuotas } from '../usage/providerQuota';
import { antigravityAccountRpc } from './antigravityAccounts';
import { antigravityWarmupRpc } from './antigravityWarmupRpc';
import * as deviceHandlers from './rpcDeviceHandlers';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';
import type { RpcCtx, RpcDeps } from './rpcShared';

export interface RpcEngineRouteHost {
  deps: RpcDeps;
  deviceHost: () => deviceHandlers.RpcDeviceHost;
  engineList: (force: boolean) => Promise<EngineInfo[]>;
  // refresh=true 只绕聚合缓存（手机端「重试」按钮）；force 仍走全量重探。
  engineSettingsCatalog: (force: boolean, ctx?: RpcCtx, refresh?: boolean) => Promise<RemoteEngineSettingsCatalog>;
}

export function createEngineRoutes(host: RpcEngineRouteHost): RpcRouteTable {
  const accountRpc = (method: string) => (params: Record<string, unknown>) =>
    antigravityAccountRpc(method, params, host.deps.settings.get().antigravityCliPath);
  const warmupRpc = (method: string) => (params: Record<string, unknown>, ctx?: RpcCtx) => antigravityWarmupRpc(method, params, ctx);

  return defineRpcRoutes({
    'engine.listAvailable': (params) => host.engineList(params.force === true),
    'engine.settingsCatalog': (params, ctx) =>
      // refresh=true 只绕聚合缓存（手机端「重试」按钮）；force 仍走全量重探。
      host.engineSettingsCatalog(params.force === true, ctx, params.refresh === true),
    'usage.stats': (params) => deviceHandlers.usageStats(host.deviceHost(), params),
    'usage.providerQuota': (params) => getProviderQuotas(params.force === true),
    'usage.ompQuota': (params) => queryOmpQuota(params.force === true),
    'antigravity.accounts': accountRpc('antigravity.accounts'),
    'antigravity.accountRefresh': accountRpc('antigravity.accountRefresh'),
    'antigravity.accountAdd': accountRpc('antigravity.accountAdd'),
    'antigravity.accountRemove': accountRpc('antigravity.accountRemove'),
    'antigravity.accountSelect': accountRpc('antigravity.accountSelect'),
    'antigravity.accountLogin': accountRpc('antigravity.accountLogin'),
    'antigravity.accountAuthSubmit': accountRpc('antigravity.accountAuthSubmit'),
    'antigravity.accountLoginCancel': accountRpc('antigravity.accountLoginCancel'),
    'antigravity.accountLogout': accountRpc('antigravity.accountLogout'),
    'antigravity.warmupStatus': warmupRpc('antigravity.warmupStatus'),
    'antigravity.warmupRun': warmupRpc('antigravity.warmupRun'),
    'session.usageCost': (params) => deviceHandlers.sessionUsageCost(host.deviceHost(), params),
    'session.turnUsageCosts': (params) => deviceHandlers.sessionTurnUsageCosts(host.deviceHost(), params),
  });
}
