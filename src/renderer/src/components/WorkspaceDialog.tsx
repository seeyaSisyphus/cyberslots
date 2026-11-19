/**
 * WorkspaceDialog — 新建命名工作区 / 重命名已有工作区。
 * 工作区目录集合在创建后不可再编辑：目录增删一律通过会话 Header 的
 * workspace slots 完成（会话级语义，不广播到其他会话）。
 */

import { useEffect, useMemo, useState } from 'react';
import { Folder, FolderPlus, X } from 'lucide-react';
import { Tip } from './Tip';
import { FolderBrowserModal } from './FolderBrowserModal';
import OverlaySurface from './OverlaySurface';
import { COLUMN_DIALOG_WIDTH } from './DialogFrame';

import type { WorkspaceInfo } from '@shared/types';
import { workspaceDisplayName } from '@shared/workspaceName';
import { useChatStore } from '../store/chatStore';
import { BrandSpinner } from './brand';
import { useT } from '../i18n';
import { pathBaseName } from '../workspaceContext';
import { MODAL_DURATION } from '../hooks/useOverlayTransition';
import { useLayerTransition } from '../layers/useLayerTransition';

interface Props {
  open: boolean;
  /** When set, the dialog renames the given workspace (folders are immutable). */
  editing?: WorkspaceInfo | null;
  onClose: () => void;
  /** Fired after a new workspace is created (not on rename). */
  onCreated?: (ws: WorkspaceInfo) => void;
}

export default function WorkspaceDialog({ open, editing, onClose, onCreated }: Props): JSX.Element | null {
  const t = useT();
  const addWorkspace = useChatStore((s) => s.addWorkspace);
  const updateWorkspace = useChatStore((s) => s.updateWorkspace);
  const [name, setName] = useState('');
  const [folders, setFolders] = useState<string[]>([]);
  const [primaryFolder, setPrimaryFolder] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [browserModalOpen, setBrowserModalOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const settings = useChatStore((s) => s.settings);

  // 当前有效主目录：优先取用户指定的 primaryFolder；未指定或被删除时回退首项
  const activePrimary = (primaryFolder && folders.includes(primaryFolder)) ? primaryFolder : (folders[0] ?? '');

  // 提交与命名时的有序目录：主目录保证在 folders[0]，但列表视觉排布保持用户添加顺序不动
  const orderedFolders = useMemo(() => {
    if (!folders.length) return [];
    const prime = (primaryFolder && folders.includes(primaryFolder)) ? primaryFolder : folders[0]!;
    return [prime, ...folders.filter((f) => f !== prime)];
  }, [folders, primaryFolder]);

  // 空名预览（与手机端同口径、同真源）：名称框留空时下方实时显示将落库的自动名。
  const autoName = useMemo(() => (orderedFolders.length ? workspaceDisplayName(orderedFolders) : ''), [orderedFolders]);
  const { mounted, stage } = useLayerTransition(open, MODAL_DURATION);

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? '');
      setFolders(editing?.folders ?? []);
      setPrimaryFolder(editing?.folders?.[0] ?? '');
      setError(null);
    }
  }, [open, editing]);

  if (!mounted) return null;

  const addSelectedFolders = (newDirs: string[]): void => {
    setFolders((prev) => {
      const updated = [...prev];
      for (const d of newDirs) {
        if (!updated.includes(d)) updated.push(d);
      }
      return updated;
    });
    setPrimaryFolder((prev) => {
      if (prev && folders.includes(prev)) return prev;
      return newDirs[0] ?? '';
    });
    // 刻意**不**把首个目录名预填进名称框：名称留空 = 由目录集合自动命名
    // （workspaceDisplayName → `alpha + beta`，与主进程落库、手机端预览同一真源）。
    // 预填会让「留空自动命名」这条路径永远不可达，UI 承诺与落库结果分叉
    // （手机端历史症状：工作区名被钉成第一个目录的项目名）。桌面与手机端同款。
  };

  const pickFolder = async (): Promise<void> => {
    const mode = settings?.folderPickerMode ?? 'builtin';
    if (mode === 'native') {
      const dir = await window.cyberslots.dialogPickFolder();
      if (dir) addSelectedFolders([dir]);
    } else {
      setBrowserModalOpen(true);
    }
  };

  const onDrop = async (e: React.DragEvent): Promise<void> => {
    e.preventDefault();
    setDragOver(false);
    const droppedPaths: string[] = [];
    for (const file of Array.from(e.dataTransfer.files)) {
      const p = window.cyberslots.getPathForFile(file);
      if (p) {
        try {
          const isDir = await window.cyberslots.fsIsDir(p);
          if (isDir) droppedPaths.push(p);
        } catch {
          /* ignore */
        }
      }
    }
    if (droppedPaths.length > 0) {
      addSelectedFolders(droppedPaths);
    }
  };

  const setPrimary = (dir: string): void => {
    if (busy) return;
    setPrimaryFolder(dir);
  };

  const removeFolder = (dir: string): void => {
    if (busy) return;
    setFolders((prev) => {
      const next = prev.filter((x) => x !== dir);
      if (primaryFolder === dir) {
        setPrimaryFolder(next[0] ?? '');
      }
      return next;
    });
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    if (!editing && orderedFolders.length < 2) {
      setError(t('workspaceNeedTwoFolders'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (editing) {
        await updateWorkspace(editing.id, name);
      } else {
        const ws = await addWorkspace(name.trim(), orderedFolders);
        onCreated?.(ws);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // 会话列内浮层（column）：宿主存在时只覆盖会话列、网页保持可见；无宿主
  // （总控台/设置页）时就地渲染 fixed 全屏（无 ChatView 即无 dock，不登记 reason）。
  // 编辑类弹窗：点击空白处不关闭（防误触丢失填了一半的名称/文件夹）
  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';

  const dialogPortal = (
    <OverlaySurface
      mode="column"
      z="z-40"
      active={open}
      mounted={mounted}
      fallbackScope="column"
      source="workspace.dialog"
      onEscape={onClose}
      className={`flex items-center justify-center bg-transparent ${backdropCls}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex ${COLUMN_DIALOG_WIDTH} flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl ${modalCls}`}
      >
        <div className="flex items-center justify-between px-5 pb-1 pt-4">
          <span className="text-base font-semibold">{editing ? t('renameWorkspace') : t('newWorkspace')}</span>
          <Tip content={t('close')}>
            <button onClick={onClose} aria-label={t('close')} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95">
              <X size={16} />
            </button>
          </Tip>
        </div>

        <div className="space-y-4 px-5 py-4">
          {/* 名称：codex 风格 — 文件夹图标 + 扁平输入条（留空即按目录名自动命名，
              预览与手机端同款同真源；placeholder 用真实自动名而非静态文案） */}
          <div>
            <div className="flex items-center gap-2.5 rounded-xl border border-line bg-bg-input px-3.5 py-2.5 transition focus-within:border-accent">
              <Folder size={16} className="shrink-0 text-ink-soft" />
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={(!editing && autoName) || t('workspaceName')}
                className="min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-ink-faint"
              />
            </div>
            {!editing && (
              <div className="mt-1.5 text-[10.5px] text-ink-faint">
                {name.trim()
                  ? t('workspaceNameUse')
                  : autoName
                    ? t('workspaceAutoName', { name: autoName })
                    : t('workspaceNamePlaceholder')}
              </div>
            )}
          </div>

          {!editing && (
            <div>
              <div className="mb-1.5 flex items-baseline justify-between text-[12px] text-ink-soft">
                <span>{t('sourceFolders')}</span>
              </div>
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => void onDrop(e)}
                className={`overflow-hidden rounded-xl border transition ${
                  dragOver ? 'border-accent bg-accent/5' : 'border-line'
                }`}
              >
                {folders.length === 0 && (
                  <div className="px-4 py-6 text-center text-ui text-ink-faint">
                    {t('noFoldersYet')}{t('dropFoldersHint')}
                  </div>
                )}
                {folders.map((f) => {
                  const isPrimary = f === activePrimary;
                  return (
                    <div
                      key={f}
                      onClick={() => {
                        if (!isPrimary) setPrimary(f);
                      }}
                      role={isPrimary ? undefined : 'button'}
                      tabIndex={isPrimary ? undefined : 0}
                      className={`group flex items-center gap-2.5 border-b border-line bg-bg-input px-3.5 py-2.5 transition select-none ${
                        isPrimary ? '' : 'cursor-pointer hover:bg-bg-hover/80'
                      }`}
                    >
                      <Folder size={14} className={`shrink-0 ${isPrimary ? 'text-accent' : 'text-ink-soft'}`} />
                      <div className="min-w-0 flex-1">
                        <Tip content={f}>
                          <span className={`block truncate text-ui ${isPrimary ? 'font-medium text-ink' : ''}`}>
                            {pathBaseName(f)}
                          </span>
                        </Tip>
                      </div>
                      {isPrimary ? (
                        <span className="shrink-0 rounded-md border border-line bg-bg-panel px-2 py-0.5 text-[10.5px] font-medium text-ink-soft">
                          {t('defaultFolder')}
                        </span>
                      ) : (
                        <Tip content={t('setAsDefaultFolder')}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setPrimary(f);
                            }}
                            className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-ink-faint opacity-0 transition group-hover:opacity-100 hover:bg-bg-hover hover:text-accent"
                          >
                            {t('setAsDefault')}
                          </button>
                        </Tip>
                      )}
                      <Tip content={t('remove')}>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeFolder(f);
                          }}
                          className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                        >
                          <X size={13} />
                        </button>
                      </Tip>
                    </div>
                  );
                })}
                <button
                  onClick={() => void pickFolder()}
                  className="flex w-full items-center gap-2.5 bg-bg-panel px-3.5 py-2.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  <FolderPlus size={14} /> {t('addFolder')}
                </button>
              </div>
            </div>
          )}

          {error && <div className="rounded-lg bg-err/10 px-3 py-2 text-[12px] text-err">{error}</div>}
        </div>

        <div className="flex items-center justify-between px-5 pb-4 pt-1">
          <span className="text-[11px] text-ink-faint">
            {editing ? t('workspaceRenameHint') : folders.length < 2 ? t('needFolders') : ''}
          </span>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
              {t('cancel')}
            </button>
            <button
              onClick={() => void submit()}
              disabled={busy || (!editing && folders.length < 2)}
              className="flex items-center gap-1.5 rounded-lg bg-ink px-4 py-1.5 text-ui font-medium text-bg transition hover:opacity-85 disabled:opacity-40"
            >
              {busy && <BrandSpinner size={12} color="var(--bg)" />}
              {editing ? t('save') : t('createProject')}
            </button>
          </div>
        </div>
      </div>
    </OverlaySurface>
  );

  return (
    <>
      {dialogPortal}
      <FolderBrowserModal
        open={browserModalOpen}
        onClose={() => setBrowserModalOpen(false)}
        onPick={addSelectedFolders}
        title={t('addFolder')}
      />
    </>
  );
}
