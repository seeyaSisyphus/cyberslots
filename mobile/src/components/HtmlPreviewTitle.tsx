/**
 * 移动端 HtmlPreviewTitle — `@shared-ui/components/HtmlPreviewTitle` 的 memo 适配器。
 *
 * 共享表现层持有全部分支/流光/DOM 结构（唯一真源）；本文件只负责注入移动端
 * `useT()` 文案与端点自有 `BrandSpinner`（./BrandSpinner）。
 */

import { memo } from 'react';

import { HtmlPreviewTitle as SharedHtmlPreviewTitle } from '@shared-ui/components/HtmlPreviewTitle';

import { BrandSpinner } from './BrandSpinner';
import { useT } from '../i18n';

export interface HtmlPreviewTitleProps {
  badge: string;
  streaming?: boolean;
  blockedExternal?: boolean;
  blockedExternalCount?: number;
  className?: string;
}

export const HtmlPreviewTitle = memo(function HtmlPreviewTitle({
  badge,
  streaming = false,
  blockedExternal = false,
  blockedExternalCount = 0,
  className = '',
}: HtmlPreviewTitleProps): JSX.Element {
  const t = useT();
  return (
    <SharedHtmlPreviewTitle
      badge={badge}
      streaming={streaming}
      generatingLabel={t('htmlPreviewGenerating')}
      blockedExternalLabel={
        blockedExternal && blockedExternalCount > 0
          ? t('htmlPreviewBlockedExternal', { n: blockedExternalCount })
          : null
      }
      spinner={<BrandSpinner size={11} color="var(--accent)" />}
      className={className ? `font-mono ${className}` : 'font-mono'}
    />
  );
});

export default HtmlPreviewTitle;
