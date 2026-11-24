import {
  SearchHitListView,
  type SearchHitItemLike,
  type SearchHitListViewProps,
} from '@shared-ui/components/SearchHitListView';

import { useT } from '../i18n';

export type {
  SearchHitButtonProps,
  SearchHitItemLike,
  SearchHitListVariant,
  SearchHitListViewLabels,
} from '@shared-ui/components/SearchHitListView';

export type SearchHitListProps<THit extends SearchHitItemLike = SearchHitItemLike> = Omit<
  SearchHitListViewProps<THit>,
  'labels' | 'variant'
> & {
  readonly variant?: 'desktop' | 'compact';
};

export function SearchHitList<THit extends SearchHitItemLike = SearchHitItemLike>({
  variant = 'desktop',
  ...rest
}: SearchHitListProps<THit>): JSX.Element | null {
  const t = useT();
  return (
    <SearchHitListView
      {...rest}
      variant={variant}
      labels={{
        titleMatch: t('searchTitleMatch'),
        senderUser: t('searchSenderUser'),
        senderAssistant: t('searchSenderAssistant'),
        openHint: t('searchOpen'),
        jumpHint: t('searchEnterJump'),
      }}
    />
  );
}
