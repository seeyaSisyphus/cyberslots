/**
 * ScheduledView — cron task manager modal (codex desktop "Scheduled
 * tasks" equivalent): list with enable toggle / run-now / delete, plus
 * an inline create-edit form. The form picks engine / model / thinking
 * effort / workspace / attachments and configures the schedule visually
 * (CronBuilder) instead of hand-writing cron; cron validation happens in
 * the main process, save errors surface inline.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, CalendarOff, Check, File, FolderOpen, ListChecks, MessageSquare, Paperclip, Pencil, Play, Plus, X } from 'lucide-react';

import type { CronTask, EngineId, WorkspaceInfo } from '@shared/types';
import { effortLabel, timeAgo } from '@shared/format';
import { useChatStore, type DraftAttachment } from '../store/chatStore';
import { needsPiCatalog } from '../store/piCatalogLoader';
import { rlog } from '../log/logger';
import { useT } from '../i18n';
import { BrandHero, BrandSpinner } from './brand';
import { useLayerTransition } from '../layers/useLayerTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { EngineIcon, ENGINE_LABELS, useEngineOrder } from './EngineIcon';
import { IMAGE_RE, ImageThumb, Lightbox, draftLightboxSlots } from './attachments';
import { Tip } from './Tip';
import { SlideTabs } from './SlideTabs';
import { CronBuilder } from './cron/CronBuilder';
import { cronTaskHasNoSchedule, describeCrons, describeOnce } from '@shared/cronFmt';
import { defaultOnceAt, OncePicker } from './cron/OncePicker';
import { SessionPickerModal } from './cron/SessionPickerModal';
import { RunDetailModal } from './cron/RunDetailModal';
import { ConfirmTrashButton } from './ConfirmTrashButton';
import { modelDisplayLabel } from '@shared/engineModelCatalog';
import { useEngineCatalogs } from '../hooks/useEngineCatalogs';
import { withCurrent } from '@shared/modelCatalog';
import { dshPresetLabel, resolveEffectiveDshPreset } from '@shared/dshPresets';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { FolderBrowserModal } from './FolderBrowserModal';
import { Select } from './Select';
import OverlaySurface from './OverlaySurface';

/** 任务目标会话集合：旧单绑定字段 sessionId + 多目标 sessionIds 合并去重（读侧兼容）。 */
function taskTargetIds(task: CronTask): string[] {
  return [...new Set([...(task.sessionId ? [task.sessionId] : []), ...(task.sessionIds ?? [])])];
}

const EMPTY: CronTask = {
  id: '',
  name: '',
  cron: '0 9 * * *',
  crons: ['0 9 * * *'],
  prompt: '',
  engine: 'codex',
  cwd: '',
  enabled: true,
  createdAt: 0,
};

export default function ScheduledView(): JSX.Element | null {
  const t = useT();
  const open = useChatStore((s) => s.cronOpen);
  const tasks = useChatStore((s) => s.cronTasks);
  // 任一 run 在执行 → 列表态标题处挂进行态指示（编辑态标题属于具体任务，不混淆语义）。
  const anyRunning = useChatStore((s) => s.cronRuns.some((r) => r.status === 'running'));
  const sessions = useChatStore((s) => s.sessions);
  const attachSessionId = useChatStore((s) => s.cronAttachSessionId);
  const listSessionId = useChatStore((s) => s.cronListSessionId);
  const loadCron = useChatStore((s) => s.loadCron);
  const saveCron = useChatStore((s) => s.saveCron);
  const deleteCron = useChatStore((s) => s.deleteCron);
  const runCronNow = useChatStore((s) => s.runCronNow);
  const [editing, setEditing] = useState<CronTask | null>(null);
  const [error, setError] = useState('');
  /* 列表未到达前 cronTasks 是初始 []，与真正的空态不可分 — 若 store 已有缓存任务，保持 true 并在后台静默刷新，防止每次打开弹窗闪烁 */
  const [loaded, setLoaded] = useState(() => useChatStore.getState().cronTasks.length > 0);
  const [saving, setSaving] = useState(false);
  /* 执行中编辑的目标对账提示（保存后短暂横幅：追加/移除已同步到进行中的运行） */
  const [reconcileHint, setReconcileHint] = useState<string | null>(null);

  useEffect(() => {
    if (!reconcileHint) return;
    const timer = setTimeout(() => setReconcileHint(null), 6000);
    return () => clearTimeout(timer);
  }, [reconcileHint]);

  useEffect(() => {
    if (!open) return;
    // 只在 cronOpen false→true 跳变时初始化。禁止把 sessions 等易变数据放进依赖：
    // 首次运行已清空 cronEditTask/cronAttachSessionId，重跑会落进 else 分支
    // setEditing(null)，把填了一半的新建表单静默打回总览列表（通知弹出/
    // 其他会话状态变更等任何 sessions 引用更新都会触发）。会话查找改走 getState。
    const st = useChatStore.getState();
    // 优先：编辑既有任务；次选：从对话菜单「添加定时任务」— 预填绑定该会话的新建草稿。
    const editTask = st.cronEditTask;
    const attachId = st.cronAttachSessionId;
    if (editTask) {
      useChatStore.setState({ cronEditTask: null, cronListSessionId: null });
      setEditing({ ...editTask });
    } else if (attachId) {
      useChatStore.setState({ cronAttachSessionId: null, cronListSessionId: null });
      const sess = st.sessions.find((m) => m.id === attachId);
      setEditing({
        ...EMPTY,
        sessionId: attachId,
        engine: sess?.engine ?? 'codex',
        cwd: sess?.cwd ?? '',
        workspaceId: sess?.workspaceId,
      });
    } else {
      // 「查看本会话定时任务」/侧栏入口：停留在列表（cronListSessionId 保留作为过滤）。
      setEditing(null);
    }
    setError('');
    // 仅在内存完全无任务缓存时切 loading 骨架，已有数据时保持列表可见并在后台静默对账
    if (st.cronTasks.length === 0) {
      setLoaded(false);
    }
    void st.loadCron().finally(() => setLoaded(true));
  }, [open]);

  // 锁存打开期间的会话过滤与作用域：在关闭及离场动画期间（open=false 但动画尚在播放）
  // 保持锁定，即使 close() 立即清空了 store 中的 cronListSessionId，正在离场的弹窗
  // 内部依然稳定呈现当前会话视图，彻底根除卡片高度在中线上暴涨撕裂后消失的异常。
  const activeListSessionIdRef = useRef<string | null>(null);
  if (open) {
    activeListSessionIdRef.current = listSessionId;
  }
  const effectiveListSessionId = open ? listSessionId : activeListSessionIdRef.current;

  const close = (): void => {
    useChatStore.setState({
      cronOpen: false,
      cronAttachSessionId: null,
      cronListSessionId: null,
      cronEditTask: null,
    });
  };

  // Esc：编辑既有任务时退回列表（保草稿）；新建（无 id）或列表态直接关闭面板。
  // 走 OverlaySurface 的 onEscape，由全局 layer Esc 栈按 topmost 分发。
  const handleEscape = (): void => {
    if (editing && editing.id) {
      setEditing(null);
      setError('');
    } else {
      close();
    }
  };
  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);

  if (!mounted) return null;
  // 「查看本会话定时任务」：列表只显示绑定到该会话的任务（无任务也弹窗，空态告知）。
  const listSession = effectiveListSessionId ? sessions.find((m) => m.id === effectiveListSessionId) ?? null : null;
  const archivedListSession = !!listSession?.archived;
  const visibleTasks = listSession ? tasks.filter((x) => taskTargetIds(x).includes(listSession.id)) : tasks;
  const startNew = listSession
    ? (): void => {
        // 已归档会话不允许新增定时任务（菜单入口已禁用；这里兜底）。
        if (archivedListSession) return;
        useChatStore.setState({ cronListSessionId: null });
        setEditing({
          ...EMPTY,
          sessionId: listSession.id,
          engine: listSession.engine,
          cwd: listSession.cwd ?? '',
          workspaceId: listSession.workspaceId,
        });
        setError('');
      }
    : (): void => {
        setEditing({ ...EMPTY });
        setError('');
      };
  const submit = async (payload?: CronTask): Promise<void> => {
    const task = payload ?? editing;
    if (!task) return;
    setSaving(true);
    try {
      // 执行中编辑的目标对账提示：保存成功后按「进行中的 run 实际会发生的
      // 变化」给反馈（追加 = 新目标且不在 run 项里；移除 = pending 项被移出）。
      const prev = tasks.find((x) => x.id === task.id);
      await saveCron(task);
      if (prev) {
        const runRec = useChatStore.getState().cronRuns.find((r) => r.taskId === task.id && r.status === 'running');
        if (runRec) {
          const prevIds = new Set([prev.sessionId, ...(prev.sessionIds ?? [])].filter(Boolean) as string[]);
          const nextIds = new Set([task.sessionId, ...(task.sessionIds ?? [])].filter(Boolean) as string[]);
          const known = new Set(runRec.items.flatMap((i) => [i.sessionId, i.originSessionId].filter(Boolean) as string[]));
          const added = [...nextIds].filter((x) => !prevIds.has(x) && !known.has(x)).length;
          const removed = runRec.items.filter((i) => i.status === 'pending' && !nextIds.has(i.sessionId)).length;
          const parts = [
            added > 0 ? t('cronReconcileAdded', { n: added }) : '',
            removed > 0 ? t('cronReconcileRemoved', { n: removed }) : '',
          ].filter(Boolean);
          if (parts.length) setReconcileHint(parts.join(' · '));
        }
      }
      setEditing(null);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <OverlaySurface
      mode="window"
      z="z-40"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      airspaceKind="view"
      source="view.scheduled"
      onEscape={handleEscape}
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      /* 新建/编辑表单打开时点击空白处不关闭 — 防止误触丢失填了一半的内容（列表态无内容损失，保留点空白关闭） */
      onClick={editing ? undefined : close}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex max-h-[88vh] w-[800px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          {/* 新建/编辑时标题直接切到「新建定时任务」，不再在右侧放个看着像按钮的图标 */}
          <span className="flex min-w-0 items-center gap-2 text-sm font-semibold">
            <CalendarClock size={15} className="shrink-0" />
            {editing ? (
              editing.id ? (
                <span className="truncate">{editing.name || t('cronEditTitle')}</span>
              ) : (
                t('cronNewTitle')
              )
            ) : listSession ? (
              <span className="truncate">
                {t('cronStripTitle')} · {listSession.title}
              </span>
            ) : (
              t('scheduled')
            )}
            {!editing && anyRunning && <BrandSpinner size={13} className="shrink-0" />}
          </span>
          <div className="flex items-center gap-1">
            <Tip content={t('close')}>
              <button
                onClick={close}
                className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                aria-label={t('close')}
              >
                <X size={16} />
              </button>
            </Tip>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-5 pt-2">
          {/* 执行中编辑的目标对账提示（6s 自动消失，可手动关） */}
          {reconcileHint && !editing && (
            <div className="mb-3 flex items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-[12px] text-accent">
              <Check size={13} className="shrink-0 self-center" />
              <span className="min-w-0 flex-1 truncate">{reconcileHint}</span>
              <button onClick={() => setReconcileHint(null)} className="shrink-0 rounded p-0.5 hover:opacity-70" aria-label={t('close')}>
                <X size={12} />
              </button>
            </div>
          )}
          {editing ? (
            <TaskForm
              key={editing.id || 'new'}
              task={editing}
              onChange={setEditing}
              onSubmit={(tt) => void submit(tt)}
              onCancel={() => setEditing(null)}
              error={error}
              saving={saving}
            />
          ) : !loaded ? (
            <div className="flex flex-col items-center gap-2 py-14 text-ui text-ink-faint">
              {/* 面板内容区级等待按规范用 BrandHero */}
              <BrandHero size={48} />
              {t('cronLoading')}
            </div>
          ) : visibleTasks.length === 0 ? (
            <div className="flex flex-col items-center gap-3 py-14 text-center text-ui leading-7 text-ink-faint">
              <BrandHero size={56} />
              <div>
                {listSession ? t('cronStripEmpty') : t('cronEmpty')}
                <br />
                {t('cronEmptyHint')}
              </div>
              {!archivedListSession && <NewTaskButton onCreate={startNew} />}
            </div>
          ) : (
            <div className="space-y-2">
              {visibleTasks.map((t) => (
                <TaskRow
                  key={t.id}
                  task={t}
                  scoped={!!listSession}
                  onToggle={() => void saveCron({ ...t, enabled: !t.enabled })}
                  onEdit={() => {
                    setEditing(t);
                    setError('');
                  }}
                  onRun={() => runCronNow(t.id)}
                  onDelete={() => void deleteCron(t.id)}
                  onNavigate={() => {
                    useChatStore.setState({ cronOpen: false, cronAttachSessionId: null });
                    if (t.sessionId) useChatStore.getState().selectSession(t.sessionId);
                  }}
                />
              ))}
              {!archivedListSession && <NewTaskButton onCreate={startNew} />}
            </div>
          )}
        </div>
      </div>
    </OverlaySurface>
  );
}

function TaskRow({
  task,
  scoped = false,
  onToggle,
  onEdit,
  onRun,
  onDelete,
  onNavigate,
}: {
  task: CronTask;
  /** 对话内清单：绑定关系与工作目录都继承自该对话，不再重复展示。 */
  scoped?: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onRun: () => Promise<void>;
  onDelete: () => void;
  onNavigate: () => void;
}): JSX.Element {
  /* 立即运行会真正拉起引擎会话 — 进行中态用品牌 spinner 替换图标（同 MissionControl） */
  const [running, setRunning] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const ws = useChatStore((s) => s.settings?.workspaces.find((w) => w.id === task.workspaceId));
  const sessions = useChatStore((s) => s.sessions);
  const cronRuns = useChatStore((s) => s.cronRuns);
  const cancelCronRun = useChatStore((s) => s.cancelCronRun);
  const targets = taskTargetIds(task);
  const boundSession = targets.length === 1 ? sessions.find((m) => m.id === targets[0]) : undefined;
  const archivedBound = targets.length > 0 && targets.every((id) => sessions.find((m) => m.id === id)?.archived);
  const modelLabel = useChatStore((s) =>
    task.modelId
      ? modelDisplayLabel(task.engine, task.modelId, {
          codexCatalog: s.codexCatalog,
          ompCatalog: s.ompCatalog,
          kimiModels: s.kimiModels,
          // 已绑定单会话的任务：借用该会话的 KAP 目录投影（未绑定/已失绑则
          // 缺席，回落 config 别名表，同 MessageItem 的降级链）。
          kimiCatalog: boundSession ? s.ui[boundSession.id]?.models?.catalog : undefined,
          claudeLabels: s.claudeModelLabels,
          lang,
        })
      : '',
  );
  const hasMeta = !!(task.modelId || task.effort || task.workspaceId || task.attachments?.length);
  const effectiveCrons = task.crons?.length ? task.crons : [task.cron];
  const isOnce = task.onceAt != null;
  // 无 crons 且无 onceAt = 纯手动任务（只经「立即运行」触发）：主进程 tick 对它
  // 永不命中，故启停开关对它无任何作用，改以静态「手动」标记代替（判据双端同源）。
  const noSchedule = cronTaskHasNoSchedule(task);
  // 该任务的运行记录（新 → 旧）：进行中 run 驱动行内进度，最新 run 驱动摘要行。
  const runs = useMemo(() => cronRuns.filter((r) => r.taskId === task.id).sort((a, b) => b.firedAt - a.firedAt), [cronRuns, task.id]);
  const runningRun = runs.find((r) => r.status === 'running');
  const latestRun = runs[0];
  const runProgress = runningRun
    ? {
        terminal: runningRun.items.filter((i) => i.status === 'done' || i.status === 'error' || i.status === 'skipped' || i.status === 'canceled').length,
        total: runningRun.items.length,
      }
    : null;

  return (
    <div className={`rounded-xl border border-line px-4 py-3 ${task.enabled || noSchedule ? 'bg-bg' : 'bg-bg-panel opacity-70'}`}>
      <div className="flex items-center gap-2">
        {noSchedule ? (
          /* 纯手动任务：没有触发计划，启停开关没有任何作用 —— 不摆一个点了也不改变
             行为的开关，改以静态「手动」标记直说它只经「立即运行」触发。 */
          <Tip content={archivedBound ? t('cronArchivedPaused') : t('cronNoScheduleHint')}>
            <span className="flex h-4 w-7 shrink-0 cursor-help items-center justify-center rounded-full bg-bg-active text-ink-faint">
              <CalendarOff size={11} />
            </span>
          </Tip>
        ) : (
          <Tip content={archivedBound ? t('cronArchivedPaused') : task.enabled ? t('cronToggleOff') : isOnce && task.onceAt! < Date.now() ? t('cronOnceRefire') : t('cronToggleOn')}>
            <button
              onClick={onToggle}
              disabled={archivedBound}
              aria-label={task.enabled ? t('cronToggleOff') : t('cronToggleOn')}
              className={`h-4 w-7 rounded-full transition-colors ${task.enabled ? 'bg-accent' : 'bg-bg-active'} ${archivedBound ? 'cursor-not-allowed opacity-50' : ''}`}
            >
              <span className={`block h-3 w-3 rounded-full bg-white transition-transform duration-150 ${task.enabled ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
            </button>
          </Tip>
        )}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{task.name}</span>
        {targets.length === 1 && !scoped && (
          <Tip content={t('cronBoundToChat')}>
            <button
              onClick={onNavigate}
              className="flex max-w-48 shrink-0 items-center gap-1 truncate rounded-md bg-bg-active px-1.5 py-0.5 text-[11px] text-ink-soft hover:text-accent"
            >
              <MessageSquare size={11} className="shrink-0 self-center" />
              <span className="truncate">{boundSession?.title ?? targets[0]}</span>
            </button>
          </Tip>
        )}
        {targets.length > 1 && (
          <Tip content={t('cronTargetsBadge', { n: targets.length })}>
            <button
              onClick={() => setDetailOpen(true)}
              className="flex shrink-0 items-center gap-1 rounded-md bg-bg-active px-1.5 py-0.5 text-[11px] text-ink-soft hover:text-accent"
            >
              <MessageSquare size={11} className="shrink-0 self-center" />
              <span className="tabular-nums">{t('cronTargetsBadge', { n: targets.length })}</span>
            </button>
          </Tip>
        )}
        <Tip content={isOnce ? `${new Date(task.onceAt!).toLocaleString()} · ${t('cronKindOnce')}` : noSchedule ? `${t('cronKindManual')} · ${t('cronManualHint')}` : `${effectiveCrons.join(' | ')} · ${t('cronFieldSchedule')}`}>
          <span className="shrink-0 max-w-72 truncate rounded-md bg-bg-active px-1.5 py-0.5 text-[11px] text-ink-soft">
            {isOnce ? describeOnce(task.onceAt!, lang) : noSchedule ? t('cronKindManual') : describeCrons(effectiveCrons, lang)}
          </span>
        </Tip>
        {/* 多目标运行进度：终态条目/总目标（点击开运行详情）+ 温和取消（不杀在途回合，只停后续派发） */}
        {runningRun && runProgress && (
          <span className="flex shrink-0 items-center gap-1.5 rounded-md bg-accent-soft px-1.5 py-0.5 text-[11px] text-accent">
            <Tip content={t('cronRunOpenDetail')}>
              <button onClick={() => setDetailOpen(true)} className="flex items-center gap-1.5 hover:opacity-75">
                <BrandSpinner size={13} color="var(--accent)" />
                <span className="tabular-nums">
                  {runProgress.terminal}/{runProgress.total}
                </span>
              </button>
            </Tip>
            <Tip content={t('cronRunCancel')}>
              <button
                onClick={() =>
                  void cancelCronRun(runningRun.id).catch((err) => rlog.error('chat', 'cron cancel run failed', { runId: runningRun.id }, err))
                }
                className="rounded p-0.5 hover:text-err"
              >
                <X size={10} />
              </button>
            </Tip>
          </span>
        )}
        <Tip content={runningRun ? t('cronTaskRunning') : archivedBound ? t('cronArchivedPaused') : t('mcCronRunNow')}>
          <button
            disabled={running || archivedBound || !!runningRun}
            onClick={() => {
              setRunning(true);
              void onRun().finally(() => setTimeout(() => setRunning(false), 1500));
            }}
            className="rounded-md p-1 text-ink-faint hover:bg-bg-hover hover:text-accent disabled:opacity-50"
          >
            {running ? <BrandSpinner size={13} color="var(--accent)" /> : <Play size={13} />}
          </button>
        </Tip>
        <Tip content={t('cronEdit')}>
          <button onClick={onEdit} className="rounded-md p-1 text-ink-faint hover:bg-bg-hover hover:text-ink">
            <Pencil size={13} />
          </button>
        </Tip>
        {/* 删除统一走二段武装确认（与归档页同一 idiom）；执行中删除的确认文案
            明示「停止剩余派发」，主进程会温和收尾在途回合。 */}
        <ConfirmTrashButton
          compact
          title={t('cronDelete')}
          confirmTitle={runningRun ? t('cronDeleteRunningConfirm') : t('confirmDelete')}
          onConfirm={onDelete}
        />
      </div>

      {hasMeta && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-9 text-[10.5px]">
          {targets.length > 0 && !task.switchEngine ? (
            <span className="rounded bg-bg-hover px-1.5 py-0.5 text-ink-soft">{t('cronEngineFollow')}</span>
          ) : (
            <span className="flex items-center gap-1 text-ink-soft">
              <EngineIcon engine={task.switchEngine ?? task.engine} size={11} />
              {ENGINE_LABELS[task.switchEngine ?? task.engine]}
            </span>
          )}
          {task.modelId && <span className="rounded bg-bg-hover px-1.5 py-0.5 text-ink-soft">{modelLabel || task.modelId}</span>}
          {task.effort && <span className="rounded bg-bg-hover px-1.5 py-0.5 text-ink-soft">{effortLabel(task.effort)}</span>}
          {ws && <span className="rounded bg-accent-soft px-1.5 py-0.5 text-accent">{ws.name}</span>}
          {task.workspaceId && !ws && <span className="rounded bg-bg-hover px-1.5 py-0.5 text-ink-faint">({t('cronWsCustom')})</span>}
          {!!task.attachments?.length && (
            <span className="flex items-center gap-1 rounded bg-bg-hover px-1.5 py-0.5 text-ink-soft">
              <Paperclip size={10} className="translate-y-[0.5px]" />
              {task.attachments!.length} {t('attachments')}
            </span>
          )}
        </div>
      )}

      <div className={`${hasMeta ? 'mt-1' : 'mt-1.5'} line-clamp-2 pl-9 text-[11.5px] text-ink-faint`}>{task.prompt}</div>

      {/* 最近一次运行摘要（点击开运行详情）；无运行记录的任务回落旧 lastRunAt 行 */}
      {latestRun ? (
        <div className="mt-1 pl-9 text-[10.5px] text-ink-faint">
          <button onClick={() => setDetailOpen(true)} className="transition hover:text-accent">
            {t('cronRunSummaryOk', { ok: latestRun.items.filter((i) => i.status === 'done').length, total: latestRun.items.length })}
            {latestRun.items.some((i) => i.status === 'error') && (
              <>
                {' · '}
                <span className="text-err">{t('cronRunSummaryFail', { n: latestRun.items.filter((i) => i.status === 'error').length })}</span>
              </>
            )}
            {' · '}
            {timeAgo(latestRun.endedAt ?? latestRun.firedAt, lang)}
          </button>
        </div>
      ) : (
        task.lastRunAt && (
          <div className="mt-1 pl-9 text-[10.5px] text-ink-faint">
            {t('cronLastRun', { time: new Date(task.lastRunAt).toLocaleString() })}
            {/* 无终态（入库即排队的旧数据）时不臆断成失败 —— 只有明确的 error 才标红。 */}
            {task.lastResult && (
              <>
                {' · '}
                <span className={task.lastResult === 'ok' ? 'text-ok' : 'text-err'}>{task.lastResult === 'ok' ? t('cronOk') : t('cronFail')}</span>
              </>
            )}
          </div>
        )
      )}

      <RunDetailModal open={detailOpen} task={task} onClose={() => setDetailOpen(false)} />
    </div>
  );
}

type RunTarget = 'none' | 'workspace' | 'custom';

function TaskForm({
  task,
  onChange,
  onSubmit,
  onCancel,
  error,
  saving,
}: {
  task: CronTask;
  onChange: (t: CronTask) => void;
  /** 提交（payload 已按任务类型剥离另一套计划字段）。 */
  onSubmit: (t: CronTask) => void;
  onCancel: () => void;
  error: string;
  saving: boolean;
}): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? [];
  const availability = useChatStore((s) => s.engineAvailability);
  const sessions = useChatStore((s) => s.sessions);
  const dshDefaultPreset = useChatStore((s) => s.settings?.engineDefaults?.dsh?.agentPreset);
  const engines = useEngineOrder();
  // 赛马配置同款目录数据源：引擎→模型→思考档位（懒加载 opencode/omp 目录）。
  const role = useEngineCatalogs(true);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  // dsh 模式清单（与赛马面板同源；目录未到为空数组 = 不渲染模式行）。
  const dshPresets = role.dshCatalog?.presets ?? [];

  // 执行目标：无头运行（每次新建无头会话）/ 绑定对话（单目标=会话内任务，
  // 多目标=批量任务）。编辑态按现有绑定初判；目标列表读取合并
  // sessionId + sessionIds（旧单绑定兼容），编辑统一写回 sessionIds。
  const [bindMode, setBindMode] = useState<'headless' | 'bound'>(() =>
    task.sessionId || task.sessionIds?.length ? 'bound' : 'headless',
  );
  const bound = bindMode === 'bound';
  const targets = useMemo(() => taskTargetIds(task), [task.sessionId, task.sessionIds]);
  const setTargets = (ids: string[]): void => onChange({ ...task, sessionId: undefined, sessionIds: ids });
  const [pickerOpen, setPickerOpen] = useState(false);
  // 并行派发并发窗口（全局设置，记住上次值）：绑定总数不设限，机器负载由该窗口
  // 保护；在「执行方式=并行」旁就地编辑，对所有并行任务生效。
  const cronConc = useChatStore((s) => s.settings?.cronParallelConcurrency ?? 5);
  const [concDraft, setConcDraft] = useState(String(cronConc));
  useEffect(() => setConcDraft(String(cronConc)), [cronConc]);
  const saveConc = (): void => {
    const raw = concDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(1, Math.min(20, n)) : 5;
    setConcDraft(String(next));
    if (next !== cronConc) void useChatStore.getState().saveSettings({ cronParallelConcurrency: next });
  };
  // 引擎方式：跟随各对话 / 统一切换到（switchEngine）。本地模式态与字段解耦 ——
  // 选「统一切换到」但还没点引擎时也是合法的中间态（保存校验拦截）。
  const [engineMode, setEngineMode] = useState<'follow' | 'switch'>(() => (task.switchEngine ? 'switch' : 'follow'));
  // 交接策略（仅「统一切换到」有意义）：由 task.handover 反推两档 —— 'full-or-fail'
  // 归「失败」档，其余（含历史 {recent:N} 脏值）都归「自动」档。两档语义：
  // auto（装得下全量 / 装不下 keep-prose 正文全留）| fail（装不下即失败）。
  // 直接读写 task.handover（提交时按是否切换引擎统一收敛），避免双真源漂移。
  // 2026-09-27：原第三档「始终只带最近 N 轮」已按用户口径删除（整轮丢弃正文）。
  const handoverMode: 'auto' | 'fail' = task.handover === 'full-or-fail' ? 'fail' : 'auto';
  // 自动档写 undefined（= 契约缺省，payload 不落冗余字段）；失败档写字面量。
  const setHandover = (m: string): void =>
    onChange({ ...task, handover: m === 'fail' ? 'full-or-fail' : undefined });
  /** 提交用的交接档（与 setHandover 同源）。 */
  const submitHandover = (): CronTask['handover'] => (handoverMode === 'fail' ? 'full-or-fail' : undefined);
  const anyTargetArchived = targets.some((id) => sessions.find((m) => m.id === id)?.archived);

  // 任务类型：重复（cron 计划）/ 一次性（到点跑一回）/ 手动（仅「立即运行」
  // 触发，无计划）。编辑态按字段初判；切换时另一套配置保留在本对象里，
  // 提交时才按 kind 剥离（来回切不丢配置）。
  const [kind, setKind] = useState<'repeat' | 'once' | 'manual'>(() => {
    if (task.onceAt != null) return 'once';
    const cs = task.crons?.length ? task.crons : [task.cron];
    return cs.some((c) => c.trim()) ? 'repeat' : 'manual';
  });
  const switchKind = (k: 'repeat' | 'once' | 'manual'): void => {
    setKind(k);
    if (k === 'once' && task.onceAt == null) onChange({ ...task, onceAt: defaultOnceAt(), onceAfter: task.onceAfter ?? 'disable' });
    // 手动 → 重复：无有效 cron 时回填默认计划，CronBuilder 不接空数组。
    if (k === 'repeat' && !(task.crons?.length ? task.crons : [task.cron]).some((c) => c.trim())) {
      onChange({ ...task, crons: ['0 9 * * *'], cron: '0 9 * * *' });
    }
  };
  /** 提交载荷：按 kind 剥离另一套字段（一次性/手动无 crons；重复无 onceAt/onceAfter），
   *  再按执行目标模式收敛目标字段（绑定统一写 sessionIds 并清空旧 sessionId；
   *  无头剥离全部目标相关字段）。 */
  const submitPayload = (): CronTask => {
    const scheduled: CronTask =
      kind === 'once'
        ? { ...task, crons: [], cron: '', onceAfter: task.onceAfter ?? 'disable' }
        : kind === 'manual'
          ? { ...task, crons: [], cron: '', onceAt: undefined, onceAfter: task.onceAfter ?? 'disable' }
          : { ...task, onceAt: undefined, onceAfter: undefined };
    if (bound) {
      return {
        ...scheduled,
        sessionId: undefined,
        sessionIds: targets,
        switchEngine: engineMode === 'switch' ? task.switchEngine : undefined,
        // dsh 模式随目标引擎收敛：非 dsh（含跟随各对话）一律清除，dsh 写生效值。
        agentPreset: dshPresetFor(engineMode === 'switch' ? task.switchEngine : undefined, task.agentPreset),
        modelId: engineMode === 'switch' ? task.modelId || undefined : undefined,
        effort: engineMode === 'switch' ? task.effort || undefined : undefined,
        // 交接策略只在真发生换引擎时才有意义：未选引擎（或跟随各对话）一律清除。
        handover: engineMode === 'switch' && task.switchEngine ? submitHandover() : undefined,
        serial: task.serial ? true : undefined,
        stopOnError: task.serial && task.stopOnError ? true : undefined,
      };
    }
    return {
      ...scheduled,
      sessionId: undefined,
      sessionIds: undefined,
      switchEngine: undefined,
      agentPreset: dshPresetFor(task.engine, task.agentPreset),
      handover: undefined,
      serial: undefined,
      stopOnError: undefined,
    };
  };
  // 启用态一次性任务时间已过期 → 表单侧禁止保存（防误配；主进程不拒过期时间，
  // 「启用 + 已到期 = 立即补触发」是列表重新启用的合法语义）。
  const onceInvalid = kind === 'once' && task.enabled !== false && (task.onceAt == null || task.onceAt < Date.now() - 60_000);
  // 绑定对话模式至少 1 个目标；「统一切换到」必填 switchEngine。
  const targetsInvalid = bound && targets.length === 0;
  const switchInvalid = bound && engineMode === 'switch' && !task.switchEngine;
  const saveBlockTip = onceInvalid ? t('cronOncePast') : targetsInvalid ? t('cronNeedTargets') : switchInvalid ? t('cronNeedSwitchEngine') : undefined;

  // 附件（含图片预览）：从 task.attachments 恢复 + 新选文件。
  const [atts, setAtts] = useState<DraftAttachment[]>(() =>
    (task.attachments ?? []).map((p) => ({
      path: p,
      name: p.split(/[\\/]/).pop() ?? p,
      isImage: IMAGE_RE.test(p),
    })),
  );
  const [lightbox, setLightbox] = useState<number | null>(null);
  // 图片附件（画廊顺序与缩略图一致）。
  const imageAtts = atts.filter((a) => a.isImage);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // atts 的可变镜像：异步粘贴落定后据此追加，避免闭包拿到过期列表。
  const attsRef = useRef(atts);
  attsRef.current = atts;
  // 为已恢复的图片异步加载预览（磁盘路径 → data URL，同 Composer restorePaths）。
  useEffect(() => {
    for (const a of atts) {
      if (!a.isImage || a.preview) continue;
      // 读盘失败登记 previewFailed（灯箱显「不可用」而非永久占位）。
      window.cyberslots
        .attachmentDataUrl(a.path)
        .then((dataUrl) => {
          setAtts((prev) =>
            prev.map((x) => {
              if (x.path !== a.path || x.preview) return x;
              return dataUrl ? { ...x, preview: dataUrl, previewFailed: false } : { ...x, previewFailed: true };
            }),
          );
        })
        .catch(() => {
          setAtts((prev) => prev.map((x) => (x.path === a.path && !x.preview ? { ...x, previewFailed: true } : x)));
        });
    }
    // 仅挂载时跑一次（form 每次打开重建）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const commitAtts = (next: DraftAttachment[]): void => {
    setAtts(next);
    onChange({ ...task, attachments: next.map((a) => a.path) });
  };
  const addFiles = (fileList: File[]): void => {
    const next = [...atts];
    for (const file of fileList) {
      const path = window.cyberslots.getPathForFile(file);
      if (!path) continue;
      if (next.some((a) => a.path === path)) continue;
      const isImage = IMAGE_RE.test(path);
      next.push({ path, name: file.name, isImage, preview: isImage ? URL.createObjectURL(file) : undefined });
    }
    commitAtts(next);
  };
  // 粘贴图片（Ctrl+V，同 Composer handleImagePaste）：剪贴板原始图像无文件
  // 路径，写临时文件拿路径再入附件；命中图片时阻止默认粘贴进正文。
  const addPastedImage = (file: File): void => {
    const preview = URL.createObjectURL(file);
    void file.arrayBuffer().then(async (buf) => {
      const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      const path = await window.cyberslots.attachmentSaveTemp(new Uint8Array(buf), ext);
      if (!path) {
        URL.revokeObjectURL(preview);
        return;
      }
      const cur = attsRef.current;
      if (cur.some((a) => a.path === path)) {
        URL.revokeObjectURL(preview);
        return;
      }
      commitAtts([...cur, { path, name: `${t('pastedImage')}.${ext}`, isImage: true, preview }]);
    });
  };
  const onPasteImages = (e: React.ClipboardEvent): void => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItems = items.filter((it) => it.type.startsWith('image/'));
    if (!imageItems.length) return;
    e.preventDefault();
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (file) addPastedImage(file);
    }
  };
  const removeAtt = (path: string): void => {
    const hit = atts.find((a) => a.path === path);
    if (hit?.preview) URL.revokeObjectURL(hit.preview);
    commitAtts(atts.filter((a) => a.path !== path));
  };

  // 目标引擎：无头模式为 task.engine，绑定模式切换引擎时为 task.switchEngine。
  const targetEngine: EngineId | undefined = bound ? (engineMode === 'switch' ? task.switchEngine : undefined) : task.engine;
  const piModels = useChatStore((s) => s.piModels);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  // Pi 目标且目录未就绪 → 懒拉一次（无活会话时主进程一次性只读探针）。
  useEffect(() => {
    if (!targetEngine || piModels.length > 0) return;
    if (!needsPiCatalog(targetEngine)) return;
    void loadPiCatalog();
  }, [targetEngine, piModels.length, loadPiCatalog]);
  // dsh 模式：显示与提交共用同一解析结果（configured = 用户手选/编辑既有值 → 设置默认，
  // 且必须落在 roster 内；否则 roster isDefault → 首项）。切离 dsh 一律 undefined。
  const dshPresetFor = (engine: EngineId | undefined, configured: string | undefined): string | undefined => {
    if (!engineSupportsAgentPreset(engine)) return undefined;
    const preferred = configured || dshDefaultPreset;
    // roster 未到（在途 / 拉取失败 / 该引擎段被目录预算放弃）时无法判定有效性：
    // 原样保留已存值，绝不把既有 agentPreset 擦成空 —— 否则「编辑一个 dsh 任务、
    // 目录还没拉到就保存」会静默把任务改成跟随默认模式，运行的模式与任务卡不符。
    if (dshPresets.length === 0) return preferred;
    return resolveEffectiveDshPreset(dshPresets, preferred);
  };
  const effectiveDshPreset = dshPresetFor(targetEngine, task.agentPreset);

  // 模型选项（首项「跟随默认」空值哨兵；持久化但已从目录消失的 modelId 由共享
  // `withCurrent` 补一条可读幽灵行 —— 展示名走 `modelDisplayLabel`，不再裸 slug）。
  const modelItems = useMemo(() => {
    const follow = { value: '', label: t('cronModelDefault') };
    if (!targetEngine) return [follow];
    return withCurrent(
      [follow, ...role.modelOptions(targetEngine)],
      task.modelId,
      (value) => ({
        value,
        label: modelDisplayLabel(targetEngine, value, {
          codexCatalog: role.snap?.codex.catalogModels ?? [],
          ompCatalog: role.ompCatalog,
          opencodeCatalog: role.ocCatalog,
          dshCatalog: role.dshCatalog,
          piModels,
          kimiModels,
          claudeLabels,
          lang,
        }),
      }),
    );
  }, [role, targetEngine, task.modelId, piModels, kimiModels, claudeLabels, lang, t]);

  // 当前生效模型（未显选 = 该引擎默认模型），据此解析思考档。
  const activeModel = task.modelId || (targetEngine ? role.defaultModel(targetEngine) : '');
  const effortOptions = useMemo(
    () => (targetEngine ? role.effortOptions(targetEngine, activeModel) : []),
    // role 的闭包在 snap/目录变化后引用会更新 — 以其数据源为依赖（含 Pi 探针目录）。
    [role.snap, role.ocCatalog, role.ompCatalog, piModels, targetEngine, activeModel],
  );

  const switchEngine = (engine: EngineId): void => {
    if (engine === task.engine) return;
    // 切入 dsh：按设置默认 + roster 解析出生效值（与显示/提交同一函数）；
    // 切离 dsh：清除（非 dsh 不携带该字段）。
    onChange({
      ...task,
      engine,
      agentPreset: dshPresetFor(engine, task.agentPreset),
      modelId: '',
      effort: undefined,
    });
  };
  const pickModel = (id: string): void => {
    // 换模型后若已选的思考档不在新模型支持列表，重置为跟随默认。
    if (!targetEngine) return;
    const opts = role.effortOptions(targetEngine, id || role.defaultModel(targetEngine));
    if (task.effort && opts.length && !opts.includes(task.effort)) onChange({ ...task, modelId: id || undefined, effort: undefined });
    else onChange({ ...task, modelId: id || undefined });
  };

  // 思考深度滑块：最左一档 = 跟随默认（effort=undefined），其余映射到档位列表。
  const effortIdx = useMemo(() => {
    if (!task.effort) return 0;
    const i = effortOptions.indexOf(task.effort);
    return i >= 0 ? i + 1 : effortOptions.length;
  }, [task.effort, effortOptions]);

  // 运行位置：无 / 工作区 / 自定义文件夹。
  const targetMode: RunTarget = task.workspaceId && workspaces.some((w) => w.id === task.workspaceId) ? 'workspace' : task.cwd ? 'custom' : 'none';
  const selectTarget = (val: string): void => {
    if (val === '__custom__') onChange({ ...task, workspaceId: undefined, cwd: task.cwd || '' });
    else onChange({ ...task, workspaceId: val || undefined, cwd: '' });
  };
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false);
  const settings = useChatStore((s) => s.settings);

  const pickFolder = async (): Promise<void> => {
    const mode = settings?.folderPickerMode ?? 'builtin';
    if (mode === 'native') {
      const dir = await window.cyberslots.dialogPickFolder();
      if (dir) onChange({ ...task, cwd: dir });
    } else {
      setFolderBrowserOpen(true);
    }
  };
  return (
    <div className="space-y-3.5">
      <Field label={t('cronFieldName')}>
        <input
          value={task.name}
          onChange={(e) => onChange({ ...task, name: e.target.value })}
          placeholder={t('cronNamePlaceholder')}
          className="w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none focus:border-accent"
        />
      </Field>

      {/* 执行目标：无头运行 ｜ 绑定对话（绑定模式可多目标批量；引擎/模型/思考/目录
          继承自各目标对话，表单只配计划与批量策略） */}
      <Field label={t('cronFieldTargets')}>
        <SlideTabs
          value={bindMode}
          options={[
            { id: 'headless', label: t('cronTargetHeadless') },
            { id: 'bound', label: t('cronTargetBound') },
          ]}
          onChange={(m) => setBindMode(m === 'bound' ? 'bound' : 'headless')}
        />
        {bound && (
          <div className="mt-1.5 space-y-2">
            {/* 目标列表：对话标题 + 引擎小图标 + 移除 ✕；下方「选择对话」入口（双向管理增删） */}
            <div className="space-y-1">
              {targets.map((id) => {
                const meta = sessions.find((m) => m.id === id);
                return (
                  <div key={id} className="flex items-center gap-2 rounded-lg border border-line bg-bg-panel px-3 py-2">
                    <MessageSquare size={12} className="shrink-0 self-center text-ink-faint" />
                    <Tip content={meta?.title ?? id} onlyOverflow>
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{meta?.title ?? id}</span>
                    </Tip>
                    <EngineIcon engine={(meta?.engine ?? task.engine) as EngineId} size={12} className="shrink-0 self-center text-ink-faint" />
                    <button
                      onClick={() => setTargets(targets.filter((x) => x !== id))}
                      className="shrink-0 rounded p-0.5 text-ink-faint transition hover:text-err"
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}
              <button
                onClick={() => setPickerOpen(true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line py-1.5 text-[12px] text-ink-faint transition hover:border-accent hover:text-accent"
              >
                <ListChecks size={12} className="self-center" />
                {t('cronAddChat')}
              </button>
            </div>
            {anyTargetArchived && <div className="text-[11px] text-warn">{t('cronArchivedPaused')}</div>}

            {/* 引擎方式：跟随各对话 ｜ 统一切换到（切换时下出现引擎胶囊选择器） */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="shrink-0 text-[12px] text-ink-faint">{t('cronEngineMode')}</span>
              <SlideTabs
                small
                value={engineMode}
                options={[
                  { id: 'follow', label: t('cronEngineFollow') },
                  { id: 'switch', label: t('cronEngineSwitch') },
                ]}
                onChange={(m) => setEngineMode(m === 'switch' ? 'switch' : 'follow')}
              />
            </div>
            {engineMode === 'follow' && <div className="text-[11px] text-ink-faint">{t('cronInheritHint')}</div>}
            {engineMode === 'switch' && (
              <>
                <SlideTabs
                  small
                  value={task.switchEngine ?? ''}
                  options={engines.map((engine) => {
                    const unavailable = availability ? !availability[engine] : false;
                    return {
                      id: engine,
                      label: ENGINE_LABELS[engine],
                      icon: <EngineIcon engine={engine} size={13} />,
                      disabled: unavailable,
                      tip: `${ENGINE_LABELS[engine]}${unavailable ? ` · ${t('engineNotInstalled')}` : ''}`,
                    };
                  })}
                  onChange={(id) => {
                    const engine = id as EngineId;
                    onChange({
                      ...task,
                      switchEngine: engine,
                      agentPreset: dshPresetFor(engine, task.agentPreset),
                      modelId: '',
                      effort: undefined,
                    });
                  }}
                />
                {/* dsh 模式（仅统一切换到 dsh 时露出）：与无头表单同一套胶囊与解析口径。 */}
                {engineSupportsAgentPreset(task.switchEngine) && dshPresets.length > 0 && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <span className="shrink-0 text-[12px] text-ink-faint">{t('agentPreset')}</span>
                    <SlideTabs
                      small
                      value={effectiveDshPreset ?? ''}
                      options={dshPresets.map((p) => ({ id: p.id, label: dshPresetLabel(p, lang) }))}
                      onChange={(id) => onChange({ ...task, agentPreset: id })}
                    />
                  </div>
                )}
                <div className="text-[11px] leading-relaxed text-ink-faint">{t('cronSwitchEngineHint')}</div>
                {/* 交接策略：仅在已选定目标引擎后露出（没选引擎时它没有对象）。
                    两档沿用本文件既有胶囊分段范式；自动档就地给一句行为说明。 */}
                {task.switchEngine && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <span className="shrink-0 text-[12px] text-ink-faint">{t('cronHandoverLabel')}</span>
                    <SlideTabs
                      small
                      value={handoverMode}
                      options={[
                        { id: 'auto', label: t('cronHandoverAuto') },
                        { id: 'fail', label: t('cronHandoverFail') },
                      ]}
                      onChange={setHandover}
                    />
                  </div>
                )}
                {task.switchEngine && handoverMode === 'auto' && (
                  <div className="text-[11px] leading-relaxed text-ink-faint">
                    {t('cronHandoverAutoHint')}
                  </div>
                )}
                {task.switchEngine && (
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1">
                    <label className="flex min-w-64 flex-1 items-center gap-2 text-[12px] text-ink-faint">
                      <span className="shrink-0">{t('cronFieldModel')}</span>
                      <Select
                        value={task.modelId ?? ''}
                        onChange={(v) => pickModel(v)}
                        items={modelItems}
                        searchPlaceholder={t('ocSearchModel')}
                        emptyText={t('ocNoMatch')}
                        className="w-full min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui text-ink outline-none focus:border-accent"
                      />
                    </label>
                    <div className="flex min-w-64 flex-1 items-center gap-3">
                      <span className="shrink-0 text-[12px] text-ink-faint">{t('cronFieldEffort')}</span>
                      {effortOptions.length ? (
                        <div className="min-w-0 flex-1">
                          <EffortSlider
                            index={effortIdx}
                            count={effortOptions.length + 1}
                            onSelect={(i) => onChange({ ...task, effort: i === 0 ? undefined : effortOptions[i - 1] })}
                          />
                          <div className="mt-0.5 flex justify-between text-[10px] leading-none text-ink-faint">
                            <span>{t('cronEffortDefault')}</span>
                            {effortOptions.map((ef) => (
                              <span key={ef}>{effortLabel(ef)}</span>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <span className="py-1 text-[11.5px] text-ink-faint">{t('cronEffortUnsupported')}</span>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}

            {/* 执行方式：并行 / 串行（>1 目标才有意义）；串行时再出失败策略 */}
            {targets.length > 1 && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-[12px] text-ink-faint">{t('cronExecMode')}</span>
                  <SlideTabs
                    small
                    value={task.serial ? 'serial' : 'parallel'}
                    options={[
                      { id: 'parallel', label: t('cronExecParallel') },
                      { id: 'serial', label: t('cronExecSerial') },
                    ]}
                    onChange={(m) =>
                      onChange(m === 'serial' ? { ...task, serial: true } : { ...task, serial: undefined, stopOnError: undefined })
                    }
                  />
                </div>
                {/* 并行时出并发窗口输入（全局设置持久化，记住上次值） */}
                {!task.serial && (
                  <div className="flex items-center gap-2">
                    <Tip content={t('cronConcurrencyHint')}>
                      <span className="shrink-0 text-[12px] text-ink-faint">{t('cronConcurrency')}</span>
                    </Tip>
                    <input
                      value={concDraft}
                      inputMode="numeric"
                      onChange={(e) => setConcDraft(e.target.value)}
                      onBlur={saveConc}
                      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                      className="w-14 rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] text-ink outline-none focus:border-accent"
                    />
                  </div>
                )}
                {!!task.serial && (
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-[12px] text-ink-faint">{t('cronFailPolicy')}</span>
                    <SlideTabs
                      small
                      value={task.stopOnError ? 'stop' : 'skip'}
                      options={[
                        { id: 'skip', label: t('cronFailSkip') },
                        { id: 'stop', label: t('cronFailStop') },
                      ]}
                      onChange={(p) => onChange({ ...task, stopOnError: p === 'stop' ? true : undefined })}
                    />
                  </div>
                )}
              </div>
            )}

          </div>
        )}
      </Field>

      {!bound && (
        <>
      {/* 引擎（滑动胶囊） */}
      <Field label={t('engine')}>
        <SlideTabs
          small
          value={task.engine}
          options={engines.map((engine) => {
            const unavailable = availability ? !availability[engine] : false;
            return {
              id: engine,
              label: ENGINE_LABELS[engine],
              icon: <EngineIcon engine={engine} size={13} />,
              disabled: unavailable,
              tip: `${ENGINE_LABELS[engine]}${unavailable ? ` · ${t('engineNotInstalled')}` : ''}`,
            };
          })}
          onChange={(id) => switchEngine(id as EngineId)}
        />
        {/* dsh 模式（无头任务；与绑定「统一切换到」表单同一套胶囊与解析口径）。 */}
        {engineSupportsAgentPreset(task.engine) && dshPresets.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="shrink-0 text-[12px] text-ink-faint">{t('agentPreset')}</span>
            <SlideTabs
              small
              value={effectiveDshPreset ?? ''}
              options={dshPresets.map((p) => ({ id: p.id, label: dshPresetLabel(p, lang) }))}
              onChange={(id) => onChange({ ...task, agentPreset: id })}
            />
          </div>
        )}
      </Field>

      {/* 模型 → 思考深度（一行排开：滑块与模型选择器纵向居中） */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <label className="flex min-w-64 flex-1 items-center gap-2 text-[12px] text-ink-faint">
          <span className="shrink-0">{t('cronFieldModel')}</span>
          <Select
            value={task.modelId ?? ''}
            onChange={(v) => pickModel(v)}
            items={modelItems}
            searchPlaceholder={t('ocSearchModel')}
            emptyText={t('ocNoMatch')}
            className="w-full min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui text-ink outline-none focus:border-accent"
          />
        </label>
        <div className="flex min-w-64 flex-1 items-center gap-3">
          <span className="shrink-0 text-[12px] text-ink-faint">{t('cronFieldEffort')}</span>
          {effortOptions.length ? (
            <div className="min-w-0 flex-1">
              <EffortSlider
                index={effortIdx}
                count={effortOptions.length + 1}
                onSelect={(i) => onChange({ ...task, effort: i === 0 ? undefined : effortOptions[i - 1] })}
              />
              <div className="mt-0.5 flex justify-between text-[10px] leading-none text-ink-faint">
                <span>{t('cronEffortDefault')}</span>
                {effortOptions.map((ef) => (
                  <span key={ef}>{effortLabel(ef)}</span>
                ))}
              </div>
            </div>
          ) : (
            <span className="py-1 text-[11.5px] text-ink-faint">{t('cronEffortUnsupported')}</span>
          )}
        </div>
      </div>
        </>
      )}

      {/* 触发计划：重复（可视化 cron，可配多个时间点）/ 一次性（到点跑一回）/
          手动（仅「立即运行」触发）；绑定对话的任务同样要配置 → 提到 !bound 之外 */}
      <Field label={t('cronFieldSchedule')}>
        <div className="mb-1.5">
          <SlideTabs
            value={kind}
            options={[
              { id: 'repeat', label: t('cronKindRepeat') },
              { id: 'once', label: t('cronKindOnce') },
              { id: 'manual', label: t('cronKindManual') },
            ]}
            onChange={(k) => switchKind(k === 'once' ? 'once' : k === 'manual' ? 'manual' : 'repeat')}
          />
        </div>
        {kind === 'repeat' ? (
          <CronBuilder
            crons={task.crons?.length ? task.crons : [task.cron]}
            onChange={(crons) => onChange({ ...task, crons, cron: crons[0] ?? '' })}
            lang={lang}
          />
        ) : kind === 'once' ? (
          <OncePicker
            value={task.onceAt}
            onChange={(ts) => onChange({ ...task, onceAt: ts })}
            lang={lang}
            warnPast={task.enabled !== false}
          />
        ) : null}
        {/* 跑完后去向（手动 / 一次性共用 onceAfter 字段：保留留档 ｜ 删除） */}
        {kind !== 'repeat' && (
          <div className="mt-1.5 flex items-center gap-2">
            <span className="shrink-0 text-[12px] text-ink-faint">{t('cronOnceAfter')}</span>
            <SlideTabs
              small
              value={task.onceAfter ?? 'disable'}
              options={[
                { id: 'disable', label: t('cronAfterKeep') },
                { id: 'delete', label: t('cronAfterDelete') },
              ]}
              onChange={(v) => onChange({ ...task, onceAfter: v === 'delete' ? 'delete' : 'disable' })}
            />
          </div>
        )}
      </Field>

      {!bound && (
        <>
      {/* 运行位置（工作区 / 目录） */}
      <Field label={t('cronRunTarget')}>
        <div className="space-y-1.5">
          <Select
            value={targetMode === 'workspace' ? (task.workspaceId ?? '') : targetMode === 'custom' ? '__custom__' : ''}
            onChange={(v) => selectTarget(v)}
            className="w-full max-w-80 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none focus:border-accent"
          >
            <option value="">{t('cronWsNone')}</option>
            {workspaces.map((w: WorkspaceInfo) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
            <option value="__custom__">{t('cronWsCustom')}</option>
          </Select>
          {targetMode === 'custom' && (
            <div className="flex items-center gap-2">
              <input
                value={task.cwd}
                onChange={(e) => onChange({ ...task, cwd: e.target.value })}
                placeholder="D:\path\to\project"
                spellCheck={false}
                className="flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-accent"
              />
              <button onClick={() => void pickFolder()} className="flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-ui text-ink-soft hover:bg-bg-hover">
                <FolderOpen size={12} /> {t('cronPickFolder')}
              </button>
            </div>
          )}
        </div>
      </Field>
        </>
      )}

      {/* Prompt · 附件 — 对话页 Composer 同款输入卡片：图片钉在输入框顶部，
          回形针按钮加文件、整卡可拖拽（不再单独露出一块「附件」区域）。 */}
      <Field label={t('cronFieldPrompt')}>
        <div
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          onDrop={(e) => {
            e.preventDefault();
            const files = Array.from(e.dataTransfer.files);
            if (files.length) addFiles(files);
          }}
          className="relative rounded-2xl border border-line bg-bg-input shadow-sm"
        >
          {atts.some((a) => a.isImage) && (
            <div className="flex flex-wrap gap-2 px-3 pb-1 pt-3">
              {atts.map((a) =>
                a.isImage ? (
                  <ImageThumb
                    key={a.path}
                    att={a}
                    onOpen={() => setLightbox(imageAtts.indexOf(a))}
                    onRemove={() => removeAtt(a.path)}
                  />
                ) : null,
              )}
            </div>
          )}
          {atts.some((a) => !a.isImage) && (
            <div className="flex flex-wrap items-center gap-1.5 px-3 pb-1 pt-2">
              {atts.map((a) =>
                a.isImage ? null : (
                  <Tip key={a.path} content={a.path} side="top">
                    <span className="flex items-center gap-1.5 rounded-md border border-line bg-bg-panel px-2 py-0.5 text-[11.5px] text-ink-soft">
                      <File size={11} className="shrink-0 self-center text-ink-faint" />
                      <span className="max-w-44 truncate">{a.name}</span>
                      <button onClick={() => removeAtt(a.path)} className="rounded p-0.5 text-ink-faint hover:text-err">
                        <X size={10} />
                      </button>
                    </span>
                  </Tip>
                ),
              )}
            </div>
          )}
          <textarea
            value={task.prompt}
            onChange={(e) => onChange({ ...task, prompt: e.target.value })}
            onPaste={onPasteImages}
            rows={4}
            placeholder={t('cronPromptPlaceholder')}
            className="w-full resize-y bg-transparent px-3.5 pt-2.5 text-ui outline-none placeholder:text-ink-faint"
          />
          <div className="flex items-center justify-between px-2.5 pb-2 pt-0.5">
            <Tip content={t('addFiles')}>
              <button
                onClick={() => fileInputRef.current?.click()}
                className="shrink-0 rounded-lg p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Paperclip size={14} />
              </button>
            </Tip>
          </div>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      </Field>

      {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-ui text-err">{error}</div>}
      <div className="flex items-center justify-between pt-1">
        <span className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          {bound ? (
            <>
              <MessageSquare size={12} className="self-center" />
              {t('cronTargetsBadge', { n: targets.length })}
              <span>·</span>
              {engineMode === 'switch' && task.switchEngine ? (
                <>
                  <EngineIcon engine={task.switchEngine} size={12} className="self-center" />
                  {ENGINE_LABELS[task.switchEngine]}
                </>
              ) : (
                t('cronEngineFollow')
              )}
            </>
          ) : (
            <>
              <EngineIcon engine={task.engine} size={12} className="self-center" />
              {ENGINE_LABELS[task.engine]}
              <span>·</span>
              {task.modelId ? task.modelId : t('cronModelDefault')}
              {task.effort ? (
                <>
                  <span>·</span>
                  {effortLabel(task.effort)}
                </>
              ) : null}
            </>
          )}
        </span>
        <div className="flex items-center gap-2">
          <button onClick={onCancel} className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <Tip content={saveBlockTip}>
            <button
              onClick={() => onSubmit(submitPayload())}
              disabled={saving || !!saveBlockTip}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white hover:opacity-90 disabled:opacity-60"
            >
              {saving && <BrandSpinner size={12} color="#fff" />}
              {t('cronSave')}
            </button>
          </Tip>
        </div>
      </div>

      <Lightbox
        srcs={draftLightboxSlots(imageAtts)}
        index={lightbox}
        onIndexChange={setLightbox}
        onClose={() => setLightbox(null)}
      />
      <SessionPickerModal
        open={pickerOpen}
        selectedIds={targets}
        onClose={() => setPickerOpen(false)}
        onConfirm={(ids) => {
          setPickerOpen(false);
          // 双向管理：选择器返回勾选全集，整体替换目标集（含取消勾选的移除）
          setTargets([...new Set(ids)]);
        }}
      />
      <FolderBrowserModal
        open={folderBrowserOpen}
        multi={false}
        onClose={() => setFolderBrowserOpen(false)}
        onPick={(folders) => {
          if (folders[0]) onChange({ ...task, cwd: folders[0] });
        }}
      />
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium text-ink-faint">{label}</div>
      {children}
    </div>
  );
}

/** 新建入口：列表末尾的虚线整行按钮 / 空态中心按钮（替代原来标题栏右侧的「+新建」）。 */
function NewTaskButton({ onCreate }: { onCreate: () => void }): JSX.Element {
  const t = useT();
  return (
    <button
      onClick={onCreate}
      className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-line py-2.5 text-ui text-ink-faint transition hover:border-accent hover:text-accent"
    >
      <Plus size={13} className="self-center" />
      {t('cronNewTitle')}
    </button>
  );
}

/**
 * 思考深度滑块 — 与对话输入框 EffortPicker 同款（Composer.tsx 的 EffortSlider
 * 样式镜像）：星尘能量轨 + 聚光 Thumb；拉满档（xhigh/max）白矮星高能爆发。
 */
function EffortSlider({ index, count, onSelect, value }: { index: number; count: number; onSelect: (i: number) => void; value?: string }): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  // 单档位：不渲染滑轨，显示灰色提示文字
  if (count <= 1) {
    return (
      <p className="py-1 text-[11px] text-ink-faint">
        该模型只有一个思考深度
      </p>
    );
  }

  const steps = Math.max(1, count - 1);
  const safeIndex = Math.max(0, Math.min(steps, index));
  const safeRatio = safeIndex / steps;
  const maxed = index >= steps;

  const pick = (clientX: number): void => {
    const el = trackRef.current;
    if (!el || count < 2) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onSelect(Math.round(ratio * steps));
  };

  const animCls = isDragging ? '!transition-none' : 'transition-all duration-200 ease-out';

  return (
    <div
      ref={trackRef}
      onPointerDown={(e) => {
        setIsDragging(true);
        (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
        pick(e.clientX);
      }}
      onPointerMove={(e) => isDragging && pick(e.clientX)}
      onPointerUp={() => setIsDragging(false)}
      onPointerCancel={() => setIsDragging(false)}
      className="relative h-7 cursor-pointer touch-none select-none"
    >
      <div className="effort-track-base absolute left-0 right-0 top-1/2 h-5 -translate-y-1/2 rounded-full" />
      <div
        className={`absolute left-0 top-1/2 h-5 -translate-y-1/2 overflow-hidden rounded-full ${animCls} ${
          maxed ? 'effort-max-fill' : 'effort-energy-fill'
        }`}
        style={{
          width: `calc(${safeRatio} * (100% - 20px) + 20px)`,
          minWidth: 20,
        }}
      >
        <div className="effort-stardust-particles absolute inset-0 opacity-40" />
      </div>
      {Array.from({ length: count }).map((_, i) => (
        <span
          key={`${count}-${i}`}
          className={`absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
            i <= safeIndex ? (maxed ? 'effort-node-maxed' : 'effort-node-active') : 'effort-node-inactive'
          }`}
          style={{ left: `calc(${(i / steps)} * (100% - 20px) + 10px)` }}
        />
      ))}
      <span
        className={`effort-thumb absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
          maxed ? 'effort-max-thumb' : ''
        }`}
        style={{ left: `calc(${safeRatio} * (100% - 20px) + 10px)` }}
      />
    </div>
  );
}
