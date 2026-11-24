import { memo } from 'react';

import {
  SearchFilterTabsView,
  type SearchFilterTabsViewProps,
} from '@shared-ui/components/SearchFilterTabsView';

import { useT } from '../i18n';
import { haptics } from '../services/haptics';

export type { SearchFilterTabsLabels, SearchFilterTabsVariant } from '@shared-ui/components/SearchFilterTabsView';

export type SearchFilterTabsProps = Omit<SearchFilterTabsViewProps, 'labels' | 'variant'>;

export const SearchFilterTabs = memo(function SearchFilterTabs({
  onChange,
  ...rest
}: SearchFilterTabsProps): JSX.Element {
  const t = useT();
  return (
    <SearchFilterTabsView
      {...rest}
      variant="mobile"
      onChange={(mode) => {
        haptics.impact('light');
        onChange(mode);
      }}
      labels={{
        all: t('searchAll'),
        titles: t('searchTitlesOnly'),
        messages: t('searchMessagesOnly'),
      }}
    />
  );
});
