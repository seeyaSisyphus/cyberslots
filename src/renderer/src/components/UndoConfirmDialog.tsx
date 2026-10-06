/**
 * UndoConfirmDialog — 「回退到某个提问」的确认弹窗（Claude Code 的
 * Confirm Undo 同款）：列出将被一并撤销的本会话文件变更（+N -M / A·M·D /
 * 多会话共编警示）；空集但有未归属变更时给出数量提示；无快照时给出降级
 * 说明。
 *
 * 确认前是模态弹窗；确认后立即切换为非阻塞进度角标 —— 主进程继续执行
 * 回退事务，但用户可以切换其他对话。目标会话由 chatStore.undoing 锁住。
 */

import { useRef, useState } from 'react';
import { X } from 'lucide-react';

import type { SessionChangeEntry, UndoPreview } from '@shared/ipc';
import { useEscClose } from '../hooks/useEscClose';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import ColumnOverlay from './ColumnOverlay';
import { useTopOverlaySlot } from '../store/topOverlayStore';
import { IconButton } from './IconButton';

const STATUS_BADGE: Record<SessionChangeEntry['status'], { label: string; cls: string }> = {
  modified: { label: 'M', cls: 'text-warn' },
  added: { label: 'A', cls: 'text-ok' },
  deleted: { label: 'D', cls: 'text-err' },
  accepted: { label: '✓', cls: 'text-ok' },
};

export default function UndoConfirmDialog({
  preview,
  onConfirm,
  onClose,
}: {
  /** undefined = 加载中；null = 该提问无快照；{files: []} = 无本会话文件变更。 */
  preview: UndoPreview | null | undefined;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 防重复确认；确认后关闭进度卡/成功回调都只 onClose 一次。
  const busyRef = useRef(false);
  const closedRef = useRef(false);

  const close = (): void => {
    if (closedRef.current) return;
    closedRef.current = true;
    onClose();
  };
  useEscClose(true, close);
  // 顶部通知位单槽仲裁（替代旧 airspace 右移避让）。进度卡支用；确认对话框支
  // 走 ColumnOverlay 全屏遮罩，不占顶部槽位。
  // 失败态（error）**不参与仲裁**：错误展示是持久面，不能被「Toast 正占槽」压住
  // （否则同一失败会先 toast、3s 后再补一张卡，重复且抖动）。故只在 busy（纯进行中）
  // 时请求槽位。
  const granted = useTopOverlaySlot('undo', busy && !error);

  const confirm = (): void => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    void onConfirm()
      .then(() => close())
      .catch((err) => {
        // 若用户已切走，store 内也会以系统消息显性化错误；这里覆盖仍停留在
        // 本会话时进度卡上的错误展示。
        busyRef.current = false;
        setBusy(false);
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  // 执行中：顶部居中一条（未拿到槽位则等，避免与更高优先级通知重叠）。
  // 失败：**无条件展示**（错误面不被仲裁门控，见上）。
  if ((busy || error) && (granted || error)) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed inset-x-0 top-12 z-[70] flex justify-center px-4 select-none pop-in"
      >
        <div className="pointer-events-auto w-full max-w-[560px] rounded-2xl border border-line bg-bg-panel shadow-2xl">
          <div className="flex items-center gap-1.5 border-b border-line/50 px-3 py-2">
            <BrandSpinner size={14} className="shrink-0 self-center text-accent" />
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold leading-[22px] text-ink">
              {error ? t('undoFailed') : t('undoRunning')}
            </span>
            <IconButton
              onClick={close}
              bare
              label={t('close')}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <X size={14} />
            </IconButton>
          </div>
          <p className="line-clamp-2 px-4 py-3 text-[12.5px] leading-[18px] text-ink-soft">
            {error ?? t('undoRunningHint')}
          </p>
        </div>
      </div>
    );
  }
  // 进度态但未拿到槽位：先不渲染（等更高优先级通知退场后自然补位）。
  if (busy || error) return null;

  return (
    <ColumnOverlay z="z-40" className="flex items-center justify-center bg-transparent" onClick={close}>
      <div onClick={(e) => e.stopPropagation()} className="flex max-h-[70vh] w-[440px] max-w-full flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl modal-scale-in">
        <div className="mb-3 flex items-center justify-between">
          <span className="text-sm font-semibold">{t('undoConfirmTitle')}</span>
          <button
            onClick={close}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={16} />
          </button>
        </div>

        {preview === undefined ? (
          <div className="flex items-center gap-2 py-4 text-ui text-ink-soft">
            <BrandSpinner size={14} color="var(--accent)" />
          </div>
        ) : preview === null ? (
          <div className="text-ui leading-6 text-ink-soft">{t('undoConfirmNoSnapshot')}</div>
        ) : preview.files.length === 0 ? (
          <div className="text-ui leading-6 text-ink-soft">
            {t('undoConfirmNoFiles')}
            {/* 空集兜底：快照后有变更但不归属于本对话（用户手改/他会话/构建副作用），
                不会被回退 —— 数量显式透出，避免文件残留却无任何信号。 */}
            {preview.unattributed > 0 && <div className="mt-1 text-ink-faint">{t('undoConfirmUnattributed', { n: preview.unattributed })}</div>}
          </div>
        ) : (
          <>
            <div className="text-ui leading-6 text-ink-soft">{t('undoConfirmFiles')}</div>
            <div className="mt-2 min-h-0 overflow-y-auto rounded-xl border border-line bg-bg-input py-1">
              {preview.files.map((c) => (
                <div key={c.path} title={c.path} className="flex items-center gap-2 px-3 py-1.5 text-[12.5px]">
                  <span className={`w-3 shrink-0 text-center font-mono text-[10px] ${STATUS_BADGE[c.status].cls}`}>{STATUS_BADGE[c.status].label}</span>
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  {c.sessions > 1 && (
                    <span
                      title={t('wsMultiSessionTitle', { n: c.sessions })}
                      className="shrink-0 rounded bg-warn/15 px-1 text-[10px] text-warn"
                    >
                      {t('wsSessionsBadge', { n: c.sessions })}
                    </span>
                  )}
                  <span className="font-mono text-[11px] text-ok">+{c.adds}</span>
                  <span className="font-mono text-[11px] text-err">−{c.dels}</span>
                </div>
              ))}
            </div>
            {/* 跨会话共编警示：共享 cwd 下磁盘物理共享，回退会一并还原并影响其他会话。 */}
            {preview.files.some((c) => c.sessions > 1) && (
              <div className="mt-2 text-[12px] leading-5 text-warn">{t('undoConfirmShared')}</div>
            )}
          </>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={close}
            className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
          >
            {t('cancel')}
          </button>
          <button
            onClick={confirm}
            disabled={preview === undefined}
            className="flex items-center gap-1.5 rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {t('undoConfirmBtn')}
          </button>
        </div>
      </div>
    </ColumnOverlay>
  );
}
