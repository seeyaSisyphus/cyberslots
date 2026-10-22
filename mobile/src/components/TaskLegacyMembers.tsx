/**
 * TaskLegacyMembers — 旧版批量卡（一张卡聚合多个成员）的成员名单。
 *
 * 新拆卡每卡只有一个成员；`transcriptIds.length > 1` 是唯一 legacy 判据。
 * 名单只展示成员名与「运行中 / 状态未知」两态（旧卡没有逐成员状态），
 * 点击行打开该成员的转录抽屉 —— 绝不回退卡级 last-writer 的任务书/结果。
 */
import { Maximize2 } from 'lucide-react';

import { useT } from '../i18n';
import { haptics } from '../services/haptics';

export function TaskLegacyMembers({
  members,
  active,
  onOpen,
}: {
  members: readonly string[];
  active: boolean;
  onOpen: (memberId: string) => void;
}): JSX.Element {
  const t = useT();
  return (
    <div className="border-t border-line/60 bg-bg-canvas/40 px-3 py-2 space-y-0.5">
      {members.map((memberId) => (
        <button
          key={memberId}
          type="button"
          onClick={() => {
            haptics.impact('light');
            onOpen(memberId);
          }}
          className="flex w-full items-center gap-2 rounded px-1 py-1.5 text-left transition active:bg-bg-hover"
        >
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">{memberId}</span>
          <span className="shrink-0 text-[10.5px] text-ink-faint">
            {active ? t('subagentMemberRunning') : t('subagentMemberUnknown')}
          </span>
          <Maximize2 size={12} className="shrink-0 text-ink-faint" />
        </button>
      ))}
    </div>
  );
}
