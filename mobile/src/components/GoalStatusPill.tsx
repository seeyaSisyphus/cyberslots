/**
 * GoalStatusPill — 手机端输入卡上方的 Goal 状态横条（桌面 Composer GoalBar 同构）。
 * 数据源 = session.runtime 投影的引擎真实 goal 状态（goal.update 事件喂值，
 * 无客户端伪造）；计时在两次引擎结算推送间本地墙钟外推，台账放模块级——
 * 切会话回来组件重挂载时 ref 归零会把基线重置成旧快照值，长回合计时回跳。
 */
import { useEffect, useState } from 'react';
import { Target } from 'lucide-react';
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useRemoteStore } from '../store/remoteStore';

/** 计时锚点台账（模块级，按 sessionId）：换目标/快照值变化 → 重置外推基线；
 *  shown 单调不回跳；goal 清掉（complete/clear）后回收条目。 */
const clockLedger = new Map<string, { objective: string; src: number; at: number; shown: number }>();

function fmtElapsedSec(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

const STATUS_KEY: Record<string, MobileMsgKey> = {
  active: 'goalPillActive',
  paused: 'goalPillPaused',
  blocked: 'goalPillBlocked',
  usageLimited: 'goalPillUsageLimited',
  budgetLimited: 'goalPillBudgetLimited',
};

export default function GoalStatusPill({ sessionId, separator = false }: { sessionId: string; separator?: boolean }): JSX.Element | null {
  const t = useT();
  const goal = useRemoteStore((s) => s.runtimeBySession[sessionId]?.goal ?? null);
  const active = goal?.status === 'active';
  const [, tick] = useState(0);

  // 本地走表：引擎只在结算点（回合边界/goal 工具调用）推 timeUsedSeconds，
  // 两次推送间按墙钟外推（桌面 GoalBar 同法）。
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  // goal 清掉后回收台账条目（pill 消失）。
  useEffect(() => {
    if (!goal) clockLedger.delete(sessionId);
  }, [sessionId, goal]);

  if (!goal) return null;

  let clock = clockLedger.get(sessionId);
  if (!clock || clock.objective !== goal.objective) {
    clock = { objective: goal.objective, src: goal.timeUsedSeconds, at: Date.now(), shown: 0 };
  } else if (clock.src !== goal.timeUsedSeconds) {
    clock = { ...clock, src: goal.timeUsedSeconds, at: Date.now() };
  }
  const extrapolated = active ? clock.src + Math.floor((Date.now() - clock.at) / 1000) : goal.timeUsedSeconds;
  clock.shown = Math.max(clock.shown, extrapolated);
  clockLedger.set(sessionId, clock);

  return (
    <div
      className="bg-bg-panel"
      style={separator ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } : undefined}
    >
      <div className="flex items-center gap-1.5 px-3 py-1.5 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          <Target size={12} style={{ color: active ? 'var(--accent)' : 'var(--ink-faint)' }} />
        </span>
        <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
          {t(STATUS_KEY[goal.status] ?? 'goalPillActive')}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px]" style={{ color: 'var(--ink-soft)' }}>
          {goal.objective}
        </span>
        <span className="shrink-0 font-mono text-[10px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
          {fmtElapsedSec(clock.shown)}
        </span>
      </div>
    </div>
  );
}
