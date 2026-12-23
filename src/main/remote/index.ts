/**
 * 远程控制子系统组装（docs/远程控制实施规格.md §4.1/§4.2）。
 *
 * initRemoteService 在 browser/computer 构造完成、锁屏/会话解析器接线完成
 * 之后调用；四个 tap（engineEvent/browser/computer/notification）与
 * onMetasChanged 订阅由 main/index.ts 接线；did-finish-load 后 start()。
 */

import type { BrowserWindow } from 'electron';

import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { CronService } from '../cron/CronService';
import type { NotificationCenter } from '../notify/NotificationCenter';
import type { RemoteHost } from '../remoteHost';
import { log } from '../log/logger';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import { registerDefaultRelayProviders } from './providerRegistry';

export { registerRemoteIpc } from './remoteIpc';
export { isSecretStorageAvailable } from './secretStore';
export { attachRemoteProjectionSubscriber, seedRemoteInitialQueues } from './RemoteProjectionSubscriber';
export type { RemoteService, RemoteHost };

const SCOPE = 'remote.init';

type RemoteInitDeps = RemoteServiceDeps & {
  settings: SettingsStore;
  sessions: SessionManager;
  notifications: NotificationCenter;
  cron: CronService;
  getMainWindow: () => BrowserWindow | undefined;
};

/** 通道提供方的异步失败链会走 onStateChange -> syncLegs；异常若逃逸到异步回调，
 *  initRemoteSafely 的同步 try/catch 捕获不到，会变成 unhandledRejection。 */
function safeSyncLegs(svc: RemoteService): () => void {
  return () => {
    try {
      svc.syncLegs();
    } catch (err) {
      log.warn(SCOPE, 'relay provider state change failed', undefined, err);
    }
  };
}

export function initRemoteService(deps: RemoteInitDeps): RemoteService {
  const service = new RemoteService(deps, deps.getMainWindow);
  registerDefaultRelayProviders(service, { settings: deps.settings, onStateChange: safeSyncLegs(service) });
  return service;
}

/**
 * 容错版远程子系统组装：任何阶段失败都不向启动链抛出，失败时返回 undefined。
 *
 * 与 initRemoteService 的区别只在失败语义：后者保留「失败即抛」的严格契约
 * （供需要显式感知失败的调用方/既有测试使用），本函数供桌面入口使用 ——
 * 远程只是可选能力，它挂掉不能拖垮窗口、IPC 注册、定时任务与托盘。
 *
 * 失败处理：
 *  - RemoteService 构造成功后、通道提供方阶段失败：先 dispose 已构造的 service
 *    （摘除已注册通道 / terminal tap / cron 订阅 / 设备监控 / powerMonitor / hub 定时器），
 *    再记录并回调；dispose 自身抛错只留痕。
 *  - RemoteService 构造中途抛错：没有可 dispose 的实例；构造期已注册的 terminal tap
 *    可幂等清掉（`deps.terminal?.setRemoteTap(undefined)`），cron / deviceMonitor /
 *    powerMonitor / hub 订阅仍无法回收，属有界泄漏 —— 如实记录，不宣称「干净隔离」。
 *  - onError 自身抛错被吞掉并记录，绝不影响返回值与启动链。
 */
export function initRemoteSafely(deps: RemoteInitDeps, onError: (err: unknown) => void): RemoteService | undefined {
  let service: RemoteService | undefined;
  try {
    const svc = new RemoteService(deps, deps.getMainWindow);
    service = svc;
    registerDefaultRelayProviders(svc, { settings: deps.settings, onStateChange: safeSyncLegs(svc) });
    return svc;
  } catch (err) {
    if (service) {
      try {
        const disposal = typeof service!.disposeAsync === 'function' ? service!.disposeAsync() : service!.dispose();
        if (disposal && typeof (disposal as Promise<void>).catch === 'function') {
          void (disposal as Promise<void>).catch((disposeErr) => {
            log.warn(SCOPE, 'dispose after failed remote init threw', undefined, disposeErr);
          });
        }
      } catch (disposeErr) {
        log.warn(SCOPE, 'dispose after failed remote init threw', undefined, disposeErr);
      }
    } else {
      // 构造中途抛错：terminal tap 可能已注册，幂等清掉；其余订阅无法回收。
      try {
        deps.terminal?.setRemoteTap(undefined);
      } catch (tapErr) {
        log.warn(SCOPE, 'clear terminal tap after failed remote init threw', undefined, tapErr);
      }
    }
    log.warn(SCOPE, 'remote init failed; continuing without remote', undefined, err);
    try {
      onError(err);
    } catch (cbErr) {
      log.warn(SCOPE, 'remote init onError callback threw', undefined, cbErr);
    }
    return undefined;
  }
}
