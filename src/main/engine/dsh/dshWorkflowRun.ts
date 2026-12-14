/**
 * dshWorkflowRun — DSH 动态工作流（`workflow` 工具 + `tool-workflow/*` 持久事件）聚合卡协调器。
 *
 * 把 `DshAdapter` 中的 workflow 视图台账、成员序号映射、run 墙钟、延迟/迟到错误与成员用量补读
 * 收口为独立纯模块化运行时，只通过 `DshWorkflowHost` 回调与父流交互。
 */

import type { WorkflowRunView } from '@shared/types';
import { settleWorkflowView } from '@shared/workflowSettle';
import { reportProtocolIssue } from '../ir';
import { buildToolContent, type TitleCleanPolicy, type ToolCardFrame } from '../toolCard';
import {
  mapWorkflowAgentState,
  workflowPhaseOf,
  workflowRunStatusFromTerminal,
  workflowViewAddUsage,
  workflowViewClone,
  workflowViewRecount,
  workflowViewSetAgentState,
  workflowViewStart,
  workflowViewUpsertAgent,
} from '../workflowView';
import { parseJsonObject } from './dshFileEdit';
import {
  dshRpc,
  isObj,
  parseSubagentDetail,
  sessionProjectionsArgs,
  SESSION_PROJECTIONS_ENDPOINT,
  strOr,
  type DshConnection,
  type DshNormalizedEvent,
  type DshSubagentDetail,
} from './protocol';

/** 无 phase 的 workflow 成员分组标题（脚本未调 `phase()` 钩子时）。 */
const WORKFLOW_PHASELESS_TITLE = 'Members';

/** 已开 workflow 卡、等待 `tool-workflow/run-start` 认领的工具调用。 */
interface DshPendingWorkflow {
  callId: string;
  name: string;
}

export interface DshWorkflowHost {
  conn: () => DshConnection | undefined;
  isDisposed: () => boolean;
  getTurnId: () => number;
  emitToolUpsert: (frame: ToolCardFrame, opts?: { cleanTitle?: TitleCleanPolicy }) => void;
  holdTool: (key: string) => void;
  releaseTool: (key: string) => void;
  registerBg: (id: string, opts: { title: string }) => void;
  settleBg: (opts: { key: string; onUnderflow: 'ignore' | 'compensate' }) => void;
  railWorkflowStart: (runId: string, name: string) => void;
  railWorkflowEnd: (runId: string, status: 'completed' | 'canceled' | 'failed') => void;
  bookChildUsage: (childId: string, detail: DshSubagentDetail, lane: 'turn-or-background' | 'background') => void;
  childTotalTokens: (childId: string) => number;
  controlTimeoutMs: number;
}

export class DshWorkflowCoordinator {
  /** 已见的 workflow 成员 childId（跨 run-end 保留）—— 防协议漂移/误认领时同一
   *  子会话既走 workflow 补读、又走普通子代理补读形成双计。 */
  readonly workflowChildIds = new Set<string>();
  /** 已在 `agent-end` 补读成功的成员（childId）：run-end 的整轮补读跳过它们。 */
  private readonly workflowUsageSettled = new Set<string>();
  /** 动态工作流台账（callId → 聚合视图）。 */
  private readonly workflowViews = new Map<string, WorkflowRunView>();
  /** 已开卡、等待 `run-start` 认领的 workflow 工具调用（按到达顺序）。 */
  private readonly pendingWorkflows: DshPendingWorkflow[] = [];
  /** runId → callId（认领结果；agent-* / run-end 据此回填视图）。 */
  private readonly workflowRunToCallId = new Map<string, string>();
  /** runId → 成员序号(memberSeq) → 成员 id（childId）。 */
  private readonly workflowMemberIds = new Map<string, Map<number, string>>();
  /** 已认领 workflow 的 callId 集合：保证 run-end/tool-result 时序不覆盖权威终态。 */
  private readonly workflowCallIds = new Set<string>();
  /** runId → run 起点墙钟（`run-start.time`）。 */
  private readonly workflowRunStartedAt = new Map<string, number>();
  /** run-end 错误终态视图暂存到结果帧到达，以补充原始错误正文（测试亦观测此表为空）。 */
  readonly workflowTerminalErrors = new Map<string, WorkflowRunView>();
  /** callId → 出生 turnId（跨回合异步 agent-end / enrichWorkflowUsage 保真）。 */
  private readonly workflowTurnIds = new Map<string, number>();
  /** 后台模式：工具结果（started in the background）先于 `run-end` 到达并放行回合继续；
   *  未结卡片必须带 `background: true`，否则跨 `turn.ended` 会触发 `tool.in-progress-at-turn-end`。 */
  private readonly backgroundCallIds = new Set<string>();

  constructor(private readonly host: DshWorkflowHost) {}

  /**
   * 开一张**动态工作流聚合卡**（`toolKind: 'workflow'`）。
   */
  openWorkflowCard(callId: string, argsText: string): void {
    if (!callId) return;
    this.workflowTurnIds.set(callId, this.host.getTurnId());
    while (this.workflowTurnIds.size > 64) {
      const oldest = this.workflowTurnIds.keys().next().value;
      if (oldest === undefined) break;
      this.workflowTurnIds.delete(oldest);
    }
    const parsed = parseJsonObject(argsText);
    const meta = isObj(parsed?.meta) ? parsed.meta : undefined;
    const name = strOr(meta?.name) ?? 'workflow';
    const description = strOr(meta?.description);
    const view = workflowViewStart(name, description);
    this.workflowViews.set(callId, view);
    this.pendingWorkflows.push({ callId, name });
    this.emitWorkflow(callId);
  }

  /**
   * `tool-workflow/run-start` → 认领待派发的 workflow 卡并把 runId 记账。
   */
  onWorkflowRunStart(evt: Extract<DshNormalizedEvent, { kind: 'workflowRunStart' }>): void {
    this.host.holdTool(`workflow-run:${evt.runId}`);
    this.host.registerBg(evt.runId, { title: evt.name });
    this.host.railWorkflowStart(evt.runId, evt.name);
    const at = this.pendingWorkflows.findIndex((p) => p.name === evt.name);
    const idx = at >= 0 ? at : 0;
    const pending = this.pendingWorkflows[idx];
    if (!pending) {
      reportProtocolIssue({ kind: 'unknown', engine: 'dsh', detail: 'workflow-run-start:unclaimed', raw: evt.runId });
      return;
    }
    this.pendingWorkflows.splice(idx, 1);
    this.workflowRunToCallId.set(evt.runId, pending.callId);
    this.workflowCallIds.add(pending.callId);
    this.workflowMemberIds.set(evt.runId, new Map());
    if (evt.time !== undefined) this.workflowRunStartedAt.set(evt.runId, evt.time);
    const view = this.workflowViews.get(pending.callId);
    if (view && evt.name) view.name = evt.name;
    this.emitWorkflow(pending.callId);
  }

  /** `tool-workflow/agent-start` → 按 phase 分组 push 成员并记账 memberSeq→childId。 */
  onWorkflowAgentStart(evt: Extract<DshNormalizedEvent, { kind: 'workflowAgentStart' }>): void {
    const callId = this.workflowRunToCallId.get(evt.runId);
    if (!callId) return;
    const view = this.workflowViews.get(callId);
    if (!view) return;
    const phase = workflowPhaseOf(view, evt.phase || WORKFLOW_PHASELESS_TITLE);
    workflowViewUpsertAgent(phase, {
      id: evt.childId,
      label: evt.label,
      ...(evt.phase === undefined ? {} : { phaseTitle: evt.phase }),
      state: 'running',
    });
    this.workflowMemberIds.get(evt.runId)?.set(evt.memberSeq, evt.childId);
    this.workflowChildIds.add(evt.childId);
    workflowViewRecount(view);
    this.emitWorkflow(callId);
  }

  /** `tool-workflow/agent-end` → 按 memberSeq 回找成员改状态。 */
  onWorkflowAgentEnd(evt: Extract<DshNormalizedEvent, { kind: 'workflowAgentEnd' }>): void {
    const callId = this.workflowRunToCallId.get(evt.runId);
    if (!callId) return;
    const view = this.workflowViews.get(callId);
    if (!view) return;
    const memberId = this.workflowMemberIds.get(evt.runId)?.get(evt.memberSeq);
    if (!memberId) return;
    workflowViewSetAgentState(view, memberId, mapWorkflowAgentState(evt.outcome));
    workflowViewRecount(view);
    this.emitWorkflow(callId);
    void this.refreshWorkflowMemberUsage(evt.runId, callId, memberId);
  }

  /** `tool-workflow/run-end` → 终态收尾并清台账（卡保留，不回收）。 */
  onWorkflowRunEnd(evt: Extract<DshNormalizedEvent, { kind: 'workflowRunEnd' }>): void {
    this.host.releaseTool(`workflow-run:${evt.runId}`);
    this.host.settleBg({ key: evt.runId, onUnderflow: 'ignore' });
    this.host.railWorkflowEnd(
      evt.runId,
      evt.stopReason === 'completed' ? 'completed' : evt.stopReason === 'cancelled' ? 'canceled' : 'failed',
    );
    const callId = this.workflowRunToCallId.get(evt.runId);
    if (!callId) {
      reportProtocolIssue({ kind: 'unknown', engine: 'dsh', detail: 'workflow-run-end:unmapped', raw: evt.runId });
      return;
    }
    const view = this.workflowViews.get(callId);
    if (view) {
      const terminal = evt.stopReason === 'completed' || evt.stopReason === 'cancelled' ? evt.stopReason : 'error';
      Object.assign(view, settleWorkflowView(view, workflowRunStatusFromTerminal(terminal)));
      if (terminal === 'error') view.error = view.error ?? 'workflow failed';
      const startedAt = this.workflowRunStartedAt.get(evt.runId);
      const runWallMs =
        startedAt !== undefined && evt.time !== undefined && evt.time > startedAt ? evt.time - startedAt : undefined;
      if (runWallMs !== undefined) {
        workflowViewAddUsage(view, { durationMs: runWallMs });
      }
      const terminalView = workflowViewClone(view);
      const awaitingResult = this.workflowCallIds.has(callId);
      if (awaitingResult) this.workflowTerminalErrors.set(callId, terminalView);
      this.emitWorkflowView(callId, terminalView);
      this.enrichWorkflowUsage(callId, terminalView, [...(this.workflowMemberIds.get(evt.runId)?.values() ?? [])], runWallMs);
    }
    this.workflowRunToCallId.delete(evt.runId);
    this.workflowMemberIds.delete(evt.runId);
    this.workflowRunStartedAt.delete(evt.runId);
    this.workflowViews.delete(callId);
  }

  /**
   * 处理 `tool/result` 对 workflow 工具卡的拦截语义：
   * - 已认领（`workflowCallIds.has(callId)`）→ 吞掉结果帧（真终态由 `run-end` 权威决定），
   *   若为错误且有迟到错误正文则原地并入终态视图，返回 `true` 表示调用方应当 return；
   * - 未认领（仍在 `pendingWorkflows`）→ 摘除 pending 与占位视图，返回 `false` 放行走通用收卡。
   */
  handleToolResult(callId: string, isError: boolean, text: string): boolean {
    const pendingIdx = this.pendingWorkflows.findIndex((p) => p.callId === callId);
    if (this.workflowCallIds.has(callId)) {
      this.workflowCallIds.delete(callId);
      const terminalView = this.workflowTerminalErrors.get(callId);
      if (terminalView && isError && text.trim()) {
        terminalView.error = text.trim();
        this.emitWorkflowView(callId, terminalView);
      }
      this.workflowTerminalErrors.delete(callId);
      if (this.workflowViews.has(callId)) {
        this.backgroundCallIds.add(callId);
        this.emitWorkflow(callId);
      }
      return true;
    }
    if (pendingIdx >= 0) {
      this.pendingWorkflows.splice(pendingIdx, 1);
      this.workflowViews.delete(callId);
    }
    return false;
  }

  clearViewsAndPending(): void {
    this.workflowViews.clear();
    this.pendingWorkflows.length = 0;
    this.workflowRunToCallId.clear();
    this.workflowMemberIds.clear();
    this.workflowCallIds.clear();
    this.workflowRunStartedAt.clear();
    this.workflowTerminalErrors.clear();
    this.workflowTurnIds.clear();
    this.backgroundCallIds.clear();
  }

  clearGenerationUsage(): void {
    this.workflowChildIds.clear();
    this.workflowUsageSettled.clear();
  }

  /** 单个 workflow 成员的用量补读（`agent-end` 触发一次；失败静默，不阻断收卡）。 */
  private async refreshWorkflowMemberUsage(runId: string, callId: string, childId: string): Promise<void> {
    const conn = this.host.conn();
    if (!conn || this.host.isDisposed()) return;
    const call = await dshRpc(
      conn,
      SESSION_PROJECTIONS_ENDPOINT,
      sessionProjectionsArgs(childId),
      this.host.controlTimeoutMs,
    ).catch(() => undefined);
    if (!call?.ok || this.host.isDisposed()) return;
    const detail = parseSubagentDetail(call.value);
    if (!detail) return;
    this.host.bookChildUsage(childId, detail, 'background');
    this.workflowUsageSettled.add(childId);
    const view = this.workflowViews.get(callId);
    if (!view) return;
    let total = 0;
    const perMember = new Map<string, number>();
    for (const id of this.workflowMemberIds.get(runId)?.values() ?? []) {
      const tokens = this.host.childTotalTokens(id);
      if (tokens <= 0) continue;
      total += tokens;
      perMember.set(id, tokens);
    }
    if (total <= 0) return;
    workflowViewAddUsage(view, { totalTokens: total, memberTokens: perMember });
    this.emitWorkflow(callId);
  }

  /** 把聚合视图作为一帧 tool.upsert 发出去。 */
  private emitWorkflow(callId: string): void {
    const view = this.workflowViews.get(callId);
    if (!view) return;
    this.emitWorkflowView(callId, view);
  }

  /** 同上，但视图由调用方给定（终态补读时原视图已随台账释放，手里只有快照）。 */
  private emitWorkflowView(callId: string, view: WorkflowRunView): void {
    const background =
      view.status === 'in_progress'
        ? this.backgroundCallIds.has(callId)
          ? true
          : undefined
        : this.backgroundCallIds.delete(callId)
          ? false
          : undefined;
    this.host.emitToolUpsert(
      {
        turnId: this.workflowTurnIds.get(callId) ?? this.host.getTurnId(),
        toolCallId: callId,
        title: view.name,
        toolKind: 'workflow',
        toolName: 'workflow',
        status: view.status,
        content: buildToolContent({
          workflow: workflowViewClone(view),
          ...(background === undefined ? {} : { background }),
        }),
      },
      { cleanTitle: 'execute-only' },
    );
  }

  /** 终态补读成员自耗 tokens：逐个成员读一次 `session/projections(childId)`。 */
  private enrichWorkflowUsage(callId: string, snapshot: WorkflowRunView, memberIds: string[], _runWallMs?: number): void {
    const conn = this.host.conn();
    const pending = memberIds.filter((id) => !this.workflowUsageSettled.has(id));
    const settleRun = (): void => {
      let total = 0;
      const perMember = new Map<string, number>();
      for (const childId of memberIds) {
        const tokens = this.host.childTotalTokens(childId);
        if (tokens <= 0) continue;
        total += tokens;
        perMember.set(childId, tokens);
      }
      if (total <= 0) return;
      workflowViewAddUsage(snapshot, { totalTokens: total, memberTokens: perMember });
      this.emitWorkflowView(callId, snapshot);
    };
    if (!conn || pending.length === 0) {
      settleRun();
      return;
    }
    void (async () => {
      const BATCH = 8;
      for (let i = 0; i < pending.length; i += BATCH) {
        const results = await Promise.all(
          pending.slice(i, i + BATCH).map(async (childId) => {
            const call = await dshRpc(
              conn,
              SESSION_PROJECTIONS_ENDPOINT,
              sessionProjectionsArgs(childId),
              this.host.controlTimeoutMs,
            ).catch(() => undefined);
            if (!call?.ok) return { childId, detail: null };
            return { childId, detail: parseSubagentDetail(call.value) };
          }),
        );
        for (const r of results) {
          if (r.detail) this.host.bookChildUsage(r.childId, r.detail, 'background');
        }
      }
      if (this.host.isDisposed()) return;
      settleRun();
    })().catch(() => undefined);
  }
}
