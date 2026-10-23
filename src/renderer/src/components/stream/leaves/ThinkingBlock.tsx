/**
 * ThinkingBlock — 思考块叶子（自 `MessageItem.tsx` 逐字搬出）。
 *
 * 无边框。流式中：图标 + `activity-text` 双层流光 "Thinking"，正文默认展开限高
 * 5 行自动滚底（无滚动条，向上卷入顶部时文字渐隐柔化、无块状阴影）；结束后自动折叠成
 * "Thought for Ns"，点击展开全文。也作为 Explore 组内的 Thought 明细行复用（MessageList）。
 */
import { useEffect, useState } from 'react';

import { Brain, ChevronDown, ChevronRight } from 'lucide-react';

import { fmtElapsed as fmtDuration } from '@shared/format';

import { RowIconSlot } from '../../RowIconSlot';
import { ThinkingRevealWindow } from '../../ThinkingRevealWindow';
import { Collapsible } from './Collapsible';

export function ThinkingBlock({
  text,
  streaming,
  createdAt,
  durationMs,
  expanded,
  onExpandedChange,
}: {
  text: string;
  streaming: boolean;
  createdAt: number;
  durationMs?: number;
  /** 受控展开态（ToolSummary 用）：由父级跨 active 边界持有，避免子树卸载丢用户选择。 */
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
}): JSX.Element {
  const controlled = expanded !== undefined;
  // 用户点击覆盖默认态；流式结束时复位 null → 自动折叠。
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  useEffect(() => {
    if (!streaming && !controlled) setUserOpen(null);
  }, [streaming, controlled]);
  const open = controlled ? expanded : userOpen ?? streaming;

  // 流式中每秒走表；结束后用 store 定格的 durationMs（历史消息可能没有）。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!streaming) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [streaming]);
  const elapsed = streaming ? nowTick - createdAt : durationMs;

  return (
    <div>
      <button onClick={() => (controlled ? onExpandedChange?.(!open) : setUserOpen(!open))} className="group flex items-baseline gap-2 text-ui">
        <RowIconSlot>
          <Brain size={13} className={`shrink-0 ${streaming ? 'text-accent' : 'text-ink-soft group-hover:text-ink'}`} />
        </RowIconSlot>
        {streaming ? (
          <span className="activity-text font-medium" data-text="Thinking">Thinking</span>
        ) : (
          <span className="text-ink-soft transition group-hover:text-ink">
            Thought{elapsed != null && elapsed > 0 ? ` for ${fmtDuration(elapsed)}` : ''}
          </span>
        )}
        {!streaming &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
          ))}
      </button>
      <Collapsible open={open && !!text}>
        {/* 外层缩进/实色左边线、正文限高与顶部渐隐遮罩统一由共享件持有（跨端唯一实现）。 */}
        <ThinkingRevealWindow text={text} streaming={streaming} textClassName="text-[13px]" />
      </Collapsible>
    </div>
  );
}
