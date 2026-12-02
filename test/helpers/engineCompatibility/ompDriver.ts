/**
 * omp 公开驱动 —— FakeOmpTransport（不 spawn）+ 公开 `start/prompt/cancel/dispose`
 * + 共享 `EngineTestDriver`（真实 foldMessages / ChangeTracker / toRemoteMessages）。
 *
 * 传输替换走 `OmpAdapterOptions.createTransport`（生产默认仍是 `new OmpTransport`）。
 * Fake 继承真实传输类，只覆写公开方法；`opts.onFrame/onExit` 原样保存用于回放，
 * 不触碰任何适配器私有字段。
 *
 * 帧来源：
 *   · prompt ack / prompt_result / assistant message_end 用
 *     `src/main/engine/omp/fixtures/rpcSamples.ts` 的**已入库脱敏真机样本**；
 *   · `message_update{assistantMessageEvent:{type:"text_delta"}}` 的**结构**取自
 *     `.dev/omp-protocol-research/probes/raw/31/messageupdates.jsonl` 实测帧，正文截短
 *     为测试短句（合成，未冒充实测正文）；
 *   · `prompt_result{status:"aborted"}` 取自 raw/24/s2-wait-abort.jsonl 实测形态。
 */
import { join } from 'node:path';

import { OmpAdapter } from '../../../src/main/engine/omp/OmpAdapter';
import {
  OmpTransport,
  type OmpFrame,
  type OmpTransportOptions,
} from '../../../src/main/engine/omp/rpcTransport';
import {
  assistantMessageEnd,
  promptAck,
  promptResultOk,
} from '../../../src/main/engine/omp/fixtures/rpcSamples';
import {
  EngineTestDriver,
  createEngineEventSource,
  type EngineEventSource,
} from './driver';

/** 合成正文：只为断言远程投影，不代表任何真机回复。 */
const SCRIPT_TEXT = 'Rain drapes the city in silver threads.';
const SCRIPT_DELTAS = ['Rain drapes ', 'the city in silver threads.'];

/** 逐消息 usage 形状同 `assistantMessageEnd` 夹具（字段名真机实测；数值为测试值）。 */
const USAGE = { input: 12, output: 6, cacheRead: 0, cacheWrite: 0, totalTokens: 18 };

const MODEL = {
  provider: 'wb',
  id: 'deepseek-v4.1-flash',
  contextWindow: 200_000,
  thinking: { efforts: ['low', 'medium', 'high'] },
};

/** 录制回放计划：response 按录制请求 id 兑现；turnEvents 按 wire 顺序回放。 */
export interface OmpReplayPlan {
  /** 入站 `response` 帧，键 = 录制里的请求 id（启动握手 + 公开请求）。 */
  responses: ReadonlyMap<string, OmpFrame>;
  /** prompt 之前（握手后、启动控制面之间）的入站事件帧，已滤掉 ready/response。 */
  startupEvents?: readonly OmpFrame[];
  /** prompt 出站之后、交互应答/取消之前的入站事件帧（已滤 ready/response）。 */
  turnEvents: readonly OmpFrame[];
  /** 交互闸门：按**录制顺序**登记每个 `extension_ui_response` 的 id → 该应答之后的事件帧。
   *  多次交互（shell 的两次审批、多问的逐题作答）必须逐闸推进，否则后续帧会抢在作答前
   *  到达，把第二张卡按「回合终态」结清（实测过：第二问被 turn-end 结清）。 */
  interactions?: readonly { id: string; events: readonly OmpFrame[] }[];
  /** cancel：公开 cancel 发出 abort 之后的事件帧（含 cancelled prompt_result）。 */
  afterAbort?: readonly OmpFrame[];
  /** compact：公开 compact() 发出 `compact` 请求**之后**的事件帧（压缩卡 + 后台收尾）。
   *  与 turnEvents 分开，否则压缩事件会抢在第一段回合里到达（卡被回合终态误结）。 */
  compactEvents?: readonly OmpFrame[];
  /** 测试需要先落盘/等基线时置 true，由公开 `releaseTurnEvents()` 启动回放。 */
  holdTurnEvents?: boolean;
}

export interface FakeOmpTransportOptions {
  /** `get_state.sessionFile`（适配器把会话文件绝对路径当 engineSessionId 主锚）。 */
  sessionFile: string;
  /** 默认 true：prompt 后回放完整成功回合。false：只流出开头，回合保持开启
   *  （cancel / dispose 场景用）。 */
  autoCompletePrompts?: boolean;
  /** true：回放完整成功回合除 `prompt_result` 外的全部帧，宿主回合保持开启
   *  （确定性故障注入用；cancel 后仍由 aborted prompt_result 收口）。 */
  omitPromptResult?: boolean;
  /** 录制回放模式：覆盖上面的合成脚本，request 按 id map 应答、事件按 wire 顺序回放。 */
  replay?: OmpReplayPlan;
  /** true：`compact` 请求只记账不回执（模拟引擎静默），dispose 时才以 reject 收口。 */
  holdCompact?: boolean;
}

/**
 * 绝不 spawn 的 omp 传输。只覆写公开面：`start/request/send/newId/dispose/
 * maxOutboundBytes`。入站帧经保存的 `onFrame` 回放，与真实 stdout 同一条适配器入口。
 */
export class FakeOmpTransport extends OmpTransport {
  /** 适配器发出的全部 request（含 prompt / abort / 启动握手）。 */
  readonly requests: OmpFrame[] = [];
  /** 适配器 fire-and-forget 的 `send()` 帧。 */
  readonly outbound: OmpFrame[] = [];
  /** 回放进适配器 `onFrame` 的全部入站帧（正常回合 + 迟到帧）。 */
  readonly inbound: OmpFrame[] = [];
  /** 录制回放的完整性/对应性问题（prompt_result id 不匹配等）。测试应断言为空。 */
  readonly replayErrors: Error[] = [];
  /** 出站 extension_ui_response 违反入站 extension_ui_request 协议契约的明细。 */
  readonly contractViolations: string[] = [];

  private readonly transportOptions: OmpTransportOptions;
  private readonly fakeOptions: FakeOmpTransportOptions;
  private readonly inboundUiRequests = new Map<string, OmpFrame>();
  private seq = 0;
  private promptId: string | undefined;
  private promptOpen = false;
  private closed = false;
  private interactedCount = 0;
  private afterAbortReplayed = false;
  private pendingTurnEvents = false;
  /** holdCompact 模式下挂起的 compact reject（dispose 时兑现，模拟传输销毁）。 */
  private heldCompactReject: ((error: Error) => void) | undefined;

  constructor(options: OmpTransportOptions, fakeOptions: FakeOmpTransportOptions) {
    super(options);
    this.transportOptions = options;
    this.fakeOptions = fakeOptions;
  }

  override get maxOutboundBytes(): number {
    return 1024 * 1024;
  }

  override newId(): string {
    this.seq += 1;
    return `p${this.seq}`;
  }

  /** 公开 prompt 实际使用的请求 id（供测试断言 prompt_result 对应关系）。 */
  get promptRequestId(): string | undefined {
    return this.promptId;
  }

  /** 只初始化状态，绝不 spawn（真实传输的 start 才会 spawn + 握手）。
   *  replay 模式按录制里的响应 id 完成与真实传输同形的 v2 握手。 */
  override async start(): Promise<void> {
    const replay = this.fakeOptions.replay;
    if (!replay) return;
    const allEvents = [
      ...replay.turnEvents,
      ...(replay.interactions ?? []).flatMap((gate) => [...gate.events]),
      ...(replay.afterAbort ?? []),
    ];
    if (!allEvents.some((frame) => frame.type === 'prompt_result')) {
      throw new Error('omp replay: 回放事件里缺少 prompt_result（夹具不完整）');
    }
    const negotiated = await this.request({ type: 'negotiate_protocol', protocolVersion: 2 });
    const negotiatedData = negotiated.data;
    const negotiatedVersion =
      typeof negotiatedData === 'object' && negotiatedData !== null
        ? (negotiatedData as Record<string, unknown>).protocolVersion
        : undefined;
    if (negotiated.success !== true || negotiatedVersion !== 2) {
      throw new Error(`omp replay: negotiate_protocol 响应不符（${JSON.stringify(negotiated)}）`);
    }
    const filter = await this.request({ type: 'set_event_filter', events: null, messageUpdates: 'delta' });
    if (filter.success !== true) {
      throw new Error(`omp replay: set_event_filter 响应不符（${JSON.stringify(filter)}）`);
    }
    for (const frame of replay.startupEvents ?? []) {
      if (frame.type === 'ready' || frame.type === 'response') continue;
      this.emit(frame);
    }
  }

  override request(command: OmpFrame, _opts?: { timeoutMs?: number | null }): Promise<OmpFrame> {
    if (this.closed) return Promise.reject(new Error('fake omp transport disposed'));
    const type = typeof command.type === 'string' ? command.type : '';
    const id = typeof command.id === 'string' ? command.id : this.newId();
    // 记录**实际出站**帧（含传输分配的 id）；adapter 传入的 id 原样保留。
    this.requests.push({ ...command, id });

    if (type === 'compact' && this.fakeOptions.holdCompact === true) {
      // 引擎静默：不产生 response。真实传输在进程存活时也没有超时（compact 走
      // OMP_NO_TIMEOUT），这里如实复刻，只在 dispose 时像传输销毁一样 reject。
      return new Promise<OmpFrame>((_resolve, reject) => {
        this.heldCompactReject = reject;
      });
    }

    if (this.fakeOptions.replay) {
      const replay = this.fakeOptions.replay;
      const response = replay.responses.get(id);
      if (!response) {
        return Promise.reject(new Error(`omp replay: 缺少 ${type} id=${id} 的 response`));
      }
      if (type === 'prompt') {
        this.promptId = id;
        this.promptOpen = true;
        if (replay.holdTurnEvents === true) this.pendingTurnEvents = true;
        else this.later(() => this.replayFrames(replay.turnEvents));
      } else if (
        (type === 'abort_and_restore_queue' || type === 'abort') &&
        replay.afterAbort &&
        !this.afterAbortReplayed
      ) {
        this.afterAbortReplayed = true;
        this.later(() => this.replayFrames(replay.afterAbort ?? []));
      } else if (type === 'compact' && replay.compactEvents) {
        // 压缩卡与后台收尾在 compact 回执之后回放（顺序同录制）。
        this.later(() => this.replayFrames(replay.compactEvents ?? []));
      }
      return Promise.resolve(response);
    }

    if (type === 'prompt') {
      this.promptId = id;
      this.promptOpen = true;
      this.later(() => {
        if (this.fakeOptions.autoCompletePrompts === false) this.playPartialTurn();
        else this.playCompletedTurn(id);
      });
    } else if (type === 'abort_and_restore_queue' || type === 'abort') {
      this.later(() => this.playAbortedTurn());
    }

    return Promise.resolve(this.respond(command, id, type));
  }

  override send(frame: OmpFrame): void {
    if (this.closed) throw new Error('fake omp transport disposed');
    this.outbound.push(frame);
    this.validateOutboundUiResponse(frame);
    const replay = this.fakeOptions.replay;
    const gate = replay?.interactions?.[this.interactedCount];
    if (gate && frame.type === 'extension_ui_response' && frame.id === gate.id) {
      this.interactedCount += 1;
      this.later(() => this.replayFrames(gate.events));
    }
  }

  private validateOutboundUiResponse(frame: OmpFrame): void {
    if (frame.type !== 'extension_ui_response' || frame.cancelled === true) return;
    const id = typeof frame.id === 'string' ? frame.id : '';
    const req = this.inboundUiRequests.get(id);
    if (!req) return;
    const recordViolation = (msg: string): void => {
      this.contractViolations.push(msg);
      if (this.fakeOptions.replay) {
        this.replayErrors.push(new Error(msg));
      }
    };
    if (req.method === 'select') {
      const opts = Array.isArray(req.options) ? req.options : [];
      if (typeof frame.value !== 'string' || !opts.includes(frame.value)) {
        recordViolation(
          `omp contract violation: select(${id}) value=${JSON.stringify(frame.value)} not in options=${JSON.stringify(opts)}`,
        );
      }
    } else if (req.method === 'confirm') {
      if (typeof frame.confirmed !== 'boolean') {
        recordViolation(
          `omp contract violation: confirm(${id}) confirmed=${JSON.stringify(frame.confirmed)} must be boolean`,
        );
      }
    } else if (req.method === 'ask') {
      const questions = Array.isArray(req.questions)
        ? (req.questions as Array<Record<string, unknown>>)
        : [];
      const answers = Array.isArray(frame.answers)
        ? (frame.answers as Array<Record<string, unknown>>)
        : undefined;
      if (!answers || answers.length !== questions.length) {
        recordViolation(
          `omp contract violation: ask(${id}) answers length=${answers?.length ?? 'none'} != questions length=${questions.length}`,
        );
        return;
      }
      for (let i = 0; i < questions.length; i += 1) {
        const q = questions[i] ?? {};
        const a = answers[i] ?? {};
        if (a.id !== q.id) {
          recordViolation(
            `omp contract violation: ask(${id}) answers[${i}].id=${JSON.stringify(a.id)} != question.id=${JSON.stringify(q.id)}`,
          );
        }
        const rawOpts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
        const validLabels = new Set(
          rawOpts.map((o) => (typeof o?.label === 'string' ? o.label : '')).filter(Boolean),
        );
        const selected = Array.isArray(a.selectedOptions) ? a.selectedOptions : [];
        for (const item of selected) {
          if (typeof item !== 'string' || !validLabels.has(item)) {
            recordViolation(
              `omp contract violation: ask(${id}) answers[${i}] option ${JSON.stringify(item)} not in valid labels`,
            );
          }
        }
        if (
          q.multi !== true &&
          selected.length > 0 &&
          typeof a.customInput === 'string' &&
          a.customInput.length > 0
        ) {
          recordViolation(
            `omp contract violation: ask(${id}) single-choice answers[${i}] cannot carry both selectedOptions and customInput`,
          );
        }
      }
    }
  }

  override async dispose(_reason?: Error): Promise<void> {
    this.closed = true;
    this.promptOpen = false;
    const rejectCompact = this.heldCompactReject;
    this.heldCompactReject = undefined;
    rejectCompact?.(new Error('fake omp transport disposed'));
  }

  /** 测试专用：holdTurnEvents 模式下由测试在基线/落盘后启动 prompt 事件回放。 */
  releaseTurnEvents(): void {
    if (!this.pendingTurnEvents || !this.fakeOptions.replay) return;
    this.pendingTurnEvents = false;
    this.replayFrames(this.fakeOptions.replay.turnEvents);
  }

  /** 测试专用：模拟传输层/引擎在 dispose 之后仍吐出迟到帧（经同一 onFrame 入口）。 */
  emitLate(frame: OmpFrame): void {
    this.emit(frame);
  }

  private emit(frame: OmpFrame): void {
    this.inbound.push(frame);
    if (frame.type === 'extension_ui_request' && typeof frame.id === 'string') {
      this.inboundUiRequests.set(frame.id, frame);
    }
    this.transportOptions.onFrame(frame);
  }

  private respond(command: OmpFrame, id: string, type: string): OmpFrame {
    const ok = (data?: OmpFrame): OmpFrame => ({
      id,
      type: 'response',
      command: type,
      success: true,
      ...(data ? { data } : {}),
    });
    switch (type) {
      case 'negotiate_protocol':
        return ok({ protocolVersion: 2 });
      case 'set_event_filter':
        return ok({ events: null, messageUpdates: 'delta' });
      case 'get_state':
        return ok({
          sessionId: 'omp-fake-session',
          sessionFile: this.fakeOptions.sessionFile,
          model: MODEL,
          contextUsage: { tokens: 2048, contextWindow: MODEL.contextWindow },
          hasPendingAsyncWork: false,
        });
      case 'get_session_stats':
        return ok({ contextUsage: { tokens: 2048, contextWindow: MODEL.contextWindow } });
      case 'get_available_models':
        return ok({ models: [MODEL] });
      case 'get_available_commands':
        return ok({ commands: [] });
      case 'prompt':
        return promptAck(id);
      case 'compact':
        // 真机回执只有 tokensBefore；usage 是摘要调用自身用量（BP-ENG-008：
        // 绝不能当压缩后水位）。after 由适配器紧随回执的 get_session_stats 补读。
        return ok({
          tokensBefore: 180_000,
          usage: { input: 900, output: 12, totalTokens: 912 },
        });
      case 'abort_and_restore_queue':
        // 真实回执字段 = {steering, followUp}（raw/24/s3-restore.jsonl）。
        return ok({ steering: [], followUp: [] });
      default:
        return ok({});
    }
  }

  /** 按录制 wire 顺序回放事件；response/ready 已在测试侧滤除。 */
  private replayFrames(frames: readonly OmpFrame[]): void {
    if (this.closed) return;
    const promptId = this.promptId;
    for (const frame of frames) {
      if (frame.type === 'ready' || frame.type === 'response') continue;
      if (frame.type === 'prompt_result') {
        const recordedId = typeof frame.id === 'string' ? frame.id : undefined;
        if (promptId !== undefined && recordedId !== promptId) {
          // 不静默放过：记录后仍以公开 prompt id 收口，测试会断言 replayErrors 为空。
          this.replayErrors.push(
            new Error(`omp replay: prompt_result id=${String(recordedId)} 与公开 prompt id=${promptId} 不一致`),
          );
          this.emit({ ...frame, id: promptId });
          continue;
        }
      }
      this.emit(frame);
    }
    if (frames.some((frame) => frame.type === 'prompt_result')) this.promptOpen = false;
  }

  /** 完整成功回合：真实帧序（agent_start → delta* → message_end → turn_end →
   *  agent_end → prompt_result）。正文 delta 为合成短句，结构同实测 text_delta。 */
  private playCompletedTurn(promptId: string): void {
    if (this.closed || !this.promptOpen) return;
    this.emit({ type: 'agent_start' });
    for (const delta of SCRIPT_DELTAS) {
      this.emit({
        type: 'message_update',
        messageId: 'msg-omp-1',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta },
      });
    }
    this.emit(
      assistantMessageEnd(USAGE, {
        // content 是合成短句（夹具只保留 usage/字段结构，未冒认真机正文）。
        content: [{ type: 'text', text: SCRIPT_TEXT }],
        stopReason: 'stop',
      }),
    );
    this.emit({
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'stop', duration: 42 },
    });
    this.emit({ type: 'agent_end', isTerminal: true });
    if (this.fakeOptions.omitPromptResult) return; // 故障注入：回合保持开启，等一下次 cancel
    this.promptOpen = false;
    this.emit(promptResultOk(promptId));
  }

  /** 只流出开头，回合保持开启：cancel 前/ dispose 前的在途形态。 */
  private playPartialTurn(): void {
    if (this.closed || !this.promptOpen) return;
    this.emit({ type: 'agent_start' });
    this.emit({
      type: 'message_update',
      messageId: 'msg-omp-open',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'partial answer' },
    });
  }

  /** 取消收据：`status:"aborted"`（raw/24/s2-wait-abort.jsonl 实测形态）。 */
  private playAbortedTurn(): void {
    if (this.closed || !this.promptOpen || !this.promptId) return;
    const id = this.promptId;
    this.promptOpen = false;
    this.emit({
      type: 'prompt_result',
      id,
      agentInvoked: true,
      status: 'aborted',
      sessionSettled: true,
    });
  }

  private later(task: () => void): void {
    setTimeout(task, 0);
  }
}

export interface OmpTestHarnessOptions {
  cwd: string;
  sessionDir: string;
  sessionId?: string;
  autoCompletePrompts?: boolean;
  /** true：合成成功回合省略 prompt_result，宿主回合保持开启（故障注入用）。 */
  omitPromptResult?: boolean;
  /** true：`compact` 请求只记账不回执（模拟引擎静默），dispose 时才 reject。 */
  holdCompact?: boolean;
  /** 录制回放计划；提供时 FakeOmpTransport 不再走合成脚本。 */
  replay?: OmpReplayPlan;
  /** FoldCtx.modelId / turn_end 盖章（回放测试用录制里的真实模型 id）。 */
  modelId?: string;
  /** resume 场景：续接的会话文件绝对路径（omp 的 engineSessionId 主锚）。 */
  resumeSessionId?: string;
}

export interface OmpTestHarness {
  readonly adapter: OmpAdapter;
  readonly driver: EngineTestDriver;
  readonly cwd: string;
  readonly eventSource: EngineEventSource;
  /** `createTransport` 在 `spawnEngine` 时才被调用，故 start() 后可用。 */
  readonly fake: FakeOmpTransport;
  start(): Promise<{ engineSessionId: string }>;
}

/** 组装 omp 公开驱动：事件源 → 适配器（注入 FakeOmpTransport）→ 共享下游管线。 */
export function createOmpTestHarness(options: OmpTestHarnessOptions): OmpTestHarness {
  const source = createEngineEventSource();
  const sessionFile = join(options.sessionDir, 'omp-session.jsonl');
  let fake: FakeOmpTransport | undefined;

  const adapter = new OmpAdapter(
    {
      cwd: options.cwd,
      sessionDir: options.sessionDir,
      ...(options.resumeSessionId === undefined ? {} : { resumeSessionId: options.resumeSessionId }),
      // 看门狗在测试里没有意义，关闭避免长定时器。
      turnTimeoutMin: 0,
      createTransport: (transportOptions) => {
        fake = new FakeOmpTransport(transportOptions, {
          sessionFile,
          ...(options.autoCompletePrompts === undefined
            ? {}
            : { autoCompletePrompts: options.autoCompletePrompts }),
          ...(options.omitPromptResult === undefined
            ? {}
            : { omitPromptResult: options.omitPromptResult }),
          ...(options.holdCompact === undefined ? {} : { holdCompact: options.holdCompact }),
          ...(options.replay === undefined ? {} : { replay: options.replay }),
        });
        return fake;
      },
    },
    source.emit,
  );

  const driver = new EngineTestDriver({
    adapter,
    engine: 'omp',
    sessionId: options.sessionId ?? 'omp-public-pipeline',
    cwd: options.cwd,
    eventSource: source,
    modelId: options.modelId ?? `${MODEL.provider}/${MODEL.id}`,
    skipTimingConservation: options.replay !== undefined,
  });

  return {
    adapter,
    driver,
    cwd: options.cwd,
    eventSource: source,
    get fake(): FakeOmpTransport {
      if (!fake) throw new Error('FakeOmpTransport 尚未创建：先调用 start()');
      return fake;
    },
    start: () => driver.start(),
  };
}
