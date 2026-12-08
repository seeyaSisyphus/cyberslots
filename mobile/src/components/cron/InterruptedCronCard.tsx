/**
 * InterruptedCronCard — 定时任务「中断恢复卡」（桌面总控台同名卡片的移动端同构）：
 * 程序退出打断的运行经启动自愈标记 interrupted 后在此常驻提示——通知是瞬态的，
 * 卡片留到处理为止。每任务只取最新一条 run：被「继续」产生的新 run 顶替后自然消失；
 * × 暂缓仅当次应用运行期有效（重启未处理会再现，与未处理事实一致）。
 * 「继续剩余 N 项」走 cron.trigger onlySessionIds 重跑未完成目标——产生新 run，历史留痕。
 */

import { useMemo, useState } from 'react';
import { CircleAlert, X } from 'lucide-react';

import type { CronRun, RemoteCronTask } from '../../rpc/protocol';
import { client, useRemoteStore, type RemoteStore } from '../../store/remoteStore';
import { useT } from '../../i18n';
import { BrandSpinner } from '../BrandSpinner';
import { RunDetailSheet } from './RunDetailSheet';

/** 会话级（应用运行期）已暂缓的中断 run id（与桌面模块级集合同语义）。 */
const dismissedInterruptedRuns = new Set<string>();
const EMPTY_CRON_RUNS: CronRun[] = [];
const EMPTY_CRON_TASKS: RemoteCronTask[] = [];

export function selectCronRunsState(state: RemoteStore): CronRun[] {
  return Array.isArray(state.cronRuns) ? state.cronRuns : EMPTY_CRON_RUNS;
}

export function selectCronTasksState(state: RemoteStore): RemoteCronTask[] {
  return Array.isArray(state.crons) ? state.crons : EMPTY_CRON_TASKS;
}

export function InterruptedCronCard({ onOpenSession }: { onOpenSession: (sessionId: string) => void }): JSX.Element | null {
  const t = useT();
  const cronRuns = useRemoteStore(selectCronRunsState);
  const crons = useRemoteStore(selectCronTasksState);
  const showToast = useRemoteStore((s) => s.showToast);
  const [resumeBusy, setResumeBusy] = useState<string | null>(null);
  const [detailTask, setDetailTask] = useState<RemoteCronTask | null>(null);
  const [dismissBump, setDismissBump] = useState(0);

  const entries = useMemo(() => {
    void dismissBump; // 模块级暂缓集合变更后触发重算
    const latestByTask = new Map<string, CronRun>();
    for (const r of cronRuns) {
      const cur = latestByTask.get(r.taskId);
      if (!cur || r.firedAt > cur.firedAt) latestByTask.set(r.taskId, r);
    }
    return [...latestByTask.values()]
      .filter((r) => r.interrupted === true && !dismissedInterruptedRuns.has(r.id))
      .map((r) => ({
        run: r,
        task: crons.find((x) => x.id === r.taskId),
        done: r.items.filter((i) => i.status === 'done').length,
        remaining: r.items.filter((i) => i.status !== 'done').map((i) => i.sessionId),
      }))
      .filter((e) => e.task !== undefined && e.remaining.length > 0);
  }, [cronRuns, crons, dismissBump]);

  if (entries.length === 0) return null;

  const resume = async (runId: string, taskId: string, remaining: string[]): Promise<void> => {
    setResumeBusy(runId);
    try {
      await client.call('cron.trigger', { id: taskId, onlySessionIds: remaining });
      showToast(t('success'));
    } catch {
      showToast(t('failed'));
    } finally {
      setResumeBusy(null);
    }
  };

  return (
    <div
      className="rounded-2xl p-3"
      style={{
        background: 'color-mix(in srgb, var(--warn) 6%, var(--bg-panel))',
        border: '1px solid color-mix(in srgb, var(--warn) 22%, transparent)',
      }}
    >
      <div className="flex items-center gap-1.5 pb-1.5 text-[11.5px] font-semibold" style={{ color: 'var(--ink-soft)' }}>
        <CircleAlert size={12} className="shrink-0 self-center" style={{ color: 'var(--warn)' }} />
        {t('cronInterruptedTitle')}
      </div>
      <div className="space-y-0.5">
        {entries.map(({ run, task, done, remaining }) => (
          <div key={run.id} className="flex items-center gap-2 rounded-xl px-1.5 py-1.5">
            <button onClick={() => setDetailTask(task!)} className="flex min-w-0 flex-1 items-baseline gap-1.5 text-left">
              <span className="min-w-0 truncate text-[12.5px]" style={{ color: 'var(--ink)' }}>
                {task!.name}
              </span>
              <span className="shrink-0 text-[10.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                {t('cronInterruptedProgress', { done, total: run.items.length })}
              </span>
            </button>
            <button
              disabled={resumeBusy === run.id}
              onClick={() => void resume(run.id, run.taskId, remaining)}
              className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition active:scale-[0.97] disabled:opacity-50"
              style={{ background: 'color-mix(in srgb, var(--warn) 15%, transparent)', color: 'var(--warn)' }}
            >
              {resumeBusy === run.id && <BrandSpinner size={11} color="var(--warn)" />}
              {t('cronInterruptedResume', { n: remaining.length })}
            </button>
            <button
              aria-label={t('cronInterruptedDismiss')}
              onClick={() => {
                dismissedInterruptedRuns.add(run.id);
                setDismissBump((n) => n + 1);
              }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition active:scale-90"
              style={{ color: 'var(--ink-faint)' }}
            >
              <X size={12} />
            </button>
          </div>
        ))}
      </div>
      {detailTask && <RunDetailSheet open task={detailTask} onClose={() => setDetailTask(null)} onOpenSession={onOpenSession} />}
    </div>
  );
}
