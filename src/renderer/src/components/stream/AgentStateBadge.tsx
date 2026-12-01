/**
 * AgentStateBadge — 桌面流内核的「子代理状态徽标」（大窗 header，从
 * `SubagentTranscript.tsx` 逐字搬出）。
 *
 * 子代理状态徽标（大窗 header）——「执行中 / 已完成 / 失败 / 已取消」一眼可辨。
 *
 *  词汇与卡头 `statusText`、agent 行状态图标**同一套** `WorkflowAgentState`
 *  （`queued | running | done | failed | cancelled`），文案复用 `workflowAgent*`
 *  既有键 —— 不另造第二套状态口径（否则卡上写「运行中」、大窗写别的，同一事实两说）。
 *
 *  进行态给品牌星芒脉冲（与卡头 `activity-text` 流光同语义的紧凑替代：header 只有
 *  单行高度，流光需要 `data-text` 复制层，在胶囊里反而糊成一团）。
 *
 * 状态来源必须经 `@shared/agentState` 的 `agentStateOfToolStatus` 归一（卡级
 * `ToolCallStatus` → 上面这套五态词汇，契约 343）—— 本件只认五态、**不猜状态**：
 * 未知 / 缺省（`undefined`）由调用点不渲染徽标（`SubagentTranscriptModal` 的
 * `status &&` 守卫），不得退化成「按正文猜一个词」（设计 Step 12 风险项）。
 *
 * 本件不 import 任何宿主组件、store（依赖方向由 `test/streamKernel.imports.test.ts`
 * 守门，设计 §3.5）—— 文案走端内 i18n 的既有 `workflowAgent*` 键。
 */
import { CircleAlert, CircleCheck, CircleSlash } from 'lucide-react';

import type { WorkflowAgentState } from '@shared/types';

import { BrandSpinner } from '../brand';
import { useT } from '../../i18n';

export function AgentStateBadge({ state }: { state: WorkflowAgentState }): JSX.Element {
  const t = useT();
  if (state === 'running' || state === 'queued') {
    return (
      <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent ring-1 ring-accent/25">
        <BrandSpinner size={10} spinning={state === 'running'} />
        {state === 'running' ? t('workflowAgentRunning') : t('workflowAgentQueued')}
      </span>
    );
  }
  const done = state === 'done';
  const failed = state === 'failed';
  return (
    <span
      className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
        done ? 'subagent-done-avatar' : failed ? 'bg-err/10 text-err' : 'bg-bg-hover text-ink-faint'
      }`}
    >
      {done ? <CircleCheck size={11} /> : failed ? <CircleAlert size={11} /> : <CircleSlash size={11} />}
      {done ? t('workflowAgentDone') : failed ? t('workflowAgentFailed') : t('workflowAgentCancelled')}
    </span>
  );
}
