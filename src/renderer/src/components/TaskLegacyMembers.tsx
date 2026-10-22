/**
 * TaskLegacyMembers — 桌面端旧版批量卡（一张卡聚合多个成员）的成员名单。
 *
 * 新拆卡每卡只有一个成员；`transcriptIds.length > 1` 是唯一 legacy 判据。
 * 名单只展示成员名与「运行中 / 状态未知」两态（旧卡没有逐成员状态），
 * 行尾 ⤢ 打开该成员的完整历史 —— 绝不回退卡级 last-writer 的任务书/结果。
 */
import { Maximize2 } from 'lucide-react';

import { useT } from '../i18n';
import { openExecTranscript } from '../store/execTranscriptStore';
import { Tip } from './Tip';

export function TaskLegacyMembers({
  sessionId,
  msgId,
  members,
  active,
}: {
  sessionId: string;
  msgId: string;
  members: readonly string[];
  active: boolean;
}): JSX.Element {
  const t = useT();
  const open = (memberId: string): void => {
    openExecTranscript({ sessionId, msgId, kind: 'task', agentId: memberId, label: memberId });
  };
  return (
    <div className="border-t border-line/60 bg-bg-panel/40 px-3 py-2 space-y-0.5">
      {members.map((memberId) => (
        <div key={memberId} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">{memberId}</span>
          <span className="shrink-0 text-[10.5px] text-ink-faint">
            {active ? t('subagentMemberRunning') : t('subagentMemberUnknown')}
          </span>
          <Tip content={t('subagentExpand')}>
            <span
              role="button"
              tabIndex={0}
              aria-label={t('subagentExpand')}
              onClick={() => open(memberId)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  open(memberId);
                }
              }}
              className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <Maximize2 size={12} />
            </span>
          </Tip>
        </div>
      ))}
    </div>
  );
}
