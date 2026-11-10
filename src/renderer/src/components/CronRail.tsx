/**
 * CronRail — 对话内「定时任务去向」行条（Composer 顶部 TopRails 行条区）。
 *
 * fork / 切引擎产生新会话时，主进程在子会话 meta.cronRail 挂一份任务 id 快照；
 * 只要源对话仍有这批任务，行条就常驻等待用户表态：跟随迁移 / 复制一份 /
 * 保持原样。一次性把关 —— 无默认动作、无倒计时、无撤销；表态后 rail 永久
 * 消失（源对话后续新增的任务不进候选，不会重新点亮）。
 *
 * 候选资格 = 快照 id && 当前仍绑定源会话（多分支并发时先到先得，由主进程
 * 原子批处理保证）；行内容对这批 id 实时读取，改名/停用/删除跟随。复制在
 * 候选含一次性任务时禁用 —— 同一时刻会双触发，需要带过来就用「移动」。
 */

import { useMemo, useState } from 'react';
import { CalendarClock } from 'lucide-react';

import type { CronRailDecision, CronTask } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { rlog } from '../log/logger';
import { BrandSpinner } from './brand';
import { ENGINE_LABELS } from './EngineIcon';
import { CollapsibleGroup } from './CollapsibleGroup';
import { cronTaskHasNoSchedule, describeCrons, describeOnce } from '@shared/cronFmt';
import { RailChevron, RailHeaderButton, RailHeaderRow, RailLeadIcon, RailMetrics, RailRow, RailTrail, RailTrailActions } from './railRow';

export interface CronRailView {
  /** 源会话（fork / 切引擎前的父会话）。 */
  from: string;
  /** 快照 id 里当前仍绑定源会话的任务（实时状态）。 */
  tasks: CronTask[];
}

/** 行条可见性（由 TopRails 调用，参与容器空壳守卫）：未表态且候选实时存在。 */
export function useCronRailState(sessionId: string): CronRailView | null {
  const rail = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.cronRail);
  const cronTasks = useChatStore((s) => s.cronTasks);
  return useMemo(() => {
    if (!rail || rail.decision) return null;
    const tasks = rail.taskIds
      .map((id) => cronTasks.find((t) => t.id === id))
      .filter((t): t is CronTask => !!t && t.sessionId === rail.from);
    return tasks.length ? { from: rail.from, tasks } : null;
  }, [rail, cronTasks]);
}

export default function CronRail({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const view = useCronRailState(sessionId);
  const target = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const source = useChatStore((s) => s.sessions.find((m) => m.id === view?.from));
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<CronRailDecision | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (!view) return null;

  // 一次性任务不参与复制：同一时刻会双份触发（已到期未触发的还会双份补跑）。
  const copyBlocked = view.tasks.some((x) => x.onceAt != null);
  const engineHint =
    target && source && target.engine !== source.engine
      ? t('cronRailEngineHint', { engine: ENGINE_LABELS[target.engine] })
      : null;

  const act = async (decision: CronRailDecision): Promise<void> => {
    if (busy) return;
    setBusy(decision);
    setNotice(null);
    try {
      const r = await useChatStore.getState().actCronRail(sessionId, decision);
      if (!r.resolved) {
        // move 允许部分成功：正在触发的任务留在源会话，行条继续挂着等下次。
        const running = r.skipped.filter((x) => x.reason === 'running').length;
        setNotice(
          running > 0
            ? t('cronRailRunningLeft', { n: running })
            : t('cronRailLeft', { n: r.remaining.length }),
        );
      }
    } catch (err) {
      rlog.error('cron', 'cron rail act failed', { sessionId, decision }, err);
      setNotice(t('cronRailFailed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="border-b border-line bg-bg-panel/60">
      <RailHeaderRow>
        <RailHeaderButton onClick={() => setOpen((v) => !v)} expanded={open}>
          <RailLeadIcon tone="text-accent">
            <CalendarClock size={13} strokeWidth={2} />
          </RailLeadIcon>
          <span data-rail-title className="shrink-0 text-[12px] font-medium leading-[19px] text-ink">
            {t('cronRailTitle', { n: view.tasks.length })}
          </span>
          <span className="min-w-0 flex-1 truncate text-[12px] leading-[19px] text-ink-faint">
            {view.tasks.map((x) => x.name).join(' · ')}
          </span>
        </RailHeaderButton>
        <RailTrailActions>
          <button
            onClick={() => setOpen((v) => !v)}
            className="rounded-md px-1.5 text-[12px] font-medium leading-[19px] text-accent transition hover:bg-bg-active"
          >
            {open ? t('cronRailCollapse') : t('cronRailAct')}
          </button>
        </RailTrailActions>
        <RailTrail>
          <RailChevron expanded={open} />
        </RailTrail>
      </RailHeaderRow>

      <CollapsibleGroup expanded={open}>
        <div className="pb-2">
          <div className="space-y-0.5">
            {view.tasks.map((task) => {
              // 无触发计划的任务：enabled 启停对它无作用（tick 永不命中），显示「手动」
              // 而非「已停用」——后者会让用户以为「关了就不会再跑」，与列表页口径一致。
              const noSchedule = cronTaskHasNoSchedule(task);
              return (
                // 与主行同一网格：行首 16px 槽（圆点居中）→ 正文恒 36px，排期落指标列 R-56
                <RailRow key={task.id}>
                  <RailLeadIcon>
                    <span className="h-1 w-1 rounded-full bg-ink-faint/50" />
                  </RailLeadIcon>
                  <span className="min-w-0 flex-1 truncate text-[12px] leading-[18px] text-ink">{task.name}</span>
                  {task.onceAt != null && (
                    <span className="shrink-0 rounded border border-line bg-bg-panel px-1.5 py-0.5 text-[10px] font-medium leading-none text-ink-soft">
                      {t('cronKindOnce')}
                    </span>
                  )}
                  {!task.enabled && !noSchedule && (
                    <span className="shrink-0 rounded border border-line bg-bg-panel px-1.5 py-0.5 text-[10px] font-medium leading-none text-ink-faint">
                      {task.onceAt != null && task.lastRunAt ? t('cronRailDone') : t('cronRailDisabled')}
                    </span>
                  )}
                  <RailMetrics className="text-[11px] text-ink-faint">
                    <span>
                      {task.onceAt != null
                        ? describeOnce(task.onceAt, lang)
                        : noSchedule
                          ? t('cronKindManual')
                          : describeCrons(task.crons?.length ? task.crons : [task.cron], lang)}
                    </span>
                  </RailMetrics>
                  <RailTrail />
                </RailRow>
              );
            })}
          </div>

          <div className="mt-1.5 flex flex-wrap items-center justify-end gap-1.5 pl-9 pr-8">
            {notice && <span className="mr-auto text-[11px] leading-[19px] text-warn">{notice}</span>}
            <button
              onClick={() => void act('keep')}
              disabled={!!busy}
              className="rounded-full px-2.5 py-1 text-[12px] font-medium leading-[18px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
            >
              {t('cronRailKeep')}
            </button>
            <button
              onClick={() => void act('copy')}
              disabled={!!busy || copyBlocked}
              className="flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-[12px] font-medium leading-[18px] text-ink-soft transition hover:border-accent hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy === 'copy' && <BrandSpinner size={12} color="var(--accent)" className="self-center" />}
              {t('cronRailCopy')}
            </button>
            <button
              onClick={() => void act('move')}
              disabled={!!busy}
              className="flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[12px] font-medium leading-[18px] text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {busy === 'move' && <BrandSpinner size={12} color="#fff" className="self-center" />}
              {t('cronRailMove')}
            </button>
          </div>

          {(copyBlocked || engineHint) && (
            <div className="mt-1 space-y-0.5 pl-9 pr-8 text-right text-[11px] leading-[16px] text-ink-faint">
              {copyBlocked && <div>{t('cronRailCopyBlocked')}</div>}
              {engineHint && <div>{engineHint}</div>}
            </div>
          )}
        </div>
      </CollapsibleGroup>
    </div>
  );
}
