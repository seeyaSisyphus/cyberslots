/**
 * WorktreeMergePill — 移动端 worktree 待合流 / 冲突行条组件（从 SessionPage 拆出，契约 443 / 492）。
 */

import { ChevronRight, GitMerge } from 'lucide-react';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';
import { RailIconSlot, RailRowButton, RailShell } from './RailRow';

export interface WorktreeMergePillProps {
  mergeBar: {
    mergeInProgress: boolean;
    totalAhead: number;
  };
  turnBusy: boolean;
  separator?: boolean;
  onOpen: () => void;
}

export function WorktreeMergePill({
  mergeBar,
  turnBusy,
  separator = false,
  onOpen,
}: WorktreeMergePillProps): JSX.Element {
  const t = useT();
  return (
    <RailShell separator={separator}>
      <RailRowButton
        onClick={onOpen}
        style={{ color: 'var(--ink-faint)' }}
      >
        <RailIconSlot>
          {turnBusy ? (
            <BrandSpinner size={11} color="var(--accent)" />
          ) : (
            <GitMerge size={12} style={{ color: mergeBar.mergeInProgress ? 'var(--warn)' : 'var(--ink-faint)' }} />
          )}
        </RailIconSlot>
        <span
          className="min-w-0 flex-1 truncate font-medium"
          style={{ color: mergeBar.mergeInProgress ? 'var(--warn)' : 'var(--ink)' }}
        >
          {mergeBar.mergeInProgress ? t('worktreeMergeBarConflict') : t('worktreeMergeBarPending', { n: mergeBar.totalAhead })}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 font-medium" style={{ color: 'var(--accent)' }}>
          <span className="shrink-0">{t('worktreeMergeOpen')}</span>
          <RailIconSlot>
            <ChevronRight size={12} className="shrink-0" />
          </RailIconSlot>
        </span>
      </RailRowButton>
    </RailShell>
  );
}
