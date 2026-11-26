/**
 * Settings, notifications, push, STT, device, terminal, and screencast RPC route definitions.
 */

import { hostname } from 'node:os';
import { app } from 'electron';
import type { PublicSettings } from '@shared/remote';
import { SUBAGENT_APPLY_RPC } from '@shared/subagentApply';
import type { SubagentApplyStatus } from '@shared/types';
import * as deviceHandlers from './rpcDeviceHandlers';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';
import { str, type RpcDeps } from './rpcShared';

export interface RpcSystemRouteHost {
  deps: RpcDeps;
  deviceHost: () => deviceHandlers.RpcDeviceHost;
  publicSettings: () => PublicSettings;
  subagentApplyStatus: () => { statuses: SubagentApplyStatus[] };
  updateSettings: (params: Record<string, unknown>) => PublicSettings;
}

export function createSystemRoutes(host: RpcSystemRouteHost): RpcRouteTable {
  return defineRpcRoutes({
    'settings.getPublic': (_params, ctx) => {
      ctx?.stampSync?.('settings', '*', true);
      return host.publicSettings();
    },
    [SUBAGENT_APPLY_RPC]: (_params, ctx) => {
      ctx?.stampSync?.('subagentApply', '*', true);
      return host.subagentApplyStatus();
    },
    'settings.update': (params) => host.updateSettings(params),
    'notification.list': (_params, ctx) => {
      ctx?.stampSync?.('notifications', '*', true);
      return host.deps.notifications.list();
    },
    'push.config': () => deviceHandlers.pushConfig(host.deviceHost()),
    'push.status': (_params, ctx) => deviceHandlers.pushStatus(host.deviceHost(), ctx),
    'push.list': () => deviceHandlers.pushList(host.deviceHost()),
    'push.remove': (params) => deviceHandlers.pushRemove(host.deviceHost(), params),
    'push.register': (params, ctx) => deviceHandlers.pushRegister(host.deviceHost(), params, ctx),
    'push.unregister': (_params, ctx) => deviceHandlers.pushUnregister(host.deviceHost(), ctx),
    'push.test': (_params, ctx) => deviceHandlers.pushTest(host.deviceHost(), ctx),
    'approval.list': (_params, ctx) => {
      ctx?.stampSync?.('approvals', '*', true);
      return host.deps.tracker.list();
    },
    'stt.getTencentSignedUrl': () => deviceHandlers.sttGetTencentSignedUrl(host.deviceHost()),
    'stt.getVertexToken': () => deviceHandlers.sttGetVertexToken(host.deviceHost()),
    'device.ping': (_params, ctx) => {
      host.deps.registry.touchLastSeen(ctx.deviceId);
      return {
        version: app.getVersion(),
        uptime: Math.round(process.uptime()),
        hostname: hostname(),
        now: Date.now(),
        ...(host.deps.service?.resume?.currentCursor() ?? {}),
      };
    },
    'device.setVisibility': (params, ctx) => deviceHandlers.deviceSetVisibility(host.deviceHost(), params, ctx),
    'device.report': (params, ctx) => deviceHandlers.deviceReport(host.deviceHost(), params, ctx),
    'device.logs': (params, ctx) => deviceHandlers.deviceLogs(host.deviceHost(), params, ctx),
    'device.createTransfer': (_params, ctx) => host.deps.service.transfer.issue(ctx.deviceId, ctx.deviceName),
    'notification.markRead': (params) => host.deps.notifications.markRead(str(params.id, 'id', 128)),
    'notification.markReadForSession': (params) => host.deps.notifications.markReadForSession(str(params.sessionId, 'sessionId', 128)),
    'notification.markAllRead': () => host.deps.notifications.markAllRead(),
    'notification.clearRead': () => host.deps.notifications.clearRead(),
    'terminal.open': (params) => deviceHandlers.terminalOpen(host.deviceHost(), params),
    'terminal.input': (params) => deviceHandlers.terminalInput(host.deviceHost(), params),
    'terminal.resize': (params) => deviceHandlers.terminalResize(host.deviceHost(), params),
    'terminal.dispose': (params) => deviceHandlers.terminalDispose(host.deviceHost(), params),
    'terminal.list': (params) => deviceHandlers.terminalList(host.deviceHost(), params),
    'terminal.attach': (params) => deviceHandlers.terminalAttach(host.deviceHost(), params),
    'terminal.detach': (params) => deviceHandlers.terminalDetach(host.deviceHost(), params),
    'screencast.subscribe': (params, ctx) => deviceHandlers.screencastSubscribe(host.deviceHost(), params, ctx),
    'screencast.unsubscribe': (params, ctx) => deviceHandlers.screencastUnsubscribe(host.deviceHost(), params, ctx),
    'screencast.snapshot': (params) => deviceHandlers.screencastSnapshot(host.deviceHost(), params),
    'screencast.activity': (params, ctx) => deviceHandlers.screencastActivity(host.deviceHost(), params, ctx),
    'screencast.input': (params, ctx) => deviceHandlers.screencastInput(host.deviceHost(), params, ctx),
    'screencast.unlockInput': (params, ctx) => deviceHandlers.screencastUnlockInput(host.deviceHost(), params, ctx),
    'screencast.stat': (params, ctx) => deviceHandlers.screencastStat(host.deviceHost(), params, ctx),
  });
}
