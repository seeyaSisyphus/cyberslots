/**
 * composition — 应用服务层的唯一装配点。
 *
 * 传输层（桌面 `ipc.ts` / 手机 `remote/**`）只消费 `ApplicationServices`，业务逻辑
 * 收口在 `src/main/app/**`（D9：应用层不得反向依赖传输层）。任何入口都必须经本工厂
 * 取实例：各自 `new` 一份服务会让双端行为再次分叉（这正是本次收口要消灭的形态）。
 *
 * 生产入口 `src/main/index.ts` 在 sessions/cron/race 就绪后创建一次并显式注入；
 * 测试或容错构造路径缺省时也回调本工厂，不得复制业务逻辑。
 */

import type { DomainEventBus } from '../app/domainEventBus';
import { UpdateSettingsService, type UpdateSettingsDeps } from '../app/updateSettings';
import { SessionLifecycleService, type SessionLifecycleDeps } from '../app/sessionLifecycle';

/** 应用服务的构造依赖（只放应用层认识的能力；传输层对象一律不进）。 */
export interface ApplicationDeps extends Omit<UpdateSettingsDeps, 'sessions'>, Omit<SessionLifecycleDeps, 'sessions'> {
  sessions: UpdateSettingsDeps['sessions'] & SessionLifecycleDeps['sessions'];
  domainEvents?: Pick<DomainEventBus, 'emit'>;
}

export interface ApplicationServices {
  /** 设置写入：桌面 `settingsSet` 与手机 `settings.update` 共用。 */
  readonly settings: UpdateSettingsService;
  /** 会话归档 / 删除级联：桌面 IPC 与手机 RPC 共用。 */
  readonly sessionLifecycle: SessionLifecycleService;
}

export function createApplicationServices(deps: ApplicationDeps): ApplicationServices {
  return {
    settings: new UpdateSettingsService({
      settings: deps.settings,
      sessions: deps.sessions,
      ...(deps.domainEvents ? { domainEvents: deps.domainEvents } : {}),
    }),
    sessionLifecycle: new SessionLifecycleService({
      sessions: deps.sessions,
      cron: deps.cron,
      ...(deps.race ? { race: deps.race } : {}),
      notifications: deps.notifications,
    }),
  };
}
