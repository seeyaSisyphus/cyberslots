/**
 * WorktreeDeleteDialog — worktree 会话删除确认框（挂 App 根部）。
 * 数据源 chatStore.worktreeDeleteConfirm（requestDeleteSession 预检命中 /
 * deleteSession 的 WORKTREE_CONFIRM_REQUIRED 兜底设入）：
 *   - 脏工作区：按检出条目分组列出脏文件，确认后带 worktreeForce 重试；
 *   - 分支有新增提交：提示分支保留在源仓库，确认后普通删除。
 * 纯确认框（无输入），允许 click-outside / Esc 关闭；删除在途（busy）禁关。
 */

import { useState } from 'react';
import { GitBranch } from 'lucide-react';

import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import DialogFrame from './DialogFrame';
import { summarizeDesktopSessionDeleteWarning } from './hostRaceDeleteWarn';

export default function WorktreeDeleteDialog(): JSX.Element | null {
  const t = useT();
  const data = useChatStore((s) => s.worktreeDeleteConfirm);
  const races = useRaceStore((s) => s.races);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const [busy, setBusy] = useState(false);
  const raceWarn = data ? summarizeDesktopSessionDeleteWarning(races, data.sessionId, t) : null;

  const close = (): void => {
    if (busy) return;
    useChatStore.getState().closeWorktreeDeleteConfirm();
  };
  const confirm = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await useChatStore.getState().confirmWorktreeDelete();
    } catch {
      // deleteSession 内已落 rlog；框已关，会话仍在列表里可重试。
    } finally {
      setBusy(false);
    }
  };

  const dirtyEntries = data?.precheck.entries.filter((e) => e.dirtyFiles.length > 0) ?? [];
  const keptBranches = [...new Set(data?.precheck.entries.filter((e) => e.commitsAhead > 0).map((e) => e.branch) ?? [])];

  return (
    <DialogFrame
      open={!!data}
      onClose={close}
      z="z-50"
      closeOnBackdrop
      ariaLabel={t('worktreeDeleteTitle')}
      onEnter={() => void confirm()}
      className="w-[440px] rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
      {data && (
        <>
          <div className="mb-3 flex items-center gap-2">
            <GitBranch size={16} className="shrink-0 text-warn" />
            <span className="text-sm font-semibold">{t('worktreeDeleteTitle')}</span>
          </div>
          {dirtyEntries.length > 0 && (
            <>
              <p className="text-ui text-ink-soft">{t('worktreeDeleteDirtyHint')}</p>
              <div className="scroll-quiet mt-2 max-h-44 space-y-2 overflow-y-auto overscroll-contain">
                {dirtyEntries.map((e) => (
                  <div key={e.path} className="rounded-lg bg-bg-panel px-3 py-2">
                    <div className="break-all font-mono text-[10.5px] leading-4 text-ink-faint">
                      {e.sourceRepo} · {e.branch}
                    </div>
                    {e.dirtyFiles.map((f) => (
                      <div key={f} className="break-all font-mono text-[11.5px] leading-5 text-ink-soft">
                        {f}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </>
          )}
          {keptBranches.length > 0 && (
            <p className="mt-2 text-[11.5px] leading-4 text-ink-faint">
              {t('worktreeDeleteKeepBranch', { branch: keptBranches.join(lang === 'zh' ? '、' : ', ') })}
            </p>
          )}
          {/* 分支有新增提交时给出合流出口：关删除框、开合流面板。 */}
          {data.precheck.hasCommits && (
            <button
              onClick={() => {
                if (busy) return;
                const sid = data.sessionId;
                useChatStore.getState().closeWorktreeDeleteConfirm();
                useChatStore.getState().openWorktreeMerge(sid);
              }}
              disabled={busy}
              className="mt-2 text-[11.5px] leading-4 text-accent transition hover:underline disabled:opacity-50"
            >
              {t('worktreeDeleteMergeFirst')}
            </button>
          )}
          {raceWarn?.warningText && (
            <p className="mt-2 text-[11.5px] leading-4 text-warn">{raceWarn.warningText}</p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <button
              onClick={close}
              disabled={busy}
              className="rounded-full border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
            >
              {t('cancel')}
            </button>
            <button
              data-autofocus
              onClick={() => void confirm()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-full bg-err px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-70"
            >
              {busy && <BrandSpinner size={13} color="#fff" />}
              {busy ? t('deleting') : (raceWarn?.confirmLabel ?? t('archivedCleanupConfirmRun'))}
            </button>
          </div>
        </>
      )}
    </DialogFrame>
  );
}
