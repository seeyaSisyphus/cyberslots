/**
 * VoiceInputOverlay.tsx — 移动端实时语音输入浮层与动态声浪指示。
 *
 * 点按输入框右侧麦克风开始录音；录音中麦克风变为停止方块，并在输入框上方浮出
 * 纯净毛玻璃卡片展示声浪脉冲与实时转写跳字。再次点按麦克风（或点击浮层/返回键）结束录音。
 */

import { useMemo } from 'react';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';

export interface VoiceWaveformProps {
  volume: number; // 0.0 ~ 1.0
  active?: boolean;
  bars?: number;
  maxHeight?: number;
  className?: string;
}

/** 声音触发的动态声浪柱：以自然抛物线起伏为基底，静音时保持微波呼吸，说话时灵敏弹性响应。 */
export function VoiceWaveform({
  volume,
  active = true,
  bars = 5,
  maxHeight = 18,
  className,
}: VoiceWaveformProps): JSX.Element {
  const baseHeights = useMemo(() => {
    if (bars === 5) return [5, 9, 15, 9, 5];
    if (bars === 4) return [6, 13, 13, 6];
    if (bars === 7) return [4, 7, 11, 16, 11, 7, 4];
    // 默认高斯起伏分布
    const mid = (bars - 1) / 2;
    return Array.from({ length: bars }, (_, i) => {
      const dist = Math.abs(i - mid) / (mid || 1);
      const factor = Math.max(0.35, 1 - dist * 0.65);
      return Math.round(maxHeight * factor * 0.8);
    });
  }, [bars, maxHeight]);

  const heights = useMemo(() => {
    const vol = Math.max(0, Math.min(1, volume));
    return baseHeights.map((base) => {
      if (!active) return Math.max(3, Math.round(base * 0.4));
      // 音量放大：小音量保底自然高低，大音量灵动拉伸
      const scale = 0.8 + vol * 1.5;
      return Math.max(4, Math.min(maxHeight, Math.round(base * scale)));
    });
  }, [active, baseHeights, maxHeight, volume]);

  // 音量极小时（静音/倾听中）启用 CSS 微波呼吸动效
  const isIdle = active && volume < 0.06;

  return (
    <div
      className={`flex items-center justify-center gap-[2.5px] ${className ?? ''}`}
      style={{ height: maxHeight }}
      aria-hidden="true"
    >
      {heights.map((h, i) => (
        <div
          key={i}
          className={`w-[2.5px] rounded-full transition-all duration-100 ease-out ${isIdle ? 'voice-wave-bar' : ''}`}
          style={{
            height: `${h}px`,
            background: 'linear-gradient(to top, var(--brand-mid), var(--brand-hi))',
            opacity: active ? 0.95 : 0.35,
            filter: active ? 'drop-shadow(0 0 3px color-mix(in srgb, var(--brand-star) 45%, transparent))' : undefined,
            animationDelay: isIdle ? `${i * 120}ms` : undefined,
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
  onComplete?: () => void;
}

export function VoiceInputOverlay({
  active,
  ready,
  interimText,
  volume,
  onComplete,
}: VoiceInputOverlayProps): JSX.Element | null {
  const t = useT();

  if (!active) return null;

  return (
    <div className="voice-card-enter mb-2 w-full select-none">
      <div
        onClick={onComplete}
        role="button"
        tabIndex={0}
        aria-label={t('voiceTapToStop')}
        className="relative mx-auto w-full overflow-hidden rounded-2xl transition-all active:opacity-95"
        style={{
          background: 'color-mix(in srgb, var(--bg-panel) 84%, transparent)',
          backdropFilter: 'blur(24px) saturate(160%)',
          WebkitBackdropFilter: 'blur(24px) saturate(160%)',
          border: '1px solid color-mix(in srgb, var(--accent) 22%, color-mix(in srgb, var(--line) 60%, transparent))',
          boxShadow: '0 10px 30px -6px rgba(0, 0, 0, 0.14), inset 0 1px 0 0 rgba(255, 255, 255, 0.16)',
        }}
      >
        {interimText ? (
          /* 实时跳字转写预览（左侧声浪律动，右侧文字流 + 灵动金色光标） */
          <div className="scroll-quiet flex max-h-36 min-h-[36px] items-start gap-2.5 overflow-y-auto px-3.5 py-2.5">
            <VoiceWaveform volume={volume} active={ready} bars={5} maxHeight={16} className="mt-1 shrink-0" />
            <div className="min-w-0 flex-1 text-[13.5px] leading-relaxed text-ink select-text">
              <span>{interimText}</span>
              <span className="voice-cursor ml-1 inline-block h-3.5 w-[2px] rounded-full bg-accent align-middle" />
            </div>
          </div>
        ) : (
          /* 倾听/连接状态指示：左侧音频波浪脉冲 / spinner，右侧文案 + 完成提示 */
          <div className="flex h-9 items-center justify-between px-3.5 text-[13px]">
            <div className="flex items-center gap-2.5">
              {ready ? (
                <>
                  <VoiceWaveform volume={volume} active={true} bars={5} maxHeight={16} />
                  <span className="activity-text font-medium text-ink-soft" data-text={t('voiceListening')}>
                    {t('voiceListening')}
                  </span>
                </>
              ) : (
                <>
                  <BrandSpinner size={13} color="var(--accent)" />
                  <span className="activity-text font-medium text-ink-soft" data-text={t('voiceConnecting')}>
                    {t('voiceConnecting')}
                  </span>
                </>
              )}
            </div>
            <span className="text-[11px] font-medium tracking-wide text-ink-faint/70">
              {t('voiceTapToStop')}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}