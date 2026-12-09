import { Bot, Link2, Target } from 'lucide-react';
import type { ReactElement, ReactNode } from 'react';

export interface UserMessageFlagBadgeViewProps {
  goalLabel?: string;
  xagentLabel?: string;
  sessionLinkLabel?: string;
  onSessionLinkClick?: () => void;
  wrapXAgentLabel?: (node: ReactElement, label: string) => ReactNode;
}

export function UserMessageFlagBadgeView({
  goalLabel,
  xagentLabel,
  sessionLinkLabel,
  onSessionLinkClick,
  wrapXAgentLabel,
}: UserMessageFlagBadgeViewProps): JSX.Element | null {
  if (!goalLabel && !xagentLabel && !sessionLinkLabel) return null;
  const xagentTextNode = xagentLabel ? (
    <span className="min-w-0 truncate whitespace-nowrap">{xagentLabel}</span>
  ) : null;
  return (
    <div className="mt-1 flex max-w-full min-w-0 flex-nowrap items-center justify-end gap-2 pr-1 text-[11px] leading-4 text-ink-faint">
      {sessionLinkLabel ? (
        onSessionLinkClick ? (
          <button
            type="button"
            onClick={onSessionLinkClick}
            className="-mx-1 inline-flex min-w-0 max-w-[260px] cursor-pointer items-center gap-1 rounded px-1 whitespace-nowrap transition hover:bg-bg-hover hover:text-ink active:scale-[0.98]"
          >
            <Link2 size={10} className="shrink-0" />
            <span className="min-w-0 truncate">{sessionLinkLabel}</span>
          </button>
        ) : (
          <span className="inline-flex min-w-0 max-w-[260px] items-center gap-1 whitespace-nowrap">
            <Link2 size={10} className="shrink-0" />
            <span className="min-w-0 truncate">{sessionLinkLabel}</span>
          </span>
        )
      ) : null}
      {goalLabel ? (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
          <Target size={10} className="shrink-0" />
          <span>{goalLabel}</span>
        </span>
      ) : null}
      {xagentTextNode ? (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1">
          <Bot size={10} className="shrink-0" />
          {wrapXAgentLabel ? wrapXAgentLabel(xagentTextNode, xagentLabel!) : xagentTextNode}
        </span>
      ) : null}
    </div>
  );
}
