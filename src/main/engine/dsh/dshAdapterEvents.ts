/**
 * dshAdapterEvents — DSH 归一化事件（`DshNormalizedEvent`）入站路由与终态映射。
 *
 * 从 `DshAdapter.ts` 抽出 `onEvent` 主分发与 `stopReasonOf` 映射，保持适配器实例
 * 持有全部状态、路由只通过 `DshEventHost` 读取并推进状态机。
 */

import type { GoalInfo } from '@shared/types';
import {
  classifyInboundFrame,
  type CanonicalFrame,
  type DialectCensusTracker,
  type WireDecodeResult,
} from '../ir';
import { syntheticCardId } from '../toolCard';
import { DSH_SESSION_EVENT_CATALOG } from './dialect';
import type {
  DshQuestionHost,
} from './dshAdapterQuestions';
import {
  cancelDshWaterfall,
  resetDshPendingWaterfall,
  surfaceDshApproval,
  surfaceDshQuestionFlow,
} from './dshAdapterQuestions';
import type { DshCompaction } from './dshCompaction';
import { applyFollowSnapshot } from './dshFollowSnapshot';
import type { DshSubagentRuntime } from './dshSubagentRuntime';
import {
  decodeDshErrorFrame,
  decodeDshPlanUpdateFrame,
  decodeDshSessionMetaFrame,
  decodeDshSessionStatusFrame,
  decodeDshStreamDeltaFrame,
  decodeDshToolCallFrame,
  decodeDshToolResultFrame,
} from './dshWireDecoder';
import type { DshWorkflowCoordinator } from './dshWorkflowRun';
import {
  assistantChunkKeyOf,
  isObj,
  type DshDroppedImage,
  type DshImageAttachmentRef,
  type DshModelSelection,
  type DshNormalizedEvent,
  type DshTokenUsage,
} from './protocol';

/** assistant-stream 去重键台账上限（只保留最近窗口；超限丢最旧键）。 */
const DSH_STREAM_CHUNK_KEY_CAP = 4096;

const DSH_WIRE_TYPE_BY_KIND: Partial<Record<DshNormalizedEvent['kind'], string>> = {
  turnStart: 'turn/start',
  turnEnd: 'turn/end',
  assistantSettled: 'assistant/message',
  userMessage: 'user/message',
  inboxSpliced: 'agent/inbox/spliced',
  subagentCatalog: 'subagent/catalog',
  subagentSettled: 'user/message:subagent-settled',
  toolCall: 'tool/call',
  toolResult: 'tool/result',
  requestContext: 'request/context',
  goalChange: 'goal/change',
  retryScheduled: 'llm/retry',
  todoWrite: 'todo/write',
  planMode: 'plan/mode',
  compactionStart: 'compaction/start',
  compactionEnd: 'compaction/end',
  workflowRunStart: 'tool-workflow/run-start',
  workflowAgentStart: 'tool-workflow/agent-start',
  workflowAgentEnd: 'tool-workflow/agent-end',
  workflowRunEnd: 'tool-workflow/run-end',
};

/**
 * 子代理派发工具判据。DSH 的工具名**配置驱动**（`tool-subagent` 的 `toolName` 默认
 * `subagent`），出厂还并列一个 `subagent_fork`（one-shot fork 派发）—— 两者都是
 * 「派发一张子代理卡」，故按前缀族判定，与渲染层 `isSubagentDelegationTool`
 * （`name === 'subagent' || name.startsWith('subagent_')`）同口径。
 *
 * **控制面工具不算**（`send_message` / `list_agents` / `interrupt_agent`）：它们操作
 * 已存在的子代理，本身是普通工具调用，映射成任务卡会凭空多出「一张正在派发的卡」。
 */
function isSubagentToolName(name: string): boolean {
  return name === 'subagent' || name.startsWith('subagent_');
}

export interface DshEventHost {
  isDisposed(): boolean;
  feedWatchdog(): void;
  readonly dialectCensus: DialectCensusTracker;
  getLastSeq(): number;
  setLastSeq(seq: number): void;
  readonly seenStreamChunks: Set<string>;
  getExplicitModel(): boolean;
  getLiveAgentPreset(): string | undefined;
  setLiveAgentPreset(preset: string | undefined): void;
  setOptsAgentPreset(preset: string | undefined): void;
  replayEvent(evt: DshNormalizedEvent): void;
  applyGoalSnapshot(goal: GoalInfo | null): void;
  applyPlanState(active: boolean): void;
  adoptSelection(sel: DshModelSelection): void;
  emitModels(): void;
  applyContextPressure(used: number, size: number): void;
  refreshCommands(): void;
  getTurnId(): number;
  isTurnActive(): boolean;
  isCancelRequested(): boolean;
  isTurnHadError(): boolean;
  isBlockedRetryAborted?(): boolean;
  isSpontaneous(): boolean;
  flagTurnError(): void;
  openSpontaneousTurn(): void;
  getEngineTurn(): number | undefined;
  setEngineTurn(turn: number | undefined): void;
  shouldEmitIdle(): boolean;
  finishTurn(stopReason: string, backgroundKind?: 'compact' | 'goal-idle' | 'task'): void;
  stopReasonOf(evt: Extract<DshNormalizedEvent, { kind: 'turnEnd' }>): string;
  announceRetry(evt: Extract<DshNormalizedEvent, { kind: 'retryScheduled' }>): void;
  noteLiveDelta(kind: 'text' | 'thinking', attemptId: string | undefined, text: string): void;
  hasLiveAttempt(): boolean;
  clearLiveAttempt(): void;
  ensureLiveAttempt(attemptId: string): void;
  repairLiveText(text: string, thinking: string): void;
  consumeLiveUsageSeen(): boolean;
  markLiveUsageSeen(): void;
  applyUsage(usage: DshTokenUsage, turn?: number): void;
  setRouted(provider: string, model: string): void;
  setContextMax(size: number): void;
  consumePendingSteer(rpcId: string): void;
  advanceGoalRound(round: number): void;
  applyInboxSpliced(evt: Extract<DshNormalizedEvent, { kind: 'inboxSpliced' }>): void;
  readonly terminalToolCalls: Set<string>;
  holdWatchdogTool(callId: string): void;
  releaseWatchdogTool(callId: string): void;
  openSubagentCard(callId: string, name: string, args: string): void;
  attachSubagentCatalog(childId: string, label: string | undefined, mode: string, name?: string): void;
  readonly subagentRuntime: DshSubagentRuntime;
  readonly workflow: DshWorkflowCoordinator;
  isWorkflowTool(name: string): boolean;
  readonly compaction: DshCompaction;
  accountDroppedImages(dropped: DshDroppedImage[] | undefined, callId: string): void;
  cardImageDataUrls(refs: DshImageAttachmentRef[] | undefined, callId: string): string[];
  readonly questionHost: DshQuestionHost;
  applyIntent(frame: CanonicalFrame): void;
  applyDecodeResult(result: WireDecodeResult): void;
}

/** `turn/end` 的 reason → cyberslots stopReason（cancelRequested 优先）。 */
export function stopReasonOfDshTurnEnd(
  evt: Extract<DshNormalizedEvent, { kind: 'turnEnd' }>,
  cancelRequested: boolean,
  turnHadError: boolean,
  dialectCensus: DialectCensusTracker,
  applyDecodeResult: (result: WireDecodeResult) => void,
  blockedRetryAborted = false,
): string {
  if (blockedRetryAborted) return 'error';
  if (cancelRequested) return 'cancelled';
  switch (evt.reason) {
    case 'completed':
      return turnHadError ? 'error' : 'end_turn';
    case 'aborted':
      return 'cancelled';
    case 'error':
      return 'error';
    case 'max-tokens':
      return 'max_tokens';
    case 'blocked':
    case 'interrupted':
      return 'error';
    // `forked` 只由 fork 种子收口写入（源会话在 fork 边界未收尾的回合），
    // 实时回合永不发它 —— 是正常收尾，不是协议漂移。落 default 会让每次
    // fork 会话回放都记一条 `turn/end:unknown-reason` 审计噪声。
    case 'forked':
      return turnHadError ? 'error' : 'end_turn';
    default: {
      // 未知终止原因（协议漂移）：按正常收尾，证据经 IR 协议问题通道入账。
      dialectCensus.record(`turn/end:${evt.reason}`, 'unknown', evt);
      applyDecodeResult({
        intents: [],
        issues: [{ kind: 'unknown', engine: 'dsh', detail: 'turn/end:unknown-reason', raw: evt }],
      });
      return turnHadError ? 'error' : 'end_turn';
    }
  }
}

/** 分发单条归一化 DSH 会话事件。 */
export function dispatchDshEvent(host: DshEventHost, evt: DshNormalizedEvent): void {
  if (host.isDisposed()) return;
  host.feedWatchdog();
  if (evt.kind !== 'unknown') {
    host.dialectCensus.record(DSH_WIRE_TYPE_BY_KIND[evt.kind] ?? evt.kind, 'handled', evt);
  }
  const seq = 'seq' in evt ? evt.seq : undefined;
  if (seq !== undefined) {
    if (seq <= host.getLastSeq()) return;
    host.setLastSeq(seq);
  }
  // 实时 assistant-stream 帧无 seq：同一 follow item 重放时按
  // attemptId/revision/index/time 四元组去重（重复正文、重复 usage 都不得入账）。
  const chunkKey = assistantChunkKeyOf(evt);
  if (chunkKey !== undefined) {
    if (host.seenStreamChunks.has(chunkKey)) return;
    host.seenStreamChunks.add(chunkKey);
    if (host.seenStreamChunks.size > DSH_STREAM_CHUNK_KEY_CAP) {
      const oldest = host.seenStreamChunks.values().next().value;
      if (oldest !== undefined) host.seenStreamChunks.delete(oldest);
    }
  }
  switch (evt.kind) {
    case 'followSnapshot': {
      const nextSeq = applyFollowSnapshot(evt, host.getLastSeq(), host.getExplicitModel(), {
        syncAgentPreset: (projection) => {
          if (projection !== host.getLiveAgentPreset()) {
            host.setLiveAgentPreset(projection);
            host.setOptsAgentPreset(projection ?? undefined);
            host.applyIntent(decodeDshSessionMetaFrame({ agentPreset: projection ?? undefined }));
          }
        },
        replayEvent: (e) => host.replayEvent(e),
        applyGoalSnapshot: (goal) => host.applyGoalSnapshot(goal),
        applyPlanState: (active) => host.applyPlanState(active),
        emitTodos: (entries) => host.applyIntent(decodeDshPlanUpdateFrame(host.getTurnId(), entries)),
        adoptSelection: (sel) => host.adoptSelection(sel),
        emitModels: () => host.emitModels(),
        applyContextPressure: (used, size) => host.applyContextPressure(used, size),
        refreshCommands: () => host.refreshCommands(),
      });
      host.setLastSeq(nextSeq);
      return;
    }
    case 'turnStart':
      // 无 prompt 在途的回合 = 引擎自发（队列里的 followup 起跑 / 他端驱动）
      // —— 合成回合包络，UI 不装死（opencode/kimi 同族处理）。
      if (!host.isTurnActive()) host.openSpontaneousTurn();
      if (!host.getEngineTurn() && evt.turn) host.setEngineTurn(evt.turn);
      return;
    case 'turnEnd': {
      if (evt.turn && host.getEngineTurn() && evt.turn !== host.getEngineTurn()) return;
      const blocked = host.isBlockedRetryAborted?.() === true;
      if (evt.errorMessage) {
        host.flagTurnError();
        if (!blocked) {
          host.applyIntent(
            decodeDshErrorFrame({
              turnId: host.getTurnId(),
              source: 'provider',
              message: evt.errorMessage,
              ...(evt.errorCode === undefined ? {} : { code: evt.errorCode }),
            }),
          );
        }
      }
      if (host.isSpontaneous()) {
        host.finishTurn(
          blocked
            ? 'error'
            : host.isCancelRequested()
              ? 'cancelled'
              : host.isTurnHadError()
                ? 'error'
                : 'background',
          blocked ? undefined : 'task',
        );
        if (host.shouldEmitIdle()) host.applyIntent(decodeDshSessionStatusFrame('idle'));
        return;
      }
      host.finishTurn(host.stopReasonOf(evt));
      return;
    }
    case 'retryScheduled':
      host.announceRetry(evt);
      return;
    case 'textDelta':
      if (!host.isTurnActive() || host.isCancelRequested()) return;
      host.noteLiveDelta('text', evt.attemptId, evt.text);
      host.applyIntent(decodeDshStreamDeltaFrame(host.getTurnId(), 'text', evt.text));
      return;
    case 'thinkingDelta':
      if (!host.isTurnActive() || host.isCancelRequested()) return;
      host.noteLiveDelta('thinking', evt.attemptId, evt.text);
      host.applyIntent(decodeDshStreamDeltaFrame(host.getTurnId(), 'thinking', evt.text));
      return;
    case 'assistantBaseline': {
      // 重连基线 = 进程内 attempt 的累积全文：无活跃 attempt 即清账（该
      // attempt 断线期已收敛，正文交给 settlement 兜底）；换 attempt 即从空
      // 台账整段补发；同 attempt 只补本端确未显示的缺口。
      if (!evt.attemptId) {
        host.clearLiveAttempt();
        return;
      }
      host.ensureLiveAttempt(evt.attemptId);
      host.repairLiveText(evt.text, evt.thinking);
      return;
    }
    case 'assistantSettled': {
      // step 级 settlement（assistant/message）：实时帧丢档时的正文/usage 兜底。
      const liveUsageSeen = host.consumeLiveUsageSeen();
      if (evt.usage && !liveUsageSeen) host.applyUsage(evt.usage, evt.turn);
      if (!host.isTurnActive() || host.isCancelRequested()) return;
      if (!host.hasLiveAttempt()) {
        // 全程没收到实时帧（订阅晚于模型调用 / 丢档）：直接补发该 step 全文。
        if (evt.text) host.applyIntent(decodeDshStreamDeltaFrame(host.getTurnId(), 'text', evt.text));
        if (evt.thinking) host.applyIntent(decodeDshStreamDeltaFrame(host.getTurnId(), 'thinking', evt.thinking));
        return;
      }
      host.repairLiveText(evt.text, evt.thinking);
      return;
    }
    case 'userMessage': {
      // steer 确认：引擎真正消费（落库）了注入 —— requestId 对上预登记。
      if (evt.rpcId) host.consumePendingSteer(evt.rpcId);
      // 宿主后台任务结算通知（`tool-jobs`）：子代理以 one-shot 后台**作业**形态派发时
      // （`started background subagent job <jobId>`），这是它**唯一**的终态信号 ——
      // 收不到就等于那张卡永远转圈。按 summary 里的 `[status: …]` 收卡。
      if (evt.sourceKind === 'tool-jobs' && evt.sourceSummary) {
        host.subagentRuntime.settleJobNotice(evt.sourceSummary, evt.text);
      }
      // 续跑轮次推进（source.kind='goal'）：goal/change **不**随轮次提交，
      // 这是唯一的实时轮次信号。整份快照 + 新轮次发出，不触碰 status
      // （相位仍以 goal/change 为准，避免两路信号互相覆盖）。
      if (evt.goalRound !== undefined) host.advanceGoalRound(evt.goalRound);
      return;
    }
    case 'inboxSpliced': {
      host.applyInboxSpliced(evt);
      return;
    }
    case 'subagentCatalog': {
      // 子代理创建事实 → 认领先前开出的任务卡（补 childId / 模式 / v3 名字）。
      host.attachSubagentCatalog(evt.childId, evt.label, evt.mode, evt.name);
      return;
    }
    case 'subagentSettled': {
      // 子代理终态（父流上唯一可靠的终态信号）→ 收卡 + 落结果正文。
      host.subagentRuntime.settleSubagent(evt.childId, evt.summary, evt.text);
      return;
    }
    case 'toolCall': {
      // 终态已到（tool/result 先行）的 callId：迟到的 tool/call 不得重新开卡，
      // 也不得再次 hold 看门狗（hold 后可能再也等不到第二个 result）。
      if (evt.callId && host.terminalToolCalls.has(evt.callId)) return;
      // 正交在途判据（契约 247）：工具派发即入账 —— 前台工具长执行（tool_use 已发、
      // tool_result 未回）与真僵死在事件流上同形，单靠墙钟静默会把合法长任务杀掉。
      // dsh 实证：workflow 工具父回合阻塞等 run.result，扇出子代理 30 分钟零父流事件
      // → 看门狗误判僵死 → session/cancel → run.cancel() → 整场 run 作废。
      if (evt.callId) host.holdWatchdogTool(evt.callId);
      if (!host.isTurnActive() || host.isCancelRequested()) return;
      // 兜底 id 用 syntheticCardId（**跨适配器代唯一**）：`call-<turnId>-<name>` /
      // `result-<turnId>` 会在适配器代重建（局部 turnId 重计）后与历史卡逐字撞号，
      // 而消息折叠只按 toolCallId 认卡 → 新卡被并进旧卡（2026-10-02 压缩卡事故同族）。
      // 注意兜底路径**本就无配对语义**（call 与 result 的兜底形态不同名，永远配不上），
      // 故改成随机 id 不会丢任何配对能力。
      // 0.1.2 起无宿主 presenter view：卡片按原始事件派生（标题 = 工具名，
      // 正文 = 完整参数 JSON；与官方 UI 的客户端侧派生同策略）。
      const args = evt.argumentsText ?? '';
      // 子代理派发走**任务卡**（不是普通工具行）：见 openSubagentCard 的契约注释。
      if (isSubagentToolName(evt.name)) {
        host.openSubagentCard(evt.callId || syntheticCardId(`call-${evt.name}`), evt.name, args);
        return;
      }
      // 动态工作流（`workflow` 工具）走**聚合卡**：先开一张空 WorkflowCard 并登记
      // 待认领，真正的运行树由紧随其后的 `tool-workflow/*` 持久事件填充（见
      // onWorkflowRunStart 等）。标题取 `arguments.meta.name`（与 run-start.name 同源）。
      if (host.isWorkflowTool(evt.name)) {
        host.workflow.openWorkflowCard(evt.callId || syntheticCardId(`call-${evt.name}`), args);
        return;
      }
      // 标题：引擎把工具名当标题，两种形态都要展示清洗 ——
      //  ① 工具名就是整条命令行（Windows 上带 shell 包装）→ 剥包装；
      //  ② 工具名只是解释器名（实测某会话 475/475 张 execute 卡标题都是 `pwsh`）→
      //     真正的命令在引擎自己的执行包装里（`try { Invoke-Expression "<cmd>" } …`），
      //     取出来当标签，否则整屏卡面都是同一个词、完全无法分辨。
      host.applyIntent(
        decodeDshToolCallFrame({
          turnId: host.getTurnId(),
          toolCallId: evt.callId || syntheticCardId(`call-${evt.name}`),
          toolName: evt.name,
          argsText: args,
        }),
      );
      return;
    }
    case 'toolResult': {
      // 出账必须无条件且先于一切早退分支（契约 247）：漏一次 → id 永久泄漏 →
      // 守卫永久让位 → 回合收尾悬挂（只能等绝对上界兜底）。
      if (evt.callId) host.releaseWatchdogTool(evt.callId);
      // 同一 callId 的终态只落一次：重复 result 不再发卡；后续迟到的 tool/call
      // 也被上面的终态闸门挡住。
      if (evt.callId) {
        if (host.terminalToolCalls.has(evt.callId)) return;
        host.terminalToolCalls.add(evt.callId);
      }
      // 图片台账同样**无条件前置**（同一纪律）：本帧下面有三处早退 —— 回合已终结/已取消
      // （`!turnDone || cancelRequested`）、workflow 工具已认领（终态归 run-end 权威）、
      // 子代理派发回执结算 —— 它们都不落卡。若把「protocol 层丢掉的畸形图片引用」的记账
      // 留在落卡路径上，这三种帧的 dropped 就永远无人记，与「绝不静默蒸发」直接矛盾。
      // （`evt.images` 不在此列：早退时整张卡都被抑制，图片与结果正文同命运，不是图片
      //  独有的蒸发现象。）
      host.accountDroppedImages(evt.droppedImages, evt.callId);
      if (!host.isTurnActive() || host.isCancelRequested()) return;
      // 动态工作流的工具结算**不得**走通用收卡：
      //   · 已认领（run-start 到过）→ 运行树的终态由 `run-end` 权威写入，而 dsh 的
      //     `run-end` 在 finally 里先于工具结算落盘，且非 completed 一律 throw 成
      //     `isError`（cancelled 也 throw）—— 放行会把 `canceled` 覆写成 `failed`；
      //     后台模式的 "started in the background…"（isError=false）更会把刚开始的
      //     run 提前翻成 `completed`（并定格错误的 durationMs）。故**吞掉**。
      //   · 未认领（脚本校验失败 META_INVALID / 解析失败：引擎同步 throw、无 run-start）
      //     → 放行走通用收卡（如实失败），并顺手摘除滞留的 pending，否则同名重跑会
      //     被旧 pending 误认领（见 onWorkflowRunStart）。
      //  注：**不能**改成「view 仍非终态就放行」的兜底 —— 前台丢 run-end 的结果帧与
      //  后台模式的 "started…" 回执帧在适配器视角**完全同形**（view 在台账、status 非
      //  终态、runToCallId 已映射、isError 可为 false），而后台是一等路径
      //  （`enableRunInBackground` 默认 true）。既不可判，就只能一律吞；run-end 真丢帧
      if (host.workflow.handleToolResult(evt.callId, evt.isError, evt.text)) return;
      const meta = isObj(evt.meta) ? evt.meta : undefined;
      // 子代理派发的结果 = `started subagent <name>` 回执：它**不是执行结果**，
      // 必须原样留作「派发回执」（`receipt: true`），卡仍保持 in_progress 等结算通知。
      // 前台派发（`started foreground subagent…`）结果就是子代理正文，走普通卡。
      if (host.subagentRuntime.settleSubagentDispatch(evt.callId, evt.text, evt.isError)) return;
      const images = host.cardImageDataUrls(evt.images, evt.callId);
      host.applyIntent(
        decodeDshToolResultFrame({
          turnId: host.getTurnId(),
          toolCallId: evt.callId || syntheticCardId('result'),
          isError: evt.isError,
          text: evt.text,
          meta,
          images,
        }),
      );
      return;
    }
    case 'workflowRunStart':
      host.workflow.onWorkflowRunStart(evt);
      return;
    case 'workflowAgentStart':
      host.workflow.onWorkflowAgentStart(evt);
      return;
    case 'workflowAgentEnd':
      host.workflow.onWorkflowAgentEnd(evt);
      return;
    case 'workflowRunEnd':
      host.workflow.onWorkflowRunEnd(evt);
      return;
    case 'usage':
      host.markLiveUsageSeen();
      host.applyUsage(evt.usage);
      return;
    case 'requestContext':
      host.setRouted(evt.provider, evt.model);
      if (evt.contextWindow) host.setContextMax(evt.contextWindow);
      return;
    case 'approvalRequested':
      surfaceDshApproval(host.questionHost, evt);
      return;
    case 'goalChange': {
      // dsh goal 状态回流（全量快照）→ CyberSlots 的 goal.update。
      // goal=null（clear tombstone）同义于「无 goal」，直接透传 null。
      // 快照留存为适配器权威：续跑轮的 user/message 只带轮次，需在此快照上推进。
      host.applyGoalSnapshot(evt.goal);
      return;
    }
    case 'todoWrite': {
      // dsh `todo/write`（tool-todo 插件的全量待办快照）→ CyberSlots 的 plan.update。
      // 与其余 5 家引擎的 todo 工具**同构**（kimi mapTodoEntries / claude TodoWrite /
      // codex / omp / opencode 都投这一事件），故 dsh 会话的「待办」行条与它们同观感。
      //
      // **整表替换**语义（last-write-wins）：每次 write 就是完整清单，故直接整体投递，
      // **不做增量合并**；空数组 = 清空（`entries: []` 让行条自行收起，与 kimi 同解）。
      //
      // `status` 值域与 `PlanEntry` 逐字相同（pending|in_progress|completed），
      // 故无需映射（归一化层已收敛未知值到 pending、丢弃空 content 条目）。
      host.applyIntent(
        decodeDshPlanUpdateFrame(
          host.getTurnId(),
          evt.todos.map((t) => ({ content: t.content, status: t.status })),
        ),
      );
      return;
    }
    case 'planMode':
      // `plan/mode` 事件 = 引擎权威 Plan 态（/plan、/plan off、exit_plan_mode
      // 审批通过都会落一条）。与 setPlanMode 的乐观写本地是同一份模式（先本地后校准）。
      host.applyPlanState(evt.active);
      return;
    // 自动压缩的卡面（手动 /compact 的卡由 compact() 收，事件按 sourceCommandId 跳过）。
    case 'compactionStart':
      host.compaction.openAutoCompactionCard(evt);
      return;
    case 'compactionEnd':
      host.compaction.settleAutoCompactionCard(evt);
      return;
    case 'waterfallCancelled':
      cancelDshWaterfall(host.questionHost, evt.eventId);
      return;
    case 'questionRequested':
      surfaceDshQuestionFlow(host.questionHost, evt.eventId, evt.questions);
      return;
    case 'eventsReset':
      resetDshPendingWaterfall(host.questionHost);
      // $events 流断线期间的 `commands/change` 广播已丢 —— 重连即重拉命令目录
      //（官方客户端 `connection/reset` → `directory.resetConnected()` 同义）。
      // 幂等：目录没变时只是多推一条同内容 commands.update。
      host.refreshCommands();
      return;
    case 'streamError':
      // 逻辑流自身的**终结帧**（protocol.ts：impl 中途崩溃 / session-not-found）——
      // 事件流已不可信，引擎随后即使报 `turn/end{completed}` 也不该当正常收尾：
      // `stopReasonOf` 的 completed 分支读 `turnHadError`，不置位则回合被判
      // `end_turn`、重试链不启动（假正常改判的第二处缺口，对齐 opencode 的
      // `session.error` 分支）。刻意**不**标 transient：本帧同时覆盖
      // session-not-found 这类需要用户改配置的终态。
      if (host.isTurnActive()) host.flagTurnError();
      host.applyIntent(
        decodeDshErrorFrame({
          turnId: host.isTurnActive() ? host.getTurnId() : undefined,
          source: 'engine',
          code: 'event-stream-error',
          message: `dsh event stream error: ${evt.message}`,
        }),
      );
      return;
    case 'agentError':
      // 无回合位置的活体失败（api-session/error）：公告但不终结当前回合。
      host.applyIntent(decodeDshErrorFrame({ source: 'engine', message: evt.message }));
      return;
    case 'unknown': {
      const rawType = evt.frameType.replace(/^(?:event|follow|record|events|waterfall):/u, '') || evt.frameType;
      const cls = classifyInboundFrame(DSH_SESSION_EVENT_CATALOG, rawType, evt.raw, {
        census: host.dialectCensus,
        issueDetail: evt.frameType,
      });
      if (cls.result.issues.length > 0) {
        host.applyDecodeResult(cls.result);
      } else {
        host.applyDecodeResult({
          intents: [],
          issues: [{ kind: 'unknown', engine: 'dsh', detail: evt.frameType, raw: evt.raw }],
        });
      }
      return;
    }
  }
}
