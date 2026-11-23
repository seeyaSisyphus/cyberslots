import { Bot, Target } from 'lucide-react';

export interface UserMessageFlagBadgeViewProps {
  goalLabel?: string;
  xagentLabel?: string;
}

export function UserMessageFlagBadgeView({ goalLabel, xagentLabel }: UserMessageFlagBadgeViewProps): JSX.Element | null {
  if (!goalLabel && !xagentLabel) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5 pr-1 text-[11px] leading-4 text-ink-faint">
      {goalLabel ? (
        <span className="inline-flex items-center gap-1">
          <Target size={10} className="shrink-0" />
          <span>{goalLabel}</span>
        </span>
      ) : null}
      {xagentLabel ? (
        <span className="inline-flex items-center gap-1">
          <Bot size={10} className="shrink-0" />
          <span>{xagentLabel}</span>
        </span>
      ) : null}
    </div>
  );
}
