/**
 * SettingsRemotePromptTip — 远程配置/排障 AI 提示词的「Tip 预览 + 一键复制」组合胶囊。
 *
 * 界面克制且高内聚：页内绝不平铺千字提示词正文，仅保留轻量按钮；
 * 点击主按钮直接一键复制，悬停或点击预览按钮通过 CyberSlots 既有 <Tip>
 * 浮层查看脱敏提示词全貌，兼顾快捷与透明可审阅性。
 */

import { Check, Copy, Eye, Sparkles } from 'lucide-react';

import { useT } from '../i18n';
import { Tip } from './Tip';

export interface RemotePromptTipButtonProps {
  label: string;
  tipTitle: string;
  prompt: string;
  copyKey: string;
  isCopied: (key: string) => boolean;
  onCopy: (text: string, key: string) => void;
  compact?: boolean;
  subtle?: boolean;
}

export function RemotePromptTipButton({
  label,
  tipTitle,
  prompt,
  copyKey,
  isCopied,
  onCopy,
  compact = false,
  subtle = false,
}: RemotePromptTipButtonProps): JSX.Element {
  const t = useT();
  const copied = isCopied(copyKey);

  const tipContent = (
    <div className="flex flex-col">
      <div className="flex items-center justify-between gap-3 border-b border-line/60 pb-2">
        <div className="min-w-0">
          <div className="truncate text-[12px] font-semibold text-ink">{tipTitle}</div>
          <div className="mt-0.5 text-[10.5px] text-ink-faint">{t('remotePromptSanitizedBadge')}</div>
        </div>
        <button
          type="button"
          onClick={() => onCopy(prompt, copyKey)}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-bg px-2 py-1 text-[11px] font-medium text-ink transition hover:bg-bg-hover active:scale-[0.98]"
        >
          {copied ? <Check size={11} className="text-ok" /> : <Copy size={11} className="text-ink-soft" />}
          <span>{copied ? t('remoteCopyOk') : t('remoteCopy')}</span>
        </button>
      </div>
      <pre
        className="mt-2 select-text overflow-y-auto whitespace-pre-wrap break-words pr-1 font-mono text-[11px] leading-[1.55] text-ink-soft"
        style={{ maxHeight: 'min(320px, calc(var(--tip-avail-h, 300px) - 58px))' }}
      >
        {prompt}
      </pre>
    </div>
  );

  const heightCls = compact ? 'h-7' : 'h-8';
  const mainPadCls = compact ? 'px-2.5 text-[11.5px]' : 'px-3 text-ui';
  const previewPadCls = compact ? 'px-2' : 'px-2.5';
  const shellToneCls = subtle
    ? 'border-line/70 bg-bg/70 text-ink-soft hover:border-line'
    : 'border-line bg-bg text-ink';

  return (
    <span
      data-prompt-tip-pill
      className={`inline-flex shrink-0 items-stretch overflow-hidden rounded-lg border transition ${heightCls} ${shellToneCls}`}
    >
      <Tip
        content={tipContent}
        side="top"
        align="end"
        delay={220}
        maxWidth={460}
        variant="card"
        interactive
      >
        <button
          type="button"
          aria-label={label}
          onClick={() => onCopy(prompt, copyKey)}
          className={`inline-flex items-center gap-1.5 transition hover:bg-bg-hover active:scale-[0.98] ${mainPadCls}`}
        >
          {copied ? <Check size={12} className="shrink-0 text-ok" /> : <Sparkles size={12} className="shrink-0 text-accent" />}
          <span className="whitespace-nowrap">{copied ? t('remoteCopyOk') : label}</span>
        </button>
      </Tip>
      <Tip
        content={tipContent}
        side="top"
        align="end"
        delay={160}
        maxWidth={460}
        variant="card"
        pinOnClick
      >
        <button
          type="button"
          aria-label={t('remotePromptPreview')}
          className={`inline-flex items-center justify-center border-l border-line/60 text-ink-faint transition hover:bg-bg-hover hover:text-ink ${previewPadCls}`}
        >
          <Eye size={12} />
        </button>
      </Tip>
    </span>
  );
}
