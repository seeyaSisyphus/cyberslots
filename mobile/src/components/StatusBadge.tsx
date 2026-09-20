import type { SessionStatus } from '../rpc/protocol';
import { BrandSpinner } from './BrandSpinner';

/** StatusBadge — 异常状态指示徽章（与桌面状态映射对齐）：
 *  awaiting = 黄问号呼吸；interrupted = 琥珀点；error = 红点；
 *  bg（后台任务存活/待接续）= 品牌三星，与桌面 Sidebar/SessionCard 同一表达；
 *  running/投递在途 = 由左侧引擎图标外圈星芒公转轨道表达，标题行不放冗余 spinner；
 *  starting = 引擎启动态，手机端一律不绘制指示图标（用户决策，勿把桌面金点移植回来）；
 *  idle/closed = 不显示（仅异常态占视觉位）。
 *  优先级（照抄桌面）：awaiting/error > bg > interrupted —— bg 由调用方按桌面门槛
 *  算好（status ∉ {running,starting,awaiting,error} 且非 dispatching），此处只画。 */
export function StatusBadge({
  status,
  interrupted,
  bg,
  label,
}: {
  status: SessionStatus;
  interrupted?: boolean;
  /** 后台任务运行中（会话行徽标）。缺省关：只有 SessionCard 传，其余调用点不受影响。 */
  bg?: boolean;
  /** 无障碍/长按提示文案（「后台运行中」）。 */
  label?: string;
}): JSX.Element | null {
  if (status === 'awaiting')
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" className="breathe shrink-0 self-center" fill="none" stroke="var(--warn)" strokeWidth="2.4" strokeLinecap="round">
        <circle cx="12" cy="12" r="9" />
        <path d="M9.6 9a2.5 2.5 0 0 1 4.9.8c0 1.7-2.5 2.2-2.5 3.4" />
        <circle cx="12" cy="17" r="0.4" fill="var(--warn)" />
      </svg>
    );
  if (status === 'error') return <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-[var(--err)]" />;
  if (bg)
    return (
      <span className="shrink-0 self-center" title={label} aria-label={label} role="img">
        <BrandSpinner size={13} />
      </span>
    );
  if (interrupted) return <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-[var(--warn)]" />;
  return null;
}
