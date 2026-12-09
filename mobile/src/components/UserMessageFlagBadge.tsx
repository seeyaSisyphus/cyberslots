import { memo } from 'react';
import { formatSessionLinkFlagLabel, type SessionLinkPromptMeta } from '@shared/sessionLink';
import { engineLabel } from '@shared/types';
import { formatXAgentDelegationLabel, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import { UserMessageFlagBadgeView } from '@shared-ui/components/UserMessageFlagBadgeView';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { canJumpToMobileLinkedSessionId, openMobileLinkedSession } from './sessionLink/mobileSessionLinkJump';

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
  const srcId = sessionLink?.source.sessionId;
  const canJump = useRemoteStore((s) => canJumpToMobileLinkedSessionId(s, srcId));
  return (
    <UserMessageFlagBadgeView
      goalLabel={sentAsGoal ? t('sentAsGoal') : undefined}
      xagentLabel={formatXAgentDelegationLabel(xagentDispatch, {
        prefix: t('xagentRequested'),
        engineLabel: (engine) => engineLabel(engine, { short: true }),
      })}
      sessionLinkLabel={formatSessionLinkFlagLabel(sessionLink, {
        fromLabel: t('sessionLinkFlagFrom'),
        returnLabel: t('sessionLinkFlagAutoReturn'),
      })}
      onSessionLinkClick={canJump && srcId ? () => openMobileLinkedSession(srcId) : undefined}
    />
  );
});
