/**
 * WorktreeMigrateDialog — 中途迁移（WT-43）确认框：普通 work 会话 → 隔离会话。
 * ChatView 头部 ⋯ 菜单「迁移到隔离 worktree…」打开；说明隔离语义 +
 * [x] 携带源目录未提交改动（默认勾）→ worktreeMigrate。
 * 成功后 meta 经 session.meta 事件自更新（worktree 字段出现 → chip/侧栏图标
 * 自然出现），无需手动刷新；失败文案框内透出（WORKTREE_MIGRATE_FAILED 等
 * 前缀原样保留）。有勾选输入 —— 禁止 click-outside 关闭（Esc/取消按钮）。
 */

import { useEffect, useState } from 'react';
import { Check, GitBranch } from 'lucide-react';

import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { rlog } from '../log/logger';
import { BrandSpinner } from './brand';
import DialogFrame from './DialogFrame';

export default function WorktreeMigrateDialog({
  sessionId,
  open,
  onClose,
}: {
  sessionId: string;
  open: boolean;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const [carry, setCarry] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 每次打开重置：默认携带未提交改动，清掉上次的错误。
  useEffect(() => {
    if (!open) return;
    setCarry(true);
    setBusy(false);
    setError(null);
  }, [open]);

  const close = (): void => {
    if (busy) return;
    onClose();
  };

  const run = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await window.cyberslots.worktreeMigrate({ sessionId, carryChanges: carry });
      onClose();
    } catch (err) {
      rlog.error('chat', 'worktreeMigrate ipc failed', { sessionId }, err);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogFrame
      open={open}
      onClose={close}
      z="z-50"
      ariaLabel={t('worktreeMigrateTitle')}
      onEnter={() => void run()}
      className="w-[420px] rounded-[24px] border border-line bg-bg p-5 shadow-2xl"
    >
      <div className="mb-3 flex items-center gap-2">
        <GitBranch size={16} className="shrink-0 text-accent" />
        <span className="text-sm font-semibold">{t('worktreeMigrateTitle')}</span>
      </div>
      <p className="text-ui leading-relaxed text-ink-soft">{t('worktreeMigrateHint')}</p>
      <button
        role="checkbox"
        aria-checked={carry}
        disabled={busy}
        onClick={() => setCarry(!carry)}
        className="mt-3 flex items-center gap-2 text-ui text-ink-soft"
      >
        <span
          className={`flex h-3.5 w-3.5 shrink-0 self-center items-center justify-center rounded border transition ${
            carry ? 'border-accent bg-accent text-white' : 'border-line bg-bg-input'
          }`}
        >
          {carry && <Check size={11} />}
        </span>
        <span className="self-center">{t('worktreeMigrateCarry')}</span>
      </button>
      {error && (
        <div className="mt-3 break-all rounded-lg bg-err/10 px-3 py-2 text-ui text-err">
          {t('worktreeMigrateFailed', { msg: error })}
        </div>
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
          onClick={() => void run()}
          disabled={busy}
          className="flex items-center gap-1.5 rounded-full bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-70"
        >
          {busy && <BrandSpinner size={13} color="#fff" />}
          {busy ? t('worktreeMigrateBusy') : t('worktreeMigrateRun')}
        </button>
      </div>
    </DialogFrame>
  );
}
