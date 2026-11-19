import { fmtDurationPadded } from '@shared/format';
import type { RaceRole, RaceStage } from '@shared/race';
import type { RaceRoleViewModel } from '@shared/raceViewModel';
import { useMonotonicElapsed } from '../hooks/useMonotonicElapsed';

/**
 * 赛马角色级耗时标签（角色卡 / 泳道抽屉头共用，单一实现）：
 * - 运行中：以主进程下发的 `stageRoleDurationMs`（回落 `turnElapsedMs`）+ 身份键走单调外推走针；
 * - 已冲线/已停止（当前工作阶段内有已落账时长）：冻结展示该角色本阶段累计用时；
 * - 未提供任何计时字段时返回 null（兼容历史快照与未带计时的测试夹具）。
 */
export function RaceRoleElapsed({
  raceId,
  stage,
  role,
  view,
  running,
  prefix,
  className = 'text-[10.5px] leading-none',
}: {
  raceId: string;
  stage: RaceStage;
  role: RaceRole | null | undefined;
  view: RaceRoleViewModel | undefined;
  running: boolean;
  prefix?: string;
  className?: string;
}): JSX.Element | null {
  const rawMs = view?.stageRoleDurationMs ?? view?.turnElapsedMs;
  const clockId =
    role && view
      ? `${raceId}:${stage}:${role}:${view.stageRoleDurationMs !== undefined ? 'stage' : (view.turnClockId ?? 'turn')}`
      : undefined;
  const ticking = Boolean(running && rawMs !== undefined);
  const elapsedMs = useMonotonicElapsed({
    elapsedMs: rawMs,
    clockId,
    ticking,
  });

  if (rawMs === undefined) return null;
  if (!running && elapsedMs < 500) return null;

  return (
    <span
      data-testid="race-role-elapsed"
      className={`shrink-0 font-mono tabular-nums whitespace-nowrap ${className}`}
      style={{ color: running ? 'var(--accent)' : 'var(--ink-faint)' }}
    >
      {prefix}
      {fmtDurationPadded(elapsedMs)}
    </span>
  );
}
