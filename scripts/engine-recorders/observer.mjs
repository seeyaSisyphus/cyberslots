/**
 * engine-wire-recorder 场景观察器、两段式阶段驱动与事件断言。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EngineWireRecorderError,
  RecorderErrorCode,
  SCENARIO_ACTIVITY_TIMEOUT_MS,
  STATUSLESS_FAILURE_ENGINES,
  TRAILING_SETTLE_MS,
  acceptedCancelStates,
  backgroundScenarioLifecycle,
} from './constants.mjs';

let registeredScenarioDefinitions = {};
export function registerScenarioDefinitions(defs) {
  registeredScenarioDefinitions = defs;
}
function getScenarioDefinitions() {
  return registeredScenarioDefinitions;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** pi 手动压缩的前提：至少两个 user-message span 且总估算超过 keepRecentTokens(20k)；
 *  单轮短会话会被引擎判 "session too small"。这里补一段 filler 回合构造可压缩历史。 */
const PI_COMPACT_FILLER = Array.from(
  { length: 1800 },
  (_, index) =>
    `Context filler ${index + 1}: routine diagnostic note preserving workspace state for compaction coverage.`,
).join('\n');

/** 有原生命令目录的引擎（能力面 commandCatalog = native）：basic-turn 必须投非空 commands.update。 */
const COMMAND_CATALOG_RECORDED_ENGINES = new Set(['opencode', 'omp', 'dsh', 'pi']);

/**
 * 作答时机（声明式）：默认 immediate 保持既有场景行为。
 *   · immediate        —— 收到 permission.request 后微任务作答（原行为）；
 *   · after-tool-end   —— 等对应 tool.upsert 终态才作答；工具已先结束时，pending 到达即答；
 *   · after-turn-end   —— 等该请求所属 turn.ended 才作答；回合已先结束时，pending 到达即答。
 * 非 immediate 一律只在真实生命周期检查点触发，绝不「微任务恒秒答」。
 */
const ANSWER_TIMINGS = new Set(['immediate', 'after-tool-end', 'after-turn-end']);

function normalizeAnswerTiming(value) {
  return typeof value === 'string' && ANSWER_TIMINGS.has(value) ? value : undefined;
}

/** 显式 options > scenario 定义（options/extras/顶层）> 默认 immediate。 */
function resolveAnswerTiming(scenario, options) {
  const definition = getScenarioDefinitions()[scenario];
  const candidates = [
    options?.answerTiming,
    options?.options?.answerTiming,
    options?.extras?.answerTiming,
    definition?.answerTiming,
    definition?.options?.answerTiming,
    definition?.extras?.answerTiming,
  ];
  for (const candidate of candidates) {
    const timing = normalizeAnswerTiming(candidate);
    if (timing !== undefined) return timing;
  }
  return 'immediate';
}

/**
 * 场景观察器：三引擎共用的事件断言台账 + 自动作答。
 * 只消费公开 EngineEvent；自动作答只调公开 `answerPermission`，不碰适配器私有态。
 */
export function createScenarioObserver(scenario, engine, options = {}) {
  const TERMINAL_BG_STATUSES = new Set(['completed', 'failed', 'canceled', 'lost']);
  const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'canceled']);
  const answerTiming = resolveAnswerTiming(scenario, options);
  /**
   * 是否接受 `session.meta.patch.engineSessionId` 作为会话锚点兜底。
   *
   * 只有**延迟落盘**引擎需要：pi 的 CLI 到首条消息才创建 `.jsonl`，`start()` 按纪律
   * 不暴露未落盘的 id，锚点只能从随后那条 `session.meta` 补丁取。无差别放开会让
   * 其它引擎「`start()` 该回 id 却回归成空串」的故障被这条兜底掩盖，故按引擎白名单。
   */
  const allowMetaSessionId = engine === 'pi';
  const report = {
    scenario,
    started: 0,
    ended: 0,
    endTurn: 0,
    cancelled: 0,
    interrupted: 0,
    lastStop: undefined,
    errors: 0,
    /** 每条 error 事件的**标识级**摘要（source/status/码），只用于失败原因诊断： */
    errorDigests: [],
    permissions: 0,
    approvals: 0,
    questions: 0,
    toolCards: [],
    /** 脱敏子代理卡视图（按 toolCallId 归并最新态，绝不保留正文/参数文本）。 */
    subagentCards: [],
    /** `subagent` / `subagent-stats` 后台任务收敛超时标记（绝不静默丢弃 waitForBackgroundSettled 返回值）。 */
    backgroundDrainTimedOut: false,
    planModeAcks: 0,
    planOutput: false,
    steerAccepted: false,
    /** session.started 带出的引擎会话 id（resume 场景用它接第二段）。 */
    engineSessionId: undefined,
    /** 两段式场景的边界（帧数），写进 snapshot.json 供回放切片。 */
    phases: undefined,
    /** 后台任务账本：事件次数 / 出现过的 active 任务数（background 场景用）。 */
    backgroundTasks: 0,
    backgroundActive: 0,
    backgroundOpenCount: 0,
    usageSamples: [],
    usageViolationCount: 0,
    journeyStages: undefined,
    lifecycleEvents: [],
    activity: false,
    answerErrors: [],
    /** 能力探针证据（capability-probe / steer-ack / steer-cancel / question 的自由文本回填）。 */
    inFlightUsageSample: undefined,
    usageUpdates: 0,
    goalUpdates: 0,
    swarmUpdates: 0,
    towerUpdates: 0,
    commandsUpdates: 0,
    thinkingUpdates: 0,
    steerConfirmed: 0,
    steerCancelled: 0,
    steerCancelResult: undefined,
    /** steer 场景的协议画像（由 recorder 从适配器 facet 注入；selftest 可缺省）。 */
    steerProfile: undefined,
    /** 本次注入的 steer messageId（G1「未知 id」判据）。 */
    steerMessageId: undefined,
    /** steer 关键事件 + 回合收尾的相对顺序轨迹（有界）。 */
    steerTurnTrace: [],
    /** 非并发回合倒置（G1 `turn.ended-order-inversion` 的录制侧证据）。 */
    steerTurnOrderProblems: [],
    steerCancelReasons: [],
    steerUnknownIds: [],
    /** 双轨场景证据：注入 steer 时确有前台工具/后台任务在跑。 */
    steerToolSeen: false,
    steerBackgroundSeen: false,
    /** 最近一次运行期 session.status（正常 dispose 不覆盖；steer 场景收尾必须 idle）。 */
    lastStatus: undefined,
    controlPlane: undefined,
    forked: undefined,
    freeTextNotes: [],
    choiceQuestionCards: 0,
    lastObservedModelId: undefined,
    modelUpdates: [],
    modelSwitchProbe: undefined,
    answerTiming,
  };
  const answered = new Set();
  /** 已到 permission.request、但按 answerTiming 尚未到检查点的请求（只答一次）。 */
  const deferredAnswers = new Map();
  /** 已终态的工具卡 id：Order B（tool_call ended 先到）在 pending 到达时据此立即放行。 */
  const terminalToolCallIds = new Set();
  /** 已结束的回合 id：after-turn-end 的补答判据。 */
  const endedTurnIds = new Set();
  /** 已记录的子代理卡片（按 toolCallId 归并最新态，同步写入 report.subagentCards）。 */
  const subagentCardsByCallId = new Map();
  /** 仅供内存旁路使用的子代理 conversationId / transcript 文件路径（绝不序列化进报告或快照）。 */
  const internalSubagentChildIds = new Set();
  const internalSubagentSessionFiles = new Set();
  const safeChildIdRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const safeBrainTranscriptRe =
    /[\\/]brain[\\/][A-Za-z0-9_.-]{1,64}[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/;
  const noteSubagentSessionFile = (rawPath) => {
    if (typeof rawPath !== 'string') return;
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.split(/[\\/]/).includes('..')) return;
    if (!safeBrainTranscriptRe.test(trimmed)) return;
    internalSubagentSessionFiles.add(trimmed);
  };
  let latestBackgroundAlive = 0;
  const syncSubagentCards = () => {
    report.subagentCards.length = 0;
    report.subagentCards.push(...subagentCardsByCallId.values());
  };
  const hasInProgressSubagentCard = () =>
    [...subagentCardsByCallId.values()].some(
      (card) => typeof card?.status === 'string' && !TERMINAL_TOOL_STATUSES.has(card.status),
    );
  const noteSubagentChildIds = (event) => {
    const tIds = event?.content?.subagent?.transcriptIds;
    if (Array.isArray(tIds)) {
      for (const id of tIds) {
        if (typeof id === 'string' && safeChildIdRe.test(id)) internalSubagentChildIds.add(id);
      }
    }
    noteSubagentSessionFile(event?.content?.subagent?.sessionFile);
    noteSubagentSessionFile(event?.content?.sessionFile);
    const textCandidate = event?.content?.text;
    if (typeof textCandidate === 'string' && textCandidate.includes('conversationId')) {
      for (const m of textCandidate.matchAll(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/gi)) {
        if (m[1]) internalSubagentChildIds.add(m[1]);
      }
    }
  };
  const rememberBounded = (set, id) => {
    if (id === undefined || id === null) return;
    set.delete(id);
    set.add(id);
    while (set.size > 256) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  };
  const pushSteerTrace = (entry) => {
    report.steerTurnTrace.push(entry);
    while (report.steerTurnTrace.length > 256) report.steerTurnTrace.shift();
  };
  const openTurnIds = new Set();
  const endedTurnIdsForOrder = new Set();
  let endedHighWater;
  const noteTurnOrder = (event) => {
    if (event.type === 'turn.started') {
      openTurnIds.add(event.turnId);
      pushSteerTrace({ type: event.type, turnId: event.turnId, origin: event.origin });
      return;
    }
    if (event.type !== 'turn.ended') return;
    if (endedTurnIdsForOrder.has(event.turnId)) return;
    const higherEnded = endedHighWater !== undefined && event.turnId < endedHighWater;
    if (higherEnded) {
      const higherEntry = [...report.steerTurnTrace]
        .reverse()
        .find((item) => item.type === 'turn.ended' && item.turnId === endedHighWater);
      const concurrent = higherEntry?.openAtEnd?.includes(event.turnId) === true;
      const background =
        event.stopReason === 'background' || higherEntry?.stopReason === 'background';
      if (!concurrent && !background) {
        report.steerTurnOrderProblems.push({
          turnId: event.turnId,
          endedHighWater,
          stopReason: event.stopReason,
        });
      }
    }
    // 在删除本回合前，把仍打开的低回合记入该收尾快照（真并发后台证据）。
    const openLower = [...openTurnIds].filter((turnId) => turnId < event.turnId);
    openTurnIds.delete(event.turnId);
    endedTurnIdsForOrder.add(event.turnId);
    endedHighWater = endedHighWater === undefined ? event.turnId : Math.max(endedHighWater, event.turnId);
    pushSteerTrace({ type: event.type, turnId: event.turnId, stopReason: event.stopReason, openAtEnd: openLower });
  };
  const activeBgTaskIds = new Set();
  let answerer;
  let waiters = [];
  let conditionWaiters = [];
  let lifecycleRevision = 0;
  const flushConditionWaiters = () => {
    for (let i = conditionWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = conditionWaiters[i];
      if (!waiter.predicate()) continue;
      conditionWaiters.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(true);
    }
  };
  const waitUntil = (predicate, timeoutMs) => {
    if (predicate()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = { predicate, resolve, timer: undefined };
      waiter.timer = setTimeout(() => {
        conditionWaiters = conditionWaiters.filter((item) => item !== waiter);
        resolve(predicate());
      }, timeoutMs);
      conditionWaiters.push(waiter);
    });
  };
  const markActivity = () => {
    report.activity = true;
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  };
  /** 只答一次：登记在 answered，微任务里调公开 answerPermission（不抢在登记完成之前）。 */
  const scheduleAnswer = (event) => {
    if (answered.has(event.requestId)) return;
    answered.add(event.requestId);
    queueMicrotask(() => {
      try {
        answerer?.(event);
      } catch (err) {
        report.answerErrors.push(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };
  const flushDeferredAnswers = (predicate) => {
    for (const [requestId, event] of [...deferredAnswers]) {
      if (!predicate(event)) continue;
      deferredAnswers.delete(requestId);
      scheduleAnswer(event);
    }
  };
  const emit = (event) => {
    if (scenario === 'background') {
      report.lifecycleEvents.push(event);
      lifecycleRevision += 1;
    }
    // 后台账本证据：适配器直连录制（无 SessionManager）看不到 `background.tasks`
    // 全量快照，看到的是引擎侧增量 —— `background.status{alive}` 与
    // `background.task.upsert/settled`。三者任一都算「后台通道被点亮」。
    if (event?.type === 'background.status') {
      report.backgroundTasks += 1;
      const aliveCount =
        typeof event.alive === 'number' && Number.isFinite(event.alive) ? Math.max(0, event.alive) : 0;
      const pendingCount =
        typeof event.pending === 'number' && Number.isFinite(event.pending) ? Math.max(0, event.pending) : 0;
      latestBackgroundAlive = aliveCount + pendingCount;
      if (aliveCount > 0 || pendingCount > 0) {
        report.backgroundActive += 1;
        report.steerBackgroundSeen = true;
      }
    } else if (event?.type === 'background.task.upsert') {
      report.backgroundTasks += 1;
      report.backgroundActive += 1;
      report.steerBackgroundSeen = true;
      const taskId = event.task?.id;
      if (typeof taskId === 'string' && taskId) {
        if (TERMINAL_BG_STATUSES.has(event.task?.status)) activeBgTaskIds.delete(taskId);
        else activeBgTaskIds.add(taskId);
      }
    } else if (event?.type === 'background.task.settled') {
      report.backgroundTasks += 1;
      if (typeof event.taskId === 'string' && event.taskId) {
        activeBgTaskIds.delete(event.taskId);
      }
    }
    if (event?.type === 'session.started' && typeof event.engineSessionId === 'string' && event.engineSessionId) {
      report.engineSessionId = event.engineSessionId;
    } else if (
      allowMetaSessionId &&
      event?.type === 'session.meta' &&
      typeof event.patch?.engineSessionId === 'string' &&
      event.patch.engineSessionId
    ) {
      // 延迟落盘引擎（pi）在 `.jsonl` 真正建好那一刻只发 `session.meta` 补丁；
      // 没有这条，resume 录制永远拿不到可续接的 id，白烧一轮 token 才报错。
      report.engineSessionId = event.patch.engineSessionId;
    }
    switch (event?.type) {
      case 'session.status': {
        if (!(event.status === 'closed' && event.detail === 'disposed')) {
          report.lastStatus = event.status;
        }
        break;
      }
      case 'turn.started': {
        report.started += 1;
        noteTurnOrder(event);
        break;
      }
      case 'permission.request': {
        report.permissions += 1;
        if (event.isQuestion === true) {
          report.questions += 1;
          if (Array.isArray(event.options) && event.options.length >= 2) {
            report.choiceQuestionCards += 1;
          }
        } else report.approvals += 1;
        markActivity();
        if (!answered.has(event.requestId) && !deferredAnswers.has(event.requestId)) {
          // 必须异步作答：适配器通常在 emit(permission.request) 之后才 pause 看门狗/
          // 完成挂起登记；同步回调会把先 resume 再 pause 的顺序倒过来。
          // 非 immediate 只延迟 background:true 的提问并等待真实检查点：Order B（工具先结束）
          // 命中已终态工具即答，其余挂起等待 tool.upsert 终态 / turn.ended；普通前台审批立即答。
          const toolAlreadyEnded =
            typeof event.toolCallId === 'string' && terminalToolCallIds.has(event.toolCallId);
          const turnAlreadyEnded = endedTurnIds.has(event.turnId);
          if (
            answerTiming === 'immediate' ||
            event.isQuestion !== true ||
            event.background !== true ||
            (answerTiming === 'after-tool-end' && toolAlreadyEnded) ||
            (answerTiming === 'after-turn-end' && turnAlreadyEnded)
          ) {
            scheduleAnswer(event);
          } else {
            deferredAnswers.set(event.requestId, event);
          }
        }
        break;
      }
      case 'tool.upsert': {
        report.toolCards.push({
          // 终态帧可能是**补丁**（只带 status/content，无 toolName/toolKind，如 claude）：
          // 必须同时记 toolCallId，判定才能把「开卡帧认出的壳」与「终态补丁」归到一组。
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          toolKind: event.toolKind,
          status: event.status,
          locations: event.locations,
          // 子代理卡在 KAP/OMP 都被适配器消费成工具卡：判据看卡面结构，不看内部帧名。
          hasSubagent:
            event.content?.subagent !== undefined || event.content?.taskPrompt !== undefined,
        });
        noteSubagentChildIds(event);
        const callId = event.toolCallId;
        const isSubagentCard =
          event.content?.subagent !== undefined ||
          event.content?.taskPrompt !== undefined ||
          event.toolName === 'subagent' ||
          event.toolKind === 'task' ||
          (typeof callId === 'string' && subagentCardsByCallId.has(callId));
        if (isSubagentCard && typeof callId === 'string' && callId !== '') {
          const prev = subagentCardsByCallId.get(callId);
          const rawStats = event.content?.subagent?.stats;
          const nextStatsKeys =
            rawStats && typeof rawStats === 'object'
              ? Object.keys(rawStats).filter(
                  (k) => typeof rawStats[k] === 'number' && Number.isFinite(rawStats[k]),
                )
              : [];
          const statsKeys = [...new Set([...(prev?.statsKeys ?? []), ...nextStatsKeys])].sort();
          subagentCardsByCallId.set(callId, {
            toolCallId: callId,
            toolName: event.toolName ?? prev?.toolName,
            toolKind: event.toolKind ?? prev?.toolKind,
            status: event.status ?? prev?.status,
            hasTaskPrompt: Boolean(prev?.hasTaskPrompt || event.content?.taskPrompt !== undefined),
            hasTranscript: Boolean(
              prev?.hasTranscript ||
                (Array.isArray(event.content?.progress?.transcript) &&
                  event.content.progress.transcript.length > 0),
            ),
            hasModel: Boolean(
              prev?.hasModel ||
                (typeof event.content?.subagent?.model === 'string' &&
                  event.content.subagent.model !== ''),
            ),
            statsKeys,
          });
          syncSubagentCards();
        }
        if (event.toolKind === 'edit' || event.content?.diff !== undefined || event.content?.planText !== undefined) {
          report.planOutput = true;
        }
        if (event.status === 'in_progress') report.steerToolSeen = true;
        markActivity();
        if (typeof event.toolCallId === 'string' && TERMINAL_TOOL_STATUSES.has(event.status)) {
          rememberBounded(terminalToolCallIds, event.toolCallId);
          if (answerTiming === 'after-tool-end') {
            flushDeferredAnswers((pending) => pending.toolCallId === event.toolCallId);
          }
        }
        break;
      }
      case 'plan.update': {
        if ((event.entries?.length ?? 0) > 0) report.planOutput = true;
        break;
      }
      case 'goal.update': {
        report.goalUpdates += 1;
        break;
      }
      case 'swarm.update': {
        report.swarmUpdates += 1;
        break;
      }
      case 'tower.update': {
        report.towerUpdates += 1;
        break;
      }
      case 'commands.update': {
        if ((event.commands?.length ?? 0) > 0) report.commandsUpdates += 1;
        break;
      }
      case 'thinking.update': {
        report.thinkingUpdates += 1;
        break;
      }
      case 'steer.confirmed': {
        report.steerConfirmed += 1;
        if (report.steerMessageId !== undefined && event.messageId !== report.steerMessageId) {
          report.steerUnknownIds.push(event.messageId);
        }
        pushSteerTrace({
          type: event.type,
          turnId: event.turnId,
          messageId: event.messageId,
        });
        break;
      }
      case 'steer.cancelled': {
        report.steerCancelled += 1;
        report.steerCancelReasons.push(event.reason);
        if (report.steerMessageId !== undefined && event.messageId !== report.steerMessageId) {
          report.steerUnknownIds.push(event.messageId);
        }
        pushSteerTrace({
          type: event.type,
          messageId: event.messageId,
          reason: event.reason,
        });
        break;
      }
      case 'permission.resolved': {
        if (typeof event.note === 'string' && event.note.trim() !== '') report.freeTextNotes.push(event.note);
        break;
      }
      case 'modes.update': {
        if (event.planMode === true) report.planModeAcks += 1;
        break;
      }
      case 'models.update': {
        if (typeof event.current === 'string' && event.current.trim() !== '') {
          report.lastObservedModelId = event.current.trim();
          if (report.modelUpdates.length < 32) report.modelUpdates.push(event.current.trim());
        }
        break;
      }
      case 'text.delta':
        if (event.text.trim().length > 0) report.planOutput = true;
        markActivity();
        break;
      case 'thinking.delta':
        markActivity();
        break;
      case 'turn.ended':
        report.ended += 1;
        noteTurnOrder(event);
        report.lastStop = event.stopReason;
        if (event.stopReason === 'end_turn') report.endTurn += 1;
        if (event.stopReason === 'cancelled') report.cancelled += 1;
        if (event.stopReason === 'interrupted') report.interrupted += 1;
        report.backgroundOpenCount = activeBgTaskIds.size;
        rememberBounded(endedTurnIds, event.turnId);
        // after-turn-end：本回合的挂起作答在真实 turn.ended 检查点统一放行；
        // after-tool-end：工具从未给终态（如审批被回合收掉）也在这里兜底放行。
        if (answerTiming === 'after-turn-end') {
          flushDeferredAnswers((pending) => pending.turnId === event.turnId);
        } else if (answerTiming === 'after-tool-end') {
          flushDeferredAnswers((pending) => pending.turnId === event.turnId);
        }
        if (event.usage && typeof event.usage === 'object') {
          const inp = Number(event.usage.inputTokens ?? 0);
          const out = Number(event.usage.outputTokens ?? 0);
          const cached = Number(event.usage.cachedInputTokens ?? 0);
          const tot = Number(event.usage.totalTokens ?? inp + out);
          report.usageSamples.push({ inputTokens: inp, outputTokens: out, cachedInputTokens: cached, totalTokens: tot });
          if (inp < 0 || out < 0 || cached < 0 || tot < 0 || tot < inp + out) {
            report.usageViolationCount += 1;
          }
        }
        break;
      case 'usage.update': {
        report.usageUpdates += 1;
        const used = Number(event.used ?? 0);
        const size = Number(event.size ?? 0);
        if (!Number.isFinite(used) || !Number.isFinite(size) || used < 0 || size < 0) {
          report.usageViolationCount += 1;
        }
        break;
      }
      case 'error':
        report.errors += 1;
        report.errorDigests.push(errorDigest(event));
        break;
      default:
        break;
    }
    flushConditionWaiters();
  };
  return {
    emit,
    report,
    /** 本次观察器声明的作答时机（回放/录制断言用）。 */
    answerTiming,
    /** 尚未到检查点的挂起作答数（0 = 所有 permission.request 都已放行）。 */
    pendingAnswerCount() {
      return deferredAnswers.size;
    },
    setAnswerer(fn) {
      answerer = fn;
    },
    /** recorder 从适配器 facet 注入协议画像（K8 ProtocolProfile.steer 的实例视图）。 */
    setSteerProfile(profile) {
      report.steerProfile = profile;
    },
    noteSteerMessageId(messageId) {
      report.steerMessageId = messageId;
    },
    /** 双轨场景：等前台工具真正开卡（不是只看首个活动帧）。 */
    waitForToolInProgress(timeoutMs) {
      return waitUntil(() => report.steerToolSeen === true, timeoutMs);
    },
    /** 双轨场景：等后台账本真正点亮。 */
    waitForBackgroundActive(timeoutMs) {
      return waitUntil(() => report.steerBackgroundSeen === true, timeoutMs);
    },
    beginPrompt() {
      report.activity = false;
      if (scenario === 'journey') return;
      // 场景断言只看本次 prompt 回合：清掉 start/自发回合的终态、提问与工具卡证据；
      // 保留 errors/answerErrors（启动期故障同样应阻止写盘）与 answered 去重。
      report.started = 0;
      report.ended = 0;
      report.endTurn = 0;
      report.cancelled = 0;
      report.interrupted = 0;
      report.lastStop = undefined;
      report.permissions = 0;
      report.approvals = 0;
      report.questions = 0;
      report.choiceQuestionCards = 0;
      report.planOutput = false;
      report.toolCards.length = 0;
      subagentCardsByCallId.clear();
      report.subagentCards.length = 0;
      report.backgroundDrainTimedOut = false;
      latestBackgroundAlive = 0;
      internalSubagentChildIds.clear();
      internalSubagentSessionFiles.clear();
      report.lifecycleEvents.length = 0;
      report.steerConfirmed = 0;
      report.steerCancelled = 0;
      report.steerCancelReasons.length = 0;
      report.steerUnknownIds.length = 0;
      report.steerTurnTrace.length = 0;
      report.steerTurnOrderProblems.length = 0;
      report.steerToolSeen = false;
      report.steerBackgroundSeen = false;
      report.modelSwitchProbe = undefined;
      report.lastStatus = undefined;
      openTurnIds.clear();
      endedTurnIdsForOrder.clear();
      endedHighWater = undefined;
      activeBgTaskIds.clear();
    },
    getActiveBackgroundCount() {
      return activeBgTaskIds.size;
    },
    getSubagentChildIds() {
      return [...internalSubagentChildIds];
    },
    getSubagentSessionFiles() {
      return [...internalSubagentSessionFiles];
    },
    hasOpenTurn() {
      return report.started > report.ended;
    },
    /** 等「回合结束次数 ≥ count」（steer 可能另起一回合；超时返回 false 而不是抛错）。 */
    waitForEndTurns(count, timeoutMs) {
      return waitUntil(() => report.endTurn >= count, timeoutMs);
    },
    /** 等当前仍在途的后台子代理任务与在途子代理卡完成（用于异步 subagent 的真实完成收尾）。 */
    waitForBackgroundSettled(timeoutMs) {
      return waitUntil(
        () => activeBgTaskIds.size === 0 && latestBackgroundAlive === 0 && !hasInProgressSubagentCard(),
        timeoutMs,
      );
    },
    /** 每个真实事件都续 quiet 窗口；总预算独立于普通回合 drain，失败由调用方显性抛出。 */
    waitForBackgroundLifecycle(lifecycle, timeoutMs) {
      const startedAt = Date.now();
      const maxWaitMs = Math.max(300_000, timeoutMs * 5);
      let lastActivityAt = startedAt;
      let observedRevision = lifecycleRevision;
      return new Promise((resolve) => {
        const check = () => {
          if (backgroundLifecycleProblems(lifecycle, report.lifecycleEvents).length === 0) {
            resolve(true);
            return;
          }
          const now = Date.now();
          if (observedRevision !== lifecycleRevision) {
            observedRevision = lifecycleRevision;
            lastActivityAt = now;
          }
          if (now - lastActivityAt >= timeoutMs || now - startedAt >= maxWaitMs) {
            resolve(false);
            return;
          }
          setTimeout(check, Math.min(100, timeoutMs));
        };
        check();
      });
    },
    waitForBackgroundContinuation(timeoutMs) {
      return this.waitForBackgroundLifecycle('spontaneous-two-turn', timeoutMs);
    },
    /** 等所有已开始但未收尾的回合关闭（防止 tail settle 窗口切在 Turn 2 半途）。 */
    waitForOpenTurnsClosed(timeoutMs) {
      return waitUntil(() => report.started <= report.ended, timeoutMs);
    },

    waitForActivity(timeoutMs = SCENARIO_ACTIVITY_TIMEOUT_MS) {
      if (report.activity) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter = { resolve, timer: undefined };
        waiter.timer = setTimeout(() => {
          waiters = waiters.filter((item) => item !== waiter);
          reject(
            new EngineWireRecorderError(
              RecorderErrorCode.RECORD_FAILED,
              `${scenario}: 等待首个真实活动帧超时（${timeoutMs}ms）`,
            ),
          );
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

/** 公开 answerPermission：任何真实 permission.request 自动选第一项（多选传数组）。 */
export function bindScenarioAnswerer(observer, adapter) {
  observer.setAnswerer((event) => {
    if (
      observer.report.scenario === 'question-free-text' ||
      observer.report.scenario === 'question-choice-free-text'
    ) {
      adapter.answerPermission(event.requestId, undefined, 'WIRE_FREE_TEXT_ANSWER');
      return;
    }
    const first = Array.isArray(event.options) ? event.options[0]?.optionId : undefined;
    if (first === undefined) {
      adapter.answerPermission(event.requestId);
      return;
    }
    adapter.answerPermission(event.requestId, event.multiSelect === true ? [first] : first);
  });
}

/**
 * 两段式 resume：第一段跑完 → dispose → 用第一段的引擎会话 id 重开 → 再跑一段。
 *
 * 三条纪律（都是踩过的坑）：
 *   · 会话 id 的权威来源是 `adapter.start()` 的返回（不是事件——claude 不发 session.started）；
 *   · 续接入口各家不同名（claude/kimi = resumeSessionId；codex = resumeThreadId；
 *     omp = resumeSessionId 但值是**会话文件路径**），传错名字会静默变成「新建会话」，
 *     所以第二段 start 回来后要比对 id，不等就当场失败；
 *   · 帧边界写进 `report.phases`（落 snapshot.json），回放据此切片，绝不靠猜。
 */
export async function runResumePhases({ engine, args, observer, recorder, makeAdapter, resumeOptionFor }) {
  const resumePrompt = getScenarioDefinitions().resume.resumePrompt;
  const first = makeAdapter();
  bindScenarioAnswerer(observer, first);
  let firstStarted;
  try {
    firstStarted = await first.start();
    await runScenario(first, args, observer);
  } finally {
    await first.dispose().catch(() => undefined);
  }
  const resumeSessionId =
    (typeof firstStarted?.engineSessionId === 'string' && firstStarted.engineSessionId) ||
    observer.report.engineSessionId;
  if (!resumeSessionId) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      'resume: 第一段没有拿到引擎会话 id（start() 未返回 engineSessionId），无法续接',
    );
  }
  const phase1Frames = recorder.lines.length;
  const optionFor = resumeOptionFor ?? ((id) => (engine === 'codex' ? { resumeThreadId: id } : { resumeSessionId: id }));
  const second = makeAdapter(optionFor(resumeSessionId));
  bindScenarioAnswerer(observer, second);
  let secondStarted;
  try {
    secondStarted = await second.start();
    if (
      typeof secondStarted?.engineSessionId === 'string' &&
      secondStarted.engineSessionId !== '' &&
      secondStarted.engineSessionId !== resumeSessionId
    ) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `resume: 续接后的会话 id 与第一段不一致（${secondStarted.engineSessionId} ≠ ${resumeSessionId}），等于新建会话`,
      );
    }
    await runScenario(second, { ...args, prompt: resumePrompt }, observer);
    // 第二段收尾后的**有效**会话 id：延迟落盘引擎在 start() 时可能还拿不到 id（续接静默
    // 退化成新建会话也长这样），随后那条 `session.meta` 才是真相。只信 start() 会漏掉
    // 「续接变新建」；这里用 runScenario 之后的最新锚点复核一次。
    const phase2EffectiveId =
      (typeof secondStarted?.engineSessionId === 'string' && secondStarted.engineSessionId) ||
      observer.report.engineSessionId;
    if (phase2EffectiveId !== resumeSessionId) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `resume: 第二段的有效会话 id 与第一段不一致（${phase2EffectiveId} ≠ ${resumeSessionId}），等于新建会话`,
      );
    }
  } finally {
    await second.dispose().catch(() => undefined);
  }
  observer.report.phases = [
    { phase: 1, frames: phase1Frames },
    { phase: 2, frames: recorder.lines.length - phase1Frames },
  ];
  observer.report.phase2OutMethods = recorder.lines
    .slice(phase1Frames)
    .filter((line) => line && line.direction === 'out')
    .map((line) => line.payload?.method)
    .filter((method) => typeof method === 'string');
  observer.report.resumeSessionId = resumeSessionId;
}

/**
 * 压缩两段式的第二段：调公开 `adapter.compact()`，把压缩回合单独记成 phase 2。
 * 证据只要求帧里出现 `compact` 子串（各引擎形态不同：claude 的 compact_boundary /
 * codex 的 ContextCompaction item / kimi 的 /compact 接口帧），断言在
 * `assertScenarioOutcome('compact')` 里统一判。
 */
export async function runCompactPhase(adapter, observer, recorder) {
  if (typeof adapter.compact !== 'function') {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      'compact: 该适配器没有 compact 通道',
    );
  }
  const phase1Frames = recorder.lines.length;
  await adapter.compact();
  // codex 的 compact 是「发起后台压缩回合」：请求返回后回合还在跑，必须等它收尾，
  // 否则录制会把压缩回合截断成「turn.started 无 turn.ended」——回放里会被
  // 不变量监视器判成 turn.open-at-finalize（看起来像适配器 bug，其实是录制截断）。
  // 有的引擎压缩是同步接口（无回合），等不到也无妨：超时返回 false 不抛错。
  await observer.waitForEndTurns(2, 30_000);
  await sleep(TRAILING_SETTLE_MS);
  observer.report.phases = [
    { phase: 1, frames: phase1Frames },
    { phase: 2, frames: recorder.lines.length - phase1Frames },
  ];
  const phase2 = recorder.lines.slice(phase1Frames);
  observer.report.compactionEvidence = phase2.filter((line) =>
    JSON.stringify(line.payload ?? {}).toLowerCase().includes('compact'),
  ).length;
  return observer.report;
}

export const JOURNEY_CANONICAL_STAGES = Object.freeze([
  'edit',
  'background',
  'subagent',
  'question',
  'steer',
  'compact',
  'resume',
]);

/** 按引擎能力面裁剪复合 journey 阶段（edit / resume 普适；其余按 native 裁剪）。 */
export function clipJourneyStages(_engine, nativeFaces) {
  const has = (face) => nativeFaces?.has?.(face) ?? Boolean(nativeFaces?.[face] === 'native');
  const stages = ['edit'];
  if (has('backgroundLedger')) stages.push('background');
  if (has('subagentCards') || has('subagentRoles')) stages.push('subagent');
  if (has('askUserForm')) stages.push('question');
  if (has('steer')) stages.push('steer');
  if (has('compact')) stages.push('compact');
  stages.push('resume');
  return stages;
}

/** 多阶段 journey 执行器：在同一会话串起能力裁剪后的各阶段，最后跨进程 resume 收尾。 */
export async function runJourneyPhases({
  engine,
  args,
  observer,
  recorder,
  makeAdapter,
  resumeOptionFor,
  stagePrompts = {},
}) {
  const defs = getScenarioDefinitions();
  const journeyDef = defs.journey ?? {};
  const stages = Array.isArray(args.journeyStages) && args.journeyStages.length > 0
    ? [...args.journeyStages]
    : ['edit', 'resume'];
  observer.report.journeyStages = stages;
  const first = makeAdapter();
  bindScenarioAnswerer(observer, first);
  let firstStarted;
  try {
    firstStarted = await first.start();
    for (const stage of stages) {
      if (stage === 'resume') continue;
      if (stage === 'compact') {
        await runCompactPhase(first, observer, recorder);
        continue;
      }
      const promptText =
        stagePrompts[stage] ??
        defs[stage]?.promptByEngine?.[engine] ??
        defs[stage]?.prompt ??
        journeyDef.stagePrompts?.[stage] ??
        `Execute stage: ${stage}`;
      await runScenario(first, { ...args, scenario: stage, prompt: promptText }, observer);
    }
    if (typeof observer.waitForBackgroundSettled === 'function') {
      await observer.waitForBackgroundSettled(Math.min(args.activityTimeoutMs ?? 30_000, 30_000));
    }
  } finally {
    await first.dispose().catch(() => undefined);
  }
  const resumeSessionId =
    (typeof firstStarted?.engineSessionId === 'string' && firstStarted.engineSessionId) ||
    observer.report.engineSessionId;
  if (stages.includes('resume')) {
    if (!resumeSessionId) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'journey: 缺少续接用 engineSessionId',
      );
    }
    const phase1Frames = recorder?.lines?.length ?? 0;
    const optionFor = resumeOptionFor ?? ((id) => (engine === 'codex' ? { resumeThreadId: id } : { resumeSessionId: id }));
    const second = makeAdapter(optionFor(resumeSessionId));
    bindScenarioAnswerer(observer, second);
    try {
      await second.start();
      const resumePrompt = stagePrompts.resume ?? defs.resume?.resumePrompt ?? 'Continue journey and finish.';
      await runScenario(second, { ...args, scenario: 'resume', prompt: resumePrompt }, observer);
    } finally {
      await second.dispose().catch(() => undefined);
    }
    const totalLines = recorder?.lines?.length ?? phase1Frames;
    observer.report.phases = [
      { phase: 1, frames: phase1Frames },
      { phase: 2, frames: Math.max(0, totalLines - phase1Frames) },
    ];
    observer.report.resumeSessionId = resumeSessionId;
  }
  observer.report.backgroundOpenAtEnd = observer.getActiveBackgroundCount();
  return observer.report;
}

/**
 * 共用场景机（三引擎只在 host/adapter 构造处分叉）：
 *   · 所有场景自动答 permission.request，防 edit 审批 / question 提问挂死；
 *   · cancel 先等真实活动帧（text/thinking/tool/permission），再公开 cancel；接受
 *     prompt reject，终态由 cancelled turn.ended 断言；
 *   · 其他场景等 prompt 正常结算。
 */
export async function runScenario(adapter, args, observer, options = {}) {
  // `--settle-after-turn <秒>`（CLI）> 调用方显式 options.settleMs > 默认 500ms。
  // 用途：后台任务在**回合结束之后**才通知的引擎（agy 的转录通知就是这样），
  // 需要把观察窗延长到回合之外，否则后台证据永远等不到。
  const cliSettleMs =
    typeof args.settleAfterTurnSec === 'number' ? args.settleAfterTurnSec * 1000 : undefined;
  const settleMs = cliSettleMs ?? options.settleMs ?? TRAILING_SETTLE_MS;
  const activityTimeoutMs = options.activityTimeoutMs ?? SCENARIO_ACTIVITY_TIMEOUT_MS;
  if (args.scenario === 'model-hot-switch') {
    if (typeof adapter.setModel !== 'function') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'model-hot-switch: 该适配器没有 setModel 通道',
      );
    }
    const preTargetModelId = typeof args.switchModelId === 'string' ? args.switchModelId.trim() : '';
    if (!preTargetModelId) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        'model-hot-switch: 必须显式传入 --switch-model-id <目标模型>（且不同于初始模型）',
      );
    }
    const preInitialModelId = typeof args.modelId === 'string' ? args.modelId.trim() : '';
    if (preInitialModelId && preInitialModelId === preTargetModelId) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        `model-hot-switch: --switch-model-id (${preTargetModelId}) 与初始模型相同，无法区分热切是否生效`,
      );
    }
  }
  observer.beginPrompt();
  let skillDir;
  let promptCall;
  if (args.scenario === 'skill-prompt') {
    if (typeof adapter.promptSkill !== 'function') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'skill-prompt: 该适配器没有 promptSkill 通道',
      );
    }
    skillDir = mkdtempSync(join(tmpdir(), 'cs-wire-skill-'));
    const skillFile = join(skillDir, 'SKILL.md');
    writeFileSync(
      skillFile,
      [
        '---',
        'name: wire-skill',
        'description: engine-wire-recorder capability probe (native skill prompt)',
        '---',
        '',
        'Reply with exactly WIRE_SKILL_OK and do not call any tools.',
        '',
      ].join('\n'),
    );
    promptCall = adapter
      .promptSkill('wire-skill', skillFile, '')
      .finally(() => rmSync(skillDir, { recursive: true, force: true }));
  } else {
    promptCall = adapter.prompt(args.prompt, undefined, args.effort);
  }
  const settled = promptCall.then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
  // 在途用量快照：能力面 inFlightUsage 的**真实证据**（只有公开 facet 才采；不消费任何累计槽）。
  if (typeof adapter.snapshotInFlightUsage === 'function') {
    void (async () => {
      for (let i = 0; i < 40; i += 1) {
        const sample = adapter.snapshotInFlightUsage();
        if (sample && Number(sample.inputTokens ?? 0) + Number(sample.outputTokens ?? 0) > 0) {
          observer.report.inFlightUsageSample = sample;
          return;
        }
        await sleep(100);
      }
    })();
  }
  const steerScenario = new Set([
    'steer',
    'steer-ack',
    'steer-cancel',
    'steer-during-tool',
    'steer-with-background',
  ]);
  if (steerScenario.has(args.scenario)) {
    const first = await Promise.race([
      observer.waitForActivity(activityTimeoutMs).then(() => 'activity'),
      settled.then(() => 'settled'),
    ]);
    if (first === 'settled') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `${args.scenario}: 回合在首个活动帧前就结束了，没有注入窗口`,
      );
    }
    if (typeof adapter.steer !== 'function') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `${args.scenario}: 该适配器没有 steer 通道`,
      );
    }
    // K8 ProtocolProfile.steer 的实例视图：ackMode / 拓扑 / 撤回面只读适配器声明，
    // 不在这里写引擎 id 分支。
    observer.setSteerProfile({
      ackMode:
        adapter.steerConfirmable === true
          ? 'confirmable'
          : typeof adapter.steer === 'function'
            ? 'boundary-emulated'
            : 'unsupported',
      turnTopology: adapter.steerTurnTopology ?? 'in-turn',
      cancelSupported: typeof adapter.cancelSteer === 'function',
    });
    if (args.scenario === 'steer-during-tool') {
      const seen = await observer.waitForToolInProgress(Math.min(activityTimeoutMs, 120_000));
      if (!seen) {
        throw new EngineWireRecorderError(
          RecorderErrorCode.RECORD_FAILED,
          'steer-during-tool: 未等到前台工具开卡，无法证明 steer 发生在工具执行期间',
        );
      }
    }
    if (args.scenario === 'steer-with-background') {
      const seen = await observer.waitForBackgroundActive(Math.min(activityTimeoutMs, 120_000));
      if (!seen) {
        throw new EngineWireRecorderError(
          RecorderErrorCode.RECORD_FAILED,
          'steer-with-background: 未等到后台账本点亮，无法证明 steer 与后台任务并存',
        );
      }
    }
    const steerText =
      getScenarioDefinitions()[args.scenario]?.steerPrompt ??
      getScenarioDefinitions().steer?.steerPrompt;
    if (!steerText) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        `${args.scenario}: 场景缺少 steerPrompt`,
      );
    }
    const steerMessageId = `wire-steer-${Date.now().toString(36)}`;
    observer.noteSteerMessageId(steerMessageId);
    observer.report.steerAccepted =
      (await adapter.steer(steerText, undefined, steerMessageId)) === true;
    if (args.scenario === 'steer-cancel' && observer.report.steerAccepted) {
      if (typeof adapter.cancelSteer !== 'function') {
        throw new EngineWireRecorderError(
          RecorderErrorCode.RECORD_FAILED,
          'steer-cancel: 该适配器没有 cancelSteer 通道',
        );
      }
      observer.report.steerCancelResult = await adapter.cancelSteer(steerMessageId);
    }
    // 有的引擎把 steer 当「另起一回合」（claude 实测 turn.started ×2）：必须等注入回合
    // 也收尾再退出，否则录制会被截断成「turn 2 永远开着」（回放里表现为
    // turn.open-at-finalize，看起来像适配器 bug，其实是录制截断）。双轨场景用
    // 「所有已开回合关闭」收口，避免把后台自发回合误当注入回合。
    if (observer.report.steerAccepted) {
      if (args.scenario === 'steer-during-tool' || args.scenario === 'steer-with-background') {
        await observer.waitForOpenTurnsClosed(Math.min(activityTimeoutMs, 240_000));
      } else {
        await observer.waitForEndTurns(2, Math.min(activityTimeoutMs, 180_000));
      }
    }
  }
  if (args.scenario === 'model-hot-switch') {
    const first = await Promise.race([
      observer.waitForToolInProgress(Math.min(activityTimeoutMs, 120_000)).then((seen) => (seen ? 'tool' : 'timeout')),
      settled.then(() => 'settled'),
    ]);
    if (first === 'settled') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'model-hot-switch: 回合在前台工具开卡前就结束了，无法构造回合内热切窗口',
      );
    }
    if (first !== 'tool') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'model-hot-switch: 未等到前台工具开卡，无法证明 setModel 发生在多步回合进行中',
      );
    }
    if (typeof adapter.setModel !== 'function') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'model-hot-switch: 该适配器没有 setModel 通道',
      );
    }
    const observedInitialModelId =
      typeof observer.report.lastObservedModelId === 'string' && observer.report.lastObservedModelId.trim() !== ''
        ? observer.report.lastObservedModelId.trim()
        : undefined;
    const requestedInitialModelId =
      typeof args.modelId === 'string' && args.modelId.trim() !== '' ? args.modelId.trim() : undefined;
    const initialModelId = requestedInitialModelId ?? observedInitialModelId;
    const targetModelId = typeof args.switchModelId === 'string' ? args.switchModelId.trim() : '';
    if (!targetModelId) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        'model-hot-switch: 必须显式传入 --switch-model-id <目标模型>（且不同于初始模型）',
      );
    }
    if (initialModelId && targetModelId === initialModelId) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        `model-hot-switch: --switch-model-id (${targetModelId}) 与初始模型相同，无法区分热切是否生效`,
      );
    }
    if (
      observedInitialModelId &&
      normalizeModelForCompare(observedInitialModelId) === normalizeModelForCompare(targetModelId)
    ) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `model-hot-switch: 实测初始模型 (${observedInitialModelId}) 与 --switch-model-id (${targetModelId}) 相同（引擎可能未应用 --model-id），无法区分热切是否生效`,
      );
    }
    const getFrameCount = options.getFrameCount ?? args._getFrameCount;
    const switchAtFrame = typeof getFrameCount === 'function' ? Number(getFrameCount()) : undefined;
    const setModelTimeoutMs = Math.min(activityTimeoutMs, 30_000);
    let setModelSettled = true;
    let setModelError;
    let setModelReturnedEffect;
    let setModelTimer;
    try {
      const result = await Promise.race([
        Promise.resolve(adapter.setModel(targetModelId)),
        new Promise((_, reject) => {
          setModelTimer = setTimeout(() => {
            reject(Object.assign(new Error('setModel timeout'), { code: 'SET_MODEL_TIMEOUT' }));
          }, setModelTimeoutMs);
        }),
      ]);
      if (typeof result === 'string' && result.trim() !== '') {
        setModelReturnedEffect = result.trim();
      }
    } catch (err) {
      setModelSettled = false;
      setModelError = errorDigest({
        source: 'adapter.setModel',
        code: typeof err?.code === 'string' ? err.code : 'SET_MODEL_FAILED',
      });
    } finally {
      clearTimeout(setModelTimer);
    }
    const switchDoneAtFrame = typeof getFrameCount === 'function' ? Number(getFrameCount()) : undefined;
    observer.report.modelSwitchProbe = {
      ...(initialModelId ? { initialModelId } : {}),
      ...(observedInitialModelId ? { observedInitialModelId } : {}),
      targetModelId,
      invokedDuringTool: true,
      setModelSettled,
      ...(setModelReturnedEffect ? { setModelReturnedEffect } : {}),
      ...(setModelError ? { setModelError } : {}),
      ...(Number.isFinite(switchAtFrame) ? { switchAtFrame } : {}),
      ...(Number.isFinite(switchDoneAtFrame) ? { switchDoneAtFrame } : {}),
    };
  }
  if (args.scenario === 'cancel') {
    const first = await Promise.race([
      observer.waitForActivity(activityTimeoutMs).then(() => 'activity'),
      settled.then(() => 'settled'),
    ]);
    if (first === 'settled') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'cancel: 回合在真实活动帧前已结束，无法验证取消语义',
      );
    }
    await adapter.cancel();
  }
  const outcome = await settled;
  if (!outcome.ok && args.scenario !== 'cancel') {
    throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
  }
  if (args.scenario === 'compact' && args.engine === 'pi') {
    await adapter.prompt(PI_COMPACT_FILLER, undefined, args.effort);
  }
  if (args.scenario === 'capability-probe' && typeof adapter.fork === 'function') {
    try {
      const forked = await adapter.fork();
      observer.report.forked = Boolean(forked?.engineSessionId);
    } catch {
      observer.report.forked = false;
    }
  }
  const drainTimeoutMs = activityTimeoutMs;
  // 异步子代理引擎（如 opencode v2.3.0）Turn 1 先落 Running 回执再由子会话触发 Turn 2 总结：
  // `subagent` / `subagent-stats` 场景须等子代理与自发续跑回合一并收尾，并将是否超时写回 report。
  if (
    (args.scenario === 'subagent' || args.scenario === 'subagent-stats') &&
    typeof observer.waitForBackgroundSettled === 'function'
  ) {
    const settled = await observer.waitForBackgroundSettled(drainTimeoutMs);
    observer.report.backgroundDrainTimedOut = settled === false;
  }
  if (args.scenario === 'background' && args.engine) {
    const bgLifecycle = backgroundScenarioLifecycle(args.engine);
    if (
      bgLifecycle === 'spontaneous-two-turn' ||
      bgLifecycle === 'intra-or-spontaneous' ||
      bgLifecycle === 'held-single-turn'
    ) {
      const waitFn =
        typeof observer.waitForBackgroundLifecycle === 'function'
          ? (ms) => observer.waitForBackgroundLifecycle(bgLifecycle, ms)
          : typeof observer.waitForBackgroundContinuation === 'function'
            ? (ms) => observer.waitForBackgroundContinuation(ms)
            : undefined;
      if (waitFn) {
        const complete = await waitFn(drainTimeoutMs);
        if (!complete) {
          const problems = backgroundLifecycleProblems(bgLifecycle, observer.report.lifecycleEvents);
          throw new EngineWireRecorderError(
            RecorderErrorCode.RECORD_FAILED,
            `background: 续跑生命周期等待超时且证据不完整：${problems.join('；')}`,
          );
        }
      }
    }
  }
  const drainDeadline = Date.now() + drainTimeoutMs;
  if (settleMs > 0) await sleep(settleMs);
  if (args.scenario !== 'cancel' && typeof observer.waitForOpenTurnsClosed === 'function') {
    while (observer.hasOpenTurn?.() === true) {
      const remaining = drainDeadline - Date.now();
      if (remaining <= 0) break;
      const closed = await observer.waitForOpenTurnsClosed(remaining);
      if (!closed) break;
      if (settleMs > 0) await sleep(Math.min(settleMs, 200));
    }
  }
  return outcome;
}

/**
 * `error` 事件的**标识级**摘要（诊断用）。
 *
 * 只取「可安全外露的标识」：`source` / HTTP `status` / 形如标识符的 `code`
 * （`provider.auth`、`qoder-quota-exhausted` 这类）。**刻意丢弃**自由文本 `message` ——
 * 失败信息会打到 stderr 与体检报告里，塞进去就可能带上 provider 原文/路径/密钥片段。
 * `code` 若不是标识符形态（适配器常用「原始 message 兜底 code」），一律不取。
 */
export function errorDigest(event) {
  if (!event || typeof event !== 'object') return '';
  const parts = [];
  if (typeof event.source === 'string' && /^[a-z]+$/i.test(event.source)) parts.push(`source=${event.source}`);
  if (typeof event.status === 'number' && Number.isFinite(event.status)) parts.push(`status=${event.status}`);
  const code = typeof event.code === 'string' ? event.code : '';
  // 标识符形态：无空白、无中文、长度有界 —— 只放过「码」，不放过句子。
  if (code && code.length <= 80 && /^[A-Za-z0-9._:-]+$/.test(code)) parts.push(`code=${code}`);
  const kind = event.detail && typeof event.detail === 'object' ? event.detail.cause : undefined;
  if (typeof kind === 'string' && /^[a-z-]+$/i.test(kind)) parts.push(`cause=${kind}`);
  return parts.join(' ');
}

const BACKGROUND_TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled', 'timed_out']);

function isBackgroundTerminal(event) {
  if (event?.type === 'background.task.settled') return event.status !== 'lost';
  if (event?.type === 'background.status') return event.change === 'terminated';
  return event?.type === 'background.task.upsert' && BACKGROUND_TERMINAL_STATUSES.has(event.task?.status);
}

/**
 * 通用 `background` 生命周期契约判定（按 `ProtocolProfile.background.scenarioLifecycle` 分派）。
 * 缺哪一段就返回哪一段，供录制与 eval / 回放单测共用。
 */
export function backgroundLifecycleProblems(lifecycle, events = []) {
  if (lifecycle === 'unsupported') {
    return ['当前引擎不支持 background 生命周期场景'];
  }
  const firstStart = events.findIndex((event) => event?.type === 'turn.started');
  if (firstStart < 0) return ['初始回合未开始'];
  const initialTurnId = events[firstStart].turnId;
  const problems = [];
  const starts = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event?.type === 'turn.started');
  const ends = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event?.type === 'turn.ended');
  const startCounts = new Map();
  const endCounts = new Map();
  for (const { event } of starts) startCounts.set(event.turnId, (startCounts.get(event.turnId) ?? 0) + 1);
  for (const { event } of ends) endCounts.set(event.turnId, (endCounts.get(event.turnId) ?? 0) + 1);
  for (const [turnId, count] of startCounts) {
    if (count !== 1) problems.push(`回合 ${turnId} 重复 turn.started`);
    const ended = endCounts.get(turnId) ?? 0;
    if (ended === 0) problems.push(`回合 ${turnId} 缺少 turn.ended`);
    else if (ended !== 1) problems.push(`回合 ${turnId} 重复 turn.ended`);
  }
  const initialEnds = ends.filter(({ event }) => event.turnId === initialTurnId);
  if (initialEnds.length === 0) problems.push('初始回合未收尾');
  const badStop = (event) => ['error', 'failed', 'cancelled', 'canceled', 'interrupted'].includes(event.stopReason);
  if (initialEnds.some(({ event }) => badStop(event))) problems.push('初始回合不是成功终态');

  const hasPending = events.some((event) =>
    (event?.type === 'turn.ended' && event.backgroundPending === true) ||
    (event?.type === 'background.status' && (event.pending ?? 0) > 0));
  const hasBgActivation = events.some((event) =>
    (event?.type === 'background.status' && (event.alive ?? 0) > 0) ||
    event?.type === 'background.task.upsert');

  const activeTaskIds = new Set();
  let lastCounts;
  for (const event of events) {
    if (event?.type === 'background.status') {
      lastCounts = { alive: event.alive ?? 0, pending: event.pending ?? 0 };
    } else if (event?.type === 'background.task.upsert') {
      const id = event.task?.id;
      if (typeof id !== 'string' || !id) continue;
      if (event.task?.status === 'lost' || BACKGROUND_TERMINAL_STATUSES.has(event.task?.status)) activeTaskIds.delete(id);
      else activeTaskIds.add(id);
    } else if (event?.type === 'background.task.settled') {
      activeTaskIds.delete(event.taskId);
    } else if (event?.type === 'background.task.reset') {
      activeTaskIds.clear();
    }
  }

  const continuations = starts.filter(({ event, index }) => {
    if (index <= firstStart || event.turnId === initialTurnId) return false;
    const end = ends.find((candidate) => candidate.event.turnId === event.turnId);
    return end?.event.backgroundKind !== 'compact';
  });

  const checkContinuationTurns = () => {
    for (const { event: started, index: start } of continuations) {
      const turnId = started.turnId;
      const turnEnds = ends.filter(({ event }) => event.turnId === turnId);
      const end = turnEnds[0]?.index;
      if (turnEnds.some(({ event }) => badStop(event))) problems.push(`续跑 ${turnId} 不是成功终态`);
      if (end === undefined) continue;
      const within = events.slice(start + 1, end);
      if (within.some((event) => event?.type === 'session.status' && event.status === 'idle')) {
        problems.push(`续跑 ${turnId} 收尾前提前 idle`);
      }
      if (!within.some((event) => event?.type === 'session.status' && event.status === 'running')) {
        problems.push(`续跑 ${turnId} 未进入 session.status=running`);
      }
      const hasActivity = within.some((event) =>
        event?.turnId === turnId &&
        ((event.type === 'text.delta' && typeof event.text === 'string' && event.text.length > 0) ||
          (event.type === 'thinking.delta' && typeof event.text === 'string' && event.text.length > 0) ||
          event.type === 'tool.upsert'));
      if (!hasActivity) problems.push(`续跑 ${turnId} 没有正文/思考/工具活动`);
    }
  };

  const checkSingleTurnNoPrematureIdle = () => {
    if (continuations.length > 0 || initialEnds.length === 0) return;
    const within = events.slice(firstStart + 1, initialEnds[0].index);
    if (within.some((event) => event?.type === 'session.status' && event.status === 'idle')) {
      problems.push(`回合 ${initialTurnId} 收尾前提前 idle`);
    }
  };

  const checkSettledLedger = () => {
    if (activeTaskIds.size > 0) problems.push(`仍有 ${activeTaskIds.size} 个后台任务未终态`);
    if (lastCounts && (lastCounts.alive > 0 || lastCounts.pending > 0)) {
      problems.push(`后台账目未归零（alive=${lastCounts.alive}, pending=${lastCounts.pending}）`);
    }
  };

  const effectiveMode =
    lifecycle === 'intra-or-spontaneous'
      ? hasPending || continuations.length > 0 || activeTaskIds.size > 0 || (lastCounts && (lastCounts.alive > 0 || lastCounts.pending > 0))
        ? 'spontaneous-two-turn'
        : 'held-single-turn'
      : lifecycle;

  if (effectiveMode === 'spontaneous-two-turn') {
    if (!hasPending) problems.push('缺少后台待接续证据');
    if (!events.some(isBackgroundTerminal)) problems.push('缺少后台任务终态');
    checkSettledLedger();
    if (continuations.length === 0) problems.push('缺少续跑 turn.started');
    checkContinuationTurns();
  } else if (effectiveMode === 'held-single-turn') {
    if (!events.some(isBackgroundTerminal)) problems.push('缺少后台任务终态');
    checkSettledLedger();
    if (ends.some(({ event }) => event.backgroundPending === true)) {
      problems.push('单回合后台任务未在回合内收尾（backgroundPending=true）');
    }
    checkSingleTurnNoPrematureIdle();
    checkContinuationTurns();
  } else if (effectiveMode === 'dispatch-pending') {
    if (!hasBgActivation) problems.push('缺少后台派发激活证据');
    if (continuations.length > 0 || events.some(isBackgroundTerminal)) {
      checkSettledLedger();
      checkContinuationTurns();
    } else if (!hasPending) {
      problems.push('缺少后台待接续证据');
    }
    checkSingleTurnNoPrematureIdle();
  } else if (effectiveMode === 'subagent-intra-turn') {
    const hasSubagentCard = events.some(
      (event) =>
        event?.type === 'tool.upsert' &&
        (event.toolKind === 'task' || event.toolName === 'subagent' || Boolean(event.content?.subagent)),
    );
    if (!hasSubagentCard && !hasBgActivation) problems.push('缺少子代理或后台激活证据');
    checkSettledLedger();
    if (ends.some(({ event }) => event.backgroundPending === true)) {
      problems.push('回合内子代理未结清（backgroundPending=true）');
    }
    checkSingleTurnNoPrematureIdle();
    checkContinuationTurns();
  } else {
    problems.push(`未知 background 生命周期模式：${String(lifecycle)}`);
  }

  if (ends.length > 0) {
    const lastEndIndex = Math.max(...ends.map(({ index }) => index));
    if (!events.slice(lastEndIndex + 1).some((event) => event?.type === 'session.status' && event.status === 'idle')) {
      problems.push(
        effectiveMode === 'spontaneous-two-turn'
          ? '全部续跑收尾后未回落 session.status=idle'
          : '回合收尾后未回落 session.status=idle',
      );
    }
  }
  return [...new Set(problems)];
}

/** 后台「派发 → 待接续 → 续跑 → 收尾」证据；缺哪一段就返回哪一段，供录制与 eval 共用。 */
export function backgroundContinuationProblems(events) {
  return backgroundLifecycleProblems('spontaneous-two-turn', events);
}

/** 事件/文件证据断言；不满足直接抛错（调用方不会写 recorded）。
 *  `engine` 决定 cancel 的可接受终态（claude/codex 发 interrupted，其余 cancelled）。 */
export function assertScenarioOutcome(scenario, report, workspace, engine) {
  const failed = (message) => {
    throw new EngineWireRecorderError(RecorderErrorCode.RECORD_FAILED, message);
  };
  if (report.errors > 0) {
    // 把 error 事件的**标识**带进失败原因：操作者一眼能分「凭据 401」「额度耗尽」「引擎崩溃」，
    // 不必再 `--keep-wire` 翻原始帧才知道为什么录不到（升级体检最常见的困惑点）。
    const detail = (report.errorDigests ?? []).filter(Boolean).join('; ');
    failed(`${scenario}: 回合中出现 ${report.errors} 条 error 事件${detail ? `（${detail}）` : ''}`);
  }
  if (report.answerErrors.length > 0) {
    const detail = report.answerErrors[0]?.message ?? String(report.answerErrors[0]);
    failed(`${scenario}: 自动作答失败：${detail}`);
  }
  if (scenario === 'background') {
    // 后台账本必须被点亮过：没有 background.tasks 事件 = 引擎没走原生后台通道
    //（或适配器没把账本转发出来），两种情况都不该当「后台场景已覆盖」。
    if (report.backgroundTasks < 1) failed('background: 未观察到 background.tasks 事件');
    if (report.backgroundActive < 1) failed('background: 未观察到任何 active 的后台任务');
    if (engine) {
      const bgLifecycle = backgroundScenarioLifecycle(engine);
      const problems = backgroundLifecycleProblems(bgLifecycle, report.lifecycleEvents ?? []);
      if (problems.length > 0) failed(`background: 续跑生命周期不完整：${problems.join('；')}`);
    }
  }
  if (scenario === 'journey') {
    const stages = Array.isArray(report.journeyStages) ? report.journeyStages : [];
    if (stages.length === 0) failed('journey: 缺少 journeyStages 清单');
    if ((report.usageViolationCount ?? 0) > 0) {
      failed(`journey: 用量守恒违例 ${report.usageViolationCount} 次`);
    }
    if ((report.backgroundOpenAtEnd ?? 0) > 0) {
      failed(`journey: 结束时后台台账未归零（open=${report.backgroundOpenAtEnd}）`);
    }
    if (stages.includes('edit')) {
      const target = join(workspace, 'WIRE_EDIT.txt');
      if (!existsSync(target)) failed(`journey(edit): 未生成 ${target}`);
    }
    if (stages.includes('background') && report.backgroundTasks < 1) {
      failed('journey(background): 未观察到 background.tasks 事件');
    }
    if (stages.includes('subagent')) {
      const hasSub = report.toolCards.some((c) => c.hasSubagent === true || c.toolName === 'subagent');
      if (!hasSub) failed('journey(subagent): 未观察到子代理卡');
    }
    if (stages.includes('question') && report.questions < 1) {
      failed('journey(question): 未观察到提问卡');
    }
    if (stages.includes('steer') && report.steerAccepted !== true) {
      failed('journey(steer): steer 未被受理');
    }
    if (stages.includes('compact') && !(report.compactionEvidence > 0)) {
      failed('journey(compact): 未观察到压缩证据');
    }
    if (stages.includes('resume')) {
      const phases = Array.isArray(report.phases) ? report.phases : [];
      if (phases.length !== 2 || !report.resumeSessionId) {
        failed('journey(resume): 缺少两段续接证据');
      }
    }
    if (report.endTurn < 1) failed('journey: 至少需要一次正常 end_turn 收尾');
    return;
  }
  if (scenario === 'compact') {
    const phases = Array.isArray(report.phases) ? report.phases : [];
    if (phases.length !== 2) failed(`compact: 录制应有两段（实际 ${phases.length} 段）`);
    if (!(phases[0]?.frames > 0) || !(phases[1]?.frames > 0)) {
      failed(`compact: 某一段没有帧（phases=${JSON.stringify(phases)}）`);
    }
    if (!(report.compactionEvidence > 0)) {
      failed('compact: 第二段没有压缩证据（帧里没有 compact 相关信号）');
    }
    // 收尾形态按引擎分：claude 的 compact() 是一个**真实回合**（会多一次 turn.ended），
    // codex 是 `thread/compact/start` + 后台压缩回合（不一定有本地 turn.ended），
    // kimi 走 KAP 压缩接口同 codex。所以只对 claude 要求 ended≥2。
    const minEnded = engine === 'claude' ? 2 : 1;
    if (report.ended < minEnded) {
      failed(`compact: 压缩没有收尾证据（engine=${engine} ended=${report.ended}，要求 ≥${minEnded}）`);
    }
  }
  if (scenario === 'resume') {
    // 两段都必须在场，且第二段是「真续接」：会话 id 来自第一段、帧边界对得上。
    const phases = Array.isArray(report.phases) ? report.phases : [];
    if (phases.length !== 2) {
      failed(`resume: 录制应有两段（实际 ${phases.length} 段），否则证明不了续接`);
    }
    if (!(phases[0]?.frames > 0) || !(phases[1]?.frames > 0)) {
      failed(`resume: 某一段没有帧（phases=${JSON.stringify(phases)}）`);
    }
    if (typeof report.resumeSessionId !== 'string' || report.resumeSessionId === '') {
      failed('resume: 缺少续接用的引擎会话 id');
    }
    if (report.endTurn < 1 || report.ended < 1) {
      failed(`resume: 第二段回合没有正常收尾（endTurn=${report.endTurn}, ended=${report.ended}）`);
    }
    if (Array.isArray(report.phase2OutMethods)) {
      if (engine === 'codex' && !report.phase2OutMethods.includes('thread/resume')) {
        failed('resume: codex 第二段没有发 thread/resume（等于新建了会话）');
      }
    }
  }
  if (scenario === 'cancel') {
    if (!report.activity) failed('cancel: 未观察到真实活动帧');
    const accepted = acceptedCancelStates(engine);
    const observed = {
      cancelled: report.cancelled ?? 0,
      interrupted: report.interrupted ?? 0,
    };
    const hit = accepted.some((state) => (observed[state] ?? 0) > 0);
    if (!hit) {
      failed(
        `cancel: 未收到 ${accepted.join('|')} 终态（ended=${report.ended}, last=${String(report.lastStop)}）`,
      );
    }
    return;
  }
  if (scenario === 'capability-probe') {
    const probe = report.controlPlane ?? {};
    // probe.errors 只作审计（写进 snapshot.json）；某个可选控制面失败不应连带
    // 作废同一份夹具里已成立的其它能力证据。失败面由能力面映射逐引擎降级。
    if (probe.goal === true && (report.goalUpdates ?? 0) < 1) {
      failed('capability-probe: setGoal 未观察到 goal.update（目标面没有落到引擎）');
    }
    if (probe.swarm === true && (report.swarmUpdates ?? 0) < 1) {
      failed('capability-probe: setSwarm 未观察到 swarm.update');
    }
    if (probe.tower === true && (report.towerUpdates ?? 0) < 1) {
      failed('capability-probe: setTower 未观察到 tower.update');
    }
    if (probe.thinking === true && (report.thinkingUpdates ?? 0) < 1) {
      failed('capability-probe: 思考档下发后未观察到 thinking.update');
    }
    if (probe.modelDocument === true && probe.modelDocumentResult === undefined) {
      failed('capability-probe: modelDocumentExtensions 未返回可用结果');
    }
    if (probe.nativeInject === false) {
      failed('capability-probe: nativeInjectTransport 未返回可用句柄');
    }
    if (probe.nativeDocument === true && !Array.isArray(probe.nativeDocumentExtensions)) {
      failed('capability-probe: nativeDocumentExtensions 声明不可读');
    }
    // contextWindowPush 只在适配器实现该 facet 时才有证据；没有 facet 的引擎
    // 本身就不声明该能力面（不在这里判失败）。
    if (typeof report.forked === 'boolean' && report.forked !== true) {
      failed('capability-probe: fork() 未返回新的引擎会话 id');
    }
    const sample = report.inFlightUsageSample;
    if (sample !== undefined && sample !== null) {
      const fields = [sample.inputTokens, sample.outputTokens, sample.cachedInputTokens];
      if (fields.some((value) => !Number.isFinite(value) || value < 0)) {
        failed(`capability-probe: 在途用量快照出现非法值：${JSON.stringify(sample)}`);
      }
    }
    if ((report.endTurn ?? 0) < 1) {
      failed(`capability-probe: 探针回合未成功收尾（endTurn=${report.endTurn}）`);
    }
    return;
  }
  if (scenario === 'model-hot-switch') {
    const probe = report.modelSwitchProbe;
    if (!probe || probe.invokedDuringTool !== true) {
      failed('model-hot-switch: 未在前台工具运行期间触发 adapter.setModel（回合内切换窗口缺失）');
    }
    if (typeof probe.targetModelId !== 'string' || probe.targetModelId.trim() === '') {
      failed('model-hot-switch: 缺少目标模型标识 targetModelId');
    }
    if (probe.initialModelId && probe.targetModelId === probe.initialModelId) {
      failed('model-hot-switch: 目标模型与初始模型相同，无法证明切模生效');
    }
    if (report.endTurn < 1) {
      failed(`model-hot-switch: 回合未正常收尾（endTurn=${report.endTurn}, last=${String(report.lastStop)}）`);
    }
    return;
  }
  if (scenario === 'skill-prompt') {
    if (report.endTurn < 1) failed('skill-prompt: 技能回合未成功收尾');
    return;
  }
  // steer / steer-ack / steer-cancel / steer-during-tool / steer-with-background：
  // 统一按 ProtocolProfile.steer 断言 confirmed/cancelled 收敛、回合单调、idle 与零 G1。
  // selftest 的合成 report 不带 steerProfile 时只走各分支的既有最小断言。
  const steerLike = new Set(['steer', 'steer-ack', 'steer-cancel', 'steer-during-tool', 'steer-with-background']);
  if (steerLike.has(scenario) && report.steerProfile !== undefined) {
    if (report.steerAccepted !== true) failed(`${scenario}: 在途注入未被受理`);
    if (report.lastStatus !== undefined && report.lastStatus !== 'idle') {
      failed(`${scenario}: 收尾未回落 session.status=idle（实际 ${String(report.lastStatus)}）`);
    }
    const orderProblems = Array.isArray(report.steerTurnOrderProblems) ? report.steerTurnOrderProblems : [];
    if (orderProblems.length > 0) {
      failed(
        `${scenario}: turn.ended 相对顺序倒置（${orderProblems
          .map((item) => `turn ${item.turnId} < highWater ${item.endedHighWater}`)
          .join('; ')}）`,
      );
    }
    const unknownIds = Array.isArray(report.steerUnknownIds) ? report.steerUnknownIds : [];
    if (unknownIds.length > 0) {
      failed(`${scenario}: 收到非本次注入 id 的 steer 事件（${unknownIds.join(',')}）`);
    }
    const profile = report.steerProfile;
    if (profile.ackMode === 'unsupported') {
      failed(`${scenario}: 适配器声明 steer ackMode=unsupported，不应运行 steer 场景`);
    }
    if (profile.ackMode === 'confirmable') {
      if (report.steerConfirmed > 1) {
        failed(`${scenario}: steer.confirmed 出现 ${report.steerConfirmed} 次（同一条 steer 只允许一次确认）`);
      }
      if (report.steerConfirmed < 1 && report.steerCancelled < 1) {
        failed(`${scenario}: 可确认 steer 未收敛（既无 steer.confirmed 也无 steer.cancelled）`);
      }
    } else if (profile.ackMode === 'boundary-emulated') {
      if (report.steerConfirmed > 0) {
        failed(`${scenario}: 边界回显引擎不得伪造 steer.confirmed（契约 446）`);
      }
      if (report.steerCancelled > 0) {
        failed(`${scenario}: 边界回显引擎没有逐条取消通道，不得收到 steer.cancelled`);
      }
    }
    if (scenario === 'steer-ack') {
      if (profile.ackMode !== 'confirmable') {
        failed('steer-ack: 只适用于可确认引擎（当前画像为 boundary-emulated）');
      }
      if (report.steerConfirmed < 1) failed('steer-ack: 未观察到 steer.confirmed');
    }
    if (scenario === 'steer-cancel') {
      if (profile.cancelSupported !== true) failed('steer-cancel: 适配器没有 cancelSteer 通道');
      const result = report.steerCancelResult;
      if (result !== 'cancelled' && result !== 'consumed') {
        failed(`steer-cancel: cancelSteer 未给出确定结果（实际 ${String(result)}）`);
      }
      if (result === 'cancelled' && !(report.steerCancelReasons ?? []).includes('user')) {
        failed('steer-cancel: 撤回成功但未观察到 steer.cancelled(reason=user)');
      }
    }
    if (scenario === 'steer-during-tool' && report.steerToolSeen !== true) {
      failed('steer-during-tool: 注入时没有前台工具在跑（双轨证据缺失）');
    }
    if (scenario === 'steer-with-background' && report.steerBackgroundSeen !== true) {
      failed('steer-with-background: 注入时后台账本未点亮（双轨证据缺失）');
    }
  }
  if (scenario === 'steer-ack') {
    if (report.steerAccepted !== true) failed('steer-ack: 在途注入未被受理');
    if ((report.steerConfirmed ?? 0) < 1) {
      failed('steer-ack: 未观察到 steer.confirmed（引擎没有消费该 steer）');
    }
    return;
  }
  if (scenario === 'steer-cancel') {
    if (report.steerAccepted !== true) failed('steer-cancel: 在途注入未被受理');
    const result = report.steerCancelResult;
    if (result !== 'cancelled' && result !== 'consumed') {
      failed(`steer-cancel: cancelSteer 未给出确定结果（实际 ${String(result)}）`);
    }
    return;
  }
  if (scenario === 'basic-turn') {
    // inFlightUsage：在途用量快照必须真被采到（facet 或引擎 usage.update 二者其一）。
    const inFlightSample = report.inFlightUsageSample;
    if ((inFlightSample === undefined || inFlightSample === null) && (report.usageUpdates ?? 0) < 1) {
      failed('basic-turn: 未采到在途用量快照（snapshotInFlightUsage / usage.update 均缺失）');
    }
    // commandCatalog：有原生命令目录的引擎必须在回合里投过非空 commands.update。
    if (COMMAND_CATALOG_RECORDED_ENGINES.has(engine) && (report.commandsUpdates ?? 0) < 1) {
      failed('basic-turn: 未观察到非空 commands.update（命令目录没有落地）');
    }
    // kimi 的 swarm/tower 模式位在启动握手就会回声；缺任一条即模式面没有落到引擎。
    if (engine === 'kimi') {
      if ((report.swarmUpdates ?? 0) < 1) failed('basic-turn: 未观察到 swarm.update');
      if ((report.towerUpdates ?? 0) < 1) failed('basic-turn: 未观察到 tower.update');
    }
  }
  if (scenario === 'subagent' && engine === 'codex' && (report.backgroundTasks ?? 0) < 1) {
    // codex 的后台账本由 spawn_agent 广播驱动（不是 OS 后台命令）：子代理场景必须点亮它。
    failed('subagent(codex): 未观察到 background.status（子代理后台账本没有点亮）');
  }
  if (scenario === 'todowrite' && engine === 'omp' && report.planOutput !== true) {
    failed('todowrite(omp): 未观察到 plan.update（计划流没有投影）');
  }
  if (report.endTurn < 1) {
    failed(`${scenario}: 回合未成功收尾（endTurn=${report.endTurn}, last=${String(report.lastStop)}）`);
  }
  if (scenario === 'steer') {
    // 统一判据：steer 必须被引擎**受理**（返回 true）。只有 claude 会额外发
    // `steer.confirmed`；其余引擎在受理处即返回 true，所以不能拿事件当唯一真值。
    if (report.steerAccepted !== true) {
      failed('steer: 在途注入未被受理（adapter.steer 返回 false）');
    }
    return;
  }
  if (scenario === 'plan') {
    // plan 轴必须真的落到引擎（适配器回发 modes.update{planMode:true}），否则
    // 「计划模式」只是本地旗标，UI 与引擎状态会分叉。
    if ((report.planModeAcks ?? 0) < 1) {
      failed('plan: 未观察到 modes.update{planMode:true}（plan 轴没有落到引擎）');
    }
    if (report.planOutput !== true) {
      failed('plan: 只有模式旗标，未观察到计划正文、plan.update 或计划产物');
    }
    return;
  }
  if (scenario === 'todowrite') {
    if (report.planOutput !== true) {
      failed('todowrite: 未观察到非空 plan.update（引擎未调用 todowrite 工具）');
    }
    return;
  }
  if (scenario === 'question-free-text' || scenario === 'question-choice-free-text') {
    if (report.questions < 1) failed(`${scenario}: 未观察到 isQuestion:true 的提问卡`);
    if (!report.freeTextNotes.some((note) => String(note).includes('WIRE_FREE_TEXT_ANSWER'))) {
      failed(`${scenario}: 自由文本回答未回喂（permission.resolved 缺少 note）`);
    }
    if (report.outboundEvidence && report.outboundEvidence.sentFreeTextMarker !== true) {
      failed(`${scenario}: 出站协议帧未携带自由文本标记 WIRE_FREE_TEXT_ANSWER（仅本端回显不算引擎已消费）`);
    }
    const questionToolStatusById = new Map();
    const questionToolNames = new Map();
    for (const card of report.toolCards ?? []) {
      const id = card?.toolCallId ?? '';
      if (typeof card?.toolName === 'string' && card.toolName) {
        questionToolNames.set(id, card.toolName);
      }
      const name = (card?.toolName ?? questionToolNames.get(id) ?? '').toLowerCase();
      if (
        name === 'ask' ||
        name === 'ask_user' ||
        name === 'question' ||
        name === 'ask_question' ||
        name === 'askuserquestion'
      ) {
        if (typeof card?.status === 'string') {
          questionToolStatusById.set(id || name, card.status);
        }
      }
    }
    for (const [id, status] of questionToolStatusById.entries()) {
      if (status === 'failed' || status === 'canceled') {
        failed(`${scenario}: 提问工具卡 ${id} 终态为 ${status}（自由文本被引擎取消或拒绝）`);
      }
    }
    if (scenario === 'question-choice-free-text') {
      if ((report.choiceQuestionCards ?? 0) < 1) {
        failed('question-choice-free-text: 未观察到带 ≥2 个选项的选择题提问卡');
      }
      if (engine === 'omp' && report.outboundEvidence?.ompFallbackSelectUsed === true) {
        if (report.outboundEvidence.ompSelectOtherSent !== true) {
          failed('question-choice-free-text(omp): 回退 select 未发出 Other (type your own) 第一步接力');
        }
        if (report.outboundEvidence.ompFollowupValueSent !== true) {
          failed('question-choice-free-text(omp): 回退 select 未在后续 input/editor 发出自由文本第二步接力');
        }
        if (report.questions !== 1) {
          failed(`question-choice-free-text(omp): 预期全程只出 1 张提问卡，实际 ${report.questions} 张`);
        }
      }
    }
    return;
  }
  if (scenario === 'question') {
    if (report.questions < 1) failed('question: 未观察到 isQuestion:true 的 permission.request');
    return;
  }
  if (scenario === 'question-multi') {
    if (report.questions < 2) {
      failed(`question-multi: 只观察到 ${report.questions} 张提问卡（需要 ≥2 才证明多问流程）`);
    }
    return;
  }
  if (scenario === 'approval') {
    if (report.approvals < 1) failed('approval: 未观察到非提问的 permission.request（引擎未走审批路径）');
    if (!report.toolCards.some((card) => card.toolName !== undefined || card.toolKind !== undefined)) {
      failed('approval: 未观察到被审批的工具卡');
    }
    return;
  }
  if (scenario === 'subagent') {
    // 子代理卡的判据按引擎形态收敛（三种都是「这是一张子代理卡」的等价证据）：
    //   · content.subagent / taskPrompt —— kimi / claude / omp 的卡面结构；
    //   · toolName === 'subagent' —— codex 的**开卡帧**就是这个名字，而它的任务书
    //     来自异步 `thread/list`（`subagentMetaFetch`），可能晚于回合结束才补挂；
    //     若只认任务书，codex 会在「明明已开卡」时被判成没派发。
    if (
      !report.toolCards.some(
        (card) => card.hasSubagent === true || card.toolName === 'subagent',
      )
    ) {
      failed('subagent: 未观察到子代理卡（content.subagent / taskPrompt / toolName=subagent）');
    }
    return;
  }
  if (scenario === 'subagent-stats') {
    if (report.backgroundDrainTimedOut === true) {
      failed('subagent-stats: 后台子代理等待收尾超时（backgroundDrainTimedOut=true）');
    }
    const cards = Array.isArray(report.subagentCards) ? report.subagentCards : [];
    const completed = cards.filter((card) => card.status === 'completed');
    if (completed.length === 0) {
      failed('subagent-stats: 未观察到终态 completed 的子代理卡');
    }
    const statsEngines = new Set(['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'antigravity']);
    if (
      (engine === undefined || statsEngines.has(engine)) &&
      !completed.some((card) => Array.isArray(card.statsKeys) && card.statsKeys.length > 0)
    ) {
      failed('subagent-stats: 终态子代理卡未观察到任何 subagent.stats 数值键');
    }
    return;
  }
  if (scenario === 'shell-error') {
    // 错误分支：必须出现命令卡，且**终态卡**体现失败。
    //
    // 2026-11-12 修：旧实现用 `find()` 取**第一张**卡 —— 那是开卡（in_progress），
    // 永远不等于 completed，于是断言恒真（agy/opencode/qoder 的夹具就这么假绿了）。
    // 判据必须看**最后一张命令卡**（终态）。
    const shellLike = (item) =>
      item.toolKind === 'execute' ||
      /(bash|shell|run_?command|terminal|exec)/i.test(String(item.toolName ?? ''));
    // 按 toolCallId 归组：开卡帧能认出「这是命令卡」，而终态帧可能只是补丁
    // （claude 的终态只带 status/content）。旧实现按名字筛卡 → 把补丁终态漏掉，
    // 只剩开卡 in_progress，于是「终态未体现失败」——其实是判定自己瞎了。
    const shellIds = new Set(
      report.toolCards.filter((item) => shellLike(item) && item.toolCallId !== undefined).map((item) => item.toolCallId),
    );
    const shells = report.toolCards.filter(
      (item) => shellLike(item) || (item.toolCallId !== undefined && shellIds.has(item.toolCallId)),
    );
    const card = shells.at(-1);
    if (!card) failed('shell-error: 未观察到 shell 工具卡');
    // 卡面正文在录制里是占位串（正文一律脱敏），判据只能看状态机。
    const terminalFailure = card.status === 'failed' || card.status === 'canceled';
    if (terminalFailure) return;
    if (card.status === 'completed' && STATUSLESS_FAILURE_ENGINES.has(engine)) {
      // 这几家的协议**不把非零退出映射到状态机**：ACP 的 `tool_call.status` 只有
      // pending/in_progress/completed/failed，而实测 antigravity/dsh/pi 对失败命令
      // 一律回 `completed`（错误只出现在正文，脱敏后不可判）。硬要红只会逼着人去
      // 伪造状态；这里放行，但由回放断言把「终态 completed + 卡存在」钉成事实。
      return;
    }
    failed(
      `shell-error: 终态卡未体现失败（status=${String(card.status)}；` +
        `全部命令卡=${JSON.stringify(shells.map((item) => item.status ?? null))}）——` +
        '该引擎若把非零退出记为 completed，请登记 unrecordable 而不是产出弱证据',
    );
    return;
  }
  if (scenario === 'shell') {
    // 命令卡的等价证据：通用 kind（大多数引擎把 bash/shell 归一成 execute），或
    // 引擎各自的工具名（Bash / bash / run_command / shell / terminal …）。名字大小写
    // 不一致（claude 是 `Bash`、kimi 是 `Bash`、agy 是 `run_command`），所以按词干匹配。
    const hasShell = report.toolCards.some(
      (card) =>
        card.toolKind === 'execute' ||
        /(bash|shell|run_?command|terminal|exec)/i.test(String(card.toolName ?? '')),
    );
    if (!hasShell) failed('shell: 未观察到 shell 工具卡');
    return;
  }
  if (scenario === 'edit') {
    const target = join(workspace, 'WIRE_EDIT.txt');
    if (!existsSync(target)) failed(`edit: 未生成 ${target}`);
    let content = '';
    try {
      content = readFileSync(target, 'utf8');
    } catch (err) {
      failed(`edit: 读取 ${target} 失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!content.includes('WIRE_EDIT_OK')) failed('edit: WIRE_EDIT.txt 内容缺少 WIRE_EDIT_OK');
    const native = report.toolCards.some((card) => {
      const names = `${card.toolName ?? ''} ${card.toolKind ?? ''}`;
      return /(edit|write|apply_patch|str_replace|file_write|create_file)/i.test(names);
    });
    if (!native) failed('edit: 未观察到原生 edit/write 工具卡证据');
  }
}

/** 场景级预置：部分场景要求「先切模式再 prompt」（plan）。必须在 start 之后调用。 */
export async function prepareScenario(adapter, args, observer) {
  const definition = getScenarioDefinitions()[args.scenario];
  if (definition?.planMode === true) {
    if (typeof adapter.setPlanMode !== 'function') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `${args.scenario}: 适配器没有 setPlanMode 通道`,
      );
    }
    await adapter.setPlanMode(true);
  }
  if (definition?.capabilityProbe === true) {
    const probe = { contextWindow: false, goal: false, swarm: false, tower: false, thinking: false, errors: [] };
    if (observer) observer.report.controlPlane = probe;
    const note = (label, err) => {
      probe.errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    };
    const isNoGoal = (err) => /No current goal|40914/i.test(err instanceof Error ? err.message : String(err));
    const withTimeout = (promise, label) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timeout after 90000ms`)), 90_000);
        promise.then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    const recoverBusy = async () => {
      try {
        await adapter.cancel();
      } catch {
        /* 取消是尽力而为：探针失败本身会写进 errors。 */
      }
    };
    // 上下文窗口下发：没有可观测回帧，证据 = 公开 facet 被真实调用且未抛错。
    if (typeof adapter.setContextWindow === 'function') {
      try {
        adapter.setContextWindow(262144);
        probe.contextWindow = true;
      } catch (err) {
        note('setContextWindow', err);
      }
    }
    if (typeof adapter.setGoal === 'function') {
      try {
        await withTimeout(adapter.setGoal('WIRE_GOAL_PROBE'), 'setGoal');
        probe.goal = true;
      } catch (err) {
        note('setGoal', err);
        await recoverBusy();
      }
      if (probe.goal && typeof adapter.controlGoal === 'function') {
        try {
          await adapter.controlGoal('clear');
        } catch (err) {
          // 目标可能已被引擎自身收尾清除（kimi 实测 40914 No current goal）：不是失败。
          if (!isNoGoal(err)) note('clearGoal', err);
        }
      }
    }
    if (typeof adapter.setSwarm === 'function') {
      try {
        await withTimeout(adapter.setSwarm(true), 'setSwarm');
        probe.swarm = true;
      } catch (err) {
        note('setSwarm', err);
        await recoverBusy();
      }
      if (probe.swarm) {
        try {
          await adapter.setSwarm(false);
        } catch (err) {
          note('clearSwarm', err);
        }
      }
    }
    if (typeof adapter.setTower === 'function') {
      try {
        await withTimeout(adapter.setTower(true), 'setTower');
        probe.tower = true;
      } catch (err) {
        note('setTower', err);
        await recoverBusy();
      }
      if (probe.tower) {
        try {
          await adapter.setTower(false);
        } catch (err) {
          note('clearTower', err);
        }
      }
    }
    if (typeof adapter.setThinkingLevel === 'function' && args.effort) {
      try {
        await adapter.setThinkingLevel(args.effort);
        probe.thinking = true;
      } catch (err) {
        note('setThinkingLevel', err);
      }
    } else if (args.effort && CAPABILITY_PROBE_THINKING_ENGINES.has(args.engine)) {
      // 无显式 facet 的引擎：档位随 prompt(effort) 下发，等价证据看 thinking.update。
      probe.thinking = true;
    }
    // 只读 facet：模型文档输入能力识别（codex/opencode）——调用本身即能力证据。
    if (typeof adapter.modelDocumentExtensions === 'function') {
      probe.modelDocument = true;
      try {
        const detected = adapter.modelDocumentExtensions();
        probe.modelDocumentResult = detected === undefined ? 'unknown' : [...detected];
      } catch (err) {
        note('modelDocumentExtensions', err);
      }
    }
    // 协议级原生交接句柄（opencode）：拿到非空 transport 即证明通道存在。
    if (typeof adapter.nativeInjectTransport === 'function') {
      try {
        probe.nativeInject = adapter.nativeInjectTransport() !== undefined;
      } catch (err) {
        note('nativeInjectTransport', err);
      }
    }
    // 原生文档附件声明（kimi/opencode）：把适配器真实声明的扩展名集合落进证据。
    if (adapter.nativeDocumentExtensions instanceof Set) {
      probe.nativeDocument = true;
      probe.nativeDocumentExtensions = [...adapter.nativeDocumentExtensions];
    }
    // 原生斜杠命令通道（opencode/dsh/pi）：适配器实现 command() 即具备该面。
    if (typeof adapter.command === 'function') {
      probe.slashCommand = true;
    }
    // 目标中途替换（codex）：显式声明的能力位。
    if (adapter.supportsLiveGoalEdit === true) {
      probe.goalLiveEdit = true;
    }
    // 引擎内置代理的开关/接管（claude）：facets 存在即说明有原生注册面。
    if (
      typeof adapter.setBuiltinAgentSwitches === 'function' ||
      typeof adapter.setBuiltinAgentTakeovers === 'function'
    ) {
      probe.builtinAgents = true;
      try {
        adapter.setBuiltinAgentSwitches?.(undefined);
        adapter.setBuiltinAgentTakeovers?.(undefined);
      } catch (err) {
        note('builtinAgents', err);
      }
    }
  }
}

/** 探针里「档位随 prompt 下发、无 setThinkingLevel facet」的引擎（与能力面 thinkingTier 声明同源）。 */
const CAPABILITY_PROBE_THINKING_ENGINES = new Set(['omp', 'antigravity', 'dsh']);

function normalizeModelForCompare(modelId) {
  return String(modelId ?? '')
    .trim()
    .replace(/\[\d+[km]\]$/i, '')
    .toLowerCase();
}

function stripLeadingProvider(normalizedModel) {
  const idx = normalizedModel.indexOf('/');
  return idx >= 0 ? normalizedModel.slice(idx + 1) : normalizedModel;
}

/**
 * 严格比对入站步骤模型观测项 `{ model, hasProvider }` 与期望模型 ID：
 *   · 去尾上下文窗口后缀（如 Claude result.modelUsage 的 `[1M]` / `[200k]`）后大小写不敏感精确匹配；
 *   · 若观测项不带 provider（如 OpenCode `providerID` 脱敏成 `<text:length=N>` 仅留 `model.id`，
 *     包括自带 `/` 的 `anthropic/claude-sonnet-4`，或 Kimi `set.debug.model`），仅允许剥离期望值首段
 *     `<provider>/` 后精确比对，并标明 `exact: false`（供调用方做跨 provider 同裸名歧义拦截）；
 *   · 若观测项带显式 provider 且期望值无 provider，允许剥离观测值首段 `<provider>/` 后精确比对；
 *   · 两侧都带显式 provider 时要求全串精确一致（防止 `openai/foo` 与 `anthropic/foo` 跨 provider 误判）。
 */
function matchModelEntry(entry, expected) {
  const obs = normalizeModelForCompare(entry?.model);
  const exp = normalizeModelForCompare(expected);
  if (!obs || !exp) return { matched: false, exact: false };
  if (obs === exp) return { matched: true, exact: true };
  const obsHasProvider = entry?.hasProvider === true;
  const expHasSlash = exp.includes('/');
  if (!obsHasProvider && expHasSlash) {
    if (stripLeadingProvider(exp) === obs) return { matched: true, exact: false };
  } else if (obsHasProvider) {
    if (stripLeadingProvider(obs) === exp) return { matched: true, exact: false };
  }
  return { matched: false, exact: false };
}

/** 识别出站模型切换请求，并区分在途热切（`mid-turn`）与仅作用于下一回合（`next-turn`）通道。 */
function detectOutboundModelSwitch(frame) {
  if (!frame || frame.direction !== 'out') return undefined;
  const p = frame.payload;
  if (!p || typeof p !== 'object') return undefined;
  const requestId = typeof p.id === 'string' || typeof p.id === 'number' ? p.id : undefined;
  // Claude control_request{ subtype: 'set_model' }
  if (p.type === 'control_request' && p.request?.subtype === 'set_model') {
    return { label: 'proc:control_request:set_model', scope: 'mid-turn', requestId: p.request_id ?? requestId };
  }
  // OMP / Pi RPC set_model
  if (p.type === 'set_model') {
    return { label: `${frame.channel ?? 'rpc'}:set_model`, scope: 'mid-turn', requestId };
  }
  // Codex JSON-RPC：turn/settings/update 为在途热切通道；thread/settings/update 仅服务后续回合
  if (p.method === 'turn/settings/update' && p.params?.model !== undefined) {
    return { label: 'proc:turn/settings/update', scope: 'mid-turn', requestId };
  }
  if (p.method === 'thread/settings/update' && p.params?.model !== undefined) {
    return { label: 'proc:thread/settings/update', scope: 'next-turn', requestId };
  }
  // Antigravity ACP
  if (p.method === 'session/set_model') {
    return { label: 'proc:session/set_model', scope: 'mid-turn', requestId };
  }
  if (p.method === 'session/set_config_option' && p.params?.configId === 'model') {
    return { label: 'proc:session/set_config_option(model)', scope: 'mid-turn', requestId };
  }
  // HTTP endpoints: OpenCode / DSH / Kimi
  if (frame.channel === 'http' && typeof p.url === 'string') {
    const method = String(p.method ?? 'POST').toUpperCase();
    if (method === 'POST' && /\/api\/session\/[^/?#]+\/model(?:[/?#]|$)/.test(p.url)) {
      return { label: 'http:POST:/api/session/:id/model', scope: 'mid-turn', requestId };
    }
    if (/\/api\/session\/selectModel(?:[/?#]|$)/.test(p.url)) {
      return { label: 'http:session/selectModel', scope: 'mid-turn', requestId };
    }
    if (/\/profile(?:[/?#]|$)/.test(p.url) && (p.body?.agent_config?.model !== undefined || p.body?.model !== undefined)) {
      return { label: 'http:profile:model', scope: 'mid-turn', requestId };
    }
  }
  return undefined;
}

/** 核查带 JSON-RPC `id` 的在途切模请求是否收到服务端显式拒绝或非 `applied` 回执。 */
function findMidTurnRpcRejection(list, startIndex, req) {
  if (req.requestId === undefined) return undefined;
  for (let j = startIndex + 1; j < list.length; j += 1) {
    const f = list[j];
    if (!f || f.direction !== 'in') continue;
    const p = f.payload;
    if (!p || typeof p !== 'object') continue;
    const respId = p.id ?? p.response?.request_id;
    if (respId !== req.requestId) continue;
    if (p.error !== undefined && p.error !== null) {
      return { label: req.label, reason: 'rpc-error' };
    }
    if (p.type === 'control_response' && p.response?.subtype === 'error') {
      return { label: req.label, reason: 'control-error' };
    }
    if (p.type === 'response' && p.success === false) {
      return { label: req.label, reason: 'rpc-failed' };
    }
    if (req.label === 'proc:turn/settings/update') {
      const status = p.result?.status;
      if (typeof status === 'string' && status !== 'applied') {
        return { label: req.label, reason: status };
      }
    }
    return undefined;
  }
  return undefined;
}

function extractInboundStepModelEntries(frame, options = {}) {
  if (!frame || frame.direction !== 'in') return [];
  const p = frame.payload;
  if (!p || typeof p !== 'object') return [];
  const skipTrailingToolStep = options.skipTrailingToolStep === true;
  const entries = [];
  const pushBare = (val) => {
    if (typeof val === 'string' && val.trim() !== '' && !val.startsWith('<')) {
      entries.push({ model: val.trim(), hasProvider: false });
    }
  };
  const pushProviderModel = (provider, model) => {
    if (typeof model !== 'string' || model.trim() === '' || model.startsWith('<')) return;
    const cleanModel = model.trim();
    const cleanProvider =
      typeof provider === 'string' && provider.trim() !== '' && !provider.startsWith('<')
        ? provider.trim()
        : undefined;
    if (cleanProvider && !cleanModel.startsWith(`${cleanProvider}/`)) {
      entries.push({ model: `${cleanProvider}/${cleanModel}`, hasProvider: true });
    } else if (cleanProvider) {
      entries.push({ model: cleanModel, hasProvider: true });
    } else {
      entries.push({ model: cleanModel, hasProvider: false });
    }
  };
  // Claude stream_event(message_start) / assistant / result.modelUsage
  if (p.type === 'stream_event' && p.event?.type === 'message_start') {
    pushBare(p.event?.message?.model);
  }
  if (p.type === 'assistant') {
    if (!(skipTrailingToolStep && p.message?.stop_reason === 'tool_use')) {
      pushBare(p.message?.model);
    }
  }
  if (p.type === 'result') {
    for (const bag of [p.model_usage_since_last_result, p.modelUsage]) {
      if (bag && typeof bag === 'object') {
        for (const k of Object.keys(bag)) pushBare(k);
      }
    }
  }
  // OMP / Pi assistant message_start / message_end / turn_end
  // 注意：Step 1 的 turn_end(stopReason=toolUse) 会在工具结束后（switchDoneAtFrame 之后）到达，须在切后窗跳过。
  if ((p.type === 'message_start' || p.type === 'message_end' || p.type === 'turn_end') && p.message?.role === 'assistant') {
    const isTrailingToolEnd =
      skipTrailingToolStep &&
      (p.type === 'message_end' || p.type === 'turn_end') &&
      (p.message?.stopReason === 'toolUse' || p.message?.stopReason === 'tool_use');
    if (!isTrailingToolEnd) {
      pushProviderModel(p.message?.provider, p.message?.model);
    }
  }
  // OpenCode session.step.started / session.step.ended
  if (p.type === 'session.step.started' || p.type === 'session.step.ended') {
    const m = p.data?.model;
    if (typeof m === 'string') pushBare(m);
    else if (m && typeof m === 'object') pushProviderModel(m.providerID ?? m.provider, m.id ?? m.modelID ?? m.model);
  }
  // Kimi KAP item.updated(set.debug)：
  //   · set.debug.provider 为底层 SDK 协议族（如 "openai"），并非 KAP 配置 provider slug（如 "deepseek"），
  //     只取裸 model，避免误拼 "openai/<model>" 导致与 "deepseek/<model>" 恒失配；
  //   · finish_reason="tool_use" 为 Step 1 滞后落盘帧，在切后窗跳过。
  if (p.type === 'item.updated' && p.set?.debug && typeof p.set.debug === 'object') {
    if (!(skipTrailingToolStep && p.set.debug.finish_reason === 'tool_use')) {
      pushBare(p.set.debug.model);
    }
  }
  if (p.type === 'turn.updated' || p.type === 'turn.ended') {
    pushBare(p.model ?? p.step?.model ?? p.turn?.model);
  }
  // Codex turn/started, turn/completed, item/started, item/completed（排除子代理项避免把子代理模型当主步模型）
  if (p.method === 'turn/started' || p.method === 'turn/completed') {
    pushBare(p.params?.turn?.model);
  }
  if (p.method === 'item/started' || p.method === 'item/completed') {
    const itemType = p.params?.item?.type;
    if (itemType !== 'collabAgentToolCall' && itemType !== 'subAgentActivity') {
      pushBare(p.params?.item?.model);
    }
  }
  // DSH follow 事件：assistant/message（每步权威 source）、request/header（data.header.config）、request/context
  const dshEvent = p.value?.type === 'event' ? p.value.event : undefined;
  if (dshEvent?.type === 'assistant/message') {
    const src = dshEvent.data?.message?.source;
    if (src && typeof src === 'object') {
      pushProviderModel(src.provider, src.model);
    }
  }
  if (dshEvent?.type === 'request/header') {
    const cfg = dshEvent.data?.header?.config ?? dshEvent.data?.header ?? dshEvent.data;
    pushProviderModel(cfg?.provider, cfg?.model);
  }
  if (dshEvent?.type === 'request/context') {
    pushProviderModel(dshEvent.data?.provider, dshEvent.data?.model);
  }
  // Antigravity session/update (if model reported on update)
  if (p.method === 'session/update') {
    pushBare(p.params?.update?.model);
  }
  return entries;
}

/**
 * 纯 wire 级分析器：根据 `model-hot-switch` 探针录得的脱敏帧判定回合内切模是否真实生效。
 *   · switch-failed        —— `adapter.setModel` 抛错/超时/被拒；
 *   · hot-observed         —— 切换窗之后的入站模型执行步骤确已无歧义落到 `targetModelId`（且切前并非已在目标模型上）；
 *   · next-turn-only       —— 适配器自报 `next-turn`、切换窗内未发出被接受的在途切模 RPC（含仅发 `thread/settings/update`
 *                             或 `turn/settings/update` 返回错误/`targetUnavailable`），或切后新步骤仍跑 `initialModelId`；
 *   · rpc-sent-unconfirmed —— 切换窗内已发出在途切模 RPC 且未被拒，但协议入站步骤帧未带模型标识，或因脱敏缺 provider
 *                             无法区分同裸名跨 provider 切换（需人工/旁路复核）。
 *
 * 严格按 `switchAtFrame` / `switchDoneAtFrame` 切片：绝不把会话启动期（`i < switchAtFrame`）的
 * 初始绑定帧误当成回合内热切 RPC，也跳过 Step 1 滞后的 `toolUse`/`tool_use` 结束帧。
 */
export function analyzeModelHotSwitchWire(frames, options = {}) {
  const list = Array.isArray(frames) ? frames : [];
  const initialModelId = options.initialModelId;
  const targetModelId = options.targetModelId;
  const setModelSettled = options.setModelSettled !== false;
  const setModelReturnedEffect =
    typeof options.setModelReturnedEffect === 'string' && options.setModelReturnedEffect.trim() !== ''
      ? options.setModelReturnedEffect.trim()
      : undefined;
  const explicitSwitchAt =
    typeof options.switchAtFrame === 'number' && Number.isFinite(options.switchAtFrame) && options.switchAtFrame >= 0
      ? Math.floor(options.switchAtFrame)
      : undefined;
  const explicitSwitchDone =
    typeof options.switchDoneAtFrame === 'number' &&
    Number.isFinite(options.switchDoneAtFrame) &&
    options.switchDoneAtFrame >= 0
      ? Math.floor(options.switchDoneAtFrame)
      : undefined;
  const outboundScanStart = explicitSwitchAt ?? 0;

  // 切前观测模型（用于排查引擎忽略 --model-id 导致 Step 1 本就跑在 targetModelId 上的假绿）
  const preSwitchEntries = [];
  const preSwitchStepModels = [];
  for (let i = 0; i < Math.min(outboundScanStart, list.length); i += 1) {
    for (const entry of extractInboundStepModelEntries(list[i], { skipTrailingToolStep: false })) {
      preSwitchEntries.push(entry);
      if (!preSwitchStepModels.includes(entry.model)) preSwitchStepModels.push(entry.model);
    }
  }

  const outboundSwitchLabels = [];
  const nextTurnOutboundLabels = [];
  const rejectedMidTurnRpcs = [];
  const acceptedMidTurnLabels = [];
  let firstMidTurnOutboundIdx;
  let firstAnyOutboundIdx;
  for (let i = outboundScanStart; i < list.length; i += 1) {
    const req = detectOutboundModelSwitch(list[i]);
    if (!req) continue;
    if (firstAnyOutboundIdx === undefined) firstAnyOutboundIdx = i;
    if (req.scope === 'next-turn') {
      if (!nextTurnOutboundLabels.includes(req.label)) nextTurnOutboundLabels.push(req.label);
      continue;
    }
    if (firstMidTurnOutboundIdx === undefined) firstMidTurnOutboundIdx = i;
    if (!outboundSwitchLabels.includes(req.label)) outboundSwitchLabels.push(req.label);
    const rejection = findMidTurnRpcRejection(list, i, req);
    if (rejection) {
      rejectedMidTurnRpcs.push(rejection);
    } else if (!acceptedMidTurnLabels.includes(req.label)) {
      acceptedMidTurnLabels.push(req.label);
    }
  }

  const firstOutboundIdx = firstMidTurnOutboundIdx ?? firstAnyOutboundIdx;
  const switchStartIdx =
    explicitSwitchDone !== undefined
      ? Math.max(explicitSwitchDone, firstOutboundIdx !== undefined ? firstOutboundIdx + 1 : explicitSwitchDone)
      : firstOutboundIdx !== undefined
        ? firstOutboundIdx + 1
        : outboundScanStart;

  const postSwitchEntries = [];
  const postSwitchStepModels = [];
  for (let i = switchStartIdx; i < list.length; i += 1) {
    for (const entry of extractInboundStepModelEntries(list[i], { skipTrailingToolStep: true })) {
      postSwitchEntries.push(entry);
      if (!postSwitchStepModels.includes(entry.model)) postSwitchStepModels.push(entry.model);
    }
  }

  let targetObservedInStep = false;
  let initialObservedAfterSwitch = false;
  let ambiguousProviderSwitch = false;
  for (const entry of postSwitchEntries) {
    const tMatch = targetModelId ? matchModelEntry(entry, targetModelId) : { matched: false, exact: false };
    const iMatch = initialModelId ? matchModelEntry(entry, initialModelId) : { matched: false, exact: false };
    if (tMatch.matched && iMatch.matched && !tMatch.exact) {
      // 观测帧缺 provider（如 OpenCode providerID 被脱敏），且首尾模型同裸名不同 provider：无法凭此帧证真
      ambiguousProviderSwitch = true;
      continue;
    }
    if (tMatch.matched) targetObservedInStep = true;
    if (iMatch.matched) initialObservedAfterSwitch = true;
  }

  const initialAlreadyTarget =
    Boolean(targetModelId) &&
    preSwitchEntries.some((entry) => {
      const tMatch = matchModelEntry(entry, targetModelId);
      if (!tMatch.matched) return false;
      if (initialModelId) {
        const iMatch = matchModelEntry(entry, initialModelId);
        if (iMatch.matched && !tMatch.exact) return false;
      }
      return true;
    });

  let verdict;
  if (!setModelSettled) {
    verdict = 'switch-failed';
  } else if (initialAlreadyTarget) {
    verdict = 'rpc-sent-unconfirmed';
  } else if (targetObservedInStep) {
    verdict = 'hot-observed';
  } else if (setModelReturnedEffect === 'next-turn') {
    verdict = 'next-turn-only';
  } else if (acceptedMidTurnLabels.length === 0) {
    verdict = 'next-turn-only';
  } else if (initialObservedAfterSwitch) {
    verdict = 'next-turn-only';
  } else {
    verdict = 'rpc-sent-unconfirmed';
  }

  return {
    verdict,
    outboundSwitchCount: outboundSwitchLabels.length,
    outboundSwitchLabels,
    ...(nextTurnOutboundLabels.length > 0 ? { nextTurnOutboundLabels } : {}),
    ...(rejectedMidTurnRpcs.length > 0 ? { rejectedMidTurnRpcs } : {}),
    ...(preSwitchStepModels.length > 0 ? { preSwitchStepModels } : {}),
    postSwitchStepModels,
    targetObservedInStep,
    initialObservedAfterSwitch,
    ...(ambiguousProviderSwitch ? { ambiguousProviderSwitch: true } : {}),
    ...(initialAlreadyTarget ? { initialAlreadyTarget: true } : {}),
  };
}
