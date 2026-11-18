import { useEffect, useState } from 'react';
import {
  CircleAlert,
  Pause,
  Pencil,
  Play,
  Target,
  Trash2,
} from 'lucide-react';

import { engineGoalBlockedIsTerminal, engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import { fmtElapsedClock, fmtTokens } from '@shared/format';
import { cleanGoalObjective } from '@shared/goal';
import type { GoalControlAction } from '@shared/types';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { RailHeaderRow, RailHint } from '../railRow';
import { Tip } from '../Tip';
import { GoalDeleteDialog, IconBtn } from './ComposerBars';
import { advanceGoalBarClock, clearGoalClockLedger } from './composerHelpers';

/** Goal 状态行 —— 内嵌输入框顶部的一体行条（引擎真实 goal 状态，
 *  codex thread/goal/updated 推 objective/status/usage，无客户端伪造）。 */
export function GoalBar({ sessionId, onEdit }: { sessionId: string; onEdit: (initial: string) => void }): JSX.Element | null {
  const t = useT();
  const goal = useChatStore((s) => s.goals[sessionId]);
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const isPlan = useChatStore((s) => s.ui[sessionId]?.modes.planMode === true);
  const controlGoal = useChatStore((s) => s.controlGoal);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // 暂停/继续的在途闩（与移动端 `GoalStatusPill.control` 的 `pendingAction` 同口径）：
  // `controlGoal` 不做乐观更新（goal 只由引擎 `goal.update` 事件喂），故首次点击到
  // 事件回推之间按钮仍显示旧态 —— 双击会发两次 `session.goalControl`。dsh 走斜杠命令
  // 面（`runSlashCommand('/goal pause')`，引擎可拒绝）→ 第二次失败经 store 的
  // announceSystem 落一条「⚠ Goal 操作失败」噪声（与压缩连点同型）。
  const [pendingAction, setPendingAction] = useState<GoalControlAction | null>(null);
  const runControl = (action: GoalControlAction): void => {
    if (pendingAction) return;
    setPendingAction(action);
    // controlGoal 内部已吞错（失败走 announceSystem），不会 reject → finally 必达。
    void controlGoal(action).finally(() => setPendingAction(null));
  };
  // 执行中（含投递在途）时删除确认弹窗给「同时停止当前回合」选项。
  const busy = useChatStore((s) => {
    const m = s.sessions.find((x) => x.id === sessionId);
    return m?.status === 'running' || m?.status === 'awaiting' || !!s.sending[sessionId] || !!s.dispatching[sessionId];
  });
  const [, tick] = useState(0);

  // Local ticker so the elapsed display moves between engine pushes.
  useEffect(() => {
    if (!goal || goal.status !== 'active') return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [goal]);

  // goal 清掉后回收台账条目（complete / clear 后 GoalBar 消失）。
  useEffect(() => {
    if (!goal) clearGoalClockLedger(sessionId);
  }, [sessionId, goal]);

  // codex 同款：plan 模式激活时隐藏 goal 状态（二者互斥）。
  if (!goal || isPlan) return null;

  const displaySeconds = advanceGoalBarClock(sessionId, goal);

  const paused = goal.status === 'paused';
  // 轮次进度（dsh / claude）：引擎侧自动续跑的**第几轮**。
  //   · dsh 有 maxGoalRounds → 主行「第 N 轮」、上限进 tip；
  //   · claude 来自 active_goal.iterations（通常无上限）→ 同样显示当前轮；
  //   · codex/kimi 无此字段 → null，展示退回 tokens 口径。
  // 任一字段在场即渲染（maxGoalRounds 单独在场时按 0 起算，保持旧数据兼容）。
  const goalRounds =
    goal.roundsStarted === undefined && goal.maxGoalRounds === undefined
      ? null
      : {
          started: goal.roundsStarted ?? 0,
          max: goal.maxGoalRounds,
          label: t('goalRoundCurrent', { n: goal.roundsStarted ?? 0 }),
        };
  // 仅 Claude 的 blocked 是「Stop hook 结构性失效」且其 resume 只改本地状态、
  // 不会真正重启引擎 —— 这种情况下 resume 按钮是误导，只保留 edit/delete。
  // 其它引擎的 blocked/usageLimited/budgetLimited 仍可能通过 resume 恢复
  // （如充值/重新登录后 relaunch），沿用原控制面。
  const claudeBlockedTerminal = engineGoalBlockedIsTerminal(meta?.engine) && goal.status === 'blocked';
  // 中途替换能力（与 Composer 底栏同口径：能力快照优先、未启动按引擎能力表兜底）。
  const goalLiveEdit = meta?.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(meta?.engine);
  const terminalGoal = claudeBlockedTerminal;
  const statusKey =
    goal.status === 'blocked'
      ? ('goalStatusBlocked' as const)
      : goal.status === 'usageLimited'
        ? ('goalStatusUsageLimited' as const)
        : goal.status === 'budgetLimited'
          ? ('goalStatusBudgetLimited' as const)
          : null;
  const statusLabel =
    goal.status === 'active'
      ? t('goalRunning')
      : goal.status === 'paused'
        ? `${t('goal')} · ${t('goalPause')}`
        : statusKey
          ? `${t('goal')} · ${t(statusKey)}`
          : `${t('goal')} · ${goal.status}`;

  // 计数 tip：有轮次上限（dsh）时走轮次口径；无上限（claude 的 active_goal.iterations）
  // 时主行已显示「第 N 轮」，tip 留给 token/预算 —— 否则 claude 的 tokensUsed 在整个
  // GoalBar 里没有任何出口（旧实现挂 token tip，接轮次后不能把它挤掉）。
  const goalTokenTip = `${t('goalTokensTitle', { n: fmtTokens(goal.tokensUsed) })}${goal.tokenBudget ? t('goalTokensBudget', { n: fmtTokens(goal.tokenBudget) }) : ''}`;

  return (
    <div className="border-b border-line bg-bg-panel/60">
      {/* 行条网格五槽（契约 542）：Goal 无手动隐藏，但隐藏槽 32px **仍然保留**，
          使本行右缘与其它行条贯通（旧实现用 px-3，右缘比同类向外凸出 20px）。 */}
      <RailHeaderRow
        icon={
          /* 计数 tip 按引擎口径：dsh 只给轮次（不给 token 计量），其余引擎给 tokens/预算。
              两者互斥——dsh 的 tokensUsed 恒 0，挂 token tip 会显示「已用 0 tokens」。 */
          <Tip
            content={goalRounds && goalRounds.max !== undefined ? t('goalRoundTip', { n: goalRounds.started, m: goalRounds.max }) : goalTokenTip}
            side="bottom"
          >
            <span className="inline-flex">
              <Target size={13} strokeWidth={2} />
            </span>
          </Tip>
        }
        iconTone={goal.status === 'active' ? 'text-accent' : 'text-ink-faint'}
        title={statusLabel}
        badge={
          /* 轮次进度（dsh）：续跑轮次是它的唯一进度语义，直接进主行。 */
          goalRounds ? (
            <span className="shrink-0 font-sans text-[11px] leading-[19px] tabular-nums text-ink-soft">
              {goalRounds.label}
            </span>
          ) : undefined
        }
        summary={
          <Tip content={cleanGoalObjective(goal.objective)} side="bottom">
            <span className="min-w-0 flex-1 truncate leading-[19px]">{cleanGoalObjective(goal.objective)}</span>
          </Tip>
        }
        actions={
          /* 动作簇在指标列**左侧**：Goal 计时器因此恒落 R-56，与后台任务的耗时同一条垂线
              （上一版把动作放尾标槽，把计时器推到 R-84~R-108，实测与 BackgroundRail 错开 28~52px）。 */
          <>
            {!terminalGoal &&
              (paused ? (
                <IconBtn title={t('goalResume')} disabled={pendingAction !== null} onClick={() => runControl('resume')}>
                  {pendingAction === 'resume' ? <BrandSpinner size={11} /> : <Play size={11} />}
                </IconBtn>
              ) : (
                <IconBtn title={t('goalPause')} disabled={pendingAction !== null} onClick={() => runControl('pause')}>
                  {pendingAction === 'pause' ? <BrandSpinner size={11} /> : <Pause size={11} />}
                </IconBtn>
              ))}
            {(!busy || goalLiveEdit) && (
              <IconBtn title={t('goalEdit')} onClick={() => onEdit(cleanGoalObjective(goal.objective))}>
                <Pencil size={11} />
              </IconBtn>
            )}
            <IconBtn title={t('goalDelete')} onClick={() => setDeleteOpen(true)}>
              <Trash2 size={11} />
            </IconBtn>
          </>
        }
        metrics={<span className="min-w-[4.2rem] text-right text-[11px] text-ink-faint">{fmtElapsedClock(displaySeconds * 1000)}</span>}
        trail="none"
      />
      {/* 引擎自报的「上次评估未通过」原因（claude active_goal.last_reason）：
          只在 active 时存在，属于「还在推进」的状态说明，不是 blocked 终态。
          单行截断 + Tip 看全文，避免长原因把输入区顶高。 */}
      {goal.lastReason && (
        <RailHint className="flex items-center gap-1 pb-1.5 text-[11px] leading-[16px] text-ink-faint">
          <CircleAlert size={11} className="shrink-0" />
          <span className="shrink-0">{t('goalLastReasonLabel')}</span>
          <Tip content={goal.lastReason} side="bottom" onlyOverflow delay={500}>
            <span className="min-w-0 flex-1 truncate">{goal.lastReason}</span>
          </Tip>
        </RailHint>
      )}
      <GoalDeleteDialog
        open={deleteOpen}
        sessionId={sessionId}
        objective={cleanGoalObjective(goal.objective)}
        busy={busy}
        onClose={() => setDeleteOpen(false)}
      />
    </div>
  );
}
