/**
 * RaceDistillReceiptView — 跨端通道 A 需求提炼回执与触发条共享视图（R7-P 纯净，零 store / useT）。
 *
 * 视觉纪律：D1/D2 无套娃实线框（柔和底衬）、全部操作按钮为同级兄弟（零嵌套）、A7 窄宽弹性退避。
 */

import React, { useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { RaceDistillStatus } from '@shared/raceDistill';
import { engineLabel, type EngineId } from '@shared/types';

export interface RaceDistillInheritedImagesConfig {
  readonly count: number;
  readonly limit: number;
  readonly remaining: number;
  readonly mode: 'all' | 'latest' | 'none';
  readonly onChangeMode: (mode: 'all' | 'latest' | 'none') => void;
}

export interface RaceDistillReceiptLabels {
  readonly trigger: string;
  readonly running: string;
  readonly cancel: string;
  readonly done: string;
  readonly redistill: string;
  readonly undo: string;
  readonly retry: string;
  readonly contaminated: string;
  readonly errorPrefix: string;
  readonly errorText?: (code: string) => string;
  readonly offerHint: string;
  readonly apply: string;
  readonly dismiss: string;
  readonly pendingConfirm: (count: number) => string;
  readonly confirmOverwriteHint: string;
  readonly confirmOverwriteAction: string;
  readonly inheritedImages?: (count: number) => string;
  readonly inheritedImagesLatest?: (count: number) => string;
  readonly inheritedImagesNone?: string;
  readonly inheritedImagesRestore?: string;
  readonly inheritedImagesOverflow?: (count: number, limit: number) => string;
  readonly inheritedImagesOverflowRemaining?: (count: number, remaining: number, limit: number) => string;
  readonly inheritedImagesFull?: (count: number, limit: number) => string;
  readonly inheritedImagesKeepLatest?: (n: number) => string;
  readonly inheritedImagesDrop?: string;
}

/** 提炼器目标身份锚点（引擎图标 / 目录短模型名 / 降档后思考档），在 idle / running / done 三态复用。 */
export interface RaceDistillRunningMeta {
  readonly engine: EngineId;
  readonly modelLabel?: string;
  readonly effortLabel?: string;
}

/** 左缘渐隐遮罩：仅在预览文本真实溢出时启用（左缘 20px 透明过渡），短句不擦半截。 */
const PREVIEW_LEFT_FADE_MASK = 'linear-gradient(to right, transparent 0px, #000 20px)';

export interface RaceDistillReceiptViewProps {
  readonly status: 'idle' | RaceDistillStatus;
  readonly showTrigger: boolean;
  readonly hasPendingOffer: boolean;
  readonly canUndo: boolean;
  readonly confirmRedistillPending?: boolean;
  readonly pendingConfirmCount: number;
  readonly inheritedImages?: RaceDistillInheritedImagesConfig;
  readonly error?: string | null;
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly labels: RaceDistillReceiptLabels;
  readonly onStart: () => void;
  readonly onConfirmRedistill?: () => void;
  readonly onDismissConfirmRedistill?: () => void;
  readonly onCancel: () => void;
  readonly onUndo: () => void;
  readonly onApplyOffer: () => void;
  readonly onDismissOffer: () => void;
  readonly onJumpPendingConfirm?: () => void;
  /** 提炼器身份锚点（引擎图标 / 目录短模型名 / 实际思考档；idle / running / done 三态共享）。 */
  readonly runningMeta?: RaceDistillRunningMeta;
  /** running 态实时滚尾预览（缺省 / 空串 = 等待首字阶段）。 */
  readonly streamPreview?: string;
  /** 引擎图标插槽（共享视图零 store / 零 useT，图标由宿主注入）。 */
  readonly renderEngineIcon?: (engine: EngineId) => React.ReactNode;
}

export function RaceDistillReceiptView({
  status,
  showTrigger,
  hasPendingOffer,
  canUndo,
  confirmRedistillPending = false,
  pendingConfirmCount,
  inheritedImages,
  error,
  compact = false,
  disabled = false,
  labels,
  onStart,
  onConfirmRedistill,
  onDismissConfirmRedistill,
  onCancel,
  onUndo,
  onApplyOffer,
  onDismissOffer,
  onJumpPendingConfirm,
  runningMeta,
  streamPreview,
  renderEngineIcon,
}: RaceDistillReceiptViewProps): React.ReactElement | null {
  const btnCls = `inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full px-2.5 text-[11px] font-medium transition-colors hover:bg-bg-hover hover:text-ink disabled:opacity-50 ${compact ? 'h-7' : 'h-6'}`;
  // 头部单行操作钮：整数行盒（桌面 h-5 / 移动 h-6），右端 shrink-0 锁死不抖
  const headerActionCls = `inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full px-2.5 text-[11px] font-medium transition-colors disabled:opacity-50 ${compact ? 'h-6' : 'h-5'}`;
  const headerGhostCls = `${headerActionCls} text-ink-faint hover:bg-bg-hover hover:text-ink`;
  const headerPrimaryCls = `${headerActionCls} bg-bg-hover/85 text-ink hover:bg-bg-hover active:scale-[0.98]`;
  const headerRowCls = `flex w-full min-w-0 flex-nowrap items-center gap-2 px-2.5 ${compact ? 'h-8' : 'h-7'}`;
  const chipCls = 'inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-full text-[10.5px]';

  // 共享身份锚点：引擎图标 + 目录短模型名（弹性截断不换行）+ 思考深度胶囊（无有效档位自动省略）
  const icon = runningMeta && renderEngineIcon ? renderEngineIcon(runningMeta.engine) : null;
  const modelLabel = runningMeta?.modelLabel?.trim() ? runningMeta.modelLabel : undefined;
  const effortText = runningMeta?.effortLabel?.trim() ? runningMeta.effortLabel : undefined;
  const renderIdentity = (fallbackText?: string): React.ReactNode => {
    const hasMeta = Boolean(icon || modelLabel || effortText);
    if (!hasMeta) {
      return fallbackText ? (
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-ink-soft">{fallbackText}</span>
      ) : (
        <span className="min-w-0 flex-1" />
      );
    }
    return (
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        {icon ? <span className="flex shrink-0 items-center">{icon}</span> : null}
        {modelLabel ? (
          <span
            className="min-w-0 truncate text-[11.5px] font-medium text-ink-soft"
            data-testid={status === 'running' ? 'race-distill-running-model' : 'race-distill-model'}
          >
            {modelLabel}
          </span>
        ) : null}
        {effortText ? (
          <span
            className={`${chipCls} bg-bg-hover/65 px-1.5 font-medium tabular-nums text-ink-faint`}
            data-testid={status === 'running' ? 'race-distill-running-effort' : 'race-distill-effort'}
          >
            {effortText}
          </span>
        ) : null}
      </div>
    );
  };

  // 预览是否真实溢出（只在溢出时开左缘渐隐遮罩并靠右贴尾，短句靠左紧跟 ✦ 且不被擦掉半截）。
  // Hook 必须顶层无条件调用（hooks-guard）：所有 early return 之前声明。
  // 判定比较**内层文本盒 vs 容器盒**实测宽度：justify-end 下 Chromium `scrollWidth` 不统计 inline-start 溢出。
  const previewRef = useRef<HTMLDivElement | null>(null);
  const previewTextRef = useRef<HTMLSpanElement | null>(null);
  const [previewOverflowing, setPreviewOverflowing] = useState(false);
  useLayoutEffect(() => {
    const box = previewRef.current;
    const text = previewTextRef.current;
    if (!box || !text) {
      setPreviewOverflowing(false);
      return;
    }
    const measure = (): void => {
      const boxWidth = box.getBoundingClientRect().width;
      const textWidth = text.getBoundingClientRect().width;
      setPreviewOverflowing(textWidth > boxWidth + 1);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    // 容器/文本宽度随窗口与内容变化：ResizeObserver 补测，避免只在重渲染时量一次
    const observer = new ResizeObserver(() => measure());
    observer.observe(box);
    observer.observe(text);
    return () => observer.disconnect();
  });

  if (hasPendingOffer) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex flex-wrap items-center gap-1.5 rounded-lg bg-bg-panel/70 px-2.5 py-1.5 text-[11.5px] text-ink-soft"
        data-testid="race-distill-offer"
      >
        <span className="min-w-0 flex-1 truncate">{labels.offerHint}</span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button type="button" disabled={disabled} onClick={onApplyOffer} className={`${btnCls} text-ink`}>
            {labels.apply}
          </button>
          <button type="button" onClick={onDismissOffer} className={`${btnCls} text-ink-faint`}>
            {labels.dismiss}
          </button>
        </div>
      </div>
    );
  }

  if (status === 'running') {
    const preview = streamPreview?.trim() ? streamPreview : '';
    // 静态 aria-label：状态 + 引擎 + 模型 + 档位（高频预览节点 aria-hidden，防读屏刷屏）
    const engineText = runningMeta ? engineLabel(runningMeta.engine, { short: true }) : '';
    const ariaLabel = [labels.running, engineText, modelLabel, effortText].filter(Boolean).join(' · ');
    return (
      <div
        role="status"
        aria-label={ariaLabel}
        className="w-full min-w-0 basis-full overflow-hidden rounded-lg bg-bg-panel/65"
        data-testid="race-distill-running"
      >
        {/* 第一行：引擎图标 + 目录短模型名 + 思考深度，右端取消 */}
        <div className={headerRowCls} data-testid="race-distill-running-header">
          {renderIdentity()}
          <button type="button" onClick={onCancel} className={headerGhostCls}>
            {labels.cancel}
          </button>
        </div>
        {/* 第二行：对齐 subagent 卡第二行样式（无 border-t，靠柔和底衬分层）展示最新输出 */}
        <div
          className={`flex h-7 w-full min-w-0 items-center gap-1.5 bg-bg-canvas/45 px-2.5 font-mono ${
            compact ? 'text-[11px]' : 'text-[11.5px]'
          }`}
        >
          <span aria-hidden="true" className="shrink-0 text-[10px] leading-none text-accent">✦</span>
          {/* 外层承担 min-w-0 flex-1 + overflow-hidden + 条件左缘渐隐；内层只做 nowrap（防 ui-guard U6） */}
          <div
            ref={previewRef}
            className={`flex min-w-0 flex-1 overflow-hidden ${previewOverflowing ? 'justify-end' : 'justify-start'}`}
            style={
              previewOverflowing
                ? { maskImage: PREVIEW_LEFT_FADE_MASK, WebkitMaskImage: PREVIEW_LEFT_FADE_MASK }
                : undefined
            }
            data-testid="race-distill-running-preview"
          >
            {preview ? (
              <span
                ref={previewTextRef}
                aria-hidden="true"
                className="shrink-0 whitespace-nowrap text-ink-faint"
              >
                {preview}
              </span>
            ) : (
              <span
                ref={previewTextRef}
                className="activity-text shrink-0 whitespace-nowrap"
                data-text={labels.running}
              >
                {labels.running}
              </span>
            )}
          </div>
          {preview ? (
            <span
              aria-hidden="true"
              className="h-[11px] w-[1.5px] shrink-0 animate-pulse bg-accent/65 motion-reduce:animate-none"
              data-testid="race-distill-running-cursor"
            />
          ) : null}
        </div>
      </div>
    );
  }

  if (status === 'done') {
    const hasPendingConfirmChip = Boolean(pendingConfirmCount > 0 && onJumpPendingConfirm);
    const hasInherited = Boolean(inheritedImages && inheritedImages.count > 0 && labels.inheritedImagesDrop);
    const inheritedOverflow = Boolean(
      hasInherited &&
        inheritedImages &&
        inheritedImages.mode === 'all' &&
        inheritedImages.count > inheritedImages.remaining,
    );
    const showConfirmOverwrite = Boolean(confirmRedistillPending && onConfirmRedistill);
    const showMetaRow = !showConfirmOverwrite && (hasPendingConfirmChip || (hasInherited && !inheritedOverflow));
    const xBtnSize = compact ? 'h-4 w-4' : 'h-3.5 w-3.5';
    const overflowText =
      inheritedOverflow && inheritedImages
        ? inheritedImages.remaining <= 0
          ? labels.inheritedImagesFull?.(inheritedImages.count, inheritedImages.limit)
          : inheritedImages.remaining < inheritedImages.limit
            ? labels.inheritedImagesOverflowRemaining?.(
                inheritedImages.count,
                inheritedImages.remaining,
                inheritedImages.limit,
              )
            : labels.inheritedImagesOverflow?.(inheritedImages.count, inheritedImages.limit)
        : undefined;

    return (
      <div className="flex w-full min-w-0 flex-col gap-1.5">
        <div
          role="status"
          aria-live="polite"
          className="w-full min-w-0 overflow-hidden rounded-lg bg-bg-panel/65"
          data-testid="race-distill-done"
        >
          {/* 第一行：始终保持引擎图标 + 模型 + 思考深度，右边仅「撤销」（可选）与「提炼需求」四字 */}
          <div className={headerRowCls}>
            {renderIdentity(labels.done)}
            <div className="flex shrink-0 items-center gap-1">
              {canUndo && (
                <button type="button" onClick={onUndo} className={headerGhostCls}>
                  {labels.undo}
                </button>
              )}
              <button
                type="button"
                disabled={disabled}
                onClick={onStart}
                data-testid="race-distill-trigger"
                className={headerPrimaryCls}
              >
                {labels.trigger}
              </button>
            </div>
          </div>
          {showConfirmOverwrite && onConfirmRedistill && (
            <div
              className="flex flex-wrap items-center gap-1.5 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn"
              data-testid="race-distill-confirm-overwrite"
            >
              <span className="min-w-0 flex-1 break-words">{labels.confirmOverwriteHint}</span>
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <button type="button" disabled={disabled} onClick={onConfirmRedistill} className={`${headerActionCls} text-warn hover:bg-warn/15`}>
                  {labels.confirmOverwriteAction}
                </button>
                {onDismissConfirmRedistill && (
                  <button type="button" onClick={onDismissConfirmRedistill} className={headerGhostCls}>
                    {labels.cancel}
                  </button>
                )}
              </div>
            </div>
          )}
          {/* 第二行：单行横向微标条（待确认项 / 历史参考图），不折行 */}
          {showMetaRow && (
            <div
              className="no-scrollbar flex h-7 flex-nowrap items-center gap-1.5 overflow-x-auto bg-bg-canvas/45 px-2.5"
              data-testid="race-distill-done-meta"
            >
              {hasPendingConfirmChip && (
                <button
                  type="button"
                  onClick={onJumpPendingConfirm}
                  className={`${chipCls} bg-warn/10 px-2 font-medium text-warn transition-colors hover:bg-warn/15`}
                >
                  {labels.pendingConfirm(pendingConfirmCount)}
                </button>
              )}
              {hasInherited && inheritedImages && !inheritedOverflow && (
                inheritedImages.mode === 'none' || (inheritedImages.mode === 'latest' && inheritedImages.remaining <= 0) ? (
                  <span
                    className={`${chipCls} gap-1 bg-bg-hover/55 px-2 text-ink-faint`}
                    data-testid="race-distill-inherited-images-none"
                  >
                    <span className="whitespace-nowrap">{labels.inheritedImagesNone}</span>
                    {inheritedImages.mode === 'none' && labels.inheritedImagesRestore && (
                      <button
                        type="button"
                        onClick={() => inheritedImages.onChangeMode('all')}
                        className="shrink-0 whitespace-nowrap font-medium text-ink-soft transition-colors hover:text-ink"
                      >
                        {labels.inheritedImagesRestore}
                      </button>
                    )}
                  </span>
                ) : (
                  <span
                    className={`${chipCls} gap-0.5 bg-bg-hover/70 pl-2 pr-1 text-ink-soft`}
                    data-testid={
                      inheritedImages.mode === 'latest' && inheritedImages.count > inheritedImages.remaining
                        ? 'race-distill-inherited-images-latest'
                        : 'race-distill-inherited-images-chip'
                    }
                  >
                    <span className="whitespace-nowrap">
                      {inheritedImages.mode === 'latest' && inheritedImages.count > inheritedImages.remaining
                        ? labels.inheritedImagesLatest?.(inheritedImages.remaining)
                        : labels.inheritedImages?.(inheritedImages.count)}
                    </span>
                    <button
                      type="button"
                      onClick={() => inheritedImages.onChangeMode('none')}
                      aria-label={labels.inheritedImagesDrop}
                      className={`flex ${xBtnSize} shrink-0 items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink`}
                    >
                      <X size={10} />
                    </button>
                  </span>
                )
              )}
            </div>
          )}
        </div>
        {inheritedOverflow && inheritedImages && overflowText && (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-center gap-1.5 rounded-lg bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn"
            data-testid="race-distill-inherited-images-warning"
          >
            <span className="min-w-0 flex-1 break-words">{overflowText}</span>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {inheritedImages.remaining > 0 && labels.inheritedImagesKeepLatest && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => inheritedImages.onChangeMode('latest')}
                  data-testid="race-distill-inherited-keep-latest"
                  className={`${btnCls} bg-bg/65 text-warn`}
                >
                  {labels.inheritedImagesKeepLatest(inheritedImages.remaining)}
                </button>
              )}
              <button
                type="button"
                disabled={disabled}
                onClick={() => inheritedImages.onChangeMode('none')}
                data-testid="race-distill-inherited-drop"
                className={`${btnCls} text-ink-soft`}
              >
                {labels.inheritedImagesDrop}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  if (status === 'contaminated') {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-1.5 rounded-lg bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn"
        data-testid="race-distill-contaminated"
      >
        <span className="min-w-0 flex-1 break-words">{labels.contaminated}</span>
        <button type="button" disabled={disabled} onClick={onStart} className={`${btnCls} text-warn`}>
          {labels.retry}
        </button>
      </div>
    );
  }

  if (status === 'error') {
    const detail = error && labels.errorText ? labels.errorText(error) : error;
    const fullError = detail ? `${labels.errorPrefix}${detail}` : labels.errorPrefix;
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-1.5 rounded-lg bg-err/10 px-2.5 py-1.5 text-[11.5px] text-err"
        data-testid="race-distill-error"
      >
        <span className="min-w-0 flex-1 break-words">{fullError}</span>
        <button type="button" disabled={disabled} onClick={onStart} className={`${btnCls} text-err`}>
          {labels.retry}
        </button>
      </div>
    );
  }

  if (!showTrigger) return null;

  return (
    <div
      className={`${headerRowCls} overflow-hidden rounded-lg bg-bg-panel/65`}
      data-testid="race-distill-idle"
    >
      {renderIdentity()}
      <button
        type="button"
        disabled={disabled}
        onClick={onStart}
        data-testid="race-distill-trigger"
        className={headerPrimaryCls}
      >
        {labels.trigger}
      </button>
    </div>
  );
}

export default RaceDistillReceiptView;
