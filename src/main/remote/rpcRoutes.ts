/**
 * Declarative RPC route dictionary helper (scanned statically by `rpc-wire-parity-guard.mjs`).
 */

import type { RpcCtx } from './rpcShared';

export type RpcRouteHandler = (params: Record<string, unknown>, ctx: RpcCtx) => unknown;
export type RpcRouteTable = Record<string, RpcRouteHandler>;

export function defineRpcRoutes<T extends Record<string, RpcRouteHandler>>(routes: T): T {
  return routes;
}
