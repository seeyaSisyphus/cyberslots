import { memo } from 'react';

import {
  antigravityQuotaSummaryChannels,
  type AntigravityChannelQuotaSummary,
  type AntigravityQuotaModelChannel,
} from '@shared/antigravity';
import { countdown, timeAgo } from '@shared/format';
import { QuotaChannelSummaryView } from '@shared-ui/components/QuotaChannelSummaryView';
import { useT } from '../i18n';

export const QuotaChannelSummary = memo(function QuotaChannelSummary({
  summary,
  activeChannel,
  stale,
  queriedAt,
  lang,
  className,
}: {
  summary: readonly AntigravityChannelQuotaSummary[];
  activeChannel: AntigravityQuotaModelChannel;
  stale?: boolean;
  queriedAt?: number;
  lang: string;
  className?: string;
}): JSX.Element {
  const t = useT();
  const channels = antigravityQuotaSummaryChannels(
    summary,
    activeChannel,
    (resetsAt) => {
      const cd = countdown(resetsAt);
      return cd ? t('usageQuotaResets', { cd }) : undefined;
    },
    (w) => t(w === 'weekly' ? 'usageQuota7d' : 'usageQuota5h'),
  );
  const staleText = stale && queriedAt ? t('antigravityQuotaStale', { time: timeAgo(queriedAt, lang) }) : undefined;
  return <QuotaChannelSummaryView channels={channels} staleText={staleText} className={className} />;
});
