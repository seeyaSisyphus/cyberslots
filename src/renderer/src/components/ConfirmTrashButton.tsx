/**
 * ConfirmTrashButton — 删除二段确认按钮（3s 武装自动复位）：首击进入确认态
 * （红底 ✓ + Tip 换确认文案），三秒内再击才执行；鼠标移出/超时自动复位。
 * 应用内删除类破坏性操作的统一交互（ArchivedView 抽出共享）。
 */

import { useRef, useState } from 'react';
import { Check, Trash2 } from 'lucide-react';

import { useT } from '../i18n';
import { Tip } from './Tip';
import { BrandSpinner } from './brand';

export function ConfirmTrashButton({
  title,
  confirmTitle,
  label,
  hoverReveal = false,
  busy = false,
  disabled = false,
  compact = false,
  onConfirm,
}: {
  title: string;
  confirmTitle: string;
  /** 常驻文字标签（标题栏「清空全部」用）；缺省为纯图标钮。 */
  label?: string;
  /** true = 平时隐藏，父级 .group hover 才显（会话行 / 组头内用）。 */
  hoverReveal?: boolean;
  /** true = 删除进行中：BrandSpinner + 「删除中」，按钮禁用防重复触发。 */
  busy?: boolean;
  /** true = 其他删除流程在途（全局互斥闸）：整体置灰不可点，不进入二段确认。 */
  disabled?: boolean;
  /** true = 行内小按钮（13px 图标 + p-1，与列表行按钮组同节奏）。 */
  compact?: boolean;
  onConfirm: () => void;
}): JSX.Element {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const onClick = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (busy || disabled) return;
    if (!confirming) {
      setConfirming(true);
      timer.current = setTimeout(() => setConfirming(false), 3000);
      return;
    }
    clearTimeout(timer.current);
    setConfirming(false);
    onConfirm();
  };

  const tipContent = busy ? t('deleting') : disabled ? title : confirming ? confirmTitle : title;
  const iconSize = compact ? 13 : 14;
  return (
    <Tip content={tipContent}>
      <button
        onClick={onClick}
        onMouseLeave={() => {
          clearTimeout(timer.current);
          setConfirming(false);
        }}
        disabled={busy || disabled}
        className={`flex shrink-0 items-center gap-1 transition ${compact ? 'rounded-md p-1' : 'rounded-lg px-2 py-1'} ${
          busy
            ? 'cursor-default opacity-100'
            : disabled
              ? 'cursor-default opacity-40'
              : confirming
              ? 'bg-err/15 text-err opacity-100'
              : `text-ink-faint hover:bg-bg-active hover:text-err ${hoverReveal ? 'opacity-0 group-hover:opacity-100' : ''}`
        }`}
      >
        {busy ? <BrandSpinner size={13} color="var(--accent)" /> : confirming ? <Check size={iconSize} /> : <Trash2 size={iconSize} />}
        {label && <span className="text-[11px]">{busy ? t('deleting') : confirming ? confirmTitle : label}</span>}
      </button>
    </Tip>
  );
}
