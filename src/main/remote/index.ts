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
import { RemoteService, type RemoteServiceDeps } from './remoteService';

export { registerRemoteIpc } from './remoteIpc';
export { isSecretStorageAvailable } from './secretStore';
export type { RemoteService };

export function initRemoteService(
  deps: RemoteServiceDeps & {
    settings: SettingsStore;
    sessions: SessionManager;
    notifications: NotificationCenter;
    cron: CronService;
    getMainWindow: () => BrowserWindow | undefined;
  },
): RemoteService {
  const service = new RemoteService(deps, deps.getMainWindow);
  return service;
}
