/**
 * 移动端 SubagentStats — `@shared-ui/components/SubagentStatsView` 的 memo 适配器。
 *
 * 共享实现持有全部 DOM/样式/格式化（唯一真源）；本文件只负责移动端口径的文案注入
 * （`useT()` 的 `subagentUsage`）与两处端内差异：`showIcons=true`（数值前挂
 * ⚡/⏱️/🔧）、标签字号 `text-[9.5px]`（桌面端 10px，刻意不统一）。
 *
 * 内部壳以共享导出名 `SubagentStatsView` 声明（R7-W 注册表按共享导出名对三端做
 * parity），再原样别名回既有公开名 `SubagentStats` —— 公开 API 不变。
 */

import { memo } from 'react';

import { SubagentStatsView as SharedSubagentStatsView } from '@shared-ui/components/SubagentStatsView';

import { useT } from '../i18n';

interface SubagentStatsProps {
  stats: { totalTokens?: number; totalDurationMs?: number; totalToolUseCount?: number };
  compact?: boolean;
}

const SubagentStatsView = memo(function SubagentStats({ stats, compact }: SubagentStatsProps): JSX.Element {
  const t = useT();
  return (
    <SharedSubagentStatsView
      stats={stats}
      labels={{ usage: t('subagentUsage') }}
      showIcons
      showLabel={!compact}
      labelClassName="text-[9.5px]"
    />
  );
});

export { SubagentStatsView as SubagentStats };
