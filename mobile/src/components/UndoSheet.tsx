import { useMemo, useState } from 'react';
import { AlertTriangle, RotateCcw, X } from 'lucide-react';

import { baseName } from '@shared/format';
import type { RemoteSessionChangeEntry, RemoteUndoPreview, RemoteUndoSkipReason } from '../rpc/protocol';
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { BrandSpinner } from './BrandSpinner';
import { changeStatCh, DiffStat } from './changeStats';
import { haptics } from '../services/haptics';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { Sheet } from './Sheet';
const STATUS_BADGE: Record<RemoteSessionChangeEntry['status'], { label: string; color: string; bg: string }> = {
  modified: { label: 'M', color: 'var(--warn)', bg: 'color-mix(in srgb, var(--warn) 15%, transparent)' },
  added: { label: 'A', color: 'var(--ok)', bg: 'color-mix(in srgb, var(--ok) 15%, transparent)' },
  deleted: { label: 'D', color: 'var(--err)', bg: 'color-mix(in srgb, var(--err) 15%, transparent)' },
  accepted: { label: '✓', color: 'var(--ok)', bg: 'color-mix(in srgb, var(--ok) 15%, transparent)' },
};

/** 跳过原因 → 文案键（仅提示，不阻断确认）。 */
/** skipped 行的目录尾段（`parent/`，正反斜杠通吃）：同名基名文件可区分。 */
function dirTail(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/` : '';
}

const SKIP_REASON_KEY: Record<RemoteUndoSkipReason, MobileMsgKey> = {
  'shared-no-attribution': 'undoSkipSharedNoAttribution',
  'external-after-claim': 'undoSkipExternalAfterClaim',
  'git-invisible': 'undoSkipGitInvisible',
  'suspect-only': 'undoSkipSuspectOnly',
  'merge-conflict': 'undoSkipMergeConflict',
};
const SKIP_REASONS = new Set<string>(Object.keys(SKIP_REASON_KEY));

interface Props {
  open: boolean;
  promptText?: string;
  preview: RemoteUndoPreview | null | undefined;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

export function UndoSheet({ open, promptText, preview, onConfirm, onClose }: Props): JSX.Element | null {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 畸形 preview 防御：旧版桌面会把 null 结果改写成 {} 下发（remoteService result ?? {}），
  // preview 为真值但 files 缺失时按「无快照」分支渲染，绝不能让整页崩到错误边界。
  const files = preview != null && Array.isArray(preview.files) ? preview.files : undefined;
  const unattributed = preview != null && typeof preview.unattributed === 'number' ? preview.unattributed : 0;
  const statCh = useMemo(() => changeStatCh(files ?? []), [files]);
  // 信任信息全防御：旧版桌面可能不下发、null→{} 残骸、或 Windows 反斜杠键。
  const stale = preview != null && Array.isArray(preview.stale)
    ? preview.stale.filter((x): x is string => typeof x === 'string')
    : [];
  const unknown = preview != null && Array.isArray(preview.unknown)
    ? preview.unknown.filter((x): x is string => typeof x === 'string')
    : [];
  const skippedEntries = useMemo((): Array<[string, RemoteUndoSkipReason]> => {
    const raw = preview != null ? (preview as { skipped?: unknown }).skipped : undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const out: Array<[string, RemoteUndoSkipReason]> = [];
    for (const [path, reason] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof reason !== 'string' || !SKIP_REASONS.has(reason)) continue;
      out.push([path, reason as RemoteUndoSkipReason]);
    }
    return out.sort((a, b) => a[0].localeCompare(b[0]));
  }, [preview]);
  const sharedTurn = preview != null && preview.sharedTurn === true;

  useBackIntercept(open, () => {
    if (!busy) onClose();
  }, { modal: 'undo-sheet' });
  const handleConfirm = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      haptics.impact('heavy');
      await onConfirm();
      haptics.notification('success');
      onClose();
    } catch (err) {
      haptics.notification('error');
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Sheet open={open} onClose={onClose} dock dismissable={!busy}>
      <div className="flex flex-col overflow-hidden text-[13.5px]">
        {/* 顶部标题（无生硬底线） */}
        <div className="flex items-center justify-between px-4 pb-1 pt-3">
          <div className="flex items-center gap-2 font-semibold text-[var(--ink)]">
            <div className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--accent)]/15 text-[var(--accent)]">
              <RotateCcw size={15} />
            </div>
            <span>{t('undoConfirmTitle')}</span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--ink-faint)] transition active:scale-90 active:bg-[var(--bg-hover)] disabled:opacity-30"
          >
            <X size={16} />
          </button>
        </div>

        {/* 滚动内容区（纯净排版，无生硬嵌套框） */}
        <div className="max-h-[65vh] space-y-3 overflow-y-auto px-4 py-2.5 text-[var(--ink-soft)]">
          {/* 原提问回顾（轻柔底衬） */}
          {promptText && (
            <div className="rounded-2xl bg-[var(--bg-panel)] p-3.5">
              <div className="mb-1 text-[11px] font-medium text-[var(--ink-faint)]">{t('undoPromptLabel')}</div>
              <div className="line-clamp-3 text-[13px] leading-relaxed text-[var(--ink)]">
                {promptText}
              </div>
            </div>
          )}

          {/* 状态分支 */}
          {preview === undefined ? (
            <div className="flex items-center justify-center gap-2.5 py-6 text-[13px] text-[var(--ink-faint)]">
              <BrandSpinner size={16} color="var(--accent)" />
              <span>{t('undoPreviewLoading')}</span>
            </div>
          ) : preview === null || files === undefined ? (
            <p className="px-1 py-1 text-[13px] leading-relaxed text-[var(--ink-soft)]">
              {t('undoConfirmNoSnapshot')}
            </p>
          ) : (
            <>
              {files.length === 0 ? (
                <div className="space-y-1.5 px-1 py-1 text-[13px] leading-relaxed text-[var(--ink-soft)]">
                  {/* 全部变更被跳过时不得再说「没有代码变更」（下方有跳过清单）。 */}
                  <p>{skippedEntries.length > 0 ? t('undoConfirmNoFilesSkipped') : t('undoConfirmNoFiles')}</p>
                  {unattributed > 0 && (
                    <p className="text-[11.5px] text-[var(--ink-faint)]">
                      {t('undoConfirmUnattributed', { n: unattributed })}
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="px-1 text-[12.5px] font-medium text-[var(--ink)]">{t('undoConfirmFiles')}</div>
                  {/* 文件清单（无硬线圆角列表） */}
                  <div className="max-h-48 space-y-0.5 overflow-y-auto rounded-2xl bg-[var(--bg-panel)] p-2">
                    {files.map((f) => {
                      const badge = STATUS_BADGE[f.status] ?? STATUS_BADGE.modified;
                      const isStale = stale.includes(f.path);
                      const isUnknown = unknown.includes(f.path);
                      return (
                        <div key={f.path} className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-[12px]">
                          <span
                            className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-bold"
                            style={{ color: badge.color, backgroundColor: badge.bg }}
                          >
                            {badge.label}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-[var(--ink)]" title={f.path}>
                            {f.name}
                          </span>
                          {/* 中性 chip：只提示；说明由下方唯一的内联段落承担
                              （chip 内不再叠 sr-only，避免同一句逐行复读）。 */}
                          {isStale && (
                            <span className="shrink-0 rounded bg-[var(--bg-input)] px-1 py-0.5 text-[10px] font-medium text-[var(--ink-soft)]">
                              {t('undoStaleChip')}
                            </span>
                          )}
                          {isUnknown && (
                            <span className="shrink-0 rounded px-1 py-0.5 text-[10px] text-[var(--ink-faint)]">
                              {t('undoUnknownChip')}
                            </span>
                          )}
                          {f.sessions > 1 && (
                            <span className="shrink-0 rounded bg-[var(--warn)]/15 px-1 py-0.5 text-[10px] font-medium text-[var(--warn)]">
                              {t('undoSessionsCount', { n: f.sessions })}
                            </span>
                          )}
                          <DiffStat adds={f.adds} dels={f.dels} ch={statCh} />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 外部改写 / 无法校验说明（仅对应集合非空时，不依赖 files 数量）。 */}
              {stale.length > 0 && (
                <p className="px-1 text-[11.5px] leading-relaxed text-[var(--ink-soft)]">{t('undoStaleHint')}</p>
              )}
              {unknown.length > 0 && (
                <p className="px-1 text-[11.5px] leading-relaxed text-[var(--ink-faint)]">{t('undoUnknownHint')}</p>
              )}

              {/* 不会回退的文件及原因（空文件清单时同样渲染）。 */}
              {skippedEntries.length > 0 && (
                <div className="space-y-1.5">
                  <div className="px-1 text-[12.5px] font-medium text-[var(--ink)]">
                    {t('undoSkippedTitle', { n: skippedEntries.length })}
                  </div>
                  <div className="space-y-0.5 rounded-2xl bg-[var(--bg-panel)] p-2">
                    {skippedEntries.map(([path, reason]) => (
                      <div key={path} className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 rounded-xl px-2.5 py-1.5 text-[12px]">
                        {/* 目录尾段弱化前置：同名基名文件可区分（触屏无 hover 兜底）；超长时整行折行并截断基名，防越界压住原因文案。 */}
                        <span className="flex min-w-0 max-w-full items-baseline overflow-hidden font-mono">
                          {dirTail(path) !== '' && <span className="min-w-0 truncate text-[var(--ink-faint)]">{dirTail(path)}</span>}
                          <span className="max-w-full shrink-0 truncate text-[var(--ink-soft)]">{baseName(path)}</span>
                        </span>
                        <span className="max-w-full break-words text-[11px] text-[var(--ink-faint)]">{t(SKIP_REASON_KEY[reason])}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* steer：提问与进行中的回合共享 turnSeq，回退会连带更早编辑。 */}
              {sharedTurn && (
                <div className="flex items-start gap-2 rounded-xl bg-[var(--warn)]/10 p-3 text-[12px] leading-5 text-[var(--warn)]">
                  <AlertTriangle size={15} className="mt-0.5 shrink-0" />
                  <span>{t('undoSharedTurnHint')}</span>
                </div>
              )}

              {/* 多会话共编警示 */}
              {files.some((f) => f.sessions > 1) && (
                <div className="flex items-start gap-2 rounded-xl bg-[var(--warn)]/10 p-3 text-[12px] leading-5 text-[var(--warn)]">
                  <AlertTriangle size={15} className="mt-0.5 shrink-0" />
                  <span>{t('undoConfirmShared')}</span>
                </div>
              )}
            </>
          )}

          {/* 错误提示 */}
          {error && (
            <div className="rounded-xl bg-[var(--err)]/10 p-3 text-[12px] text-[var(--err)]">
              {t('undoFailed')}: {error}
            </div>
          )}
        </div>

        {/* 底部行动栏（无生硬顶线，纯净按钮组） */}
        <div className="flex items-center gap-3 px-4 pb-4 pt-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="flex-1 rounded-xl bg-[var(--bg-panel)] py-2.5 text-center text-[13.5px] font-medium text-[var(--ink)] transition active:scale-[0.98] active:bg-[var(--bg-hover)] disabled:opacity-40"
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            disabled={busy || preview === undefined}
            onClick={handleConfirm}
            className="flex flex-[1.4] items-center justify-center gap-1.5 rounded-xl bg-[var(--accent)] py-2.5 text-center text-[13.5px] font-medium text-white shadow-sm transition active:scale-[0.98] active:opacity-90 disabled:opacity-40"
          >
            {busy ? (
              <>
                <BrandSpinner size={14} color="#fff" />
                <span>{t('undoingBtn')}</span>
              </>
            ) : (
              // 无文件会被回退时（空清单 / 全部跳过 / 无快照）不得承诺「撤销变更」，
              // 与桌面端中性「确认回退」同口径。
              <span>{files && files.length > 0 ? t('undoConfirmBtn') : t('undoConfirmTitle')}</span>
            )}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
