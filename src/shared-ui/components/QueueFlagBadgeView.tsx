import { Bot, Target } from 'lucide-react';

export interface QueueFlagBadgeViewProps {
  goal?: boolean;
  xagentCount?: number;
}

export function QueueFlagBadgeView({ goal = false, xagentCount = 0 }: QueueFlagBadgeViewProps): JSX.Element | null {
  if (!goal && xagentCount <= 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-0.5 self-center rounded bg-bg-panel px-1 py-0.5 text-[10px] text-accent">
      {goal ? <Target size={10} /> : null}
      {xagentCount > 0 ? (
        <>
          <Bot size={10} />
          {xagentCount > 1 ? <span className="tabular-nums">{xagentCount}</span> : null}
        </>
      ) : null}
    </span>
  );
}
