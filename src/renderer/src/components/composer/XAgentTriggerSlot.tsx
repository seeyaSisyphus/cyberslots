import type { RefObject } from 'react';
import { Bot } from 'lucide-react';

import type { EngineId } from '@shared/types';
import type { useXAgentDraftController } from '@shared-ui/hooks/useXAgentDraftController';
import { useT } from '../../i18n';
import { Tip } from '../Tip';
import { XAgentPopover } from './XAgentPopover';

export interface XAgentTriggerSlotProps {
  controller: ReturnType<typeof useXAgentDraftController>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeEngine?: EngineId;
  onActiveEngine: (engine?: EngineId) => void;
  anchorRef: RefObject<HTMLButtonElement>;
  buttonRef: RefObject<HTMLButtonElement>;
  autoExpandParams?: boolean;
}

export function XAgentTriggerSlot(props: XAgentTriggerSlotProps): JSX.Element {
  const { controller, open, onOpenChange, buttonRef } = props;
  const t = useT();
  const count = controller.spec?.targets.length ?? 0;
  return (
    <>
      <Tip content={t('xagentTitle')}>
        <button
          ref={buttonRef}
          type="button"
          aria-label={t('xagentTitle')}
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
          className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition active:scale-[0.98] ${controller.active ? 'bg-accent-soft font-medium text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'}`}
        >
          <Bot size={13} className="shrink-0" />
          {count > 1 ? <span className="text-[11px] leading-none tabular-nums">{count}</span> : null}
        </button>
      </Tip>
      <XAgentPopover {...props} />
    </>
  );
}
