/**
 * WorkspaceDialog — 新建命名工作区 / 重命名已有工作区。
 * 工作区目录集合在创建后不可再编辑：目录增删一律通过会话 Header 的
 * workspace slots 完成（会话级语义，不广播到其他会话）。
 */

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Folder, FolderPlus, X } from 'lucide-react';
import { Tip } from './Tip';
import { FolderBrowserModal } from './FolderBrowserModal';

import type { WorkspaceInfo } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { BrandSpinner } from './brand';
import { useT } from '../i18n';
import { pathBaseName } from '../workspaceContext';
import { useOverlayTransition, MODAL_DURATION } from '../hooks/useOverlayTransition';
import { useEscClose } from '../hooks/useEscClose';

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [browserModalOpen, setBrowserModalOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const settings = useChatStore((s) => s.settings);
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);
  useEscClose(open, onClose);

  useEffect(() => {
    if (open) {
      setName(editing?.name ?? '');
      setFolders(editing?.folders ?? []);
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
    if (!name.trim() && newDirs[0]) {
      setName(pathBaseName(newDirs[0]));
    }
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

  const submit = async (): Promise<void> => {
    if (busy) return;
    if (!editing && folders.length < 2) {
      setError(t('workspaceNeedTwoFolders'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (editing) {
        await updateWorkspace(editing.id, name);
      } else {
        const ws = await addWorkspace(name.trim() || pathBaseName(folders[0]!) || 'workspace', folders);
        onCreated?.(ws);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Portal 到 body — 侧栏外层带 transform（折叠动画），会把 fixed 定位困在侧栏内
  // 编辑类弹窗：点击空白处不关闭（防误触丢失填了一半的名称/文件夹）
  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';

  const dialogPortal = createPortal(
    <div className={`fixed inset-0 z-40 flex items-center justify-center bg-black/30 ${backdropCls}`}>
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex w-[520px] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl ${modalCls}`}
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
          {/* 名称：codex 风格 — 文件夹图标 + 扁平输入条 */}
          <div className="flex items-center gap-2.5 rounded-xl border border-line bg-bg-input px-3.5 py-2.5 transition focus-within:border-accent">
            <Folder size={16} className="shrink-0 text-ink-soft" />
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('workspaceName')}
              className="min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-ink-faint"
            />
          </div>

          {!editing && (
            <div>
              <div className="mb-1.5 flex items-baseline justify-between text-[12px] text-ink-soft">
                <span>{t('sourceFolders')}</span>
                <span className="text-[10.5px] text-ink-faint">{t('workspaceFolderHint')}</span>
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
                    {t('noFoldersYet')} · 支持拖入文件夹
                  </div>
                )}
                {folders.map((f, i) => (
                  <div key={f} className="group flex items-center gap-2.5 border-b border-line bg-bg-input px-3.5 py-2.5">
                    <Folder size={14} className="shrink-0 text-ink-soft" />
                    <div className="min-w-0 flex-1">
                      <Tip content={f}>
                        <span className="block truncate text-ui">
                          {pathBaseName(f)}
                        </span>
                      </Tip>
                    </div>
                    {i === 0 && (
                      <span className="shrink-0 rounded-md border border-line bg-bg-panel px-2 py-0.5 text-[10.5px] font-medium text-ink-soft">
                        {t('defaultFolder')}
                      </span>
                    )}
                    <Tip content={t('remove')}>
                      <button
                        onClick={() => setFolders((prev) => prev.filter((x) => x !== f))}
                        className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                      >
                        <X size={13} />
                      </button>
                    </Tip>
                  </div>
                ))}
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
    </div>,
    document.body,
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
