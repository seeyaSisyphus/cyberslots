/**
 * SubagentApplyStatusLine — 子代理配置「生效进度」状态行（引擎级）。
 *
 * 与桌面 SettingsSubagents 的两处状态行同一语义，数据源也同一份：主进程
 * SessionManager 算出的 SubagentApplyStatus（subagent.applyStatus 事件推送 +
 * subagent.getApplyStatus 连接快照）。手机端**不推测**：不从会话数、不从
 * runtime.subagents.appliesOnSuspend、更不从发送队列反推配置是否生效。
 *
 * 两种状态（可同时成立）：
 *  - 排队中（pending > 0）：还有这么多个对话在跑，挡着引擎挂起/共享 server 换代，
 *    它们收尾后配置自动生效。空闲时改动本就即时生效，不渲染任何东西。
 *  - 未应用（degraded）：kimi 复用了用户自启的 web 实例，配置根本写不进去 ——
 *    必须明说，且绝不能在这条路径上提示「已生效」。
 *
 * 落地（pending→0 且非降级）的轻反馈不在这里，在 store（用户多半已离开本页）。
 */
import { hasSubagentApplyNotice } from '@shared/subagentApply';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

export interface SubagentApplyStatusLineProps {
  engine: string;
  /** 外层负责间距（状态行自己只管内容与留白风格）。 */
  className?: string;
}

export function SubagentApplyStatusLine({ engine, className }: SubagentApplyStatusLineProps): JSX.Element | null {
  const t = useT();
  const status = useRemoteStore((s) => s.subagentApply[engine]);
  if (!hasSubagentApplyNotice(status)) return null;
  const pending = status!.pending;
  const degraded = status!.degraded === true;
  return (
    <div className={className ?? 'px-1'}>
      {pending > 0 && (
        <p className="flex items-center gap-1.5 text-[11.5px] leading-relaxed text-ink-faint">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warn" />
          {t('subagentApplyPending', { n: pending })}
        </p>
      )}
      {degraded && (
        <p className="text-[11.5px] leading-relaxed text-warn">
          {t(status!.degradedReason === 'residual' ? 'subagentKimiResidualNotCleared' : 'subagentKimiExternalNotApplied')}
        </p>
      )}
    </div>
  );
}
