import { memo } from 'react';

import { XAgentDraftRowView, type XAgentDraftRowViewProps } from '@shared-ui/components/XAgentDraftRowView';
import { EngineIcon } from './EngineIcon';

export const XAgentDraftRow = memo(function XAgentDraftRow(props: Omit<XAgentDraftRowViewProps, 'engineIcon' | 'platform'>): JSX.Element {
  return <XAgentDraftRowView {...props} platform="desktop" engineIcon={(engine) => <EngineIcon engine={engine} size={12} />} />;
});
