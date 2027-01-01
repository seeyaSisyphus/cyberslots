import { Bot, Plus, X } from 'lucide-react';
import type { ReactNode } from 'react';

import type { EngineId } from '@shared/types';
import { MAX_XAGENT_DISPATCH_TARGETS } from '@shared/xagentDispatch';
import type { XAgentDraftChipViewModel } from '../hooks/useXAgentDraftController';

export interface XAgentDraftRowViewProps {
  chips: readonly XAgentDraftChipViewModel[];
  onEdit: (chip: XAgentDraftChipViewModel) => void;
  onRemove: (chip: XAgentDraftChipViewModel) => void;
  onAdd: () => void;
  addLabel: string;
  removeLabel: string;
  engineIcon?: (engine: EngineId) => ReactNode;
  platform: 'desktop' | 'mobile';
  hasAttachmentsAbove?: boolean;
  canAdd?: boolean;
}

export function XAgentDraftRowView({
  chips,
  onEdit,
  onRemove,
  onAdd,
  addLabel,
  removeLabel,
  engineIcon,
  platform,
  hasAttachmentsAbove = false,
  canAdd = true,
}: XAgentDraftRowViewProps): JSX.Element | null {
  if (chips.length === 0) return null;
  const padding = hasAttachmentsAbove ? 'pt-1' : platform === 'mobile' ? 'pt-2' : 'pt-2.5';
  // 双端都保持单行横向滚动（手机原生手指拖动）。只有真正的首行继承上两角：
  // 下两角会在卡片内部制造弧形切口，且矮行会触发上下半径重叠缩放，无法贴合宿主圆角。
  const clipRadius = hasAttachmentsAbove ? '' : ' rounded-t-[inherit]';
  return (
    <div className={`view-enter flex items-center gap-1.5 overflow-x-auto no-scrollbar${clipRadius} px-3.5 pb-0.5 ${padding}`}>
      {chips.map((chip) => (
        <span
          key={chip.key}
          className="inline-flex h-[26px] shrink-0 items-center rounded-full bg-accent-soft pl-2 text-[11.5px] leading-none text-accent transition"
        >
          <button type="button" onClick={() => onEdit(chip)} className="flex min-w-0 items-center gap-1.5 py-1">
            {chip.engine ? engineIcon?.(chip.engine) : <Bot size={12} className="shrink-0" />}
            <span className="font-medium whitespace-nowrap">{chip.label}</span>
            {chip.override ? (
              <span className="min-w-0 max-w-[112px] truncate text-[10.5px] font-normal text-ink-soft">· {chip.override}</span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={() => onRemove(chip)}
            aria-label={`${removeLabel}: ${chip.label}`}
            className={platform === 'mobile'
              ? 'ml-0.5 flex h-[26px] w-7 shrink-0 items-center justify-center rounded-r-full text-accent/75 active:bg-accent/15'
              : 'ml-0.5 mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-accent/70 transition hover:bg-accent/15 hover:text-accent active:scale-90'}
          >
            <X size={10} strokeWidth={2.5} />
          </button>
        </span>
      ))}
      {canAdd && chips.some((chip) => chip.engine) && chips.length < MAX_XAGENT_DISPATCH_TARGETS ? (
        <button
          type="button"
          onClick={onAdd}
          aria-label={addLabel}
          className="inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-full bg-bg-panel text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
        >
          <Plus size={12} />
        </button>
      ) : null}
    </div>
  );
}
