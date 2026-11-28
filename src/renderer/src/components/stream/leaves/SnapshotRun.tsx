/**
 * SnapshotRun — 同签名快照压缩行叶子（自 `MessageItem.tsx` 逐字搬出；
 * `collapseSnapshotRuns` 的渲染出口，桌面唯一实现）。
 *
 * 行 = 代表条目的 `toolLabel`（ListAgents → `Listed N agents · M peers`）+ `×N` + chevron；
 * 展开后**逐条**渲染 `ToolLine`（每条自带展开态与原文回退）—— 折叠没有丢条目，
 * 只是把「完全相同的终态快照」在过程块里收成一行。`repeat === 1` 的调用方直接渲染
 * 普通 `ToolLine`，不引入额外层级。
 */
import { useEffect, useState } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { toolLabel } from '@shared/turnFold';
import type { UnifiedMessage } from '@shared/types';

import { RowIconSlot } from '../../RowIconSlot';
import { Collapsible } from './Collapsible';
import { ToolLine } from './ToolLine';

export function SnapshotRun({
  entries,
  repeat,
  highlightId,
  highlightNonce,
}: {
  entries: Extract<UnifiedMessage, { kind: 'tool_call' }>[];
  repeat: number;
  highlightId?: string;
  highlightNonce?: number;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const containsHighlight = highlightId != null && entries.some((e) => e.id === highlightId);
  useEffect(() => {
    if (containsHighlight) setOpen(true);
  }, [containsHighlight, highlightNonce]);
  const lead = entries[0]!;
  const { verb, object } = toolLabel(lead);
  const hasObject = !!object && object !== verb;
  const failed = entries.some((e) => e.status === 'failed');
  return (
    <div className="text-ui" data-snapshot-run>
      <button
        onClick={() => setOpen(!open)}
        className="group flex w-full items-baseline gap-2 text-left"
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
        </RowIconSlot>
        <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] text-ink-soft`} data-text={verb}>
          {verb}
        </span>
        {hasObject && (
          <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px] text-ink-faint">{object}</span>
        )}
        <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint" data-snapshot-repeat>
          ×{repeat}
        </span>
        {open ? (
          <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
        ) : (
          <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
        )}
      </button>
      <Collapsible open={open}>
        <div className="ml-[6px] mt-1 flex flex-col gap-0.5 border-l-2 border-line pl-3.5">
          {entries.map((m, i) => (
            <div key={m.id} data-msg-id={m.id} className="flex items-baseline gap-1.5">
              <span className="w-4 shrink-0 text-right font-mono text-[10px] leading-[20px] tabular-nums text-ink-faint/70">
                {i + 1}
              </span>
              <div className="min-w-0 flex-1">
                <ToolLine msg={m} />
              </div>
            </div>
          ))}
        </div>
      </Collapsible>
    </div>
  );
}
