/**
 * ChangesStatusPill — 输入框上方 rails 行条：会话存在文件变更时浮现，
 * 单行纯触发器（Trigger），整行点按直接呼起 WorkspaceFilesSheet 的变更列表。
 * 右侧 X 按钮支持关闭（rail-row-out 平滑离场）；关闭后清单真更新
 * （增删文件 / 行数变化）时自动重新出现（rail-row-in 弹入），逻辑与桌面 ChangesBar 同构。
 *
 * 样式遵循 rails 行条范式（LiveScreenPill / GoalStatusPill 同款）：
 * 20px 定宽居中图标槽（h-5 w-5）+ gap-1.5，右侧展示 +adds / −dels（真减号 U+2212）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { FileCode2 } from 'lucide-react';

import type { RemoteMessage, RemoteSessionChangeEntry } from '../rpc/protocol';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { changesDismissKey, changesEditActivity, resolveVisibleChanges } from '@shared/changesVisibility';
import { RailChevron, RailIconSlot, RailRow, RailRowButton } from './RailRow';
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
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  const signature = useMemo(() => changesDismissKey(entries, changesActivity), [entries, changesActivity]);
  const dismissing = dismissingSig !== null && dismissingSig === signature;
  // 「点击时所见的签名」以 effect 提交（渲染期写 ref 在并发渲染下可能落进
  // 被丢弃的帧）；210ms 落库窗口内出现新进展则不落旧键（与 PlanWidget 同口径）。
  const latestSignatureRef = useRef(signature);
  useEffect(() => {
    latestSignatureRef.current = signature;
  }, [signature]);
  // 离场定时器随卸载清理：窗口内切会话/行条转隐藏时不得对旧会话落库
  // （BackgroundRailPill 同款 dismissTimerRef 手法 + unmount 收尾）。
  const dismissTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
    },
    [],
  );

  if (!visible) return null;

  const count = visible.length;
  const tracked = visible.filter((c) => c.tracked !== false);
  const adds = tracked.reduce((sum, c) => sum + (c.adds || 0), 0);
  const dels = tracked.reduce((sum, c) => sum + (c.dels || 0), 0);

  const handleDismiss = (): void => {
    if (dismissing) return;
    const clickedSig = signature;
    setDismissingSig(clickedSig);
    if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null;
      // 期间已出现新进展则不落旧关闭键；仍停在点击所见快照时，以最新完整
      // 签名（清单 + 最新编辑活动）落库，不吞同回合新编辑。
      if (latestSignatureRef.current === clickedSig) dismissChanges(sessionId, latestSignatureRef.current);
      setDismissingSig(null);
    }, 210);
  };

  const handleUndoDismiss = (): void => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    dismissChanges(sessionId, '');
    setDismissingSig(null);
  };

  return (
    <SwipeRail
      onDismiss={handleDismiss}
      onUndoDismiss={handleUndoDismiss}
      dismissToastText={t('changesDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <RailRow>
        <RailRowButton
          variant="bare"
          onClick={() => {
            haptics.impact('light');
            onOpen();
          }}
        >
          <RailIconSlot>
            <FileCode2 size={12} style={{ color: 'var(--ink-soft)' }} />
          </RailIconSlot>
          <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
            {t('changesPillCount', { n: count })}
          </span>
          <span className="min-w-0 flex-1" />
          {(adds > 0 || dels > 0) && (
            <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10.5px] tabular-nums">
              {adds > 0 && <span style={{ color: 'var(--ok)' }}>+{adds}</span>}
              {dels > 0 && <span style={{ color: 'var(--err)' }}>−{dels}</span>}
            </div>
          )}
          <RailChevron />
        </RailRowButton>
      </RailRow>
    </SwipeRail>
  );
}
export default ChangesStatusPill;
