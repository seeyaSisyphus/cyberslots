/**
 * PlanWidget — 手机端输入框上方「待办」行条（与桌面端 PlanWidget 同构）。
 * 默认收起仅展示进度（done/total），点击整行展开任务列表；右侧 X 按钮支持关闭。
 * 关闭后条目内容更新（增删改任务）时自动重新出现，逻辑与桌面完全一致。
 */
import { useState } from 'react';
import { Check, ChevronRight, X } from 'lucide-react';

import type { RemoteMessage } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { RowIconSlot } from './TurnParts';
import { planSignature, resolveVisiblePlan } from './planVisibility';

export interface PlanWidgetProps {
  sessionId: string;
  messages: RemoteMessage[];
  running: boolean;
  separator?: boolean;
  separatorBottom?: boolean;
  onDismiss?: () => void;
}

export function PlanWidget({
  sessionId,
  messages,
  running,
  separator = false,
  separatorBottom = false,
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

  const done = plan?.entries.filter((e) => e.status === 'completed').length ?? 0;
  const signature = plan ? planSignature(plan) : '';
  const dismissing = plan !== null && dismissingSig !== null && dismissingSig === signature;

  if (!plan) return null;

  return (
    <div
      className={`bg-bg-panel ${dismissing ? 'rail-row-out' : 'rail-row-in'}`}
      style={{
        borderTop: separator ? '1px solid color-mix(in srgb, var(--line) 40%, transparent)' : undefined,
        borderBottom: separatorBottom && !dismissing ? '1px solid var(--line)' : undefined,
      }}
    >
      <div className="flex items-center px-3 py-1 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        <button
          onClick={() => {
            haptics.impact('light');
            setOpen((v) => !v);
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left active:opacity-70 transition"
          aria-expanded={open}
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <ChevronRight
              size={12}
              className={`shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`}
              style={{ color: 'var(--ink-faint)' }}
            />
          </span>
          <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
            {t('todoLabel')}
          </span>
          <span className="min-w-0 flex-1" />
          <span className="shrink-0 font-mono text-[11px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
            {done}/{plan.entries.length}
          </span>
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            haptics.impact('light');
            if (dismissing) return;
            setDismissingSig(signature);
            setOpen(false);
            onDismiss?.();
            setTimeout(() => {
              dismissPlan(sessionId, signature);
              setDismissingSig(null);
            }, 210);
          }}
          title={t('todoDismissHint')}
          aria-label={t('todoDismissHint')}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded transition active:bg-bg-hover text-ink-faint active:text-ink"
        >
          <X size={12} />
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
              <div key={i} className="flex items-baseline gap-2 text-[12.5px]">
                <RowIconSlot>
                  {e.status === 'completed' ? (
                    <Check size={13} className="text-ok shrink-0" />
                  ) : e.status === 'in_progress' ? (
                    running ? (
                      <BrandSpinner size={13} className="text-accent" />
                    ) : (
                      <BrandSpinner size={13} spinning={false} className="text-ink-faint" />
                    )
                  ) : (
                    <span className="block h-2.5 w-2.5 rounded-full border border-ink-faint/50 shrink-0" />
                  )}
                </RowIconSlot>
                <span
                  className="min-w-0 flex-1 break-words leading-snug"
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
    </div>
  );
}

export default PlanWidget;
