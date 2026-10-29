/**
 * PlanWidget — 手机端输入框上方「待办」行条（与桌面端 PlanWidget 同构）。
 * 默认收起仅展示进度（done/total），点击整行展开任务列表；右侧 X 按钮支持关闭。
 * 关闭记录完整键 = 清单签名@关闭时回合号（snooze 语义，与桌面一致）：同回合
 * 内容不变保持隐藏；待办真更新（增删改条目/状态翻转）或新回合起跑后自动重新出现。
 */
import { useRef, useState } from 'react';
import { ChevronRight, Circle, CircleCheck, ListTodo } from 'lucide-react';
import { SwipeRail } from './SwipeRail';
import type { RemoteMessage } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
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
  const [open, setOpen] = useState(false);
  // 离场态派生自「正在关闭的签名」：点击 X 记录当前待办签名并播 rail-row-out；
  // 210ms 窗口内待办若真更新（签名变化）→ 离场态自动失效，行条带新内容原地弹出。
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  // 关闭键在动画末尾（210ms 后）才落库，届时需用最新数据计算 —— 闭包里的
  // plan/messages 是点击瞬间的快照，这里持 ref 每渲染刷新锚点。
  const latestRef = useRef<{ plan: RemotePlanMsg | null; messages: RemoteMessage[] }>({ plan: null, messages: [] });
  latestRef.current = { plan, messages };

  const done = plan?.entries.filter((e) => e.status === 'completed').length ?? 0;
  const signature = plan ? planSignature(plan) : '';
  const dismissing = plan !== null && dismissingSig !== null && dismissingSig === signature;

  if (!plan) return null;

  const handleDismiss = (): void => {
    if (dismissing) return;
    const clickedSig = signature;
    setDismissingSig(clickedSig);
    setOpen(false);
    onDismiss?.();
    setTimeout(() => {
      setDismissingSig(null);
      const { plan: latestPlan, messages: latestMessages } = latestRef.current;
      if (!latestPlan || planSignature(latestPlan) !== clickedSig) return;
      dismissPlan(sessionId, planDismissKey(latestPlan, latestTurnId(latestMessages)));
    }, 210);
  };

  const handleUndoDismiss = (): void => {
    dismissPlan(sessionId, '');
    setDismissingSig(null);
  };

  return (
    <SwipeRail
      onDismiss={handleDismiss}
      onUndoDismiss={handleUndoDismiss}
      dismissToastText={t('todoDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <div className="flex min-h-[34px] items-center px-3 py-1.5 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setOpen((v) => !v);
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left active:bg-ink/[0.04] active:opacity-90 transition rounded-lg"
          aria-expanded={open}
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
            {running ? <BrandSpinner size={12} color="var(--accent)" /> : <ListTodo size={12} />}
          </span>
          <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
            {t('todoLabel')}
          </span>
          <span className="min-w-0 flex-1" />
          <span className="shrink-0 font-mono text-[11px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
            {done}/{plan.entries.length}
          </span>
          <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
            <ChevronRight
              size={12}
              className={`shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`}
            />
          </span>
        </button>
      </div>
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
