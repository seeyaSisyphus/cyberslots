import { useEffect, useRef, useState, type CSSProperties } from 'react';

import { effortLabel } from '@shared/format';
import type { EngineId as SharedEngineId } from '@shared/types';
import { useEffortSliderController } from '@shared-ui/hooks/useEffortSliderController';

import { useBackIntercept } from '../hooks/useBackIntercept';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { MOBILE_Z, MOBILE_Z_CLASS } from '../layers/zIndex';
import { useT } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { changeMobileEffort, type MobileToastFn } from '../services/sessionSettingController';

const SHOW_ALL_MOBILE_EFFORT_LABELS: Partial<Record<SharedEngineId, boolean>> = {
  kimi: true,
  omp: true,
  claude: true,
};

export const showsAllEffortLabels = (engine?: string): boolean =>
  Boolean(engine && Object.hasOwn(SHOW_ALL_MOBILE_EFFORT_LABELS, engine));

/**
 * 统一解析移动端思考深度展示值与滑轨下标（保留 followDefault 写回语义）：
 * - 已显选 / 引擎回报有效 current 时原样展示；
 * - 未显选或未回报有效 current（`''`）时如实显示 `—`，绝不拿预览档位冒充实际运行档位。
 */
export function resolveMobileEffortDisplay(
  thinking: { current: string; available: string[] } | undefined,
): { followDefault: boolean; index: number; value: string; label: string } {
  const available = thinking?.available.filter(Boolean) ?? [];
  const current = thinking?.current ?? '';
  const followDefault = !current || !available.includes(current);
  if (!available.length) {
    return { followDefault: true, index: 0, value: '', label: '' };
  }
  if (!followDefault) {
    const index = available.indexOf(current);
    return { followDefault: false, index, value: current, label: effortLabel(current) };
  }
  return {
    followDefault: true,
    index: 0,
    value: '',
    label: '—',
  };
}

/** 星尘能量舱滑轨 — 拖拽局部预览、pointerup 单次提交（@shared-ui 状态机）。 */
export function EffortSlider({
  index,
  count,
  followDefault = false,
  disabled = false,
  ariaLabel,
  valueText,
  onSelect,
  onPreviewChange,
}: {
  index: number;
  count: number;
  followDefault?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  valueText?: string;
  onSelect: (i: number) => void;
  onPreviewChange?: (previewIdx: number | null) => void;
}): JSX.Element {
  const t = useT();
  const trackRef = useRef<HTMLDivElement>(null);
  const {
    isDragging,
    steps,
    displayIndex,
    ratio,
    isMaxed,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleKeyDown,
  } = useEffortSliderController({
    index,
    count,
    followDefault,
    disabled,
    onCommit: onSelect,
    onStepChange: (step) => {
      if (step === count - 1 || step === 0) {
        haptics.impact('heavy');
      } else {
        haptics.selection();
      }
    },
    onPreviewChange,
  });

  useEffect(() => {
    if (!isDragging) return;
    const onBlur = (): void => handlePointerCancel();
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [isDragging, handlePointerCancel]);

  // 单档位：不渲染滑轨，显示灰色提示文字
  if (count <= 1) {
    return (
      <p className="py-1 text-[11px] text-ink-faint">
        {t('singleEffortLevel')}
      </p>
    );
  }

  const animCls = isDragging ? '!transition-none' : 'transition-all duration-200 ease-out';

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel ?? t('thinking')}
      aria-valuemin={0}
      aria-valuemax={steps}
      aria-valuenow={valueText === '—' || (!valueText && followDefault) ? undefined : displayIndex}
      aria-valuetext={valueText}
      aria-disabled={disabled || undefined}
      onKeyDown={(e) => {
        if (handleKeyDown(e.key)) e.preventDefault();
      }}
      onPointerDown={(e) => {
        if (disabled || (typeof e.button === 'number' && e.button !== 0)) return;
        if (typeof e.pointerId === 'number') {
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            /* jsdom synthetic MouseEvent 忽略捕获异常 */
          }
        }
        handlePointerDown(e.clientX, trackRef.current?.getBoundingClientRect(), {
          pointerId: e.pointerId,
          button: e.button,
        });
      }}
      onPointerMove={(e) => handlePointerMove(e.clientX, trackRef.current?.getBoundingClientRect(), e.pointerId)}
      onPointerUp={(e) => {
        if (typeof e.pointerId === 'number') {
          try {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          } catch {
            /* ignore */
          }
        }
        handlePointerUp(e.pointerId);
      }}
      onPointerCancel={(e) => {
        if (typeof e.pointerId === 'number') {
          try {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          } catch {
            /* ignore */
          }
        }
        handlePointerCancel(e.pointerId);
      }}
      onLostPointerCapture={(e) => handlePointerCancel(e.pointerId)}
      className={`relative h-8 touch-none select-none ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
    >
      <div className="effort-track-base absolute left-0 right-0 top-1/2 h-6 -translate-y-1/2 rounded-full" />
      <div
        className={`absolute left-0 top-1/2 h-6 -translate-y-1/2 overflow-hidden rounded-full ${animCls} ${
          isMaxed ? 'effort-max-fill' : 'effort-energy-fill'
        }`}
        style={{
          width: `calc(${ratio} * (100% - 24px) + 24px)`,
          minWidth: 24,
        }}
      >
        <div className="effort-stardust-particles absolute inset-0 opacity-40" />
      </div>
      {Array.from({ length: count }).map((_, i) => (
        <span
          key={`${count}-${i}`}
          className={`absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
            i <= displayIndex ? (isMaxed ? 'effort-node-maxed' : 'effort-node-active') : 'effort-node-inactive'
          }`}
          style={{ left: `calc(${(i / steps)} * (100% - 24px) + 12px)` }}
        />
      ))}
      <span
        className={`effort-thumb absolute top-1/2 h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full ${animCls} ${
          isMaxed ? 'effort-max-thumb' : ''
        }`}
        style={{ left: `calc(${ratio} * (100% - 24px) + 12px)` }}
      />
    </div>
  );
}

/**
 * EffortPicker — 手机端思考深度独立选择器（兼容保留导出；生产工具栏与侧聊已收口至 `ModelEffortPicker`）。
 * 全部写入仍走单出口 `sessionSettingController`。
 * @deprecated Compatibility export retained for legacy tests; production mounts `ModelEffortPicker`.
 */
export function EffortPicker({
  sessionId,
  runtime,
  engine,
  busy,
  onToast,
  compact = false,
}: {
  sessionId: string;
  runtime: SessionRuntimeView | undefined;
  engine?: string;
  busy?: boolean;
  onToast: MobileToastFn;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  useEffect(() => {
    if (!open) setPreviewIdx(null);
  }, [open]);
  const popup = useEnterLeave(open, 160);
  useBackIntercept(open, () => setOpen(false), { modal: 'effort-picker' });
  if (!runtime?.thinking) return null;
  const available = runtime.thinking.available.filter(Boolean);
  const current = runtime.thinking.current;
  const effortDisplay = resolveMobileEffortDisplay(runtime.thinking);
  const { followDefault, index, label } = effortDisplay;
  const previewLabel =
    previewIdx !== null && available[previewIdx] ? effortLabel(available[previewIdx]!) : label;
  const buttonClass = compact
    ? 'h-full shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5'
    : 'shrink-0 whitespace-nowrap rounded-md px-1.5 py-1';

  const popupStyle = (): CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const width = Math.min(256, window.innerWidth - 16);
    const right = Math.max(8, window.innerWidth - r.right);
    const left = window.innerWidth - right - width;
    return {
      position: 'fixed',
      bottom: window.innerHeight - r.top + 4,
      width,
      left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
      zIndex: MOBILE_Z.sheet,
    };
  };

  const select = (i: number): void => {
    const value = available[Math.max(0, Math.min(available.length - 1, i))]!;
    void changeMobileEffort({
      sessionId,
      engine,
      effort: value,
      currentEffective: current,
      followDefault,
      busy,
      onToast,
    });
  };

  // omp：全名展示（不自截断 provider 前缀）。
  const allLabels = showsAllEffortLabels(engine);

  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen(!open)}
        aria-label={`${t('thinking')}: ${label}`}
        className={`flex items-center gap-1 self-center transition active:scale-95 active:bg-bg-hover text-[10.5px] font-medium text-ink-soft hover:text-ink ${buttonClass}`}
      >
        <span className="min-w-0 truncate">{label}</span>
        {!compact && (
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-ink-faint">
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
      </button>
      {popup.mounted && (
        <>
          <div
            className={`fixed inset-0 ${MOBILE_Z_CLASS.inlineBackdrop} ${popup.leaving ? 'overlay-out' : 'overlay-in'}`}
            style={popup.leaving ? { pointerEvents: 'none' } : undefined}
            onClick={() => setOpen(false)}
          />
          <div
            style={{ ...popupStyle(), pointerEvents: popup.leaving ? 'none' : undefined }}
            className={`${MOBILE_Z_CLASS.sheet} rounded-sheet border border-line/60 bg-bg p-4 shadow-2xl ${popup.leaving ? 'pop-out' : 'pop-in'}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center">
              <span className="text-[12px] font-medium text-ink">{previewLabel}</span>
            </div>
            <EffortSlider
              index={index}
              count={available.length}
              followDefault={followDefault}
              valueText={previewLabel}
              onSelect={select}
              onPreviewChange={setPreviewIdx}
            />
            {available.length > 1 && (
              <div className="mt-2 flex justify-between text-[10px] text-ink-faint">
                {allLabels ? (
                  available.map((e, i) => (
                    <span key={`${e}-${i}`}>{effortLabel(e)}</span>
                  ))
                ) : (
                  <>
                    <span>{effortLabel(available[0]!)}</span>
                    <span>{effortLabel(available[available.length - 1]!)}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
