/**
 * historyRecovery — 把历史里的「进行中」态按调用方所有权收敛到终态的唯一纯函数。
 *
 * 从 `SessionManager.reconcilePersistedMessages` 抽出；加载期收敛与派生历史导入
 *（fork / 切引擎）共用规则骨架，但**两种调用方的执行所有权不同**，未终态工具卡
 * 有一处显式分叉（`mode`）。只认 `UnifiedMessage`，不依赖 Electron /
 * SessionManager / 适配器。
 *
 * 所有权语义：
 *  · `restart`（缺省；冷加载 / reconcilePersistedMessages）：重启后本应用**重新
 *    接管**会话。回合已正常收尾（end_turn / background / error …）却仍未见终态的
 *    工具卡，可能继续在引擎侧执行 → 保留原运行态并打 `bgFallbackSettled`（restart
 *    独有字段），既不冒充成功也不冒充取消。只有明确中止词汇（aborted / cancelled /
 *    canceled / interrupted）或回合没有 turn_end 才写 canceled。
 *  · `handover`（fork / 切引擎派生）：分支只拿到消息快照，**没有 adapter / 进程
 *    执行所有权**，之后不可能再收到任何终态帧。所有非终态工具卡一律 canceled 收口
 *    （即使该回合正常 end_turn），并同批收口工作流聚合视图 —— 否则分支会永久转圈。
 *    本模式不写 `bgFallbackSettled`。
 *  · 无 turn_end / 中止词汇在两种模式下都收敛为 canceled；permission / ask_user、
 *    plan、streaming 与已终态工作流分叉的规则两种模式相同。
 *
 * 返回语义：无改动时原样返回入参（同一引用）；有改动时写时复制 —— 不改入参数组、
 * 源消息或嵌套对象。幂等：收敛后的结果再跑一遍不会命中。
 */

import type { UnifiedMessage } from '@shared/types';
import { CANCELLED_INTERACTION_OPTION_ID, survivesAppRestart } from '@shared/interactionPolicy';
import { healWorkflowCardMessage, isTerminalToolStatus } from '@shared/workflowSettle';

/** 派生 / 冷加载的恢复模式：执行所有权不同，未终态工具卡的结局也不同。
 *  · restart = 本应用重新接管，正常收尾的未终态卡保留 in_progress + bgFallbackSettled；
 *  · handover = 派生分支没有 adapter，所有非终态卡必须 canceled。 */
export type HistoryRecoveryMode = 'restart' | 'handover';

export interface HistoryRecoveryOptions {
  /** 缺省 'restart'（保持原有冷加载语义）。 */
  mode?: HistoryRecoveryMode;
}

/** 引擎「回合被中止/取消」的 stopReason 词汇（pi 'aborted'、omp/codex 'cancelled'、
 *  claude 'interrupted'；'canceled' 为已见拼写变体）。只有这些才允许把未终态工具卡
 *  收敛成 canceled。 */
const ABORT_STOP_REASONS = new Set(['aborted', 'cancelled', 'canceled', 'interrupted']);

/** 是否仍有「引擎可能仍在执行」的工具卡：未终态，且不是已判「结果未知」的恢复卡
 *  （bgFallbackSettled = 回合正常收尾但没等到终态，本应用已如实标记，不再拥有在途
 *  产出，可安全挂起适配器）。仅用于 restart 语义的常驻会话。 */
export function hasUnsettledToolCards(messages: readonly UnifiedMessage[]): boolean {
  return messages.some((m) => m.kind === 'tool_call' && !isTerminalToolStatus(m.status) && !m.content?.bgFallbackSettled);
}

export function recoverInterruptedMessages(
  messages: UnifiedMessage[],
  opts?: HistoryRecoveryOptions,
): UnifiedMessage[] {
  const mode = opts?.mode ?? 'restart';
  let changed = false;
  // 每个回合的收尾方式（同一 turnId 取最后一条 turn_end）。
  const stopByTurn = new Map<number, string>();
  for (const m of messages) if (m.kind === 'turn_end') stopByTurn.set(m.turnId, m.stopReason);
  const out = messages.map((m) => {
    if (m.kind === 'tool_call' && !isTerminalToolStatus(m.status)) {
      const stopReason = stopByTurn.get(m.turnId);
      // 宿主自有的跨引擎子代理卡（`xagent:<taskId>`）在进程退出后子会话已释放，重启后绝无后续帧；
      // 即使父回合已 normal `turn_end` 也必须在 restart 时直接收敛为 canceled，并摘除活跃 ids/background。
      const isHostDeadTask = m.toolCallId.startsWith('xagent:');
      // 无 turn_end = 回合未完就被进程退出打断；明确中止词汇 = 用户/引擎取消。
      // handover：分支没有 adapter / 执行所有权，无论回合是否正常收尾都不会再有
      // 终态帧 —— 一律 canceled，绝不留下永久转圈的卡。
      if (mode === 'handover' || isHostDeadTask || stopReason === undefined || ABORT_STOP_REASONS.has(stopReason)) {
        changed = true;
        const prevSub = m.content?.subagent;
        const content =
          isHostDeadTask && (m.content?.background || prevSub?.ids?.length)
            ? {
                ...m.content,
                ...(m.content?.background ? { background: false } : {}),
                ...(prevSub?.ids?.length ? { subagent: { ...prevSub, ids: [] } } : {}),
              }
            : m.content;
        // 被重启打断 ≠ 工具真的报错：用 canceled 与 failed 区分（灰色而非红色）。
        // proposed（omp 两阶段编辑预览待确认）重启后同样永无后续 → 收敛。
        const canceled = { ...m, status: 'canceled' as const, ...(content !== m.content ? { content } : {}) };
        return healWorkflowCardMessage(canceled) ?? canceled;
      }
      // restart：回合正常收尾、工具卡却没等到终态（后台任务跨回合存活 / 引擎漏发
      // 终态帧）→ 保留 running，仅用既有 bgFallbackSettled 标记「本应用未收到终态，
      // 执行可能仍在引擎侧继续」—— 不得显示成功，也不得显示取消。
      if (m.content?.bgFallbackSettled) return m;
      changed = true;
      return { ...m, content: { ...(m.content ?? {}), bgFallbackSettled: true } };
    }
    // 工作流卡的历史分叉：消息已是终态、聚合视图却仍停在途 / 成员仍 running。
    // 判据与结局映射全在 `@shared/workflowSettle`，幂等。
    if (m.kind === 'tool_call') {
      const healed = healWorkflowCardMessage(m);
      if (healed) {
        changed = true;
        return healed;
      }
    }
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) {
      // restart / handover 都没有可回传回答的通道：无论前台/后台一律 __cancelled__。
      // 判据统一走 shared interactionPolicy（live 模式才可能存活，冷加载永远不满足）。
      if (survivesAppRestart(m, { mode })) return m;
      changed = true;
      return { ...m, answeredOptionId: CANCELLED_INTERACTION_OPTION_ID };
    }
    if (m.kind === 'plan' && m.entries.some((e) => e.status === 'in_progress')) {
      changed = true;
      return {
        ...m,
        entries: m.entries.map((e) => (e.status === 'in_progress' ? { ...e, status: 'pending' as const } : e)),
      };
    }
    if ((m.kind === 'text' || m.kind === 'thinking') && m.streaming) {
      changed = true;
      return { ...m, streaming: false };
    }
    return m;
  });
  return changed ? out : messages;
}
