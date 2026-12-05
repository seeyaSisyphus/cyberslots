/**
 * rpcArchiveDeleteFlow — 归档批量删除「宿主执行 + 跨端投影」的远端 RPC。
 *
 * 手机端不再自己跑删除循环（杀掉 PWA 就丢进度、剩余会话再也无人删），只做三件事：
 *  - `archive.deleteFlowStart` 发起（宿主单飞，已有在途 → 4009 busy）；
 *  - `archive.deleteFlowStop` 请求中止（循环边界安全中断）；
 *  - `archive.deleteFlowStatus` 拉取权威状态（重连 / 退出重进后恢复进度横幅与停止钮）。
 *
 * 实时进度走 `archive.deleteFlow` 推送（见 remoteService）；本文件只负责控制面。
 */

import {
  ARCHIVE_DELETE_FLOW_KINDS,
  type ArchiveDeleteFlowKind,
  type ArchiveDeleteFlowSnapshot,
  type ArchiveDeleteFlowStatus,
} from '@shared/archiveDeleteFlow';
import type { ApplicationServices } from '../composition/application';
import { RemoteError } from './deviceRegistry';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';
import { SCOPE, wrapAppRpcSync } from './rpcShared';
import { log } from '../log/logger';

export interface RpcArchiveDeleteFlowHost {
  apps: ApplicationServices;
}

function readKind(raw: unknown): ArchiveDeleteFlowKind {
  if (typeof raw !== 'string' || !(ARCHIVE_DELETE_FLOW_KINDS as readonly string[]).includes(raw)) {
    throw new RemoteError(-32602, 'invalid_params: kind');
  }
  return raw as ArchiveDeleteFlowKind;
}

function readSessionIds(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new RemoteError(-32602, 'invalid_params: sessionIds');
  return raw.map((id) => {
    if (typeof id !== 'string' || !id) throw new RemoteError(-32602, 'invalid_params: sessionIds');
    return id;
  });
}

export function archiveDeleteFlowStart(
  host: RpcArchiveDeleteFlowHost,
  params: Record<string, unknown>,
): ArchiveDeleteFlowSnapshot {
  const kind = readKind(params.kind);
  const sessionIds = readSessionIds(params.sessionIds);
  const snapshot = wrapAppRpcSync(() =>
    host.apps.archiveDeleteFlow.start({
      kind,
      ...(sessionIds ? { sessionIds } : {}),
      origin: 'remote',
    }),
  );
  log.info(SCOPE, 'archive delete flow started via remote', {
    flowId: snapshot.flowId,
    kind: snapshot.kind,
    total: snapshot.total,
  });
  return snapshot;
}

export function archiveDeleteFlowStop(host: RpcArchiveDeleteFlowHost): { stopped: boolean } {
  const stopped = host.apps.archiveDeleteFlow.stop();
  log.info(SCOPE, 'archive delete flow stop via remote', { stopped });
  return { stopped };
}

export function archiveDeleteFlowStatus(host: RpcArchiveDeleteFlowHost): ArchiveDeleteFlowStatus {
  return host.apps.archiveDeleteFlow.status();
}

export function createArchiveDeleteFlowRoutes(getHost: () => RpcArchiveDeleteFlowHost): RpcRouteTable {
  return defineRpcRoutes({
    'archive.deleteFlowStart': (params) => archiveDeleteFlowStart(getHost(), params),
    'archive.deleteFlowStop': () => archiveDeleteFlowStop(getHost()),
    'archive.deleteFlowStatus': () => archiveDeleteFlowStatus(getHost()),
  });
}
