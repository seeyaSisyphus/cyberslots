/**
 * CronSheet — 手机端定时任务管理弹层（桌面 ScheduledView 的移动端同构）。
 * 支持全局查看/新建/编辑/删除/立即运行，也支持从对话标题菜单进入：
 * - sessionId + initialCreate=false → 只列该对话绑定任务（不提供「全部任务」跳转）；
 * - sessionId + initialCreate=true  → 直接新建并预绑定该对话。
 */
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import { CalendarClock, CalendarOff, Folder, Image as ImageIcon, ListChecks, MessageSquare, Mic, Paperclip, Pencil, Play, Plus, Square, Trash2, X } from 'lucide-react';
import { baseName, effortLabel, timeAgo } from '@shared/format';
import { attachmentKindFor, attachmentMimeForFile, MOBILE_DOCUMENT_BASE64_MAX, MOBILE_DOCUMENT_COUNT_DEFAULT, MOBILE_DOCUMENT_SINGLE_MAX_BYTES } from '@shared/mobileAttachmentPolicy';
import { engineDisplayLabel } from '@shared/types';
import { useT, useI18nStore } from '../i18n';

import type { CronRun, EngineId, EngineInfo, RemoteCronAttachment, RemoteCronTask, RemoteEngineSettingsCatalog, RemoteUserAttachment, RemoteWorkspaceEntry, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { Sheet } from './Sheet';
import { BrandSpinner } from './BrandSpinner';
import { BrandHero } from './BrandHero';
import AttachmentChip from './AttachmentChip';
import { HiddenAttachmentInput } from './AttachmentDraftRow';
import { EnginePicker } from './EnginePicker';
import { dshPresetLabel, resolveEffectiveDshPreset } from '@shared/dshPresets';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { EngineIcon } from './EngineIcon';
import { FolderBrowser } from './FolderBrowser';
import { MobileSelect } from './SelectSheet';
import { ConfirmDialog } from './ConfirmDialog';
import { Segmented } from './Segmented';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { modelDisplayLabel, modelOptionsFromWire } from '@shared/modelCatalog';
import { CronBuilder } from './cron/CronBuilder';
import { OncePicker, defaultOnceAt } from './cron/OncePicker';
import { SessionPickerSheet } from './cron/SessionPickerSheet';
import { RunDetailSheet } from './cron/RunDetailSheet';
import { InterruptedCronCard } from './cron/InterruptedCronCard';
import { cronTaskHasNoSchedule, describeCrons, describeOnce, validateCronExpr } from './cron/cronFmt';
import { triggerImagePicker } from '../services/images';
import { DRAFT_DOCUMENT_ACCEPT, triggerDocumentPicker } from '../services/attachments';
import { VoiceInputOverlay } from './VoiceInputOverlay';
import { useVoiceInput } from '../hooks/useVoiceInput';

/** 引擎显示名 —— 单一真源是 `@shared/types` 的 `engineDisplayLabel`
 *  （别名安全：宿主仍是旧版时 `omp-rpc` 也显示为「Oh My Pi」）。 */

const EMPTY_ARR: never[] = [];

/** 任务目标会话集合：旧单绑定字段 sessionId + 多目标 sessionIds 合并去重（读侧兼容，与桌面同口径）。 */
function taskTargetIds(task: RemoteCronTask): string[] {
  return [...new Set([...(task.sessionId ? [task.sessionId] : []), ...(task.sessionIds ?? [])])];
}

interface CronDraftAttachment {
  key: string;
  name: string;
  isImage: boolean;
  path?: string;
  preview?: string;
  dataBase64?: string;
  mime?: string;
  /** 原始字节数（非图片 chip 展示体积用；图片缩略图不需要）。 */
  size?: number;
}

interface CronSheetProps {
  open: boolean;
  onClose: () => void;
  /** 传入时列表默认只显示该对话绑定任务；新建任务自动预绑定该对话。 */
  sessionId?: string;
  /** 打开即进入新建表单（首页「新建定时任务」/ 对话「配置定时任务」）。 */
  initialCreate?: boolean;
}

const EMPTY: RemoteCronTask = {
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

function blankTask(sessionId?: string, session?: SessionSummary): RemoteCronTask {
  return {
    ...EMPTY,
    engine: session?.engine ?? 'codex',
    cwd: session?.cwd ?? '',
    sessionId,
    createdAt: Date.now(),
  };
}

/** 删除确认文案：任务有进行中的 run 时明示「停止剩余派发、在途回合跑完」，
 *  与桌面 ConfirmTrashButton 的执行中确认文案同语义。 */
function deleteConfirmMessage(task: RemoteCronTask, cronRuns: CronRun[], t: (key: 'cronDeleteConfirm' | 'cronDeleteRunningMsg', params?: Record<string, string | number>) => string): string {
  const running = cronRuns.find((r) => r.taskId === task.id && r.status === 'running');
  if (!running) return `${t('cronDeleteConfirm')} (${task.name})`;
  const remaining = running.items.filter((i) => i.status === 'pending' || i.status === 'dispatching').length;
  return t('cronDeleteRunningMsg', { name: task.name, n: remaining });
}
export default function CronSheet({ open, onClose, sessionId, initialCreate = false }: CronSheetProps): JSX.Element | null {
  const crons = useRemoteStore((s) => (Array.isArray(s.crons) ? s.crons : (EMPTY_ARR as never)));
  const sessions = useRemoteStore((s) => (Array.isArray(s.sessions) ? s.sessions : (EMPTY_ARR as never)));
  const cronRuns = useRemoteStore((s) => (Array.isArray(s.cronRuns) ? s.cronRuns : (EMPTY_ARR as never)));
  const saveCron = useRemoteStore((s) => s.saveCron);
  const deleteCron = useRemoteStore((s) => s.deleteCron);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const refreshCronRuns = useRemoteStore((s) => s.refreshCronRuns);
  const showToast = useRemoteStore((s) => s.showToast);
  const [editing, setEditing] = useState<RemoteCronTask | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog>({});
  // 目录三态（对齐 SettingsPage 的既有范式）：在途 / 失败 / 重试计数。
  // 缺这层时目录拿不到只会表现为「模型下拉只剩跟随默认 + 思考深度说该模型不支持」，
  // 用户只看到「改了没反应」——失败必须可见且可重试（契约 173）。
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogFailed, setCatalogFailed] = useState(false);
  // 「下一次目录请求是否由重试触发」的一次性意图 —— 用 ref 携带而不是 state：
  // 若把它做成 effect 的依赖再在 effect 内复位，复位本身又会改变依赖 → effect 重跑
  // → 白发一次请求。用非空计数驱动 effect、ref 只承载意图，两者正交。
  // 缺这层时（例如用 `retry > 0` 恒真）本组件在 open=false 仍挂载、state 跨开关存活，
  // 用户点过一次重试后**本会话内每次重开面板都绕开聚合缓存**，反而让 dsh 挂掉的机器
  // 反复重付段预算 —— 正是本轮要消灭的那类延迟。
  const catalogRefreshRef = useRef(false);
  const [catalogNonce, setCatalogNonce] = useState(0);
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceEntry[]>([]);
  const [confirm, setConfirm] = useState<{ kind: 'run' | 'delete'; task: RemoteCronTask } | null>(null);

  useEffect(() => {
    if (!open) return;
    const session = sessionId ? sessions.find((s) => s.id === sessionId) : undefined;
    setError('');
    setLoaded(false);
    if (initialCreate) {
      setEditing(blankTask(sessionId, session));
    } else {
      setEditing(null);
    }
    void client
      .call<EngineInfo[]>('engine.listAvailable', {}, 30_000)
      .then((list) => setEngines(Array.isArray(list) ? list : []))
      .catch(() => undefined);
    void client
      .call<RemoteWorkspaceEntry[]>('workspace.list', {}, 30_000)
      .then((list) => setWorkspaces(Array.isArray(list) ? list : []))
      .catch(() => undefined);
    void refreshAll('cron-sheet').finally(() => setLoaded(true));
    // 多目标运行台账：进入面板即拉全量（后续 cron.runsUpdated 推送全量对账）。
    void refreshCronRuns();
    // open 跳变时初始化一次；sessions/crons 后续变化由 store 驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sessionId, initialCreate]);

  // 引擎目录：独立 effect（重试触发重拉）。**首次不带 refresh、仅重试带** ——
  // refresh 会绕开桌面聚合缓存；首次也带就等于永不命中该缓存（重写照走，纯浪费）。
  // 意图经 ref 读后即清，保证「重试」只影响它那一次请求。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const wantRefresh = catalogRefreshRef.current;
    catalogRefreshRef.current = false;
    setCatalogLoading(true);
    setCatalogFailed(false);
    client
      .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', wantRefresh ? { refresh: true } : { force: false })
      .then((cat) => {
        if (!cancelled) setCatalog(cat ?? {});
      })
      .catch(() => {
        // 静默降级会让模型下拉只剩「跟随默认」、思考深度整行说「该模型不支持」，
        // 用户只会看到「改了没反应」→ 失败必须可见且可重试。
        if (!cancelled) setCatalogFailed(true);
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // open 跳变时初始化一次；nonce 变化（重试）时重拉。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, catalogNonce]);

  const session = sessionId ? sessions.find((s) => s.id === sessionId) : undefined;
  const scoped = !!sessionId;
  const visibleTasks = scoped ? crons.filter((t) => taskTargetIds(t).includes(sessionId!)) : crons;

  const close = (): void => {
    if (saving) return;
    onClose();
  };
  // ── 系统返回键拦截：编辑中先退回任务列表，列表态直接关闭整个抽屉 ──
  useBackIntercept(open && !!editing, () => setEditing(null), { modal: 'cron-editing' });
  useBackIntercept(open && !editing, close, { modal: 'cron-sheet' });

  const startNew = (): void => {
    setError('');
    setEditing(blankTask(scoped ? sessionId : undefined, scoped ? session : undefined));
  };

  const submit = async (task: RemoteCronTask): Promise<void> => {
    if (!task) return;
    setSaving(true);
    setError('');
    try {
      // 执行中编辑的目标对账提示（与桌面横幅同语义，这里走全局 toast）。
      const prev = crons.find((x) => x.id === task.id);
      await saveCron(task);
      if (prev) {
        const runRec = cronRuns.find((r) => r.taskId === task.id && r.status === 'running');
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
          if (parts.length) showToast(parts.join(' · '));
        }
      }
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const t = useT();
  const isZh = useI18nStore.getState().locale === 'zh';
  const title = editing
    ? editing.id
      ? t('editCron')
      : t('createCron')
    : scoped
      ? `${t('cronTitle')} · ${session?.title ?? sessionId}`
      : t('cronTitle');
  // 任一 run 在执行 → 列表态标题处挂进行态指示（编辑态标题属于具体任务，不混淆语义）。
  const anyRunning = cronRuns.some((r) => r.status === 'running');
  return (
    <Sheet open={open} onClose={close} dock dismissable={!editing} cardClassName="min-h-[40vh]">
      <div className="flex items-center justify-between px-4 pb-2 pt-3">
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
          <CalendarClock size={14} className="shrink-0 self-center" style={{ color: 'var(--accent)' }} />
          <span className="truncate">{title}</span>
          {!editing && anyRunning && <BrandSpinner size={13} />}
        </span>
        <div className="flex items-center gap-1">
          <button
            onClick={close}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {editing ? (
          <TaskForm
            key={editing.id || 'new'}
            task={editing}
            engines={engines}
            catalog={catalog}
            catalogLoading={catalogLoading}
            catalogFailed={catalogFailed}
            onCatalogRetry={() => {
              catalogRefreshRef.current = true;
              setCatalogNonce((n) => n + 1);
            }}
            workspaces={workspaces}
            boundSession={sessions.find((s) => s.id === taskTargetIds(editing)[0])}
            onChange={setEditing}
            onSubmit={(tt) => void submit(tt)}
            onCancel={() => setEditing(null)}
            error={error}
            saving={saving}
          />
        ) : !loaded ? (
          <div className="flex flex-col items-center gap-2 py-14 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandHero size={44} />
            {t('loading')}
          </div>
        ) : visibleTasks.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-14 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandHero size={52} />
            <div>
              {scoped ? (isZh ? '该对话还没有定时任务' : 'No scheduled tasks for this chat') : t('noCrons')}
              <br />
              {isZh ? '新建后由桌面在指定时间自动执行。' : 'Runs automatically on desktop at scheduled times.'}
            </div>
            <NewTaskButton onCreate={startNew} />
          </div>
        ) : (
          <div className="space-y-2">
            {/* 中断恢复卡（仅全局视图；scoped 对话内清单不打扰） */}
            {!scoped && (
              <InterruptedCronCard
                onOpenSession={(sid) => {
                  onClose();
                  location.hash = `#session/${sid}`;
                }}
              />
            )}
            {visibleTasks.map((taskItem) => (
              <TaskRow
                key={taskItem.id}
                task={taskItem}
                scoped={scoped}
                onToggle={() => void saveCron({ ...taskItem, prompt: taskItem.prompt ?? '', enabled: !taskItem.enabled }).catch(() => undefined)}
                onEdit={() => {
                  setError('');
                  setEditing({ ...taskItem, prompt: taskItem.prompt ?? '', crons: taskItem.crons?.length ? taskItem.crons : [taskItem.cron] });
                }}
                onRun={() => setConfirm({ kind: 'run', task: taskItem })}
                onDelete={() => setConfirm({ kind: 'delete', task: taskItem })}
                onOpenSession={(sid) => {
                  onClose();
                  location.hash = `#session/${sid}`;
                }}
              />
            ))}
            <NewTaskButton onCreate={startNew} />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={!!confirm}
        title={confirm ? (confirm.kind === 'run' ? '立即运行' : t('cronDelete')) : ''}
        message={confirm ? (confirm.kind === 'run' ? `立即运行「${confirm.task.name}」？` : deleteConfirmMessage(confirm.task, cronRuns, t)) : ''}
        confirmLabel={confirm?.kind === 'run' ? '立即运行' : undefined}
        danger={confirm?.kind === 'delete'}
        onClose={() => setConfirm(null)}
        onConfirm={() => {
          if (!confirm) return;
          const c = confirm;
          setConfirm(null);
          if (c.kind === 'run') {
            client
              .call('cron.trigger', { id: c.task.id })
              .then(() => {
                showToast(t('success'));
                void refreshAll('cron-act');
              })
              .catch(() => showToast(t('failed')));
          } else {
            void deleteCron(c.task.id).catch(() => undefined);
          }
        }}
      />

    </Sheet>
  );
}

function TaskRow({
  task,
  scoped = false,
  onToggle,
  onEdit,
  onRun,
  onDelete,
  onOpenSession,
}: {
  task: RemoteCronTask;
  /** 对话内清单：绑定关系与工作目录都继承自该对话，不再重复展示。 */
  scoped?: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onRun: () => void;
  onDelete: () => void;
  onOpenSession: (sessionId: string) => void;
}): JSX.Element {
  const t = useT();
  // 本行此前无从取语言（父组件 isZh 不在本作用域），只能靠 cronFmt 的 'zh' 默认值
  // → 英文界面恒显中文排期。改为本组件自持响应式 locale。
  const isZh = useI18nStore((s) => s.locale === 'zh');
  const sessions = useRemoteStore((s) => (Array.isArray(s.sessions) ? s.sessions : (EMPTY_ARR as never)));
  const cronRuns = useRemoteStore((s) => (Array.isArray(s.cronRuns) ? s.cronRuns : (EMPTY_ARR as never)));
  const showToast = useRemoteStore((s) => s.showToast);
  const [detailOpen, setDetailOpen] = useState(false);
  const targets = taskTargetIds(task);
  // 绑定会话全部已归档 → 调度已被主进程暂停（pausedByArchive 权威标记）：
  // 卡片呈暂停态、开关与立即运行锁定，还原归档会话后自动恢复（与桌面同口径）。
  const archivedPaused = task.pausedByArchive === true;
  const boundSession = targets.length === 1 ? sessions.find((s) => s.id === targets[0]) : undefined;
  // 无 crons 且无 onceAt = 纯手动任务（只经「立即运行」触发）：主进程 tick 对它
  // 永不命中，故启停开关对它无任何作用，改以静态「手动」标记代替（判据双端同源）。
  const effectiveCrons = task.crons?.length ? task.crons : [task.cron];
  const isOnce = task.onceAt != null;
  const isManual = cronTaskHasNoSchedule(task);
  const schedule = isOnce
    ? describeOnce(task.onceAt!, isZh ? 'zh' : 'en')
    : isManual
      ? t('cronKindManual')
      : describeCrons(effectiveCrons, isZh ? 'zh' : 'en');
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
    <div
      className="rounded-xl border p-3 transition-opacity"
      style={{
        borderColor: 'var(--line)',
        background: task.enabled || isManual ? 'var(--bg-panel)' : 'var(--bg-active)',
        opacity: task.enabled || isManual ? 1 : 0.65,
      }}
    >
      {/* 首行：开关 + 任务名称 + 进行中进度 + 右侧操作按钮组 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {isManual ? (
            /* 纯手动任务：没有触发计划，启停开关没有任何作用 —— 手机端无 hover，用
               静态停表图标占位（说明文字见次行常驻小字），不摆一个点了也不改变行为的开关。 */
            <span
              className="inline-flex h-4 w-7 shrink-0 items-center justify-center rounded-full"
              style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}
            >
              <CalendarOff size={11} />
            </span>
          ) : (
            <button
              onClick={archivedPaused ? () => showToast(t('cronArchivedPaused')) : onToggle}
              aria-label={task.enabled ? t('cronToggleOff') : t('cronToggleOn')}
              className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${archivedPaused ? 'opacity-50' : 'active:opacity-75'}`}
              style={{ background: task.enabled ? 'var(--accent)' : 'var(--bg-active)' }}
            >
              <span className={`block h-3 w-3 rounded-full bg-white transition-transform ${task.enabled ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
            </button>
          )}
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium" style={{ color: 'var(--ink)' }}>
            {task.name}
          </span>
        </div>

        {/* 多目标进行中进度：已终态数/总数（点击开运行详情；温和取消在详情里） */}
        {runningRun && runProgress && (
          <button
            onClick={() => setDetailOpen(true)}
            aria-label={t('cronRunOpenDetail')}
            className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] transition active:opacity-60"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <BrandSpinner size={13} color="var(--accent)" />
            <span className="tabular-nums">
              {runProgress.terminal}/{runProgress.total}
            </span>
          </button>
        )}

        {/* 操作按钮组：始终靠右固定展示，防止窄屏挤压溢出；run 进行中禁止重复
            立即运行（主进程 running 闸口本就静默吞掉，按钮置灰是诚实反馈） */}
        <div className="flex shrink-0 items-center gap-1">
          <button
            onClick={onRun}
            disabled={!!runningRun || archivedPaused}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition active:scale-95 active:opacity-60 disabled:opacity-30"
            style={{ color: 'var(--ink-faint)' }}
            aria-label="立即运行"
          >
            <Play size={13} />
          </button>
          <button
            onClick={onEdit}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition active:scale-95 active:opacity-60"
            style={{ color: 'var(--ink-faint)' }}
            aria-label="编辑"
          >
            <Pencil size={13} />
          </button>
          <button
            onClick={onDelete}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition active:scale-95 active:opacity-60"
            style={{ color: 'var(--ink-faint)' }}
            aria-label="删除"
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      {/* 次行（信息/元数据行）：调度时间、目标徽标/会话跳转、引擎/模型/工作区标签 */}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-9 text-[10.5px]" style={{ color: 'var(--ink-soft)' }}>
        <span className="shrink-0 max-w-[220px] truncate rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>
          {schedule}
        </span>

        {targets.length === 1 && !scoped && (
          <button
            onClick={() => onOpenSession(targets[0]!)}
            className="flex max-w-[160px] shrink-0 items-center gap-1 truncate rounded px-1.5 py-0.5 transition active:opacity-60"
            style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
          >
            <MessageSquare size={11} className="shrink-0 self-center" />
            <span className="truncate">{boundSession?.title ?? targets[0]}</span>
          </button>
        )}

        {targets.length > 1 && (
          <button
            onClick={() => setDetailOpen(true)}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 transition active:opacity-60"
            style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
          >
            <MessageSquare size={11} className="shrink-0 self-center" />
            <span className="tabular-nums">{t('cronTargetsBadge', { n: targets.length })}</span>
          </button>
        )}

        {targets.length > 0 && !task.switchEngine ? (
          <span className="shrink-0 rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>
            {t('cronEngineFollow')}
          </span>
        ) : (
          <span className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>
            <EngineIcon engine={task.switchEngine ?? task.engine} size={11} />
            {engineDisplayLabel(task.switchEngine ?? task.engine)}
          </span>
        )}
        {(task.switchEngine ?? task.engine) === 'dsh' && task.agentPreset && (
          <span className="shrink-0 rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>
            {dshPresetLabel({ id: task.agentPreset }, isZh ? 'zh' : 'en')}
          </span>
        )}
        {task.modelId && (
          <span className="shrink-0 rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>
            {task.modelId}
          </span>
        )}
        {task.effort && (
          <span className="shrink-0 rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>
            {task.effort}
          </span>
        )}
        {task.workspaceId && (
          <span className="shrink-0 rounded px-1.5 py-0.5" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>
            工作区
          </span>
        )}
        {task.cwd && !task.workspaceId && !scoped && (
          <span className="max-w-40 shrink-0 truncate rounded px-1.5 py-0.5" title={task.cwd} style={{ background: 'var(--bg-active)' }}>
            {task.cwd}
          </span>
        )}
        {!!task.attachments?.length && (
          <span className="shrink-0 rounded px-1.5 py-0.5" style={{ background: 'var(--bg-active)' }}>
            {task.attachments.length} 附件
          </span>
        )}
      </div>

      {/* 归档暂停提示（移动端无 hover，常驻小字替代桌面 Tip） */}
      {archivedPaused && <div className="mt-1.5 pl-9 text-[10.5px] text-warn">{t('cronArchivedPaused')}</div>}

      {/* 无触发计划提示（同款常驻小字）：开关已隐藏，说清它只经「立即运行」触发 */}
      {isManual && <div className="mt-1.5 pl-9 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>{t('cronNoScheduleHint')}</div>}

      {/* 任务 prompt 预览 */}
      <div className="mt-1.5 line-clamp-2 pl-9 text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
        {task.prompt || '（无 prompt）'}
      </div>

      {/* 最近一次运行摘要（点击开运行详情）；无运行记录的任务回落旧 lastRunAt 行 */}
      {latestRun ? (
        <div className="mt-1 pl-9 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
          <button onClick={() => setDetailOpen(true)} className="transition active:opacity-60">
            {t('cronRunSummaryOk', { ok: latestRun.items.filter((i) => i.status === 'done').length, total: latestRun.items.length })}
            {latestRun.items.some((i) => i.status === 'error') && (
              <>
                {' · '}
                <span style={{ color: 'var(--err)' }}>{t('cronRunSummaryFail', { n: latestRun.items.filter((i) => i.status === 'error').length })}</span>
              </>
            )}
            {' · '}
            {timeAgo(latestRun.endedAt ?? latestRun.firedAt, useI18nStore.getState().locale)}
          </button>
        </div>
      ) : (
        task.lastRunAt && (
          <div className="mt-1 pl-9 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
            {/* 全文案走 i18n（此前整行硬编码中文，英文界面下也显示「上次 … · ✓ 成功」）；
                状态文字不用 ✓/✗ 字形 —— 手机字体缺字形，禁用 Unicode 字符当图标。
                无终态（入库即排队的旧数据）时不留悬空「 · 」，与桌面端 ScheduledView 同口径。 */}
            {t('cronLastRun', { time: new Date(task.lastRunAt).toLocaleString() })}
            {task.lastResult && (
              <>
                {' · '}
                <span style={{ color: task.lastResult === 'ok' ? 'var(--ok)' : 'var(--err)' }}>
                  {task.lastResult === 'ok' ? t('cronOk') : t('cronFail')}
                </span>
              </>
            )}
          </div>
        )
      )}

      <RunDetailSheet open={detailOpen} task={task} onClose={() => setDetailOpen(false)} onOpenSession={onOpenSession} />
    </div>
  );
}

function NewTaskButton({ onCreate }: { onCreate: () => void }): JSX.Element {
  return (
    <button
      onClick={onCreate}
      className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed py-2.5 text-[12px] transition active:scale-[0.98] active:opacity-60"
      style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}
    >
      <Plus size={13} className="self-center" />
      新建定时任务
    </button>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium" style={{ color: 'var(--ink-faint)' }}>{label}</div>
      {children}
    </div>
  );
}

function initCronAtts(attachments?: RemoteCronAttachment[]): CronDraftAttachment[] {
  return (attachments ?? []).map((a, idx) => {
    if (typeof a === 'string') {
      return {
        key: a,
        name: a.split(/[\\/]/).pop() || a,
        // 手机端不预览桌面路径图片，统一按附件 chip 展示（数量/名称可管理）。
        isImage: false,
        path: a,
      };
    }
    // 已保存的 base64 载荷既可能是图片也可能是文档：按共享策略重新判类。
    // 缺这层时旧实现恒 `isImage: true` —— 文档会被渲染成破图缩略图。
    const kind = attachmentKindFor(a.mime, a.name);
    const isImage = kind === 'image';
    const name = a.name || (isImage ? `图片-${idx + 1}` : `附件-${idx + 1}`);
    return {
      key: `${name}-${idx}-${a.dataBase64.slice(0, 8)}`,
      name,
      isImage,
      preview: isImage ? `data:${a.mime};base64,${a.dataBase64}` : undefined,
      dataBase64: a.dataBase64,
      mime: a.mime,
      // 落盘后原始字节数不再回传，按 base64 长度反推（减去 '=' 填充，精确到字节）。
      size: Math.max(0, Math.floor((a.dataBase64.length * 3) / 4) - (a.dataBase64.endsWith('==') ? 2 : a.dataBase64.endsWith('=') ? 1 : 0)),
    };
  });
}

function fileToCronAtt(file: File): Promise<CronDraftAttachment> {
  return new Promise((resolve, reject) => {
    const name = file.name || 'file';
    // 类型判定走共享策略单一真源（扩展名优先、空 MIME 按扩展名归一）。
    // Cron 的图片通道保持现状（不压缩）；文档走同一 FileReader、不生成预览。
    const mime = attachmentMimeForFile(name, file.type);
    const kind = attachmentKindFor(mime, name);
    if (!kind) {
      reject(new Error(`unsupported attachment type: ${name}`));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      const dataBase64 = comma >= 0 ? result.slice(comma + 1) : result;
      resolve({
        key: `${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name,
        isImage: kind === 'image',
        preview: kind === 'image' ? result : undefined,
        dataBase64,
        mime,
        size: file.size,
      });
    };
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

function TaskForm({
  task,
  engines,
  catalog,
  catalogLoading,
  catalogFailed,
  onCatalogRetry,
  workspaces,
  boundSession,
  onChange,
  onSubmit,
  onCancel,
  error,
  saving,
}: {
  task: RemoteCronTask;
  engines: EngineInfo[];
  catalog: RemoteEngineSettingsCatalog;
  catalogLoading: boolean;
  catalogFailed: boolean;
  onCatalogRetry: () => void;
  workspaces: RemoteWorkspaceEntry[];
  boundSession?: SessionSummary;
  onChange: (t: RemoteCronTask) => void;
  onSubmit: (t: RemoteCronTask) => void;
  onCancel: () => void;
  error: string;
  saving: boolean;
}): JSX.Element {
  // 任务类型：重复（cron 计划）/ 一次性（到点跑一回）/ 手动（仅「立即运行」触发，无计划）。
  // 编辑态按字段初判；切换时另一套配置保留在本对象里，提交时才按 kind 剥离（与桌面同口径）。
  const [kind, setKind] = useState<'repeat' | 'once' | 'manual'>(() => {
    if (task.onceAt != null) return 'once';
    const cs = task.crons?.length ? task.crons : [task.cron];
    return cs.some((c) => c.trim()) ? 'repeat' : 'manual';
  });
  // 执行目标：无头运行（每次新建无头会话）/ 绑定对话（单目标=会话内任务，多目标=批量任务）。
  // 目标列表读取合并 sessionId + sessionIds（旧单绑定兼容），编辑统一写回 sessionIds。
  const [bindMode, setBindMode] = useState<'headless' | 'bound'>(() =>
    task.sessionId || task.sessionIds?.length ? 'bound' : 'headless',
  );
  const bound = bindMode === 'bound';
  const targets = useMemo(() => taskTargetIds(task), [task.sessionId, task.sessionIds]);
  const setTargets = (ids: string[]): void => onChange({ ...task, sessionId: undefined, sessionIds: ids });
  const [pickerOpen, setPickerOpen] = useState(false);
  // 并行派发并发窗口（全局设置，记住上次值）：绑定总数不设限，机器负载由该窗口
  // 保护；在「执行方式=并行」旁就地编辑，对所有并行任务生效。
  const cronConc = useRemoteStore((s) => s.settings?.cronParallelConcurrency ?? 5);
  const [concDraft, setConcDraft] = useState(String(cronConc));
  useEffect(() => setConcDraft(String(cronConc)), [cronConc]);
  const saveConc = (): void => {
    const raw = concDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(1, Math.min(20, n)) : 5;
    setConcDraft(String(next));
    if (next !== cronConc) void useRemoteStore.getState().updateSettings({ cronParallelConcurrency: next });
  };
  // 引擎方式：跟随各对话 / 统一切换到（switchEngine）。本地模式态与字段解耦——
  // 选「统一切换到」但还没点引擎时也是合法的中间态（保存校验拦截）。
  const [engineMode, setEngineMode] = useState<'follow' | 'switch'>(() => (task.switchEngine ? 'switch' : 'follow'));
  const dshPresets = catalog?.dsh?.presets;
  const crons = task.crons?.length ? task.crons : [task.cron];
  const onceAt = task.onceAt;
  const [atts, setAtts] = useState<CronDraftAttachment[]>(() => initCronAtts(task.attachments));
  const attsRef = useRef(atts);
  attsRef.current = atts;
  const taskRef = useRef(task);
  taskRef.current = task;
  const [showFolder, setShowFolder] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const settings = useRemoteStore((s) => s.settings);
  const sessions = useRemoteStore((s) => (Array.isArray(s.sessions) ? s.sessions : (EMPTY_ARR as never)));
  const archivedSessions = useRemoteStore((s) => (Array.isArray(s.archivedSessions) ? s.archivedSessions : (EMPTY_ARR as never)));
  const showToast = useRemoteStore((s) => s.showToast);
  const t = useT();
  const anyTargetArchived = targets.some((id) => archivedSessions.some((a) => a.id === id));

  // ── STT 语音识别状态机（共享 hook：与 SessionPage 同一套收尾冲刷/防丢字逻辑）──
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const {
    sttActive,
    sttReady,
    sttFinalText,
    sttInterim,
    sttVolume,
    sttLiveText,
    toggleVoiceInput,
    stopVoiceInput,
    completeVoiceFinish,
    recordSelection,
    resetVoiceInput,
    isVoiceBusy,
  } = useVoiceInput({
    // 识别会话：首个目标对话（无头任务落到 'cron' 占位）。
    sessionId: taskTargetIds(task)[0] || boundSession?.id || 'cron',
    // Prompt 由父级 task 持有：长驻回调读 taskRef 最新值，结算走 onChange。
    getBaseText: () => taskRef.current.prompt ?? '',
    commitText: (_ownerSessionId, next, cursor) => {
      const current = taskRef.current;
      onChange({ ...current, prompt: next });
      const targetEl = promptInputRef.current;
      if (targetEl) {
        requestAnimationFrame(() => {
          targetEl.focus();
          targetEl.setSelectionRange(cursor, cursor);
        });
      }
    },
    getSelection: () => {
      const el = promptInputRef.current;
      return el ? { start: el.selectionStart, end: el.selectionEnd } : null;
    },
    onError: (message) => {
      showToast(message || '语音识别出错');
    },
    // 常驻挂载（只靠 open 控显隐）：识别会话随目标选择变化，不做会话切换复位。
    resetOnSessionChange: false,
    // 停止录音补一次轻触觉（既有行为）。
    hapticOnStop: true,
  });

  useBackIntercept(sttActive, stopVoiceInput, { modal: 'cron-voice-input' });

  // 引擎列表到达后，若新建独立任务的默认引擎不可用则自动切到第一个可用引擎；
  // 编辑已有任务保留原引擎（可能只是当前机器暂未安装，仍可保存留待桌面处理）。
  useEffect(() => {
    if (bound || task.id || !engines.length) return;
    const current = engines.find((e) => e.id === task.engine);
    if (!current || !current.available) {
      const first = engines.find((e) => e.available);
      if (first) onChange({ ...task, engine: first.id, modelId: undefined, effort: undefined });
    }
    // 只在引擎列表从空→非空时兜底一次；后续用户手动选择不覆盖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engines.length]);

  const commitAtts = (next: CronDraftAttachment[]): void => {
    setAtts(next);
    const attachments: RemoteCronAttachment[] = next.map((a) =>
      a.dataBase64 && a.mime
        ? ({ name: a.name, mime: a.mime, dataBase64: a.dataBase64 } as RemoteUserAttachment)
        : (a.path ?? ''),
    );
    const current = taskRef.current;
    onChange({ ...current, attachments: attachments.length ? attachments : undefined });
  };

  const addFiles = async (files: FileList | File[] | null): Promise<void> => {
    if (!files) return;
    const next = [...attsRef.current];
    let docCount = next.filter((a) => !a.isImage).length;
    let docBase64 = next.filter((a) => !a.isImage).reduce((n, a) => n + (a.dataBase64?.length ?? 0), 0);
    for (const file of Array.from(files)) {
      const name = file.name || 'file';
      // 类型判据与 fileToCronAtt 同源（共享策略单一真源）：未知扩展名 / 可执行文件
      // 一律拒绝并提示，不再用「MIME 以 image/ 开头」的宽松过滤把文档静默丢掉。
      const mime = attachmentMimeForFile(name, file.type);
      const kind = attachmentKindFor(mime, name);
      if (!kind) {
        showToast(t('attachmentTypeUnsupported'));
        continue;
      }
      // 文档额度与主对话同源（10 张 / 单文件 8MiB / 合计 10MiB base64），
      // 在读取前拦截，避免把超大 PDF 整份读进内存后才被服务端拒绝。
      if (kind === 'document') {
        if (docCount >= MOBILE_DOCUMENT_COUNT_DEFAULT) {
          showToast(t('attachmentCountLimit', { n: MOBILE_DOCUMENT_COUNT_DEFAULT }));
          continue;
        }
        if (file.size > MOBILE_DOCUMENT_SINGLE_MAX_BYTES) {
          showToast(t('attachmentTooLarge'));
          continue;
        }
      }
      // 同名一律不去重（与 base64 条目既有语义统一）：编辑桌面创建的任务时，路径附件是
      // CronService.materializeAttachments 复制出的**原名**（不带落盘 uuid 前缀），手机再选
      // 同名文件是常态。旧守卫 `a.dataBase64 === undefined` 恰好只命中这类已保存路径附件并
      // 静默 continue —— 无 toast、无 chip，保存后仍沿用旧文件内容，与上面「不再把文档静默
      // 丢掉」的承诺直接矛盾。Cron 是 await 读完后才 push，本就没有「处理中占位」要挡。
      try {
        const att = await fileToCronAtt(file);
        if (kind === 'document') {
          const nextBase64 = docBase64 + (att.dataBase64?.length ?? 0);
          if (nextBase64 > MOBILE_DOCUMENT_BASE64_MAX) {
            showToast(t('attachmentTooLarge'));
            continue;
          }
          docCount += 1;
          docBase64 = nextBase64;
        }
        next.push(att);
      } catch {
        showToast(t('attachmentReadFailed'));
      }
    }
    commitAtts(next);
  };

  const removeAtt = (key: string): void => {
    commitAtts(attsRef.current.filter((a) => a.key !== key));
  };

  const onPasteImages = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItems = items.filter((it) => it.type.startsWith('image/'));
    if (!imageItems.length) return;
    e.preventDefault();
    const files = imageItems.map((it) => it.getAsFile()).filter((f): f is File => !!f);
    void addFiles(files);
  };

  // 模型/思考深度目录：绑定模式选「统一切换到」时跟随 switchEngine，无头任务跟随 engine。
  // （绑定模式「跟随各对话」不配置引擎/模型/思考深度，沿用各会话自身状态）。
  const effectiveEngine: EngineId | undefined = bound ? (engineMode === 'switch' ? task.switchEngine : undefined) : task.engine;
  // dsh 模式：**显示与提交共用同一解析结果**。configured 优先序 = 用户手选/编辑既有值
  // （task.agentPreset）→ settings 默认值；两者都只在 roster 内才生效，否则取 roster
  // isDefault → 首项。目录后到不覆盖手选，切离 dsh 一律得到 undefined（提交即清除）。
  const dshPresetFor = (engine: EngineId | undefined, configured: string | undefined): string | undefined => {
    if (!engineSupportsAgentPreset(engine)) return undefined;
    const preferred = configured || settings?.engineDefaults?.dsh?.agentPreset;
    // roster 未到（在途 / 拉取失败 / 该引擎段被目录预算放弃）时无法判定有效性：
    // 原样保留已存值，绝不把既有 agentPreset 擦成空 —— 否则「编辑一个 dsh 任务、
    // 目录还没拉到就保存」会静默把任务改成跟随默认模式，运行的模式与任务卡不符。
    if (!dshPresets || dshPresets.length === 0) return preferred;
    return resolveEffectiveDshPreset(dshPresets, preferred);
  };
  const effectiveDshPreset = dshPresetFor(effectiveEngine, task.agentPreset);
  const seg = effectiveEngine ? catalog[effectiveEngine] : undefined;
  // 段是否可用：桌面按「段不可得 → 不下发该键」的载荷契约投影，故 undefined 即
  // 「这次没拿到」（在途/失败/该引擎段被预算放弃），与「目录确实为空」是两回事。
  const segReady = !!seg;
  const engineModels = seg?.models ?? [];
  // 别名槽位映射是 wire 上 **claude 段独有** 的字段（协议：`modelLabels` 仅 claude 投影）。
  // 用它判定「需要按网关映射改写行标签」—— 不在本文件重写 `engine === 'claude'` /
  // `engine !== 'kimi'` 这类引擎分派（契约 311 引擎字面量棘轮只减不增）。
  const claudeLabels = seg?.modelLabels;
  const locale = useI18nStore.getState().locale;
  const modelOptions = useMemo(() => {
    // 展示名解析走共享件：claude 的 modelId 是别名槽位 → 必须走网关映射
    // （`k3-256k（Sonnet）`），否则选完仍不知实际跑的是哪个模型（wire label 只有槽位友好名）。
    const claudeLabelOf = (value: string): string =>
      modelDisplayLabel(value, { claudeAliases: claudeLabels, lang: locale });
    return modelOptionsFromWire(
      // claude 的行标签由本处按别名映射改写；其余引擎保留 wire 预拼长名，
      // 由 `modelOptionsFromWire` 按 provider/providerLabel 剥成短名 + 组头。
      engineModels.map((m) => (claudeLabels ? { ...m, label: claudeLabelOf(m.value) } : m)),
      // 当前值兜底（目录刷新后已存档的 modelId 可能不在目录里）：共享 `withCurrent`
      // 补一条可读行，避免选择器回显「跟随默认」。
      { current: task.modelId, labelFor: claudeLabels ? claudeLabelOf : undefined },
    );
  }, [engineModels, claudeLabels, task.modelId, locale]);
  const activeModel = task.modelId || engineModels[0]?.value || '';
  const effortOptions = useMemo(() => {
    const entry = engineModels.find((m) => m.value === activeModel);
    if (entry) return entry.efforts;
    // 未选模型（跟随引擎默认）或所选模型不在目录里 → 用引擎级兜底档位。
    // 服务端 defaultEfforts 就是为这一档准备的（codex/omp/claude 有；kimi/opencode/dsh
    // 无声明则为空 = 控件禁用），与 SettingsPage 的取法逐字同构；缺这层兜底时
    // 「默认模型保持跟随」就永远改不了思考深度。
    return seg?.defaultEfforts ?? [];
  }, [engineModels, activeModel, seg]);

  // 目录态通知（在途 / 失败 / 段缺失三态）—— 只在「段不可用」时出现，占位替代
  // 「该模型不支持自定义思考深度」：那句在没拿到目录时是**对用户撒谎**。
  const catalogNotice = useMemo(() => {
    if (segReady || !effectiveEngine) return null;
    if (catalogLoading) {
      return (
        <div className="flex items-center gap-2 rounded-lg border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
          <BrandSpinner size={12} color="var(--accent)" />
          <span>{t('loading')}</span>
        </div>
      );
    }
    // 失败与「RPC 成功但该段未下发」同款处置：都值得重试，都不该伪装成「不支持」。
    // 文案统一用 engineCatalogFailed（「模型目录加载失败」）而不是 engineCatalogStale
    // （「目录刷新失败，**以下为上次结果**」）：后者是给设置页那种「有旧目录兜底」的
    // 场景写的，本面板段缺失时 catalog 仍是空对象、**没有**上次结果可展示 —— 用它就
    // 又是一句撒谎式 UI。
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
        <span>{t('engineCatalogFailed')}</span>
        <button type="button" onClick={onCatalogRetry} className="shrink-0 font-medium text-accent transition active:scale-95">
          {t('retry')}
        </button>
      </div>
    );
  }, [segReady, effectiveEngine, catalogLoading, onCatalogRetry, t]);
  // 契约 173：异步启动期尚无可用目录且在途加载中，下拉首项必须展示「加载中…」
  // 并置灰禁用 —— 严禁静默暴露单选项误导用户（用户会以为「这引擎只有一个模型」）。
  const segPending = !segReady && catalogLoading;
  const loadingOption = { value: '', label: t('loading'), disabled: true };

  const pickModel = (id: string): void => {
    const opts = engineModels.find((m) => m.value === id)?.efforts ?? [];
    if (task.effort && opts.length && !opts.includes(task.effort)) {
      onChange({ ...task, modelId: id || undefined, effort: undefined });
    } else {
      onChange({ ...task, modelId: id || undefined });
    }
  };

  // 运行位置（仅独立任务）：无 / 工作区 / 自定义目录。
  const targetMode = task.workspaceId && workspaces.some((w) => w.id === task.workspaceId) ? 'workspace' : task.cwd ? 'custom' : 'none';
  const selectTarget = (val: string): void => {
    if (val === '__custom__') onChange({ ...task, workspaceId: undefined, cwd: task.cwd || '' });
    else onChange({ ...task, workspaceId: val || undefined, cwd: '' });
  };

  // 切引擎的上下文交接策略（仅「统一切换到」且已选引擎时有意义）：
  // auto（缺省，值不落库）/ full-or-fail —— 与桌面 CronTask.handover 同构。
  // 2026-09-27 用户口径「能无损则无损、不够则最大可能保留信息」：原先的
  // `{ recent: N }`（整轮丢弃正文）已从值域删除，auto 档装不下时改为「正文全留」。
  const handoverMode: 'auto' | 'fail' = task.handover === 'full-or-fail' ? 'fail' : 'auto';
  const pickHandover = (mode: 'auto' | 'fail'): void => {
    onChange({ ...task, handover: mode === 'fail' ? 'full-or-fail' : undefined });
  };
  /** 提交用的交接档：以**界面上当前可见的档位**为准（auto 档即缺省，不落库）。 */
  const submitHandover = (): RemoteCronTask['handover'] => (handoverMode === 'fail' ? 'full-or-fail' : undefined);

  const switchKind = (k: 'repeat' | 'once' | 'manual'): void => {
    setKind(k);
    if (k === 'once' && task.onceAt == null) onChange({ ...task, onceAt: defaultOnceAt(), onceAfter: task.onceAfter ?? 'disable' });
    // 手动 → 重复：无有效 cron 时回填默认计划，CronBuilder 不接空数组。
    if (k === 'repeat' && !crons.some((c) => c.trim())) {
      onChange({ ...task, crons: ['0 9 * * *'], cron: '0 9 * * *' });
    }
  };

  const repeatInvalid = kind === 'repeat' && (!crons.some((c) => c.trim()) || !crons.filter((c) => c.trim()).every(validateCronExpr));
  const onceInvalid = kind === 'once' && (onceAt == null || (task.enabled !== false && onceAt < Date.now() - 60_000));
  // 绑定对话模式至少 1 个目标；「统一切换到」必填 switchEngine（禁保存 + 原因提示）。
  const targetsInvalid = bound && targets.length === 0;
  const switchInvalid = bound && engineMode === 'switch' && !task.switchEngine;
  const blockReason = targetsInvalid ? t('cronNeedTargets') : switchInvalid ? t('cronNeedSwitchEngine') : '';
  const scheduleInvalid = kind === 'repeat' ? repeatInvalid : kind === 'once' ? onceInvalid : false;
  const hasPrompt = Boolean((task.prompt ? task.prompt.trim() : '') || (sttActive && (sttFinalText.trim() || sttInterim.trim())));
  const canSave = !saving && task.name.trim() && hasPrompt && !scheduleInvalid && !targetsInvalid && !switchInvalid;

  const submitPayload = (promptOverride?: string): RemoteCronTask => {
    const currentTask = taskRef.current;
    const promptValue = promptOverride !== undefined ? promptOverride : (currentTask.prompt ?? '');
    const attachments: RemoteCronAttachment[] = atts.map((a) =>
      a.dataBase64 && a.mime
        ? ({ name: a.name, mime: a.mime, dataBase64: a.dataBase64 } as RemoteUserAttachment)
        : (a.path ?? ''),
    );
    const attachmentField = attachments.length ? attachments : undefined;
    const nextCrons = crons.map((c) => c.trim()).filter(Boolean);
    // 按 kind 剥离另一套字段（一次性/手动无 crons；重复无 onceAt/onceAfter）。
    const scheduled: RemoteCronTask =
      kind === 'once'
        ? { ...currentTask, prompt: promptValue, cron: '', crons: [], onceAt, onceAfter: currentTask.onceAfter ?? 'disable', attachments: attachmentField }
        : kind === 'manual'
          ? { ...currentTask, prompt: promptValue, cron: '', crons: [], onceAt: undefined, onceAfter: currentTask.onceAfter ?? 'disable', attachments: attachmentField }
          : { ...currentTask, prompt: promptValue, crons: nextCrons, cron: nextCrons[0] ?? '', onceAt: undefined, onceAfter: undefined, attachments: attachmentField };
    // 再按执行目标模式收敛目标字段：绑定统一写 sessionIds 并清空旧 sessionId；无头剥离全部目标相关字段。
    if (bound) {
      return {
        ...scheduled,
        sessionId: undefined,
        sessionIds: targets,
        switchEngine: engineMode === 'switch' ? currentTask.switchEngine : undefined,
        agentPreset: dshPresetFor(
          engineMode === 'switch' ? currentTask.switchEngine : undefined,
          currentTask.agentPreset,
        ),
        // 交接策略只在真的切引擎时才有意义：未选引擎/跟随各对话一律清除（auto 档即缺省，不落库）。
        // 取界面可见值（含未落定的 N 草稿）——见 submitHandover 注释。
        handover: engineMode === 'switch' && currentTask.switchEngine ? submitHandover() : undefined,
        modelId: engineMode === 'switch' ? currentTask.modelId || undefined : undefined,
        effort: engineMode === 'switch' ? currentTask.effort || undefined : undefined,
        serial: currentTask.serial ? true : undefined,
        stopOnError: currentTask.serial && currentTask.stopOnError ? true : undefined,
      };
    }
    return {
      ...scheduled,
      sessionId: undefined,
      sessionIds: undefined,
      switchEngine: undefined,
      agentPreset: dshPresetFor(currentTask.engine, currentTask.agentPreset),
      handover: undefined,
      serial: undefined,
      stopOnError: undefined,
    };
  };

  const handleSubmit = (): void => {
    let finalPrompt = taskRef.current.prompt ?? '';
    if (isVoiceBusy()) {
      // 录音中（含收尾冲刷窗口）直接提交：同步结算全部识别文本后组装 payload
      finalPrompt = completeVoiceFinish();
    }
    onSubmit(submitPayload(finalPrompt));
  };

  const handleCancel = (): void => {
    if (isVoiceBusy()) {
      // 取消表单前先把在途识别结算回 Prompt 输入框并中止客户端，不静默丢字
      resetVoiceInput();
    }
    onCancel();
  };

  return (
    <div className="space-y-3.5">
      <Field label="任务名称">
        <input
          value={task.name}
          onChange={(e) => onChange({ ...task, name: e.target.value })}
          placeholder="例如：每天早晨提醒"
          className="w-full rounded-lg border px-2.5 py-2 text-[13px] outline-none"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
        />
      </Field>

      {/* 执行目标：无头运行 ｜ 绑定对话（绑定模式可多目标批量；引擎/模型/思考/目录
          继承自各目标对话，表单只配计划与批量策略） */}
      <Field label={t('cronFieldTargets')}>
        <Segmented
          value={bindMode}
          options={[
            { id: 'headless', label: t('cronTargetHeadless') },
            { id: 'bound', label: t('cronTargetBound') },
          ]}
          onChange={(m) => setBindMode(m === 'bound' ? 'bound' : 'headless')}
        />
        {bound && (
          <div className="mt-2 space-y-2.5">
            {/* 目标列表（inset 分组卡）：引擎图标定宽插槽 + 标题 + ✕ 移除；末尾「选择对话」入口（双向管理增删） */}
            <div className="overflow-hidden rounded-2xl bg-bg-panel/75 divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)]">
              {targets.map((id) => {
                const meta = sessions.find((m) => m.id === id);
                return (
                  <div key={id} className="flex items-center gap-2 px-3 py-2">
                    <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center">
                      <EngineIcon engine={(meta?.engine ?? task.engine) as EngineId} size={14} />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
                      {meta?.title ?? id}
                    </span>
                    {/* chatMode 门禁：work → folder+项目名；chat → MessageSquare+chat（严禁露 scratch UUID） */}
                    {meta && (
                      <span className="flex max-w-[110px] shrink-0 items-center gap-1 text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                        {meta.chatMode === 'work' ? (
                          <>
                            <Folder size={10} className="shrink-0 self-center" />
                            <span className="truncate">{baseName(meta.worktreeSource ?? meta.cwd)}</span>
                          </>
                        ) : (
                          <>
                            <MessageSquare size={10} className="shrink-0 self-center" />
                            <span>chat</span>
                          </>
                        )}
                      </span>
                    )}
                    <button
                      onClick={() => setTargets(targets.filter((x) => x !== id))}
                      aria-label="移除"
                      className="relative flex h-5 w-5 shrink-0 items-center justify-center self-center rounded text-ink-faint transition active:opacity-60 before:absolute before:-inset-2 before:content-['']"
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
              <button
                onClick={() => setPickerOpen(true)}
                className="flex w-full items-center justify-center gap-1.5 px-3 py-2 text-[12px] transition active:bg-bg-hover"
                style={{ color: 'var(--ink-soft)' }}
              >
                <ListChecks size={12} className="self-center" />
                {t('cronAddChat')}
              </button>
            </div>
            {anyTargetArchived && <div className="text-[11px] text-warn">{t('cronArchivedPaused')}</div>}

            {/* 引擎方式：跟随各对话 ｜ 统一切换到（切换时下出现引擎选择器） */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('cronEngineMode')}</span>
              <Segmented
                value={engineMode}
                options={[
                  { id: 'follow', label: t('cronEngineFollow') },
                  { id: 'switch', label: t('cronEngineSwitch') },
                ]}
                onChange={(m) => setEngineMode(m === 'switch' ? 'switch' : 'follow')}
              />
            </div>
            {engineMode === 'follow' && (
              <div className="text-[10.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>{t('cronInheritHint')}</div>
            )}
            {engineMode === 'switch' && (
              <>
                <EnginePicker
                  engines={engines}
                  engineId={task.switchEngine ?? ''}
                  onSelect={(val) => {
                    const eng = (val || undefined) as EngineId | undefined;
                    onChange({
                      ...task,
                      switchEngine: eng,
                      // 切入 dsh 即按设置默认 + roster 解析出生效值（与显示/提交同一函数）；
                      // 切离 dsh 一律清除。
                      agentPreset: eng === 'dsh' ? dshPresetFor('dsh', task.agentPreset) : undefined,
                      modelId: undefined,
                      effort: undefined,
                    });
                  }}
                  agentPreset={effectiveDshPreset}
                  dshPresets={dshPresets}
                  onSelectPreset={(p) => onChange({ ...task, agentPreset: p })}
                />
                <div className="text-[10.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>{t('cronSwitchEngineHint')}</div>
                {/* 交接策略（选定目标引擎后才露出）：auto = 装得下全量 / 装不下改为
                    「正文全留」（保住全部正文与子代理结论，只裁早期工具输出的原文）并留账 */}
                {task.switchEngine && (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                      <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('cronHandoverLabel')}</span>
                      <Segmented
                        value={handoverMode}
                        options={[
                          { id: 'auto', label: t('cronHandoverAuto') },
                          { id: 'fail', label: t('cronHandoverFail') },
                        ]}
                        onChange={(m) => pickHandover(m === 'fail' ? 'fail' : 'auto')}
                      />
                    </div>
                    {handoverMode === 'auto' && (
                      /* 不再有 {n} 占位符：auto 档的降级出路是「正文全留」，不是轮数 */
                      <div className="text-[10.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
                        {t('cronHandoverAutoHint')}
                      </div>
                    )}
                  </div>
                )}
                {task.switchEngine && (
                  <div className="mt-2 space-y-2 rounded-xl bg-bg-panel/50 p-2.5">
                    <div>
                      <div className="mb-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('cronFieldModel')}</div>
                      <MobileSelect
                        title={t('cronFieldModel')}
                        value={segPending ? '' : task.modelId ?? ''}
                        disabled={segPending}
                        options={[
                          ...(segPending ? [loadingOption] : []),
                          { value: '', label: t('cronModelDefault') },
                          ...modelOptions,
                        ]}
                        onChange={(val) => pickModel(val)}
                        placeholder={t('cronModelDefault')}
                        className="w-full"
                        listStyle="model"
                      />
                    </div>
                    <div>
                      <div className="mb-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('cronFieldEffort')}</div>
                      {effortOptions.length ? (
                        <MobileSelect
                          title={t('cronFieldEffort')}
                          value={segPending ? '' : task.effort ?? ''}
                          disabled={segPending}
                          options={[
                            ...(segPending ? [loadingOption] : []),
                            { value: '', label: t('cronModelDefault') },
                            ...(task.effort && !effortOptions.includes(task.effort)
                              ? [{ value: task.effort, label: effortLabel(task.effort) }]
                              : []),
                            ...effortOptions.map((ef) => ({ value: ef, label: effortLabel(ef) })),
                          ]}
                          onChange={(val) => onChange({ ...task, effort: val || undefined })}
                          placeholder={t('cronModelDefault')}
                          className="w-full"
                        />
                      ) : segReady && !catalogLoading && !catalogFailed ? (
                        /* 只有「目录已就绪、段也在、且确实没有档位」才敢说「不支持」——
                           目录在途/失败/段缺失时那句话是对用户撒谎。 */
                        <div className="rounded-lg border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
                          {t('cronEffortNotSupported')}
                        </div>
                      ) : (
                        catalogNotice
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
                  <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('cronExecMode')}</span>
                  <Segmented
                    value={task.serial ? 'serial' : 'parallel'}
                    options={[
                      { id: 'parallel', label: t('cronExecParallel') },
                      { id: 'serial', label: t('cronExecSerial') },
                    ]}
                    onChange={(m) => onChange(m === 'serial' ? { ...task, serial: true } : { ...task, serial: undefined, stopOnError: undefined })}
                  />
                </div>
                {/* 并行时出并发窗口输入（全局设置持久化，记住上次值） */}
                {!task.serial && (
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('cronConcurrency')}</span>
                    <input
                      value={concDraft}
                      inputMode="numeric"
                      onChange={(e) => setConcDraft(e.target.value)}
                      onBlur={saveConc}
                      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                      className="w-14 rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] outline-none focus:border-accent"
                      style={{ color: 'var(--ink)' }}
                    />
                  </div>
                )}
                {!!task.serial && (
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('cronFailPolicy')}</span>
                    <Segmented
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
          <Field label="引擎">
            <EnginePicker
              engines={engines}
              engineId={task.engine}
              onSelect={(id) => {
                const eng = id as EngineId;
                onChange({
                  ...task,
                  engine: eng,
                  agentPreset: eng === 'dsh' ? dshPresetFor('dsh', task.agentPreset) : undefined,
                  modelId: undefined,
                  effort: undefined,
                });
              }}
              agentPreset={effectiveDshPreset}
              dshPresets={dshPresets}
              onSelectPreset={(p) => onChange({ ...task, agentPreset: p })}
            />
          </Field>

          <Field label={t('cronFieldModel')}>
            <MobileSelect
              title={t('cronFieldModel')}
              value={segPending ? '' : task.modelId ?? ''}
              disabled={segPending}
              options={[
                ...(segPending ? [loadingOption] : []),
                { value: '', label: t('cronModelDefault') },
                ...modelOptions,
              ]}
              onChange={(val) => pickModel(val)}
              placeholder={t('cronModelDefault')}
              className="w-full"
              listStyle="model"
            />
          </Field>

          <Field label={t('cronFieldEffort')}>
            {effortOptions.length ? (
              <MobileSelect
                title={t('cronFieldEffort')}
                value={segPending ? '' : task.effort ?? ''}
                disabled={segPending}
                options={[
                  ...(segPending ? [loadingOption] : []),
                  { value: '', label: t('cronModelDefault') },
                  ...(task.effort && !effortOptions.includes(task.effort)
                    ? [{ value: task.effort, label: effortLabel(task.effort) }]
                    : []),
                  ...effortOptions.map((ef) => ({ value: ef, label: effortLabel(ef) })),
                ]}
                onChange={(val) => onChange({ ...task, effort: val || undefined })}
                placeholder={t('cronModelDefault')}
                className="w-full"
              />
            ) : segReady && !catalogLoading && !catalogFailed ? (
              /* 只有「目录已就绪、段也在、且确实没有档位」才敢说「不支持」 */
              <div className="rounded-lg border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
                {t('cronEffortNotSupported')}
              </div>
            ) : (
              catalogNotice
            )}
          </Field>

          <Field label="运行位置">
            <MobileSelect
              title="选择运行位置"
              value={targetMode === 'workspace' ? (task.workspaceId ?? '') : targetMode === 'custom' ? '__custom__' : ''}
              options={[
                { value: '', label: '无' },
                ...workspaces.map((w) => ({ value: w.id, label: w.name })),
                { value: '__custom__', label: '自定义目录' },
              ]}
              onChange={(val) => selectTarget(val)}
              placeholder="无"
              className="w-full"
            />
            {targetMode === 'custom' && (
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  value={task.cwd}
                  onChange={(e) => onChange({ ...task, cwd: e.target.value })}
                  placeholder="D:\path\to\project"
                  spellCheck={false}
                  className="min-w-0 flex-1 rounded-lg border px-2.5 py-2 font-mono text-[12px] outline-none"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                />
                <button
                  onClick={() => setShowFolder(true)}
                  className="shrink-0 rounded-lg border px-3 py-2 text-[12px]"
                  style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
                >
                  浏览
                </button>
              </div>
            )}
          </Field>
        </>
      )}

      <Field label="触发计划">
        <div className="mb-1.5 flex gap-1">
          {(['repeat', 'once', 'manual'] as const).map((k) => (
            <button
              key={k}
              onClick={() => switchKind(k)}
              className="rounded-lg px-2.5 py-1 text-[12px] transition"
              style={{
                background: kind === k ? 'var(--accent-soft)' : 'var(--bg-active)',
                color: kind === k ? 'var(--accent)' : 'var(--ink-soft)',
              }}
            >
              {k === 'repeat' ? t('cronKindRepeat') : k === 'once' ? t('cronKindOnce') : t('cronKindManual')}
            </button>
          ))}
        </div>
        {kind === 'repeat' ? (
          <CronBuilder crons={crons} onChange={(next) => onChange({ ...task, crons: next, cron: next[0] ?? '' })} />
        ) : kind === 'once' ? (
          <OncePicker
            value={onceAt}
            onChange={(ts) => onChange({ ...task, onceAt: ts })}
            warnPast={task.id ? false : true}
          />
        ) : null}
        {/* 执行后去向（手动 / 一次性共用 onceAfter 字段：自动停用保留记录 ｜ 自动删除，与桌面同文案） */}
        {kind !== 'repeat' && (
          <div className="mt-1.5 flex items-center gap-2">
            <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('cronOnceAfter')}</span>
            <Segmented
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

      <Field label="Prompt · 附件">
        <VoiceInputOverlay
          active={sttActive}
          ready={sttReady}
          interimText={sttLiveText}
          volume={sttVolume}
          onComplete={stopVoiceInput}
        />
        <div
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          onDrop={(e) => {
            e.preventDefault();
            void addFiles(e.dataTransfer.files);
          }}
          className="relative rounded-2xl border"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', boxShadow: '0 1px 2px rgba(0,0,0,.06)' }}
        >
          {atts.some((a) => a.isImage) && (
            <div className="flex flex-wrap gap-2 px-3 pb-1 pt-3">
              {atts.filter((a) => a.isImage).map((a) => (
                <span key={a.key} className="relative">
                  {a.preview && <img src={a.preview} alt={a.name} className="h-14 w-14 rounded-lg border object-cover" style={{ borderColor: 'var(--line)' }} />}
                  <button
                    onClick={() => removeAtt(a.key)}
                    className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full text-[10px] text-white"
                    style={{ background: 'var(--err)' }}
                    aria-label="移除图片"
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {atts.some((a) => !a.isImage) && (
            <div className="flex flex-wrap items-center gap-1.5 px-3 pb-1 pt-2">
              {atts.filter((a) => !a.isImage).map((a) => (
                <AttachmentChip
                  key={a.key}
                  name={a.name}
                  mime={a.mime}
                  size={a.size}
                  compact
                  onRemove={() => removeAtt(a.key)}
                />
              ))}
            </div>
          )}
          <textarea
            ref={promptInputRef}
            value={task.prompt}
            onChange={(e) => {
              onChange({ ...taskRef.current, prompt: e.target.value });
              recordSelection(e.currentTarget);
            }}
            onSelect={(e) => recordSelection(e.currentTarget)}
            onClick={(e) => recordSelection(e.currentTarget)}
            onKeyUp={(e) => recordSelection(e.currentTarget)}
            onPaste={onPasteImages}
            rows={4}
            placeholder="到点后发送给对话/新建会话的提示词…（支持粘贴图片）"
            className="no-scrollbar w-full resize-y bg-transparent px-3.5 pt-2.5 text-[13px] outline-none"
            style={{ color: 'var(--ink)' }}
          />
          <div className="flex items-center justify-between px-2.5 pb-2 pt-0.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => triggerImagePicker(fileInputRef.current)}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition active:scale-90"
                style={{ color: 'var(--ink-faint)' }}
                aria-label={t('addImage')}
              >
                <ImageIcon size={14} />
              </button>
              <button
                type="button"
                onClick={() => triggerDocumentPicker(docInputRef.current)}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition active:scale-90"
                style={{ color: 'var(--ink-faint)' }}
                aria-label={t('addFile')}
              >
                <Paperclip size={14} />
              </button>
              <span className="ml-0.5 text-[10px]" style={{ color: 'var(--ink-faint)' }}>支持图片 / 文档</span>
            </div>
            {settings?.stt?.enabled !== false && (
              <button
                type="button"
                onClick={toggleVoiceInput}
                aria-label={sttActive ? t('voiceTapToStop') : t('sttTitle')}
                aria-pressed={sttActive}
                className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all duration-150 active:scale-90 ${
                  sttActive ? 'voice-recording-active text-white' : 'text-ink-soft'
                }`}
                style={{
                  background: sttActive ? 'var(--err)' : 'color-mix(in srgb, var(--bg-panel) 85%, transparent)',
                  boxShadow: sttActive ? '0 0 12px rgba(220, 38, 38, 0.4)' : 'none',
                }}
              >
                {sttActive ? <Square size={11} fill="currentColor" /> : <Mic size={14} />}
              </button>
            )}
          </div>
        </div>
        {/* 隐藏选择器统一走共享 HiddenAttachmentInput（契约 202：不再手写第二份
            屏幕外 input；相册/文件两通道共用同一派发纪律，契约 358）。 */}
        <HiddenAttachmentInput inputRef={fileInputRef} accept="image/*" onFiles={(files) => void addFiles(files)} />
        <HiddenAttachmentInput inputRef={docInputRef} accept={DRAFT_DOCUMENT_ACCEPT} onFiles={(files) => void addFiles(files)} />
      </Field>

      {blockReason && <div className="text-[11px] text-warn">{blockReason}</div>}

      {error && <div className="rounded-lg px-3 py-2 text-[12px]" style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)', color: 'var(--err)' }}>{error}</div>}

      <div className="flex items-center justify-end gap-2 pt-1">
        <button onClick={handleCancel} disabled={saving} className="rounded-lg border px-4 py-1.5 text-[12px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)', opacity: saving ? 0.5 : 1 }}>
          取消
        </button>
        <button
          onClick={handleSubmit}
          disabled={!canSave}
          className="flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-[12px] font-medium text-white"
          style={{ background: 'var(--accent)', opacity: canSave ? 1 : 0.5 }}
        >
          {saving && <BrandSpinner size={12} color="#fff" />}
          保存
        </button>
      </div>

      <SessionPickerSheet
        open={pickerOpen}
        selectedIds={targets}
        onClose={() => setPickerOpen(false)}
        onConfirm={(ids) => {
          setPickerOpen(false);
          // 双向管理：选择器返回勾选全集，整体替换目标集（含取消勾选的移除）
          setTargets([...new Set(ids)]);
        }}
      />

      <FolderBrowser
        open={showFolder}
        multi={false}
        onClose={() => setShowFolder(false)}
        onPick={(cwd) => {
          setShowFolder(false);
          onChange({ ...task, cwd, workspaceId: undefined });
        }}
      />
    </div>
  );
}
