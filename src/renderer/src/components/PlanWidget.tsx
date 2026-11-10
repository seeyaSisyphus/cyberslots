/**
 * PlanWidget — “待办”行条，内嵌输入框顶部（与 Goal / 等待发送行条一体）：
 * 默认收起仅显示进度，点击展开完整列表。可见性判定统一在 @shared/planVisibility
 * （唯一真源，与 Composer 外层容器共用，防「内容已藏、边框还在」的空壳条）。
 */

import { useState } from 'react';
import { Circle, CircleCheck, ListTodo } from 'lucide-react';

import type { UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import { HeightMorph } from './HeightMorph';
import { latestTurnId, planDismissKey, resolveVisiblePlan } from '@shared/planVisibility';
import { RailChevron, RailHeaderButton, RailHeaderRow, RailLeadIcon, RailMetrics, RailRow, RailTrail } from './railRow';

const EMPTY_MESSAGES: UnifiedMessage[] = [];

export default function PlanWidget({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const plan = useChatStore((s) => {
    const meta = s.sessions.find((m) => m.id === sessionId);
    const running = meta?.status === 'running' || meta?.status === 'awaiting';
    return resolveVisiblePlan(s.ui[sessionId]?.messages ?? [], running, s.planDismissed[sessionId]);
  });
  const running = useChatStore((s) => {
    const meta = s.sessions.find((m) => m.id === sessionId);
    return meta?.status === 'running' || meta?.status === 'awaiting';
  });
  // 关闭键的回合分量：与 resolveVisiblePlan 尾扫同一口径（最新真实回合号）。
  const currentTurnId = useChatStore((s) => latestTurnId(s.ui[sessionId]?.messages ?? EMPTY_MESSAGES));
  const [open, setOpen] = useState(false);

  if (!plan) return null;
  const done = plan.entries.filter((e) => e.status === 'completed').length;

  return (
    <div className="border-b border-line bg-bg-panel/60">
      <RailHeaderRow
        dismiss={{
          label: t('todoDismissHint'),
          onClick: () => useChatStore.getState().dismissPlan(sessionId, planDismissKey(plan, currentTurnId)),
        }}
      >
        <RailHeaderButton onClick={() => setOpen(!open)} expanded={open}>
          <RailLeadIcon tone="text-ink-soft">
            <ListTodo size={13} strokeWidth={2} />
          </RailLeadIcon>
          <span data-rail-title className="shrink-0 font-medium text-ink">{t('todoLabel')}</span>
          {/* 收起态不展示当前任务文本 — 只留进度，详情点开看。 */}
          <span className="flex-1" />
          <RailMetrics>
            <span className="text-ink-faint">
              {done}/{plan.entries.length}
            </span>
          </RailMetrics>
          <RailTrail>
            <RailChevron expanded={open} />
          </RailTrail>
        </RailHeaderButton>
      </RailHeaderRow>
      <HeightMorph open={open}>
        <ul className="max-h-44 space-y-1 overflow-y-auto pb-2 pt-0.5">
          {plan.entries.map((e, i) => (
            <RailRow as="li" key={i} className="text-ui">
              <RailLeadIcon>
                {e.status === 'completed' ? (
                  <CircleCheck size={13} className="shrink-0 text-ink-faint" />
                ) : e.status === 'in_progress' ? (
                  // 会话不在运行态（停止/暂停/重启恢复/error）时转轮定格淡化显示，避免一直滚动误导
                  running ? (
                    <BrandSpinner size={13} className="shrink-0 text-accent" />
                  ) : (
                    <BrandSpinner size={13} spinning={false} className="shrink-0 text-ink-faint" />
                  )
                ) : (
                  <Circle size={13} className="shrink-0 text-ink-faint" />
                )}
              </RailLeadIcon>
              <span className={`min-w-0 flex-1 ${e.status === 'completed' ? 'text-ink-soft' : e.status === 'in_progress' ? (running ? 'font-medium text-ink' : 'text-ink') : 'text-ink'}`}>
                {e.content}
              </span>
              <RailTrail />
            </RailRow>
          ))}
        </ul>
        </HeightMorph>
    </div>
  );
}
