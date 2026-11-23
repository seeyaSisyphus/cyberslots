import { memo } from 'react';

import { QueueFlagBadgeView } from '@shared-ui/components/QueueFlagBadgeView';
import { sanitizeXAgentDispatch, type XAgentDispatchSpec } from '@shared/xagentDispatch';

export const QueueFlagBadge = memo(function QueueFlagBadge({
  goal,
  xagentDispatch,
}: {
  goal?: boolean;
  xagentDispatch?: XAgentDispatchSpec;
}): JSX.Element {
  return <QueueFlagBadgeView goal={goal} xagentCount={sanitizeXAgentDispatch(xagentDispatch)?.targets.length ?? 0} />;
});
