/**
 * ScheduledView — cron task manager modal (codex desktop "Scheduled
 * tasks" equivalent): list with enable toggle / run-now / delete, plus
 * an inline create-edit form. The form picks engine / model / thinking
 * effort / workspace / attachments and configures the schedule visually
 * (CronBuilder) instead of hand-writing cron; cron validation happens in
 * the main process, save errors surface inline.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, File, FolderOpen, MessageSquare, Paperclip, Pencil, Play, Plus, Trash2, X } from 'lucide-react';

import type { CronTask, EngineId, WorkspaceInfo } from '@shared/types';
import { useChatStore, type DraftAttachment } from '../store/chatStore';
import { useT } from '../i18n';
import { BrandHero, BrandSpinner } from './brand';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { EngineIcon, ENGINE_LABELS, useEngineOrder } from './EngineIcon';
import { IMAGE_RE, ImageThumb, Lightbox, draftLightboxSlots } from './attachments';
import { Tip } from './Tip';
import { CronBuilder } from './cron/CronBuilder';
import { describeCrons, describeOnce } from './cron/cronFmt';
import { defaultOnceAt, OncePicker } from './cron/OncePicker';
import { effortLabel, modelDisplayLabel, useRoleCatalogs } from './race/modelCatalogs';
import { FolderBrowserModal } from './FolderBrowserModal';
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
  const sessions = useChatStore((s) => s.sessions);
  const attachSessionId = useChatStore((s) => s.cronAttachSessionId);
  const listSessionId = useChatStore((s) => s.cronListSessionId);
  const loadCron = useChatStore((s) => s.loadCron);
  const saveCron = useChatStore((s) => s.saveCron);
  const deleteCron = useChatStore((s) => s.deleteCron);
  const runCronNow = useChatStore((s) => s.runCronNow);
  const [editing, setEditing] = useState<CronTask | null>(null);
  const [error, setError] = useState('');
  /* 列表未到达前 cronTasks 是初始 []，与真正的空态不可分 — 用本地标志区分三态 */
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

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
    setLoaded(false);
    void st.loadCron().finally(() => setLoaded(true));
  }, [open]);

  // Esc：编辑既有任务时退回列表（保草稿）；新建（无 id）或列表态直接关闭面板。
  useEscClose(open, () => {
    if (editing && editing.id) {
      setEditing(null);
      setError('');
    } else {
      useChatStore.setState({ cronOpen: false, cronAttachSessionId: null, cronListSessionId: null, cronEditTask: null });
    }
  });
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);

  if (!mounted) return null;

  const close = (): void => useChatStore.setState({ cronOpen: false, cronAttachSessionId: null, cronListSessionId: null, cronEditTask: null });

  // 「查看本会话定时任务」：列表只显示绑定到该会话的任务（无任务也弹窗，空态告知）。
  const listSession = listSessionId ? sessions.find((m) => m.id === listSessionId) ?? null : null;
  const archivedListSession = !!listSession?.archived;
  const visibleTasks = listSession ? tasks.filter((x) => x.sessionId === listSession.id) : tasks;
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
      await saveCron(task);
      setEditing(null);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className={`fixed inset-0 z-40 flex items-center justify-center bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      /* 新建/编辑表单打开时点击空白处不关闭 — 防止误触丢失填了一半的内容（列表态无内容损失，保留点空白关闭） */
      onClick={editing ? undefined : close}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex max-h-[88vh] w-[780px] flex-col overflow-hidden rounded-[24px] border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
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
          </span>
          <div className="flex items-center gap-1">
            <button onClick={close} className="rounded-md p-1 text-ink-faint hover:bg-bg-hover hover:text-ink">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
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
    </div>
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
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const ws = useChatStore((s) => s.settings?.workspaces.find((w) => w.id === task.workspaceId));
  const boundSession = useChatStore((s) => (task.sessionId ? s.sessions.find((m) => m.id === task.sessionId) : undefined));
  const archivedBound = !!boundSession?.archived;
  const modelLabel = useChatStore((s) =>
    task.modelId
      ? modelDisplayLabel(task.engine, task.modelId, {
          codexCatalog: s.codexCatalog,
          ompCatalog: s.ompCatalog,
          claudeLabels: s.claudeModelLabels,
          lang,
        })
      : '',
  );
  const hasMeta = !!(task.modelId || task.effort || task.workspaceId || task.attachments?.length);
  const effectiveCrons = task.crons?.length ? task.crons : [task.cron];
  const isOnce = task.onceAt != null;

  return (
    <div className={`rounded-xl border border-line px-4 py-3 ${task.enabled ? 'bg-bg' : 'bg-bg-panel opacity-70'}`}>
      <div className="flex items-center gap-2">
        <Tip content={archivedBound ? t('cronArchivedPaused') : task.enabled ? t('cronToggleOff') : isOnce && task.onceAt! < Date.now() ? t('cronOnceRefire') : t('cronToggleOn')}>
          <button
            onClick={onToggle}
            disabled={archivedBound}
            className={`h-4 w-7 rounded-full transition ${task.enabled ? 'bg-accent' : 'bg-bg-active'} ${archivedBound ? 'cursor-not-allowed opacity-50' : ''}`}
          >
            <span className={`block h-3 w-3 rounded-full bg-white transition ${task.enabled ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
          </button>
        </Tip>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{task.name}</span>
        {task.sessionId && !scoped && (
          <Tip content={t('cronBoundToChat')}>
            <button
              onClick={onNavigate}
              className="flex max-w-48 shrink-0 items-center gap-1 truncate rounded-md bg-bg-active px-1.5 py-0.5 text-[11px] text-ink-soft hover:text-accent"
            >
              <MessageSquare size={11} className="shrink-0 self-center" />
              <span className="truncate">{boundSession?.title ?? task.sessionId}</span>
            </button>
          </Tip>
        )}
        <Tip content={isOnce ? `${new Date(task.onceAt!).toLocaleString()} · ${t('cronKindOnce')}` : `${effectiveCrons.join(' | ')} · ${t('cronFieldSchedule')}`}>
          <span className="shrink-0 max-w-72 truncate rounded-md bg-bg-active px-1.5 py-0.5 text-[11px] text-ink-soft">
            {isOnce ? describeOnce(task.onceAt!, lang) : describeCrons(effectiveCrons, lang)}
          </span>
        </Tip>
        <Tip content={archivedBound ? t('cronArchivedPaused') : t('mcCronRunNow')}>
          <button
            disabled={running || archivedBound}
            onClick={() => {
              setRunning(true);
              void onRun().finally(() => setTimeout(() => setRunning(false), 1500));
            }}
            className="rounded-md p-1 text-ink-faint hover:bg-bg-hover hover:text-accent disabled:opacity-50"
          >
            {running ? <BrandSpinner size={13} /> : <Play size={13} />}
          </button>
        </Tip>
        <Tip content={t('cronEdit')}>
          <button onClick={onEdit} className="rounded-md p-1 text-ink-faint hover:bg-bg-hover hover:text-ink">
            <Pencil size={13} />
          </button>
        </Tip>
        <Tip content={t('cronDelete')}>
          <button onClick={onDelete} className="rounded-md p-1 text-ink-faint hover:bg-bg-hover hover:text-err">
            <Trash2 size={13} />
          </button>
        </Tip>
      </div>

      {hasMeta && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-9 text-[10.5px]">
          <span className="flex items-center gap-1 text-ink-soft">
            <EngineIcon engine={task.engine} size={11} />
            {ENGINE_LABELS[task.engine]}
          </span>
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

      {task.lastRunAt && (
        <div className="mt-1 pl-9 text-[10.5px] text-ink-faint">
          {t('cronLastRun', { time: new Date(task.lastRunAt).toLocaleString() })} ·{' '}
          <span className={task.lastResult === 'ok' ? 'text-ok' : 'text-err'}>{task.lastResult === 'ok' ? t('cronOk') : t('cronFail')}</span>
        </div>
      )}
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
  const engines = useEngineOrder();
  // 赛马配置同款目录数据源：引擎→模型→思考档位（懒加载 opencode/omp 目录）。
  const role = useRoleCatalogs(true);
  // 会话内定时任务：引擎/模型/思考/目录继承自绑定对话，表单只配计划本身。
  const bound = !!task.sessionId;
  const boundMeta = useChatStore((s) => (task.sessionId ? s.sessions.find((m) => m.id === task.sessionId) : undefined));

  // 任务类型：重复（cron 计划）/ 一次性（到点跑一回）。编辑态按 onceAt 初判；
  // 切换时另一套配置保留在本对象里，提交时才按 kind 剥离（来回切不丢配置）。
  const [kind, setKind] = useState<'repeat' | 'once'>(() => (task.onceAt != null ? 'once' : 'repeat'));
  const switchKind = (k: 'repeat' | 'once'): void => {
    setKind(k);
    if (k === 'once' && task.onceAt == null) onChange({ ...task, onceAt: defaultOnceAt(), onceAfter: task.onceAfter ?? 'disable' });
  };
  /** 提交载荷：按 kind 剥离另一套字段（一次性无 crons；重复无 onceAt/onceAfter）。 */
  const submitPayload = (): CronTask =>
    kind === 'once'
      ? { ...task, crons: [], cron: '', onceAfter: task.onceAfter ?? 'disable' }
      : { ...task, onceAt: undefined, onceAfter: undefined };
  // 启用态一次性任务时间已过期 → 表单侧禁止保存（防误配；主进程不拒过期时间，
  // 「启用 + 已到期 = 立即补触发」是列表重新启用的合法语义）。
  const onceInvalid = kind === 'once' && task.enabled !== false && (task.onceAt == null || task.onceAt < Date.now() - 60_000);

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

  // 模型选项（含持久化但已从目录消失的 modelId — 保持回显不至于误导「引擎默认」）。
  const modelOptions = useMemo(() => {
    const opts = role.modelOptions(task.engine);
    if (task.modelId && !opts.some((o) => o.value === task.modelId)) {
      return [{ value: task.modelId, label: task.modelId }, ...opts];
    }
    return opts;
  }, [role, task.engine, task.modelId]);

  // 当前生效模型（未显选 = 该引擎默认模型），据此解析思考档。
  const activeModel = task.modelId || role.defaultModel(task.engine);
  const effortOptions = useMemo(
    () => role.effortOptions(task.engine, activeModel),
    // role 的闭包在 snap/目录变化后引用会更新 — 以其数据源为依赖。
    [role.snap, role.ocCatalog, role.ompCatalog, task.engine, activeModel],
  );

  const switchEngine = (engine: EngineId): void => {
    if (engine === task.engine) return;
    onChange({ ...task, engine, modelId: '', effort: undefined });
  };
  const pickModel = (id: string): void => {
    // 换模型后若已选的思考档不在新模型支持列表，重置为跟随默认。
    const opts = role.effortOptions(task.engine, id || role.defaultModel(task.engine));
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

      {/* 会话内定时任务：只配计划本身；引擎/模型/思考/目录继承自绑定对话 */}
      {bound && (
        <Field label={t('cronBoundToChat')}>
          <div className="flex items-center gap-2 rounded-lg border border-line bg-bg-panel px-3 py-2">
            <MessageSquare size={12} className="shrink-0 self-center text-ink-faint" />
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
              {boundMeta?.title ?? task.sessionId}
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-ink-soft">
              <EngineIcon engine={(boundMeta?.engine ?? task.engine) as EngineId} size={12} className="self-center" />
              {ENGINE_LABELS[(boundMeta?.engine ?? task.engine) as EngineId]}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-ink-faint">{t('cronInheritHint')}</div>
          {boundMeta?.archived && (
            <div className="mt-1 text-[11px] text-warn">{t('cronArchivedPaused')}</div>
          )}
        </Field>
      )}

      {!bound && (
        <>
      {/* 引擎（全宽） */}
      <Field label={t('engine')}>
        <div className="flex flex-wrap gap-1">
          {engines.map((engine) => {
            const unavailable = availability ? !availability[engine] : false;
            return (
              <Tip key={engine} content={`${ENGINE_LABELS[engine]}${unavailable ? ` · ${t('engineNotInstalled')}` : ''}`}>
                <button
                  disabled={unavailable}
                  onClick={() => switchEngine(engine)}
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] transition ${
                    task.engine === engine
                      ? 'border-accent bg-accent-soft font-medium text-accent'
                      : 'border-line bg-bg-hover text-ink-soft hover:text-ink'
                  } ${unavailable ? 'cursor-not-allowed opacity-40' : ''}`}
                >
                  <EngineIcon engine={engine} size={13} />
                  {ENGINE_LABELS[engine]}
                </button>
              </Tip>
            );
          })}
        </div>
      </Field>

      {/* 模型 → 思考深度（一行排开：滑块与模型选择器纵向居中） */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <label className="flex min-w-64 flex-1 items-center gap-2 text-[12px] text-ink-faint">
          <span className="shrink-0">{t('cronFieldModel')}</span>
          <select
            value={task.modelId ?? ''}
            onChange={(e) => pickModel(e.target.value)}
            className="w-full min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none focus:border-accent"
          >
            <option value="">{t('cronModelDefault')}</option>
            {modelOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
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

      {/* 触发计划：重复（可视化 cron，可配多个时间点）/ 一次性（到点跑一回）；
          绑定对话的任务同样要配置触发计划 → 提到 !bound 之外 */}
      <Field label={t('cronFieldSchedule')}>
        <div className="mb-1.5 flex gap-1">
          {(['repeat', 'once'] as const).map((k) => (
            <button
              key={k}
              onClick={() => switchKind(k)}
              className={`rounded-lg px-2.5 py-1 text-[12px] transition ${
                kind === k ? 'bg-accent-soft font-medium text-accent' : 'bg-bg-hover text-ink-soft hover:text-ink'
              }`}
            >
              {k === 'repeat' ? t('cronKindRepeat') : t('cronKindOnce')}
            </button>
          ))}
        </div>
        {kind === 'repeat' ? (
          <CronBuilder
            crons={task.crons?.length ? task.crons : [task.cron]}
            onChange={(crons) => onChange({ ...task, crons, cron: crons[0] ?? '' })}
            lang={lang}
          />
        ) : (
          <OncePicker
            value={task.onceAt}
            after={task.onceAfter ?? 'disable'}
            onChange={(ts) => onChange({ ...task, onceAt: ts })}
            onAfterChange={(a) => onChange({ ...task, onceAfter: a })}
            lang={lang}
            warnPast={task.enabled !== false}
          />
        )}
      </Field>

      {!bound && (
        <>
      {/* 运行位置（工作区 / 目录） */}
      <Field label={t('cronRunTarget')}>
        <div className="space-y-1.5">
          <select
            value={targetMode === 'workspace' ? task.workspaceId : targetMode === 'custom' ? '__custom__' : ''}
            onChange={(e) => selectTarget(e.target.value)}
            className="w-full max-w-80 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none focus:border-accent"
          >
            <option value="">{t('cronWsNone')}</option>
            {workspaces.map((w: WorkspaceInfo) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
            <option value="__custom__">{t('cronWsCustom')}</option>
          </select>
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
            className="w-full resize-y bg-transparent px-3.5 pt-2.5 text-ui outline-none placeholder:text-ink-soft"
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
        </span>
        <div className="flex items-center gap-2">
          <button onClick={onCancel} className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <Tip content={onceInvalid ? t('cronOncePast') : undefined}>
            <button
              onClick={() => onSubmit(submitPayload())}
              disabled={saving || onceInvalid}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white hover:opacity-90 disabled:opacity-60"
            >
              {saving && <BrandSpinner size={12} />}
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
function EffortSlider({ index, count, onSelect }: { index: number; count: number; onSelect: (i: number) => void }): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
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
