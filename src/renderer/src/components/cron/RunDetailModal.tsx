/**
 * RunDetailModal — 多目标定时任务的运行详情（只读）：单次 run 的目标条目
 * 状态 / 失败原因 / 耗时 / 跳转会话，历史 run 用 ‹ › 切换；进行中可「取消
 * 剩余」（温和取消，不杀在途回合），已结束且有失败可「重试失败项」。
 * 只读详情 → 允许 click-outside 关闭：document 捕获阶段 pointerdown 坐标
 * 命中测试（遮罩仍在，兜底吞掉穿透点击，避免误触下层表单控件）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, CircleAlert, ExternalLink, X } from 'lucide-react';

import type { CronRun, CronRunItemStatus, CronTask } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { rlog } from '../../log/logger';
import { useT, type MsgKey } from '../../i18n';
import { BrandSpinner } from '../brand';
import { useLayerTransition } from '../../layers/useLayerTransition';
import { MOTION_MODAL } from '../../lib/motionTokens';
import { Tip } from '../Tip';
import OverlaySurface from '../OverlaySurface';
import { DialogFooter, DialogHeader } from '../DialogFrame';
import { ACTIVITY_TEXT_AXIS_ML } from '../RowIconSlot';
import { fmtDurationCron, fmtInt, fmtTokens } from '@shared/format';

const STATUS_KEY: Record<CronRunItemStatus, MsgKey> = {
  pending: 'cronRunStatusPending',
  dispatching: 'cronRunStatusDispatching',
  running: 'cronRunStatusRunning',
  done: 'cronRunStatusDone',
  error: 'cronRunStatusError',
  skipped: 'cronRunStatusSkipped',
  canceled: 'cronRunStatusCanceled',
};

/** 状态图标（会话状态图标统一映射：执行中=BrandSpinner，完成=绿点，出错=红叹号，等待=灰点，取消=琥珀点）。 */
function RunItemIcon({ status }: { status: CronRunItemStatus }): JSX.Element {
  if (status === 'dispatching' || status === 'running') return <BrandSpinner size={12} className="text-accent" />;
  if (status === 'done') return <span className="h-1.5 w-1.5 rounded-full bg-ok" />;
  if (status === 'error') return <CircleAlert size={13} className="text-err" />;
  if (status === 'canceled') return <span className="h-1.5 w-1.5 rounded-full bg-warn" />;
  return <span className="h-1.5 w-1.5 rounded-full bg-ink-faint" />;
}

/** 耗时短格式：42s / 3m12s / 1h5m。 */
export function RunDetailModal({
  open,
  task,
  runId,
  onClose,
}: {
  open: boolean;
  /** 所属任务（null = 未就绪，不渲染）。 */
  task: CronTask | null;
  /** 初始定位的 run；null = 最新一条。 */
  runId?: string | null;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const cronRuns = useChatStore((s) => s.cronRuns);
  const sessions = useChatStore((s) => s.sessions);
  const cancelCronRun = useChatStore((s) => s.cancelCronRun);
  const runCronNow = useChatStore((s) => s.runCronNow);
  const [selId, setSelId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  // 该任务的全部 run（新 → 旧）。
  const runs = useMemo(
    () => (task ? cronRuns.filter((r) => r.taskId === task.id).slice().sort((a, b) => b.firedAt - a.firedAt) : []),
    [cronRuns, task],
  );

  // 打开时定位：指定 runId 否则最新一条；同时收起可能展开的错误行。
  useEffect(() => {
    if (!open || !task) return;
    const latest = useChatStore
      .getState()
      .cronRuns.filter((r) => r.taskId === task.id)
      .sort((a, b) => b.firedAt - a.firedAt)[0];
    setSelId(runId ?? latest?.id ?? null);
    setExpanded(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, task?.id, runId]);

  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);

  // click-outside 关闭（只读）：捕获阶段命中测试，点在卡片外即关；
  // 遮罩层本身仍铺满屏幕，穿透的 click 事件落在遮罩上被吞掉，不会误触下层。
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent): void => {
      if (dialogRef.current && !dialogRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open, onClose]);

  if (!mounted || !task) return null;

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
    onClose();
    useChatStore.getState().closeShellView('cron');
    const st = useChatStore.getState();
    st.selectSession(sessionId, { restoreRace: false });
    st.requestSidebarReveal(sessionId);
  };

  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      airspaceKind="view"
      source="cron.runDetail"
      onEscape={onClose}
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      <div
        ref={dialogRef}
        data-surface-role="dialog"
        className={`flex max-h-[82vh] w-[560px] flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        {/* 一体化顶栏：标题 + 翻页/关闭，自然衔接汇总与取消操作，全区仅底边单线 */}
        <DialogHeader scrollDivider className="flex-col items-stretch px-5 pb-2.5 pt-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">
              {task.name}
              {run && (
                <span className="ml-2 text-[11px] font-normal text-ink-faint">
                  {run.trigger === 'manual' ? t('cronRunTriggerManual') : t('cronRunTriggerSchedule')} · {new Date(run.firedAt).toLocaleString()}
                </span>
              )}
            </span>
            {runs.length > 1 && (
              <span className="flex shrink-0 items-center gap-0.5 text-ink-faint">
                <button
                  disabled={curIdx <= 0}
                  onClick={() => setSelId(runs[curIdx - 1]!.id)}
                  className="rounded-lg p-1 transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                >
                  <ChevronLeft size={14} />
                </button>
                <span className="text-[10.5px] tabular-nums">
                  {curIdx + 1}/{runs.length}
                </span>
                <button
                  disabled={curIdx < 0 || curIdx >= runs.length - 1}
                  onClick={() => setSelId(runs[curIdx + 1]!.id)}
                  className="rounded-lg p-1 transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                >
                  <ChevronRight size={14} />
                </button>
              </span>
            )}
            <button
              onClick={onClose}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
              aria-label={t('close')}
            >
              <X size={16} />
            </button>
          </div>

          {/* 汇总行：自然排布在标题下方，消除紧贴的双重硬线分割 */}
          {run && (
            <div className="mt-2 flex items-center gap-2.5 text-[12px] text-ink-soft">
              <span>{t('cronRunTotal', { n: total })}</span>
              <span className="text-ok">{t('cronRunOk', { n: okCount })}</span>
              {failCount > 0 && <span className="text-err">{t('cronRunFailed', { n: failCount })}</span>}
              {pendingCount > 0 && <span className="text-ink-faint">{t('cronRunPending', { n: pendingCount })}</span>}
              {run.status === 'running' && (
                pendingCount > 0 ? (
                  <button
                    disabled={cancelBusy}
                    onClick={() => {
                      setCancelBusy(true);
                      void cancelCronRun(run.id)
                        .catch((err) => rlog.error('chat', 'cron cancel run failed', { runId: run.id }, err))
                        .finally(() => setCancelBusy(false));
                    }}
                    className="ml-auto flex items-center gap-1.5 rounded-xl border border-line/60 px-3 py-0.5 text-[11.5px] text-ink-soft transition hover:border-err/40 hover:bg-bg-hover hover:text-err disabled:opacity-60"
                  >
                    {cancelBusy ? <BrandSpinner size={11} className="text-accent" /> : null}
                    {t('cronRunCancel')}
                  </button>
                ) : canceledCount > 0 ? (
                  <span className="ml-auto flex items-center gap-1 rounded-xl bg-bg-hover/60 px-3 py-0.5 text-[11.5px] text-ink-faint select-none">
                    {t('cronRunCanceledRest')}
                  </span>
                ) : null
              )}
            </div>
          )}
        </DialogHeader>

        {!run ? (
          <div className="py-12 text-center text-ui text-ink-faint">{t('cronRunEmpty')}</div>
        ) : (
          <>
            {/* 目标条目列表：纯净行排版，彻底移除每行生硬边框（去 Box-in-Box 盒套盒）与大圆角同心对齐 */}
            <div className="flex-1 overflow-y-auto scroll-quiet px-3.5 py-2">
              <div className="space-y-0.5">
                {items.map((item) => {
                  const key = `${run.id}:${item.sessionId}`;
                  const hasErr = !!item.error && (item.status === 'error' || item.status === 'skipped');
                  const isOpen = expanded === key;
                  return (
                    <div key={key} className="group rounded-xl px-3 py-2 transition hover:bg-bg-hover">
                      <div className="flex items-center gap-2">
                        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                          <RunItemIcon status={item.status} />
                        </span>
                        <Tip content={titleOf(item)} onlyOverflow>
                          <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{titleOf(item)}</span>
                        </Tip>
                        <span className={`shrink-0 text-[10.5px] ${item.status === 'error' ? 'text-err' : 'text-ink-faint'}`}>{t(STATUS_KEY[item.status])}</span>
                        <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">
                          {item.startedAt != null && item.endedAt != null ? fmtDurationCron(item.endedAt - item.startedAt) : ''}
                        </span>
                        {hasErr && (
                          <button
                            onClick={() => setExpanded(isOpen ? null : key)}
                            className="shrink-0 rounded-md p-0.5 text-ink-faint transition hover:bg-bg-active hover:text-ink"
                          >
                            <ChevronDown size={12} className={`transition ${isOpen ? 'rotate-180' : ''}`} />
                          </button>
                        )}
                        <Tip content={t('cronRunOpen')}>
                          <button
                            onClick={() => openSession(item.sessionId)}
                            className="flex shrink-0 items-center gap-0.5 rounded-lg px-2 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-active hover:text-accent"
                          >
                            {t('cronRunOpen')}
                            <ExternalLink size={10} className="self-center" />
                          </button>
                        </Tip>
                      </div>
                      {hasErr && isOpen && (
                        <div className={`${ACTIVITY_TEXT_AXIS_ML} mt-1.5 whitespace-pre-wrap break-words rounded-xl border border-err/15 bg-err/5 px-3 py-2 text-[11.5px] leading-relaxed text-err`}>
                          {item.error}
                        </div>
                      )}
                      {/* 交接台账（有值才渲染）：换引擎的 item 由主进程写实际口径 ——
                          全量档报「N 轮 ≈ tokens」，正文全留档连留/裁条数一并如实披露。
                          原生档（native）**不报 token**（其种子字符数含 base64 图片，
                          换算会夸大数个数量级），改披露交接了什么（件数缺省按 0）。 */}
                      {item.handover && (
                        <div className={`${ACTIVITY_TEXT_AXIS_ML} mt-0.5 text-[11px] leading-relaxed tabular-nums text-ink-faint`}>
                          {/* 逐档枚举（`EngineSwitchHandoverMode` 全值域）。**else 是「旧档」**：
                              历史 cron-runs.json 里仍有已下线的 `mode:'recent'` 记录，落进 else
                              被报成 keep-prose 就是账目撒谎 —— 故 else 文案专指「已下线的旧档」。
                              keep-prose 的 {kept}/{dropped} 是真账（回执 2026-09-27 补的字段）。 */}
                          {item.handover.native === true
                            ? t('cronHandoverLedgerNative', {
                                turns: fmtInt(item.handover.turns),
                                tools: fmtInt(item.handover.toolCalls ?? 0),
                                images: fmtInt(item.handover.images ?? 0),
                                skipped: fmtInt(item.handover.imagesSkipped ?? 0),
                              })
                            : item.handover.mode === 'full'
                              ? t('cronHandoverLedgerFull', {
                                  turns: fmtInt(item.handover.turns),
                                  tokens: fmtTokens(item.handover.estTokens),
                                })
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
                    </div>
                  );
                })}
              </div>
            </div>

            {run.status !== 'running' && failedIds.length > 0 && (
              <DialogFooter scrollDivider dividerClassName="border-line/50" className="justify-end px-5 py-3">
                <button
                  onClick={() => {
                    onClose();
                    void runCronNow(task.id, failedIds).catch((err) =>
                      rlog.error('chat', 'cron retry failed items failed', { taskId: task.id, count: failedIds.length }, err),
                    );
                  }}
                  className="rounded-xl bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 active:scale-[0.98]"
                >
                  {t('cronRunRetryFailed', { n: failedIds.length })}
                </button>
              </DialogFooter>
            )}
          </>
        )}
      </div>
    </OverlaySurface>
  );
}
