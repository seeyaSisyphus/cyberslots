/**
 * PlanWidget — 手机端输入框上方「待办」行条（与桌面端 PlanWidget 同构）。
 * 默认收起仅展示进度（done/total），点击整行展开任务列表；右侧 X 按钮支持关闭。
 * 关闭记录完整键 = 清单签名@关闭时回合号（snooze 语义，与桌面一致）：同回合
 * 内容不变保持隐藏；待办真更新（增删改条目/状态翻转）或新回合起跑后自动重新出现。
 */
import { useEffect, useRef } from 'react';
import { Circle, CircleCheck, ListTodo } from 'lucide-react';
import { RailHeaderRow } from './RailRow';
import { SwipeRail } from './SwipeRail';
import type { RemoteMessage } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { useRailDismiss } from '../hooks/useRailDismiss';
import { useRailExpanded } from '../hooks/useRailExpanded';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { latestTurnId, planDismissKey, planSignature, resolveVisiblePlan } from '@shared/planVisibility';

/** 端内协议类型派生：shared 真源只依赖最小结构，不引入移动端协议类型。 */
type RemotePlanMsg = Extract<RemoteMessage, { kind: 'plan' }>;

export interface PlanWidgetProps {
  sessionId: string;
  messages: RemoteMessage[];
  running: boolean;
  separator?: boolean;
  onDismiss?: () => void;
}

export function PlanWidget({
  sessionId,
  messages,
  running,
  separator = false,
  onDismiss,
}: PlanWidgetProps): JSX.Element | null {
  const t = useT();
  const planDismissed = useRemoteStore((s) => s.planDismissed[sessionId]);
  const dismissPlan = useRemoteStore((s) => s.dismissPlan);
  const plan = resolveVisiblePlan(messages, running, planDismissed);
  // 关闭键在离场动画末尾才落库，届时需用最新清单复核；回合号则锁定在点击瞬间。
  const latestRef = useRef<{ plan: RemotePlanMsg | null; messages: RemoteMessage[] }>({ plan: null, messages: [] });
  const clickedTurnIdRef = useRef(0);
  useEffect(() => {
    latestRef.current = { plan, messages };
  }, [plan, messages]);

  const done = plan?.entries.filter((e) => e.status === 'completed').length ?? 0;
  // 空签名 = 当前无待办：共享状态机对空签名不进入离场态、不落库。
  const signature = plan ? planSignature(plan) : '';
  // 离场态派生自「正在关闭的签名」：点击 X 记录当前待办签名并播 rail-row-out；
  // 离场窗口内待办若真更新（签名变化）→ 离场态自动失效，行条带新内容原地弹出。
  // 落库复核 / 撤销 / 卸载与切会话清理全部收口到共享状态机。
  const { dismissing, handleDismiss, handleUndoDismiss } = useRailDismiss({
    signature,
    resetKey: sessionId,
    // 点击瞬间的同步副作用：记录关闭键上下文并通知宿主（展开偏好不在这里改写）。
    onBeforeDismiss: () => {
      clickedTurnIdRef.current = latestTurnId(latestRef.current.messages);
      onDismiss?.();
    },
    // 到点用最新 plan 复核，但回合号必须保持点击时快照：窗口内新回合起跑应让行条复活。
    resolveCommitKey: (clickedSig) => {
      const { plan: latestPlan } = latestRef.current;
      if (!latestPlan || planSignature(latestPlan) !== clickedSig) return null;
      return planDismissKey(latestPlan, clickedTurnIdRef.current);
    },
    onCommit: (committedKey) => dismissPlan(sessionId, committedKey),
    onUndo: () => dismissPlan(sessionId, ''),
  });
  // 展开态是用户交互偏好（默认收起），按 session 持久化；离场只是临时抑制，不写偏好。
  const { open, toggle } = useRailExpanded({ sessionId, railId: 'plan', suppressed: dismissing });

  if (!plan) return null;

  return (
    <SwipeRail
      onDismiss={handleDismiss}
      onUndoDismiss={handleUndoDismiss}
      dismissToastText={t('todoDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <RailHeaderRow
        icon={<ListTodo size={12} />}
        iconClassName="text-ink-faint"
        title={t('todoLabel')}
        trailing={
          <span className="shrink-0 font-mono text-[11px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
            {done}/{plan.entries.length}
          </span>
        }
        expanded={open}
        onClick={() => {
          haptics.impact('light');
          toggle();
        }}
      />
      {/* 原地展开：使用 collapsible 机制实现平滑动画过渡 */}
      <div className={`collapsible ${open ? 'open' : ''}`}>
        <div>
          <div
            className="border-t px-3 py-2 max-h-40 overflow-y-auto overscroll-contain space-y-1.5"
            style={{ borderColor: 'color-mix(in srgb, var(--line) 50%, transparent)' }}
          >
            {plan.entries.map((e, i) => (
              <div key={i} className="flex items-start gap-1.5 py-0.5 text-[12px]">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                  {e.status === 'completed' ? (
                    <CircleCheck size={13} className="shrink-0 text-ink-faint" />
                  ) : e.status === 'in_progress' ? (
                    running ? (
                      <BrandSpinner size={13} className="shrink-0 text-accent" />
                    ) : (
                      <BrandSpinner size={13} spinning={false} className="shrink-0 text-ink-faint" />
                    )
                  ) : (
                    <Circle size={13} className="shrink-0 text-ink-faint" />
                  )}
                </span>
                <span
                  className="min-w-0 flex-1 break-words leading-5"
                  style={{
                    color: e.status === 'completed' ? 'var(--ink-soft)' : 'var(--ink)',
                    fontWeight: e.status === 'in_progress' ? 500 : undefined,
                  }}
                >
                  {e.content}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </SwipeRail>
  );
}

export default PlanWidget;
