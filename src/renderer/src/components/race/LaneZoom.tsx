/**
 * LaneZoom — 泳道放大弹层：ArtifactZoom 同款遮罩壳；body 双页签 ——
 * 「直播」复用 RaceLane 实时流，「轨迹」复用 RaceTrajectory 事件时间线。
 * 只读观看 —— 不传中止/重试/剔除，操作仍在原位泳道；Esc/点遮罩/✕ 关闭。
 */

import { X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useT } from '../../i18n';
import { IconButton } from '../IconButton';
import RaceLane from './RaceLane';
import RaceTrajectory from './RaceTrajectory';

export function LaneZoom({ title, subtitle, badge, sessionId, tone = 'neutral', running, finished, runningLabel, finishedLabel, onClose }: {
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
  /** 覆盖运行中状态文案（如「修复中 / 复审中」）。 */
  runningLabel?: string;
  /** 覆盖已交卷状态文案（如未完赛闭环中的「待审阅」）。 */
  finishedLabel?: string;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const [tab, setTab] = useState<'live' | 'trajectory'>('live');
  // 弹层复用到不同角色时回到「直播」；同一个 session 内用户可自由切页签。
  useEffect(() => {
    setTab('live');
  }, [sessionId]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div data-airspace-safe="race-view-overlay" className="fixed inset-0 z-50 flex items-center justify-center modal-backdrop p-8" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-4xl flex-col rounded-2xl border border-line bg-bg shadow-2xl"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-5 py-2.5">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{title}</span>
          <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-line bg-bg-input p-0.5">
            <button
              type="button"
              onClick={() => setTab('live')}
              className={`rounded-md px-2.5 py-1 text-[12px] transition ${tab === 'live' ? 'bg-bg-active font-medium text-ink' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'}`}
            >
              {t('raceTrajLive')}
            </button>
            <button
              type="button"
              onClick={() => setTab('trajectory')}
              className={`rounded-md px-2.5 py-1 text-[12px] transition ${tab === 'trajectory' ? 'bg-bg-active font-medium text-ink' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'}`}
            >
              {t('raceTrajTimeline')}
            </button>
          </div>
          <IconButton
            bare
            label={t('raceZoomClose')}
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={16} />
          </IconButton>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-3">
          {tab === 'live' ? (
            <RaceLane
              title={title}
              badge={badge}
              subtitle={subtitle}
              sessionId={sessionId}
              tone={tone}
              running={running}
              finished={finished}
              runningLabel={runningLabel}
              finishedLabel={finishedLabel}
              fill
            />
          ) : (
            <RaceTrajectory sessionId={sessionId} />
          )}
        </div>
      </div>
    </div>
  );
}
