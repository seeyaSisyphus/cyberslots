/**
 * ToolLine — 无框工具明细行叶子（自 `MessageItem.tsx` 逐字搬出）。
 *
 * 20px 紧凑态：左侧 3px 状态刻度 + 动词 + 对象 + 命中数；进行中用 BrandSpinner +
 * `activity-text` 双层流光动词（单独渲染时无组级 spinner，这里自带），点击展开输出。
 * 既是摘要展开区的明细，也是 mcp/其它工具的兜底行。
 *
 * `repeat`：同一签名快照被折成一行时的次数（由 `collapseSnapshotRuns` 派生），
 * 仅在 >1 时于行尾渲染 `×N`；默认不传 → 与既有单条工具行逐字同形。
 */
import { useState } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { fmtDurationShort } from '@shared/format';
import { agentMessageDetail, toolLabel } from '@shared/turnFold';
import type { UnifiedMessage } from '@shared/types';

import { BrandSpinner } from '../../brand';
import { RowIconSlot } from '../../RowIconSlot';
import { Collapsible } from './Collapsible';
import { ToolImages } from './ToolImages';

export function ToolLine({ msg, repeat }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; repeat?: number }): JSX.Element {
  const [open, setOpen] = useState(false);
  const active = msg.status === 'in_progress' || msg.status === 'pending';
  const failed = msg.status === 'failed';
  const { verb, object } = toolLabel(msg);
  const hasObject = !!object && object !== verb;
  // 代理间消息类（SendMessage / ListAgents）：结果是一行 JSON，展开区给人话化的
  // 「做了什么 + 对谁做」（同源见 @shared/turnFold 的 agentMessageView）；其余工具
  // 照常展示引擎原文。解析不出时 agentMessageDetail 返回 undefined → 回退原文。
  const detail = agentMessageDetail(msg) ?? msg.content?.text;
  const matches = msg.content?.matches;
  return (
    <div className="text-ui">
      <button
        onClick={() => detail && setOpen(!open)}
        className={`group flex w-full items-baseline gap-2 text-left ${detail ? '' : 'cursor-default'}`}
        style={{ minHeight: 20 }}
      >
        <RowIconSlot>
          {active ? (
            <BrandSpinner size={12} className="shrink-0 text-accent" />
          ) : (
            <span className={`h-[12px] w-[3px] shrink-0 rounded-full ${failed ? 'bg-err' : 'bg-ink-faint/50'}`} />
          )}
        </RowIconSlot>
        <span className={`${hasObject ? 'shrink-0' : 'min-w-0 truncate'} text-[12px] leading-[20px] ${active ? 'activity-text font-medium' : failed ? 'text-err' : 'text-ink-soft'}`} data-text={verb}>
          {verb}
        </span>
        {hasObject && (
          <span className="min-w-0 truncate font-mono text-[11.5px] leading-[20px] text-ink-faint">{object}</span>
        )}
        {matches != null && !active && (
          <span className="shrink-0 text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">{matches}</span>
        )}
        {/* 进行中已耗时（同 ShellCard 口径：只在进行中、≥2s）。 */}
        {active && msg.content?.elapsedMs != null && msg.content.elapsedMs >= 2000 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint/80">
            {fmtDurationShort(msg.content.elapsedMs)}
          </span>
        )}
        {failed && <span className="shrink-0 text-[10.5px] leading-[20px] text-err">failed</span>}
        {msg.status === 'canceled' && <span className="shrink-0 text-[10.5px] leading-[20px] text-ink-faint">canceled</span>}
        {repeat != null && repeat > 1 && (
          <span className="shrink-0 font-mono text-[10.5px] leading-[20px] tabular-nums text-ink-faint" data-tool-repeat>
            ×{repeat}
          </span>
        )}
        {detail &&
          (open ? (
            <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
          ) : (
            <ChevronRight size={12} className="shrink-0 self-center text-ink-faint opacity-0 transition group-hover:opacity-100" />
          ))}
      </button>
      <Collapsible open={open && !!detail}>
        <pre className="ml-[6px] mt-1 max-h-56 overflow-auto whitespace-pre-wrap border-l-2 border-line pl-3.5 font-mono text-[11.5px] leading-5 text-ink-faint">
          {detail}
        </pre>
      </Collapsible>
      <ToolImages images={msg.content?.images} />
    </div>
  );
}
