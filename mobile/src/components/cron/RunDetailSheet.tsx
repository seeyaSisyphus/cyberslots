/**
 * RunDetailSheet — 多目标定时任务的运行详情（桌面 RunDetailModal 的移动端同构，只读）：
 * 单次 run 的目标条目状态 / 失败原因 / 耗时 / 跳转会话，历史 run 用 ‹ › 切换；
 * 进行中可「取消剩余」（温和取消，不杀在途回合），已结束且有失败可「重试失败项」。
 * 只读详情 → 允许点遮罩关闭；返回键经组件内自包含 useBackIntercept 独立栈帧关闭。
 */

import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, CircleAlert, X } from 'lucide-react';

import type { CronRun, CronRunItemStatus, RemoteCronTask } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useT, type MobileMsgKey } from '../../i18n';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { haptics } from '../../services/haptics';
import { Sheet } from '../Sheet';
import { BrandSpinner } from '../BrandSpinner';
import { fmtDurationCron, fmtInt, fmtTokens } from '@shared/format';

const STATUS_KEY: Record<CronRunItemStatus, MobileMsgKey> = {
  pending: 'cronRunStatusPending',
  dispatching: 'cronRunStatusDispatching',
  running: 'cronRunStatusRunning',
  done: 'cronRunStatusDone',
  error: 'cronRunStatusError',
  skipped: 'cronRunStatusSkipped',
  canceled: 'cronRunStatusCanceled',
};

/** 状态图标（会话状态图标统一映射：执行中=BrandSpinner 金色，完成=绿点，出错=红叹号，取消=琥珀点，等待=灰点）。 */
function RunItemIcon({ status }: { status: CronRunItemStatus }): JSX.Element {
  if (status === 'dispatching' || status === 'running') return <BrandSpinner size={12} color="var(--accent)" />;
  if (status === 'done') return <span className="h-1.5 w-1.5 rounded-full bg-ok" />;
  if (status === 'error') return <CircleAlert size={13} className="text-err" />;
  if (status === 'canceled') return <span className="h-1.5 w-1.5 rounded-full bg-warn" />;
  return <span className="h-1.5 w-1.5 rounded-full bg-ink-faint" />;
}

/** 耗时短格式：42s / 3m12s / 1h5m。 */
export function RunDetailSheet({
  open,
  task,
  onClose,
  onOpenSession,
}: {
  open: boolean;
  /** 所属任务（null = 未就绪，不渲染）。 */
  task: RemoteCronTask | null;
  onClose: () => void;
  /** 「打开 ›」跳转目标会话（item.sessionId，fork 后新 id）；缺省 = 关抽屉 + hash 跳转。 */
  onOpenSession?: (sessionId: string) => void;
}): JSX.Element | null {
  const t = useT();
  const cronRuns = useRemoteStore((s) => s.cronRuns);
  const sessions = useRemoteStore((s) => s.sessions);
  const engines = useRemoteStore((s) => s.engines);
  const refreshCronRuns = useRemoteStore((s) => s.refreshCronRuns);
  const showToast = useRemoteStore((s) => s.showToast);
  const [selId, setSelId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [retryBusy, setRetryBusy] = useState(false);

  const taskId = task?.id;
  // 该任务的全部 run（新 → 旧）。
  const runs = useMemo(
    () => (taskId ? cronRuns.filter((r) => r.taskId === taskId).slice().sort((a, b) => b.firedAt - a.firedAt) : []),
    [cronRuns, taskId],
  );

  // 打开时定位最新一条 run 并拉取该任务台账切片（推送 cron.runsUpdated 持续全量对账）。
  useEffect(() => {
    if (!open || !taskId) return;
    setSelId(null);
    setExpanded(null);
    void refreshCronRuns(taskId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, taskId]);

  useBackIntercept(open && !!task, onClose, { modal: 'cron-run-detail' });

  if (!task) return null;

  const idx = runs.findIndex((r) => r.id === selId);
  const run: CronRun | undefined = runs[idx] ?? runs[0];
  const curIdx = run ? runs.indexOf(run) : -1;
  const items = run?.items ?? [];
  const total = items.length;
  const okCount = items.filter((i) => i.status === 'done').length;
  const failCount = items.filter((i) => i.status === 'error').length;
  const pendingCount = items.filter((i) => i.status === 'pending').length;
  const canceledCount = items.filter((i) => i.status === 'canceled').length;
  // 重试失败项：item.sessionId 是「当前目标会话」（lazy fork 后已更新为新 id，
  // 任务绑定同步跟随）——onlySessionIds 按它过滤，不能用 fork 前旧 id。
  const failedIds = [...new Set(items.filter((i) => i.status === 'error').map((i) => i.sessionId))];
  const titleOf = (item: { sessionId: string; originSessionId?: string }): string =>
    sessions.find((m) => m.id === item.sessionId)?.title ??
    (item.originSessionId ? sessions.find((m) => m.id === item.originSessionId)?.title : undefined) ??
    item.sessionId.slice(0, 8);
  const openSession = (sessionId: string): void => {
    haptics.selection();
    if (onOpenSession) {
      onOpenSession(sessionId);
      return;
    }
    onClose();
    location.hash = `#session/${sessionId}`;
  };
  const cancelRun = (): void => {
    if (!run || cancelBusy) return;
    setCancelBusy(true);
    client
      .call('cron.cancelRun', { runId: run.id }, 30_000)
      .catch(() => showToast(t('failed')))
      .finally(() => setCancelBusy(false));
  };
  const retryFailed = (): void => {
    if (retryBusy || !failedIds.length) return;
    setRetryBusy(true);
    client
      .call('cron.trigger', { id: task.id, onlySessionIds: failedIds }, 30_000)
      .then(() => {
        showToast(t('success'));
        onClose();
      })
      .catch(() => showToast(t('failed')))
      .finally(() => setRetryBusy(false));
  };

  return (
    <Sheet open={open} onClose={onClose} dock high portal cardClassName="flex flex-col">
      {/* 吸顶毛玻璃 Header：任务名 + 历史 run ‹ i+1/len › 切换 + ✕（双重圆角保护） */}
      <div
        className="flex shrink-0 items-center justify-between gap-2 px-4 py-3 select-none z-10 rounded-t-sheet"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
          {task.name}
        </span>
        {runs.length > 1 && (
          <span className="flex shrink-0 items-center gap-0.5 text-ink-faint">
            <button
              type="button"
              disabled={curIdx <= 0}
              onClick={() => setSelId(runs[curIdx - 1]!.id)}
              className="flex h-7 w-7 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-40"
              aria-label="‹"
            >
              <ChevronLeft size={15} />
            </button>
            <span className="text-[10.5px] tabular-nums">
              {curIdx + 1}/{runs.length}
            </span>
            <button
              type="button"
              disabled={curIdx < 0 || curIdx >= runs.length - 1}
              onClick={() => setSelId(runs[curIdx + 1]!.id)}
              className="flex h-7 w-7 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-40"
              aria-label="›"
            >
              <ChevronRight size={15} />
            </button>
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label={t('close')}
        >
          <X size={17} />
        </button>
      </div>

      {!run ? (
        <div className="flex flex-1 items-center justify-center py-12 text-[12.5px] text-ink-faint">{t('cronRunEmpty')}</div>
      ) : (
        <>
          {/* 副标题行：触发方式 + 时间 +（串行/并行）+（切换到 X） */}
          <div className="shrink-0 px-4 pb-1.5 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
            {run.trigger === 'manual' ? t('cronRunTriggerManual') : t('cronRunTriggerSchedule')} · {new Date(run.firedAt).toLocaleString()}
            {total > 1 && <> · {task.serial ? t('cronExecSerial') : t('cronExecParallel')}</>}
            {task.switchEngine && <> · {t('cronRunSwitch', { engine: engines.find((e) => e.id === task.switchEngine)?.label ?? task.switchEngine })}</>}
          </div>

          {/* 汇总行：共 N · 成功 x · 失败 y · 未跑 z（+ 进行中「取消剩余」/「已取消剩余」演进式状态机） */}
          <div className="flex shrink-0 items-center gap-2.5 px-4 pb-2 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
            <span>{t('cronRunTotal', { n: total })}</span>
            <span className="text-ok">{t('cronRunOk', { n: okCount })}</span>
            {failCount > 0 && <span className="text-err">{t('cronRunFailed', { n: failCount })}</span>}
            {pendingCount > 0 && <span className="text-ink-faint">{t('cronRunPending', { n: pendingCount })}</span>}
            {run.status === 'running' && (
              pendingCount > 0 ? (
                <button
                  type="button"
                  disabled={cancelBusy}
                  onClick={cancelRun}
                  className="ml-auto flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11.5px] transition active:scale-[0.98] disabled:opacity-60"
                  style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
                >
                  {cancelBusy ? <BrandSpinner size={11} color="var(--accent)" /> : null}
                  {t('cronRunCancel')}
                </button>
              ) : canceledCount > 0 ? (
                <span
                  className="ml-auto flex items-center gap-1 rounded-xl px-2.5 py-1 text-[11.5px] select-none text-ink-faint"
                  style={{ background: 'color-mix(in srgb, var(--bg-hover) 65%, transparent)' }}
                >
                  {t('cronRunCanceledRest')}
                </span>
              ) : null
            )}
          </div>

          {/* 目标条目（inset 分组卡：无外边框，divide 微细线） */}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-2">
            <div className="overflow-hidden rounded-2xl bg-bg-panel/75 divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)]">
              {items.map((item) => {
                const key = `${run.id}:${item.sessionId}`;
                const hasErr = !!item.error && (item.status === 'error' || item.status === 'skipped');
                const isOpen = expanded === key;
                return (
                  <div key={key} className="px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                        <RunItemIcon status={item.status} />
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[13px]" style={{ color: 'var(--ink)' }}>
                        {titleOf(item)}
                      </span>
                      <span className={`shrink-0 text-[10.5px] ${item.status === 'error' ? 'text-err' : 'text-ink-faint'}`}>{t(STATUS_KEY[item.status])}</span>
                      <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">
                        {item.startedAt != null && item.endedAt != null ? fmtDurationCron(item.endedAt - item.startedAt) : ''}
                      </span>
                      {hasErr && (
                        <button
                          type="button"
                          onClick={() => setExpanded(isOpen ? null : key)}
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition active:scale-90"
                          aria-expanded={isOpen}
                        >
                          <ChevronDown size={12} className={`transition ${isOpen ? 'rotate-180' : ''}`} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openSession(item.sessionId)}
                        className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-ink-faint transition active:opacity-60"
                      >
                        {t('cronRunOpen')} ›
                      </button>
                    </div>
                    {/* 换引擎交接台账（仅真发生过交接的 item 有值）：全量档披露轮数/估算 tokens，
                        正文全留档披露留/裁条数；历史台账里的 recent 旧档单独标注 ——
                        有损交接必须在运行台账里看得见。
                        原生档（native）**不报 token**（种子字符数含 base64 图片，换算会夸大
                        数个数量级），改披露交接了什么（件数缺省按 0，不渲染 undefined）。 */}
                    {item.handover && (
                      <div className="ml-[22px] mt-1 text-[10.5px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                        {/* 与桌面同口径：逐档枚举（`EngineSwitchHandoverMode` 全值域）。
                            **else 是「旧档」** —— 历史台账里仍有已下线的 `mode:'recent'` 记录，
                            落进 else 被报成 keep-prose 就是账目撒谎。 */}
                        {item.handover.native === true
                          ? t('cronHandoverLedgerNative', {
                              // 千分位与桌面同源（@shared/format）：四位数以上轮次/张数
                              // 两端显示必须一致，别手写 toLocaleString。
                              turns: fmtInt(item.handover.turns),
                              tools: fmtInt(item.handover.toolCalls ?? 0),
                              images: fmtInt(item.handover.images ?? 0),
                              skipped: fmtInt(item.handover.imagesSkipped ?? 0),
                            })
                          : item.handover.mode === 'full'
                            ? t('cronHandoverLedgerFull', { turns: fmtInt(item.handover.turns), tokens: fmtTokens(item.handover.estTokens) })
                            : item.handover.mode === 'keep-prose'
                              ? t('cronHandoverLedgerKeepProse', {
                                  turns: fmtInt(item.handover.turns),
                                  tokens: fmtTokens(item.handover.estTokens),
                                  kept: fmtInt(item.handover.keptToolOutputs ?? 0),
                                  dropped: fmtInt(item.handover.droppedToolOutputs ?? 0),
                                })
                              : t('cronHandoverLedgerLegacy', {
                                  turns: fmtInt(item.handover.turns),
                                  dropped: fmtInt(item.handover.droppedTurns),
                                })}
                      </div>
                    )}
                    {hasErr && isOpen && (
                      <div className="ml-[22px] mt-1 whitespace-pre-wrap break-words rounded-xl bg-err/5 px-2.5 py-1.5 text-[11.5px] leading-relaxed text-err">
                        {item.error}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* 已结束且有失败：底部金色通栏「重试失败项 (N)」 */}
          {run.status !== 'running' && failedIds.length > 0 && (
            <div className="shrink-0 px-4 pb-4 pt-2">
              <button
                type="button"
                disabled={retryBusy}
                onClick={retryFailed}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl py-2.5 text-[13px] font-medium text-white transition active:scale-[0.98] disabled:opacity-60"
                style={{ background: 'var(--accent)' }}
              >
                {retryBusy && <BrandSpinner size={12} color="#fff" />}
                {t('cronRunRetryFailed', { n: failedIds.length })}
              </button>
            </div>
          )}
        </>
      )}
    </Sheet>
  );
}
