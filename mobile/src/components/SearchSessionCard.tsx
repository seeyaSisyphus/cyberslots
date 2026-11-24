import { memo } from 'react';

import {
  SearchSessionCardView,
  type SearchSessionCardViewProps,
} from '@shared-ui/components/SearchSessionCardView';

import { useT } from '../i18n';
import { EngineIcon } from './EngineIcon';

export type {
  SearchSessionCardHeaderButtonProps,
  SearchSessionCardHeaderWrapContext,
  SearchSessionCardVariant,
  SearchSessionCardViewLabels,
} from '@shared-ui/components/SearchSessionCardView';

export type SearchSessionCardProps = Omit<
  SearchSessionCardViewProps,
  'labels' | 'renderEngineIcon' | 'variant'
>;

export const SearchSessionCard = memo(function SearchSessionCard(
  props: SearchSessionCardProps,
): JSX.Element {
  const t = useT();
  return (
    <SearchSessionCardView
      {...props}
      variant="mobile"
      renderEngineIcon={(engine) => (
        <EngineIcon engine={engine} size={14} className="shrink-0 self-center text-ink-faint" />
      )}
      labels={{
        expandMatches: t('searchGroupExpand'),
        collapseMatches: t('searchGroupCollapse'),
        openConversation: t('searchGroupOpen'),
        matchesCount: (n) => `${n} ${t('searchMatchesCount')}`,
        colon: t('punctColon'),
      }}
    />
  );
});
