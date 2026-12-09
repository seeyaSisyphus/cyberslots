import { memo } from 'react';

import { formatSessionLinkFlagLabel, type SessionLinkPromptMeta } from '@shared/sessionLink';
import { engineLabel } from '@shared/types';
import { formatXAgentDelegationLabel, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import { UserMessageFlagBadgeView } from '@shared-ui/components/UserMessageFlagBadgeView';
import { useT } from '../i18n';
import { Tip } from './Tip';

export const UserMessageFlagBadge = memo(function UserMessageFlagBadge({
  sentAsGoal,
  xagentDispatch,
  sessionLink,
}: {
  sentAsGoal?: boolean;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLink?: SessionLinkPromptMeta;
}): JSX.Element {
  const t = useT();
  const xagentLabel = formatXAgentDelegationLabel(xagentDispatch, {
    prefix: t('xagentRequested'),
    engineLabel: (engine) => engineLabel(engine, { short: true }),
  });
  return (
    <UserMessageFlagBadgeView
      goalLabel={sentAsGoal ? t('sentAsGoal') : undefined}
      xagentLabel={xagentLabel}
      sessionLinkLabel={formatSessionLinkFlagLabel(sessionLink, {
        fromLabel: t('sessionLinkFlagFrom'),
        returnLabel: t('sessionLinkFlagAutoReturn'),
      })}
      wrapXAgentLabel={(node, label) => (
        <Tip content={label} side="bottom" align="end" onlyOverflow>
          {node}
        </Tip>
      )}
    />
  );
});
