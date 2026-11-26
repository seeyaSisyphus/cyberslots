import { memo } from 'react';

import { engineLabel } from '@shared/types';
import { formatXAgentDelegationLabel, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import { UserMessageFlagBadgeView } from '@shared-ui/components/UserMessageFlagBadgeView';
import { useT } from '../i18n';
import { Tip } from './Tip';

export const UserMessageFlagBadge = memo(function UserMessageFlagBadge({
  sentAsGoal,
  xagentDispatch,
}: {
  sentAsGoal?: boolean;
  xagentDispatch?: XAgentDispatchSpec;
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
      wrapXAgentLabel={(node, label) => (
        <Tip content={label} side="bottom" align="end" onlyOverflow>
          {node}
        </Tip>
      )}
    />
  );
});
