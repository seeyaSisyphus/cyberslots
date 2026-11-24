import { memo } from 'react';

import {
  SearchFilterTabsView,
  type SearchFilterTabsViewProps,
} from '@shared-ui/components/SearchFilterTabsView';

import { useT } from '../i18n';

export type { SearchFilterTabsLabels, SearchFilterTabsVariant } from '@shared-ui/components/SearchFilterTabsView';

export type SearchFilterTabsProps = Omit<SearchFilterTabsViewProps, 'labels' | 'variant'> & {
  readonly variant?: 'desktop-bar' | 'desktop-inline';
};

export const SearchFilterTabs = memo(function SearchFilterTabs({
  variant = 'desktop-bar',
  ...rest
}: SearchFilterTabsProps): JSX.Element {
  const t = useT();
  return (
    <SearchFilterTabsView
      {...rest}
      variant={variant}
      labels={{
        all: t('searchAll'),
        titles: t('searchTitlesOnly'),
        messages: t('searchMessagesOnly'),
        tabHint: variant === 'desktop-bar' ? t('searchFilterTabHint') : undefined,
      }}
    />
  );
});
