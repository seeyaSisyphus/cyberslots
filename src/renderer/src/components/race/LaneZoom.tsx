/**
 * LaneZoom — 泳道放大弹层：ArtifactZoom 同款遮罩壳；
 * 直接复用 RaceLane 实时流，关闭按钮收归泳道头右上角（无顶部重复 header）。
 * 只读观看 —— 不传中止/重试/剔除，操作仍在原位泳道；Esc/点遮罩/✕ 关闭。
 */

import type { RaceTerminalRoleState } from '@shared/raceViewModel';
import { X } from 'lucide-react';

import { useEscClose } from '../../hooks/useEscClose';
import { useT } from '../../i18n';
import { IconButton } from '../IconButton';
import RaceLane from './RaceLane';

export function LaneZoom({ title, subtitle, badge, sessionId, tone = 'neutral', running, finished, terminalState, runningLabel, finishedLabel, onClose }: {
  title: string;
  subtitle: string;
  /** 角色徽标短名（缺省时 RaceLane 会退回取标题末字 —— 中文名会得到「者」这类残片，
   *  故所有调用点都应显式传）。 */
  badge?: string;
  sessionId?: string;
  tone?: 'a' | 'b' | 'c' | 'neutral';
  running: boolean;
  /** 与外层泳道同口径的冲线标记：本角色已交卷但其余选手仍在跑时为 true，避免展开后误报「已停止」。 */
  finished?: boolean;
  terminalState?: RaceTerminalRoleState;
  /** 覆盖运行中状态文案（如「修复中 / 复审中」）。 */
  runningLabel?: string;
  /** 覆盖已交卷状态文案（如未完赛闭环中的「待审阅」）。 */
  finishedLabel?: string;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  useEscClose(true, onClose);
  return (
    <div data-airspace-safe="race-view-overlay" className="fixed inset-0 z-50 flex items-center justify-center modal-backdrop p-8" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-4xl flex-col rounded-2xl border border-line bg-bg shadow-2xl"
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pt-2.5 pb-4">
          <RaceLane
            title={title}
            badge={badge}
            subtitle={subtitle}
            sessionId={sessionId}
            tone={tone}
            running={running}
            finished={finished}
            terminalState={terminalState}
            runningLabel={runningLabel}
            finishedLabel={finishedLabel}
            headerExtra={
              <IconButton
                bare
                label={t('raceZoomClose')}
                onClick={onClose}
                className="ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
              >
                <X size={16} />
              </IconButton>
            }
            fill
          />
        </div>
      </div>
    </div>
  );
}
