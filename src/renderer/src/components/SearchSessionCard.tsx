import { memo } from 'react';

import { coerceEngineId } from '@shared/types';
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
> & {
  readonly variant?: 'desktop' | 'compact';
};

export const SearchSessionCard = memo(function SearchSessionCard({
  variant = 'desktop',
  ...rest
}: SearchSessionCardProps): JSX.Element {
  const t = useT();
  return (
    <SearchSessionCardView
      {...rest}
      variant={variant}
      renderEngineIcon={(engine) => (
        <EngineIcon engine={coerceEngineId(engine)} size={14} className="shrink-0 self-center text-ink-faint" />
      )}
      labels={{
        expandMatches: t('searchGroupExpand'),
        collapseMatches: t('searchGroupCollapse'),
        openConversation: t('searchGroupOpen'),
        matchesCount: (n) => t('searchMatchesCount', { n }),
        colon: t('punctColon'),
      }}
    />
  );
});
