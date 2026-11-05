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
import { createPortal } from 'react-dom';
import { AlertTriangle, X } from 'lucide-react';

import { baseName } from '@shared/format';
import type { SessionChangeEntry, UndoPreview, UndoSkipReason } from '@shared/ipc';
import { useEscClose } from '../hooks/useEscClose';
import { useT } from '../i18n';
import type { MsgKey } from '../i18n';
import { BrandSpinner } from './brand';
import ColumnOverlay from './ColumnOverlay';
import { COLUMN_DIALOG_WIDTH } from './DialogFrame';
import { useTopOverlaySlot } from '../store/topOverlayStore';
import { IconButton } from './IconButton';
import { Tip } from './Tip';

const STATUS_BADGE: Record<SessionChangeEntry['status'], { label: string; cls: string }> = {
  modified: { label: 'M', cls: 'text-warn' },
  added: { label: 'A', cls: 'text-ok' },
  deleted: { label: 'D', cls: 'text-err' },
  accepted: { label: '✓', cls: 'text-ok' },
};

/** 跳过原因 → 文案键（仅提示，不阻断确认）。 */
/** skipped 行的目录尾段（`parent/`，正反斜杠通吃）：与文件名同排弱化展示，
 *  同名基名文件（index.ts / package.json）可区分。 */
function dirTail(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/` : '';
}

const SKIP_REASON_KEY: Record<UndoSkipReason, MsgKey> = {
  'shared-no-attribution': 'undoSkipSharedNoAttribution',
  'external-after-claim': 'undoSkipExternalAfterClaim',
  'git-invisible': 'undoSkipGitInvisible',
  'suspect-only': 'undoSkipSuspectOnly',
  'merge-conflict': 'undoSkipMergeConflict',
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
  //
  // 必须 portal 到视口层（body），**不能留在消息内容平面里**：本组件由
  // `UserBubble` 就地挂载，祖先 `ChatView` 的 contentRef 带 `isolate`（契约 480），
  // 内容内部任何 z-index 只在该平面内比较 —— `z-[70]` 出不去，卡片会被同列更靠后的
  // 视口控件（QuestionPin 提问胶囊 `z-10`）与右侧面板按 DOM 顺序整块盖住。
  // 顶部通知位（Toast / 通知气泡 / 设置生效）本来就都挂在 App 根，这里补齐同一层。
  if ((busy || error) && (granted || error)) {
    return createPortal(
      <div
        data-airspace-safe="undo-progress-top-center"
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
          {/* line-clamp 自带 overflow: hidden → 安全行高 + 底部缓冲（契约 270，见 ui-guard U4）。 */}
          <p className="line-clamp-2 px-4 py-3 text-[12.5px] leading-normal text-ink-soft">
            {error ?? t('undoRunningHint')}
          </p>
        </div>
      </div>,
      document.body,
    );
  }
  // 进度态但未拿到槽位：先不渲染（等更高优先级通知退场后自然补位）。
  if (busy || error) return null;

  const skippedEntries = preview?.skipped ? Object.entries(preview.skipped) : [];
  return (
    <ColumnOverlay z="z-40" className="flex items-center justify-center bg-transparent" onClick={close}>
      <div onClick={(e) => e.stopPropagation()} className={`flex max-h-[70vh] ${COLUMN_DIALOG_WIDTH} flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl modal-scale-in`}>
        <div className="mb-3 flex shrink-0 items-center justify-between">
          <span className="text-sm font-semibold">{t('undoConfirmTitle')}</span>
          <button
            onClick={close}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={16} />
          </button>
        </div>

        {/* 单一滚动容器：清单再长也不会把底部按钮顶出视口。 */}
        <div data-testid="undo-dialog-scroll" className="min-h-0 flex-1 overflow-y-auto">
          {preview === undefined ? (
            <div className="flex items-center gap-2 py-4 text-ui text-ink-soft">
              <BrandSpinner size={14} color="var(--accent)" />
            </div>
          ) : preview === null ? (
            <div className="text-ui leading-6 text-ink-soft">{t('undoConfirmNoSnapshot')}</div>
          ) : (
            <>
              {preview.files.length === 0 ? (
                <div className="text-ui leading-6 text-ink-soft">
                  {/* 全部变更都被跳过时不能再说「没有代码变更」：下方恰有一份
                      「不会回退的文件」清单与原因，两句必须口径一致。 */}
                  {skippedEntries.length > 0 ? t('undoConfirmNoFilesSkipped') : t('undoConfirmNoFiles')}
                  {/* 空集兜底：快照后有变更但不归属于本对话（用户手改/他会话/构建副作用），
                      不会被回退 —— 数量显式透出，避免文件残留却无任何信号。 */}
                  {preview.unattributed > 0 && <div className="mt-1 text-ink-faint">{t('undoConfirmUnattributed', { n: preview.unattributed })}</div>}
                </div>
              ) : (
                <>
                  <div className="text-ui leading-6 text-ink-soft">{t('undoConfirmFiles')}</div>
                  <div className="mt-2 rounded-xl border border-line bg-bg-input py-1">
                    {preview.files.map((c) => {
                      const stale = preview.stale?.includes(c.path) === true;
                      const unknown = preview.unknown?.includes(c.path) === true;
                      return (
                        <div key={c.path} title={c.path} className="flex items-center gap-2 px-3 py-1.5 text-[12.5px]">
                          <span className={`w-3 shrink-0 text-center font-mono text-[10px] ${STATUS_BADGE[c.status].cls}`}>{STATUS_BADGE[c.status].label}</span>
                          <span className="min-w-0 flex-1 truncate">{c.name}</span>
                          {/* 中性 chip：只提示，不用原生 title。说明由下方唯一的内联
                              段落承担（chip 内不再叠 sr-only，避免同一句逐行复读）。 */}
                          {stale && (
                            <span className="shrink-0 rounded border border-line/60 bg-bg px-1 text-[10px] text-ink-soft">
                              {t('undoStaleChip')}
                            </span>
                          )}
                          {unknown && (
                            <span className="shrink-0 rounded px-1 text-[10px] text-ink-faint">
                              {t('undoUnknownChip')}
                            </span>
                          )}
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
                      );
                    })}
                  </div>
                </>
              )}

              {/* 外部改写 / 无法校验的说明（内联，不依赖 files 数量）。 */}
              {(preview.stale?.length ?? 0) > 0 && (
                <div className="mt-2 text-[12px] leading-5 text-ink-soft">{t('undoStaleHint')}</div>
              )}
              {(preview.unknown?.length ?? 0) > 0 && (
                <div className="mt-1 text-[12px] leading-5 text-ink-faint">{t('undoUnknownHint')}</div>
              )}

              {/* 不会回退的文件及原因（空文件清单时同样渲染）。 */}
              {skippedEntries.length > 0 && (
                <div className="mt-3">
                  <div className="text-[12px] font-medium text-ink">{t('undoSkippedTitle', { n: skippedEntries.length })}</div>
                  <div className="mt-1 rounded-xl border border-line bg-bg-input py-1">
                    {skippedEntries.map(([path, reason]) => (
                      <div key={path} className="flex items-center gap-2 px-3 py-1 text-[12px]">
                        {/* 目录尾段弱化前置（同 FileLabel 规则）：同名基名文件可区分。
                            仅单段父目录在深路径下仍可能撞名，hover 用 <Tip> 补回全路径
                            （项目规范禁止新增原生 title）。 */}
                        <Tip content={path}>
                          <span className="flex min-w-0 flex-1 items-baseline">
                            {dirTail(path) !== '' && <span className="min-w-0 truncate text-ink-faint">{dirTail(path)}</span>}
                            <span className="shrink-0 text-ink-soft">{baseName(path)}</span>
                          </span>
                        </Tip>
                        <span className="shrink-0 text-[11px] text-ink-faint">{t(SKIP_REASON_KEY[reason])}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* steer：提问与进行中的回合共享 turnSeq，回退会连带更早编辑。 */}
              {preview.sharedTurn === true && (
                <div className="mt-2 flex items-start gap-2 rounded-xl bg-warn/10 p-3 text-[12px] leading-5 text-warn">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                  <span>{t('undoSharedTurnHint')}</span>
                </div>
              )}

              {/* 跨会话共编警示：共享 cwd 下磁盘物理共享，回退会一并还原并影响其他会话。 */}
              {preview.files.some((c) => c.sessions > 1) && (
                <div className="mt-2 text-[12px] leading-5 text-warn">{t('undoConfirmShared')}</div>
              )}
            </>
          )}
        </div>

        <div className="mt-4 flex shrink-0 justify-end gap-2">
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
