import { Bot } from 'lucide-react';

import { useT } from '../i18n';
import { haptics } from '../services/haptics';

export function XAgentTriggerMenuItem({
  active,
  summary,
  onOpen,
}: {
  active: boolean;
  summary?: string;
  onOpen: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <button
      type="button"
      onClick={() => {
        haptics.impact('light');
        onOpen();
      }}
      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center">
        <Bot size={14} className={active ? 'text-accent' : 'text-ink-soft'} />
      </span>
      <span className="min-w-0 flex-1 text-ink">{t('xagentTitle')}</span>
      {active && summary ? (
        <span className="max-w-[104px] shrink-0 truncate rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
          {summary}
        </span>
      ) : null}
    </button>
  );
}

export function XAgentQuickButton({ onOpen }: { onOpen: () => void }): JSX.Element {
  const t = useT();
  return (
    <button
      type="button"
      onPointerDown={(event) => event.preventDefault()}
      onClick={onOpen}
      aria-label={t('xagentTitle')}
      className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full transition active:bg-bg-hover active:scale-90"
      style={{ color: 'var(--accent)' }}
    >
      <Bot size={14.5} />
    </button>
  );
}
