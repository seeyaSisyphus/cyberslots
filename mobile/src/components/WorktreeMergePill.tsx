/**
 * WorktreeMergePill — 移动端 worktree 待合流 / 冲突行条组件（从 SessionPage 拆出，契约 443 / 492）。
 */

import { GitMerge } from 'lucide-react';
import { useT } from '../i18n';
import { RailHeaderRow, RailShell } from './RailRow';

export interface WorktreeMergePillProps {
  mergeBar: {
    mergeInProgress: boolean;
    totalAhead: number;
  };
  separator?: boolean;
  onOpen: () => void;
}

export function WorktreeMergePill({
  mergeBar,
  separator = false,
  onOpen,
}: WorktreeMergePillProps): JSX.Element {
  const t = useT();
  return (
    <RailShell separator={separator}>
      <RailHeaderRow
        icon={<GitMerge size={12} style={{ color: mergeBar.mergeInProgress ? 'var(--warn)' : 'var(--ink-faint)' }} />}
        title={mergeBar.mergeInProgress ? t('worktreeBarConflict') : t('worktreeBarPending', { n: mergeBar.totalAhead })}
        titleClassName="min-w-0 flex-1 truncate"
        titleStyle={{ color: mergeBar.mergeInProgress ? 'var(--warn)' : 'var(--ink)' }}
        trailing={
          <span className="shrink-0 font-medium" style={{ color: 'var(--accent)' }}>
            {t('worktreeMergeOpen')}
          </span>
        }
        onClick={onOpen}
      />
    </RailShell>
  );
}
