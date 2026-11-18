/**
 * UpdateSettingsService — 设置写入的传输无关应用服务。
 *
 * 桌面 `IPC.settingsSet` 与手机 RPC `settings.update` 都只能经这里落库：
 * 两条路径共用同一份 settings.json 真源，任何一条少接一条副作用（语言 / 子代理 /
 * 内置代理 / kimi 统一子代理模型 / 费率），用户侧就是「一端改了、另一端静默不生效」。
 * 传输层各自保留的只是端专属副作用（桌面萌宠/登录项/缩放、手机广播与派生投影）。
 *
 * 本模块不得依赖传输层（D9 门禁）：只认 shared 契约、主进程 i18n/pricing 与
 * SettingsStore / SessionManager 的类型。
 */

import type { AppSettings, EngineId } from '@shared/types';
import { resolveHiddenModelsDeltaPatch, type SettingsWritePatch } from '@shared/remote';
import { builtinAgentSwitchEngines, builtinAgentTakeoverEngines, changedSubagentRoleEngines } from '@shared/subagentPresets';
import { setMainLang } from '../i18n';
import { setPricingExcluded, setUserPricing } from '../usage/pricing';
import type { SettingsStore } from '../config/settings';
import type { DomainEventBus } from './domainEventBus';
import type { SessionCommandPort } from './sessionPort';

export interface UpdateSettingsDeps {
  settings: SettingsStore;
  sessions: Pick<
    SessionCommandPort,
    'refreshSubagentRoles' | 'refreshBuiltinAgentOverrides' | 'requestSubagentApply'
  >;
  /** 可选领域事件总线：实质变更时发射 settings.changed(next, before)。 */
  domainEvents?: Pick<DomainEventBus, 'emit'>;
}

export interface UpdateSettingsResult {
  /** 权威前值：主进程当前设置（**不是**任何一端传来的快照）。 */
  before: AppSettings;
  /** 已把 `*Delta` 命令字段落成最终数组并剥离的写入补丁（可直接交给 `SettingsStore.set`）。 */
  patch: Partial<AppSettings>;
  /** 落库后的新值（`settings.set` 返回值，广播/回包的真源）。 */
  next: AppSettings;
}

export class UpdateSettingsService {
  constructor(private readonly deps: UpdateSettingsDeps) {}

  /**
   * 写入一次设置补丁并兑现全部跨端公共副作用。
   *
   * 合并基准必须是 `before`（主进程权威当前值）：端侧快照可能陈旧，拿它合并会把
   * 另一端刚改的值盖回去；`*Delta` 命令键必须先落成最终数组并从 patch 剥离，
   * 否则会被 `SettingsStore.set` 的 `{...get(), ...clean}` 当成设置项写进磁盘。
   */
  update(rawPatch: SettingsWritePatch): UpdateSettingsResult {
    const { settings, sessions } = this.deps;
    const before = settings.get();
    const patch = resolveHiddenModelsDeltaPatch(before, rawPatch);
    const next = settings.set(patch);
    // 主进程文案（错误/通知/权限选项）随界面语言即时切换。
    setMainLang(next.language);
    // 子代理角色表：只对**内容真的变了**的引擎入队待生效（整表回传不该把没改的
    // 引擎白挂起一次，共享 server 更不该被无谓重启）。
    if (patch.subagentRoles !== undefined) {
      sessions.refreshSubagentRoles(changedSubagentRoleEngines(before.subagentRoles, next.subagentRoles));
    }
    // 引擎内置代理开关（进程级 env）：对 before/after 涉及的引擎刷新 —— 活跃会话
    // 记账待生效（下一条 prompt 换进程），未启动会话 spawn 时读新值。
    if (patch.builtinAgentSwitches !== undefined || patch.builtinAgentTakeovers !== undefined) {
      const engines = new Set<EngineId>([
        ...builtinAgentSwitchEngines(before.builtinAgentSwitches, next.builtinAgentSwitches),
        ...builtinAgentTakeoverEngines(before.builtinAgentTakeovers, next.builtinAgentTakeovers),
      ]);
      if (engines.size) sessions.refreshBuiltinAgentOverrides([...engines]);
    }
    // kimi 统一子代理模型是 host 级（server 换代重启才生效）：显式请求落地。
    if (
      patch.kimiSubagentModel !== undefined &&
      JSON.stringify(before.kimiSubagentModel) !== JSON.stringify(next.kimiSubagentModel)
    ) {
      sessions.requestSubagentApply('kimi');
    }
    // 费率模块的进程内缓存与设置页/估算同源：改了用户覆盖或排除项必须当场生效。
    if (patch.userPricing !== undefined) setUserPricing(next.userPricing);
    if (patch.pricingExcluded !== undefined) setPricingExcluded(next.pricingExcluded);
    if (next !== before) {
      this.deps.domainEvents?.emit({ type: 'settings.changed', next, before });
    }
    return { before, patch, next };
  }
}
