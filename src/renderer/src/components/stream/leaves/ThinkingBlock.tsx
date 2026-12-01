/**
 * ThinkingBlock — 思考块叶子（自 `MessageItem.tsx` 逐字搬出）。
 *
 * 无边框。**默认单行锁高（含流式）**：图标 + `activity-text` 双层流光 "Thinking"
 * + 同行单行实时预览（段落首行步进 / 在写短句兜底，右缘 48px 渐隐）；结束后同行
 * 换成 "Thought for Ns" + 首行微摘要，**高度不变（ΔH = 0）**，不做「自动展开 5 行
 * 再自动收起」的风箱式抽动（与 deepseek-harness `ReasoningRow` 同构）。
 * 用户点击才展开完整正文（限高 5 行自动滚底 / 终态 288px），且用户展开后不随
 * 流式结束自动合拢。也作为 Explore 组内的 Thought 明细行复用（MessageList）。
 */
import { useEffect, useMemo, useState } from 'react';

import { Brain, ChevronDown, ChevronRight } from 'lucide-react';

import { fmtElapsed as fmtDuration } from '@shared/format';
import { thinkingPreview } from '@shared/thinkingPreview';

import { RowIconSlot } from '../../RowIconSlot';
import { ThinkingRevealWindow } from '../../ThinkingRevealWindow';
import { Collapsible } from './Collapsible';
import { useFoldDefaults } from '../StreamFoldContext';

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
  const fold = useFoldDefaults();
  const controlled = expanded !== undefined;
  // 标准档默认折叠（含流式中）；详细过程档默认展开 —— 但**用户点过的节点永远听用户的**
  // （`userOpen ?? defaults`），展开后也不随流式结束自动合拢（旧行为「结束复位 userOpen →
  // 自动折叠」会打断用户正在阅读的正文）。
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = controlled ? expanded : userOpen ?? fold.thinkingOpen;
  // 同行单行预览（双端单源）：折叠态才显示；展开后正文取代预览。
  const preview = useMemo(() => (open ? '' : thinkingPreview(text, streaming)), [open, text, streaming]);

  // 流式中每秒走表；结束后用 store 定格的 durationMs（历史消息可能没有）。
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!streaming) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [streaming]);
  const elapsed = streaming ? nowTick - createdAt : durationMs;

  return (
    <div className="min-w-0">
      <button onClick={() => (controlled ? onExpandedChange?.(!open) : setUserOpen(!open))} className="group flex w-full min-w-0 items-baseline gap-2 text-left text-ui">
        <RowIconSlot>
          <Brain size={13} className={`shrink-0 ${streaming ? 'text-accent' : 'text-ink-soft group-hover:text-ink'}`} />
        </RowIconSlot>
        {streaming ? (
          <span className="activity-text shrink-0 whitespace-nowrap font-medium" data-text="Thinking">Thinking</span>
        ) : (
          <span className="shrink-0 whitespace-nowrap text-ink-soft transition group-hover:text-ink">
            Thought{elapsed != null && elapsed > 0 ? ` for ${fmtDuration(elapsed)}` : ''}
          </span>
        )}
        {preview && (
          <span
            data-thinking-preview
            className="min-w-0 flex-1 truncate text-ink-faint"
          >
            {preview}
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
        <ThinkingRevealWindow
          text={text}
          streaming={streaming}
          textClassName="text-[13px]"
          maxLines={fold.thinkingMaxLines}
        />
      </Collapsible>
    </div>
  );
}
