/**
 * VoiceInputOverlay.tsx — 移动端实时语音输入浮层与动态声浪指示。
 *
 * 点按输入框右侧麦克风开始录音；录音中麦克风变为停止方块，并在输入框上方浮出
 * 纯净毛玻璃卡片展示声浪脉冲与实时转写跳字。再次点按麦克风（或点击浮层/返回键）结束录音。
 */

import { useMemo } from 'react';
import { Monitor } from 'lucide-react';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';

export interface VoiceWaveformProps {
  volume: number; // 0.0 ~ 1.0
  active?: boolean;
  bars?: number;
  maxHeight?: number;
  className?: string;
}

/** 声音触发的动态声浪柱。 */
export function VoiceWaveform({
  volume,
  active = true,
  bars = 5,
  maxHeight = 18,
  className,
}: VoiceWaveformProps): JSX.Element {
  const heights = useMemo(() => {
    const base = active ? Math.max(0.14, Math.min(1, volume)) : 0.08;
    const ratios = [0.62, 1.05, 1.4, 1.0, 0.55];
    return Array.from({ length: bars }, (_, i) => {
      const ratio = ratios[i % ratios.length];
      return Math.max(3, Math.round(maxHeight * Math.min(1, base * ratio + 0.12)));
    });
  }, [active, bars, maxHeight, volume]);

  return (
    <div
      className={`flex items-center justify-center gap-[3px] ${className ?? ''}`}
      style={{ height: maxHeight }}
      aria-hidden="true"
    >
      {heights.map((h, i) => (
        <div
          key={i}
          className="w-[3px] rounded-full transition-all duration-75"
          style={{
            height: `${h}px`,
            background: 'var(--accent)',
            opacity: active ? 0.95 : 0.3,
          }}
        />
      ))}
    </div>
  );
}

export interface VoiceInputOverlayProps {
  active: boolean;
  ready: boolean;
  interimText: string;
  volume: number; // 0.0 ~ 1.0
  /** 当前连接路由；relay（桌面中继）时在卡片右上角显示桌面图标指示。 */
  mode?: 'direct' | 'relay' | null;
  onComplete?: () => void;
}

export function VoiceInputOverlay({
  active,
  ready,
  interimText,
  volume,
  mode,
  onComplete,
}: VoiceInputOverlayProps): JSX.Element | null {
  const t = useT();

  if (!active) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-28 z-50 flex justify-center px-4">
      <div
        onClick={onComplete}
        className="pointer-events-auto relative w-full max-w-sm overflow-hidden rounded-2xl p-3.5 shadow-2xl transition-all duration-200"
        style={{
          background: 'color-mix(in srgb, var(--bg-panel) 90%, transparent)',
          border: '1px solid color-mix(in srgb, var(--line) 60%, transparent)',
          backdropFilter: 'blur(16px)',
          WebkitBackdropFilter: 'blur(16px)',
        }}
      >
        {mode === 'relay' && (
          <div
            className="absolute right-3 top-2.5 flex items-center gap-1 text-[10.5px]"
            style={{ color: 'var(--ink-faint)' }}
          >
            <Monitor size={11} />
            <span>{t('voiceViaDesktop')}</span>
          </div>
        )}
        {interimText ? (
          /* 实时跳字转写预览（左侧声浪律动，右侧文字流） */
          <div className={`flex max-h-44 min-h-[36px] items-start gap-2.5 overflow-y-auto ${mode === 'relay' ? 'pr-16' : ''}`}>
            <VoiceWaveform volume={volume} active={ready} bars={4} maxHeight={16} className="mt-1 shrink-0" />
            <div className="min-w-0 flex-1 text-[13.5px] leading-relaxed" style={{ color: 'var(--ink)' }}>
              <span>{interimText}</span>
              <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-accent align-middle" />
            </div>
          </div>
        ) : (
          /* 倾听/连接状态指示：左侧音频波浪脉冲 / spinner，右侧文案 */
          <div className="flex h-7 items-center justify-center gap-2.5 text-[13px] text-ink-soft">
            {ready ? (
              <>
                <VoiceWaveform volume={volume} active={true} bars={5} maxHeight={16} />
                <span>{t('voiceListening')}</span>
              </>
            ) : (
              <>
                <BrandSpinner size={14} />
                <span>{t('voiceConnecting')}</span>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}