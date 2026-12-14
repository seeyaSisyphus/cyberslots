/**
 * UnsavedTabsDialog — 关闭单个或多个含未保存草稿的文件标签时的确认弹窗。
 * 复用统一模态契约 DialogFrame（role="dialog"、aria-modal、自动聚焦与焦点圈定、
 * 全局 Esc 栈、OverlaySurface airspace 避让与离场动画）。
 */

import { useEffect, useRef } from 'react';
import { pathBaseName } from '@shared/remote';
import { useT } from '../../i18n';
import { LayerScopeProvider } from '../../layers/LayerScope';
import DialogFrame from '../DialogFrame';
import { BrandSpinner } from '../brand';
import { computeDisambiguatedDirs } from './workspaceTabs';

const noop = (): void => {};

interface Props {
  open: boolean;
  dirtyPaths: readonly string[];
  saving: boolean;
  onCancel: () => void;
  onDiscard: () => void;
  onSaveAndClose: () => void;
}

export default function UnsavedTabsDialog({
  open,
  dirtyPaths,
  saving,
  onCancel,
  onDiscard,
  onSaveAndClose,
}: Props): JSX.Element | null {
  const t = useT();
  // 弹窗打开期间在捕获阶段吞掉 Ctrl/Cmd+S，防止穿透到 ChatView 冒泡监听误建 Sidechat 卸载确认弹窗。
  useEffect(() => {
    if (!open) return;
    const onCaptureSave = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onCaptureSave, { capture: true });
    return () => window.removeEventListener('keydown', onCaptureSave, { capture: true });
  }, [open]);
  // 离场动画期间保留最后一次非空列表，防止弹窗缩小时文案瞬间跳变为空单文件形态。
  const lastDirtyPathsRef = useRef<readonly string[]>(dirtyPaths);
  if (dirtyPaths.length > 0) lastDirtyPathsRef.current = dirtyPaths;
  const displayPaths = dirtyPaths.length > 0 ? dirtyPaths : lastDirtyPathsRef.current;

  const isSingle = displayPaths.length <= 1;
  const disambig = isSingle ? {} : computeDisambiguatedDirs(displayPaths);
  const singleName = pathBaseName(displayPaths[0] ?? '') || (displayPaths[0] ?? '');
  const title = isSingle ? t('fpUnsavedTitle') : t('fpUnsavedBatchTitle', { n: displayPaths.length });

  return (
    <LayerScopeProvider scope="window">
      <DialogFrame
        open={open}
        onClose={saving ? noop : onCancel}
        z="z-50"
        closeOnBackdrop={!saving}
        source="fp-unsaved-batch"
        ariaLabel={title}
        className="w-[360px] max-w-[calc(100vw-32px)] rounded-modal border border-line bg-bg px-5 pb-4 pt-4 shadow-2xl"
      >
        <div data-unsaved-tabs-dialog="">
          <div className="text-sm font-semibold text-ink">{title}</div>
          {isSingle ? (
            <div className="mt-2 break-words text-[12px] leading-5 text-ink-soft">
              {t('fpUnsavedHint', { name: singleName })}
            </div>
          ) : (
            <div className="mt-2">
              <div className="text-[12px] leading-5 text-ink-soft">{t('fpUnsavedBatchListHint')}</div>
              <ul className="scroll-quiet mt-2 max-h-40 space-y-1 overflow-y-auto rounded-lg border border-line/70 bg-bg-panel/60 px-2.5 py-2 text-[12px]">
                {displayPaths.map((p) => {
                  const name = pathBaseName(p) || p;
                  const hint = disambig[p];
                  return (
                    <li key={p} title={p} className="flex min-w-0 items-center gap-1.5 text-ink">
                      <span className="min-w-0 truncate font-medium">{name}</span>
                      {hint && <span className="shrink-0 text-[10.5px] text-ink-faint">{hint}</span>}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              type="button"
              data-action="unsaved-cancel"
              onClick={onCancel}
              disabled={saving}
              className="rounded-full px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              data-action="unsaved-discard"
              onClick={onDiscard}
              disabled={saving}
              className="rounded-full px-3.5 py-1.5 text-ui text-err transition hover:bg-err/10 disabled:opacity-40"
            >
              {isSingle ? t('fpDiscardClose') : t('fpDiscardAllClose')}
            </button>
            <button
              type="button"
              data-action="unsaved-save"
              onClick={onSaveAndClose}
              disabled={saving}
              className="flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
            >
              {saving && <BrandSpinner size={12} color="#fff" />}
              {saving ? t('fpSaving') : isSingle ? t('fpSaveClose') : t('fpSaveAllClose')}
            </button>
          </div>
        </div>
      </DialogFrame>
    </LayerScopeProvider>
  );
}
