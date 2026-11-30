/**
 * ChangesStatusPill — 输入框上方 rails 行条：会话存在文件变更时浮现，
 * 单行纯触发器（Trigger），整行点按直接呼起 WorkspaceFilesSheet 的变更列表。
 * 右侧 X 按钮支持关闭（rail-row-out 平滑离场）；关闭后清单真更新
 * （增删文件 / 行数变化）时自动重新出现（rail-row-in 弹入），逻辑与桌面 ChangesBar 同构。
 *
 * 样式遵循 rails 行条范式（LiveScreenPill / GoalStatusPill 同款）：
 * 20px 定宽居中图标槽（h-5 w-5）+ gap-1.5，右侧展示 +adds / −dels（真减号 U+2212）。
 *
 * 类别图标必须与桌面 ChangesBar 同一颗（`FileDiff`，契约 49 的「按类别认行条」）：
 * 原先用 FileCode2 是「代码文件」语义，同一行条两端图形不同，用户会当成两个功能。
 */
import { useMemo } from 'react';
import { FileDiff } from 'lucide-react';

import type { RemoteMessage, RemoteSessionChangeEntry } from '../rpc/protocol';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { useRailDismiss } from '../hooks/useRailDismiss';
import { changesDismissKey, changesEditActivity, resolveVisibleChanges, summarizeChanges } from '@shared/changesVisibility';
import { RailHeaderRow } from './RailRow';
import { SwipeRail } from './SwipeRail';
import { haptics } from '../services/haptics';

export interface ChangesStatusPillProps {
  sessionId: string;
  entries: RemoteSessionChangeEntry[];
  /** 最新尾窗消息：组件内部派生编辑活动（与桌面 PlanWidget 同构，页面不算规则）。 */
  messages: RemoteMessage[];
  separator?: boolean;
  onOpen: () => void;
}

export function ChangesStatusPill({
  sessionId,
  entries,
  messages,
  separator = false,
  onOpen,
}: ChangesStatusPillProps): JSX.Element | null {
  const t = useT();
  const changesDismissed = useRemoteStore((s) => s.changesDismissed[sessionId]);
  const dismissChanges = useRemoteStore((s) => s.dismissChanges);
  const changesActivity = useMemo(() => changesEditActivity(messages), [messages]);
  const visible = useMemo(
    () => resolveVisibleChanges(entries, changesDismissed, changesActivity),
    [entries, changesDismissed, changesActivity],
  );
  // 离场态派生自「正在关闭的签名」：清单真更新或同一回合出现新编辑活动
  // （净行数不变也算）→ 离场态自动失效，行条带新进展原地弹出。
  const signature = useMemo(() => changesDismissKey(entries, changesActivity), [entries, changesActivity]);
  // 离场动画窗口与落库前的签名复核 / 撤销 / 卸载与切会话清理全部收口到共享
  // 状态机：到点仍停在点击所见快照时，以**到点时复核过的完整签名**（清单 + 最新
  // 编辑活动）落库，不吞同回合新编辑；窗口内出现新进展则不落旧键。
  const { dismissing, handleDismiss, handleUndoDismiss } = useRailDismiss({
    signature,
    resetKey: sessionId,
    onCommit: (committedKey) => dismissChanges(sessionId, committedKey),
    onUndo: () => dismissChanges(sessionId, ''),
  });

  if (!visible) return null;

  const summary = summarizeChanges(visible);
  const { activeAdds: adds, activeDels: dels, allCommitted, allIgnored, partialCommitted, hasIgnored, hasActiveTracked } = summary;
  const title = allIgnored
    ? t('wsChangesAllIgnored', { n: summary.ignoredCount })
    : allCommitted
      ? t('wsChangesAllCommitted', { n: summary.committedCount })
      : partialCommitted
        ? t('wsChangesPendingCount', { n: summary.uncommittedCount })
        : t('wsChangesCount', { n: summary.uncommittedCount });
  const showBadge = partialCommitted || (!allIgnored && hasIgnored);

  return (
    <SwipeRail
      onDismiss={handleDismiss}
      onUndoDismiss={handleUndoDismiss}
      dismissToastText={t('changesDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <RailHeaderRow
        icon={<FileDiff size={12} style={{ color: allCommitted ? 'var(--ok)' : allIgnored ? 'var(--ink-faint)' : 'var(--ink-soft)' }} />}
        title={title}
        badge={
          showBadge ? (
            <span className="flex shrink-0 items-center gap-1.5 text-[10.5px]">
              {partialCommitted && (
                <span style={{ color: 'var(--ok)' }}>· {t('wsChangesCommittedCount', { n: summary.committedCount })}</span>
              )}
              {!allIgnored && hasIgnored && (
                <span style={{ color: 'var(--ink-faint)' }}>· {t('wsChangesIgnoredCount', { n: summary.ignoredCount })}</span>
              )}
            </span>
          ) : undefined
        }
        trailing={
          hasActiveTracked && (adds > 0 || dels > 0) && (
            <div
              className={`flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums ${allCommitted || allIgnored ? 'opacity-60' : ''}`}
            >
              {adds > 0 && <span style={{ color: 'var(--ok)' }}>+{adds}</span>}
              {dels > 0 && <span style={{ color: 'var(--err)' }}>−{dels}</span>}
            </div>
          )
        }
        onClick={() => {
          haptics.impact('light');
          onOpen();
        }}
      />
    </SwipeRail>
  );
}
export default ChangesStatusPill;
