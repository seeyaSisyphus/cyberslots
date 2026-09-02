/**
 * MobileRaceStatusPill — 手机输入卡上方的赛马状态浮层。
 * 绝对定位在输入卡上缘之外，不改变输入框位置；点击展开底部成员 Sheet。
 *
 * 数据源 = 桌面 race.list 投影（remoteStore.races）。手机端每 5s 静默
 * 轮询一次（P0，后续 race.updated 推送到达后改为事件驱动 + 兜底轮询）。
 */

import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';

import { useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useRemoteStore } from '../store/remoteStore';
import { EngineIcon } from './EngineIcon';
import { Sheet } from './Sheet';
import type { MobileMsgKey } from '../i18n/types';
import type {
  RemoteRaceGroup,
  RemoteRaceRole,
  RemoteRaceRoleView,
  RemoteRaceStage,
} from '../rpc/protocol';

export type MobileRaceTone = 'running' | 'attention' | 'error';

export function activeMobileRace(races: readonly RemoteRaceGroup[] | undefined, sessionId: string): RemoteRaceGroup | undefined {
  return (races ?? [])
    .filter((r) => r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId))
    .filter((r) => r.stage !== 'done' && r.stage !== 'config')
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

export function mobileRaceTone(race: RemoteRaceGroup): MobileRaceTone {
  if (Object.values(race.roleViews).some((v) => v?.status === 'error')) return 'error';
  if (race.interrupted || race.awaitingDecision || race.awaitingFinalize) return 'attention';
  return 'running';
}

export type MobileRaceTitleKey =
  | 'racePillRunning'
  | 'racePillDecision'
  | 'racePillFinalize'
  | 'racePillInterrupted'
  | 'racePillError';

export function mobileRaceTitleKey(race: RemoteRaceGroup): MobileRaceTitleKey {
  if (Object.values(race.roleViews).some((v) => v?.status === 'error')) return 'racePillError';
  if (race.interrupted) return 'racePillInterrupted';
  if (race.awaitingDecision) return 'racePillDecision';
  if (race.awaitingFinalize) return 'racePillFinalize';
  return 'racePillRunning';
}

export function mobileRaceRolesForStage(race: RemoteRaceGroup, stage: RemoteRaceStage): RemoteRaceRole[] {
  const has = (r: RemoteRaceRole): boolean => !!race.roles[r];
  if (stage === 'planning' || stage === 'rebuttal') {
    return (['racerA', 'racerB', 'racerC'] as RemoteRaceRole[]).filter(
      (r) => has(r) && !race.eliminated?.includes(r),
    );
  }
    if (stage === 'judging') return (['preJudge', 'judge'] as RemoteRaceRole[]).filter(has);
  if (stage === 'building') return ['builder'];
  if (stage === 'auditing' || stage === 'repairing') return ['builder', 'auditor'];
  if (stage === 'done') return (['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor'] as RemoteRaceRole[]).filter(has);
  return [];
}

export function mobileMemberStatus(
  view: RemoteRaceRoleView | undefined,
  hasSession: boolean,
): 'running' | 'finished' | 'stopped' | 'waiting' {
  if (view?.finished) return 'finished';
  if (!view?.active) return 'waiting';
  if (!hasSession) return 'waiting';
  if (view.status === undefined || view.status === 'starting' || view.status === 'running' || view.status === 'awaiting') {
    return 'running';
  }
  return 'stopped';
}

const STAGE_KEY: Record<RemoteRaceStage, MobileMsgKey> = {
  config: 'raceStageConfig',
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

const ROLE_KEY: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  preJudge: 'raceRolePreJudge',
};

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

const EMPTY_RACES: RemoteRaceGroup[] = [];

function dotStyle(status: 'running' | 'finished' | 'stopped' | 'waiting' | 'error'): React.CSSProperties {
  return {
    width: 7,
    height: 7,
    borderRadius: 99,
    flexShrink: 0,
    background:
      status === 'running'
        ? 'var(--accent)'
        : status === 'finished'
          ? 'var(--accent)'
          : status === 'stopped'
            ? 'var(--warn)'
            : status === 'error'
              ? 'var(--err)'
              : 'var(--line)',
    animation: status === 'running' ? 'race-pill-pulse 1.2s ease-in-out infinite' : undefined,
  };
}

export default function MobileRaceStatusPill({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const races = useRemoteStore((s) => s.races ?? EMPTY_RACES);

  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const showToast = useRemoteStore((s) => s.showToast);
  const [open, setOpen] = useState(false);

  const race = useMemo(() => activeMobileRace(races, sessionId), [races, sessionId]);

  // P0 轮询：5s 一次。race.updated 推送接入后改为事件驱动，轮询降为 30s 兜底。
  useEffect(() => {
    void refreshRaces(sessionId);
    const timer = window.setInterval(() => void refreshRaces(sessionId), 5000);
    return () => window.clearInterval(timer);
  }, [sessionId, refreshRaces]);

  useEffect(() => {
    if (!race) setOpen(false);
  }, [race?.id]);

  useBackIntercept(open, () => setOpen(false), { modal: 'race-status-pill' });

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!race || race.interrupted) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [race, race?.interrupted]);

  if (!race) return null;

  const tone = mobileRaceTone(race);
  const titleKey = mobileRaceTitleKey(race);
  const title =
    titleKey === 'racePillRunning' || titleKey === 'racePillInterrupted'
      ? t(titleKey, { stage: t(STAGE_KEY[race.stage]) })
      : t(titleKey);
  const elapsed = race.stageAt != null ? fmtElapsed(now - race.stageAt) : null;
  const roles = mobileRaceRolesForStage(race, race.stage);

  return (
    <div
      className="absolute right-0 z-20"
      style={{ bottom: 'calc(100% + 8px)' }}
    >
      <div
        className="race-pill flex max-w-[min(340px,calc(100vw-28px))] items-center gap-1 rounded-xl border px-2 py-1.5"
        style={{
          borderColor: tone === 'attention' ? 'color-mix(in srgb, var(--warn) 55%, transparent)' : tone === 'error' ? 'color-mix(in srgb, var(--err) 55%, transparent)' : 'var(--line)',
          background: tone === 'attention'
            ? 'color-mix(in srgb, var(--bg-panel) 86%, var(--warn) 6%)'
            : tone === 'error'
              ? 'color-mix(in srgb, var(--bg-panel) 86%, var(--err) 6%)'
              : 'color-mix(in srgb, var(--bg-panel) 86%, transparent)',
          backdropFilter: 'blur(8px)',
          WebkitBackdropFilter: 'blur(8px)',
          boxShadow: '0 6px 20px rgba(0,0,0,.18)',
        }}
      >
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          style={{ minHeight: 30 }}
        >
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[13px]" style={{ background: 'var(--accent-soft)' }}>
            🏇
          </span>
          <span style={dotStyle(tone === 'error' ? 'error' : tone === 'attention' ? 'stopped' : 'running')} />
          <span className="min-w-0 flex-1 truncate text-[11.5px] font-semibold" style={{ color: 'var(--ink)' }}>
            {title}
          </span>
          {elapsed != null && (
            <span className="shrink-0 text-[10px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
              {elapsed}
            </span>
          )}
        </button>
        <button
          type="button"
          aria-label={t('racePillOpen')}
          onClick={() => showToast(t('racePillOpenSoon'))}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-md active:scale-95"
          style={{ color: 'var(--ink-faint)' }}
        >
          <ArrowUpRight size={14} />
        </button>
      </div>

      <Sheet open={open} onClose={() => setOpen(false)} dock cardClassName="px-0 pb-0">
        <div className="flex items-center gap-2 border-b px-4 pb-3 pt-4" style={{ borderColor: 'var(--line)' }}>
          <span className="text-[15px]">🏇</span>
          <span className="min-w-0 flex-1 truncate text-[14px] font-semibold" style={{ color: 'var(--ink)' }}>
            {race.prompt}
          </span>
          <span className="rounded-full px-2 py-0.5 text-[10.5px]" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
            {t(STAGE_KEY[race.stage])}
          </span>
          {elapsed != null && <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>{elapsed}</span>}
        </div>
        <div className="max-h-[60vh] overflow-y-auto px-2 py-1">
          {roles.map((role) => {
            const view = race.roleViews[role];
            const cfg = race.roles[role];
            const hasSession = !!race.sessions[role];
            const status = mobileMemberStatus(view, hasSession);
            const statusText =
              status === 'finished'
                ? t('racePillFinished')
                : status === 'running'
                  ? t('racePillRunningShort')
                  : status === 'stopped'
                    ? t('racePillStopped')
                    : t('racePillWaiting');
            return (
              <button
                key={role}
                type="button"
                onClick={() => {
                  setOpen(false);
                  showToast(t('racePillOpenSoon'));
                }}
                className="flex w-full items-center gap-2 rounded-xl px-2 py-2.5 text-left active:bg-[color-mix(in_srgb,var(--bg-hover)_70%,transparent)]"
              >
                <span style={dotStyle(view?.status === 'error' ? 'error' : status)} />
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[10px] font-bold" style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: status === 'finished' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-soft)' }}>
                  {t(ROLE_KEY[role]).slice(-1)}
                </span>
                {cfg && <EngineIcon engine={cfg.engine} size={13} />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-semibold" style={{ color: 'var(--ink)' }}>{t(ROLE_KEY[role])}</span>
                  {view?.activity && (
                    <span className="block truncate text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>{view.activity}</span>
                  )}
                </span>
                <span className="shrink-0 text-[10.5px]" style={{ color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)' }}>
                  {statusText}
                </span>
              </button>
            );
          })}
        </div>
      </Sheet>
    </div>
  );
}
