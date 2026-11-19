/**
 * 移动端 CompactionCard — `@shared-ui/components/CompactionCardView` 的 memo 适配器。
 *
 * 共享实现持有全部分支/样式/DOM（唯一真源）；本文件只负责移动端口径的文案注入
 * （`useT()` 的 6 条 labels）与端点自有 `BrandSpinner`，并声明 `wrapMetrics=true`
 * （移动端指标行允许 flex-wrap 换行）。
 *
 * 内部壳以共享导出名 `CompactionCardView` 声明（R7-W 注册表按共享导出名对三端做
 * parity），再原样别名回既有公开名 `CompactionCard` 与 default —— 公开 API 不变。
 */

import { memo } from 'react';

import { CompactionCardView as SharedCompactionCardView } from '@shared-ui/components/CompactionCardView';

import { BrandSpinner } from './BrandSpinner';
import { useT } from '../i18n';

interface CompactionCardProps {
  title?: string;
  status?: string;
  fallbackSettled?: boolean;
  text?: string;
  className?: string;
}

const CompactionCardView = memo(function CompactionCard({
  title,
  status,
  fallbackSettled,
  text,
  className = '',
}: CompactionCardProps): JSX.Element | null {
  const t = useT();
  return (
    <SharedCompactionCardView
      title={title}
      status={status}
      fallbackSettled={fallbackSettled}
      text={text}
      className={className}
      labels={{
        failed: t('contextCompactFailed'),
        notCompacted: t('contextNotCompacted'),
        compacting: t('compacting'),
        autoCompacted: t('contextAutoCompacted'),
        compacted: t('contextCompacted'),
        tokensSaved: t('tokensSaved'),
        unknown: t('subagentMemberUnknown'),
      }}
      spinner={<BrandSpinner size={13} color="var(--accent)" />}
      wrapMetrics
    />
  );
});

export { CompactionCardView as CompactionCard };
export default CompactionCardView;
