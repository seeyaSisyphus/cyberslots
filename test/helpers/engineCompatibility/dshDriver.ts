/**
 * DSH 专用公开驱动 — FakeDshHost + 真实 DshAdapter。
 *
 * 只替换宿主/传输边界：
 *   · `FakeDshHost` 覆写 `ensure/conn/subscribeSession/...`，不 spawn 任何进程；
 *   · 原始 follow 帧仍走真实 `normalizeFollowItem` 后再交给适配器的公开 host listener；
 *   · start/prompt/cancel/dispose 全走 DshAdapter 公开方法，不触碰私有字段。
 *
 * `dshRpc` 由消费测试做**模块级** mock（协议 normalizer 必须保留真实实现）；electron
 * 同样由消费测试 mock 到临时 userData。`resolveDsh.warmDshProbe` 也必须 mock 成
 * no-op：`DshServerHost` 基类构造器会预热 CLI 版本探测，否则会 spawn 真 CLI。
 */
import type { PermissionMode } from '@shared/types';
import type { EngineEvent } from '@shared/types';

import { DshAdapter } from '../../../src/main/engine/dsh/DshAdapter';
import {
  DshServerHost,
  type DshMuxListener,
  type DshServerInfo,
} from '../../../src/main/engine/dsh/DshServerHost';
import {
  normalizeEventsItem,
  normalizeFollowItem,
  type DshConnection,
  type DshNormalizedEvent,
  type DshTurnEndReason,
} from '../../../src/main/engine/dsh/protocol';
import {
  EngineTestDriver,
  createEngineEventSource,
  type EngineEventSource,
} from './driver';

export interface DshTestDriverOptions {
  sessionId: string;
  cwd: string;
  modelId?: string;
  agentPreset?: string;
  permissionMode?: PermissionMode;
}

const TURN_SCOPED_EVENT_TYPES = new Set(['turn/start', 'turn/end', 'assistant/message']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只改写录制帧里的回合号（正文/usage/seq 原样保留），便于按当前 prompt 序号派生。 */
function deriveTurn(frame: unknown, turn: number): unknown {
  if (!isRecord(frame) || !isRecord(frame.event)) return frame;
  const event = frame.event;
  if (typeof event.type !== 'string' || !TURN_SCOPED_EVENT_TYPES.has(event.type)) return frame;
  if (!isRecord(event.data)) return frame;
  return { ...frame, event: { ...event, data: { ...event.data, turn } } };
}

export class FakeDshHost extends DshServerHost {
  private readonly sessionListeners = new Map<string, Set<DshMuxListener>>();
  /** 退订后仍保留的 listener：模拟 dispose 后才到的 host 回调（适配器自身的
   *  disposed 闸门应把它们挡掉）。 */
  private readonly retainedListeners = new Map<string, Set<DshMuxListener>>();
  private readonly fakeExitListeners = new Set<() => void>();
  private stopped = false;
  private exitDelivered = false;

  constructor(private readonly sessionId: string) {
    super();
  }

  override get running(): boolean {
    return !this.stopped;
  }

  override get gen(): number {
    return 1;
  }

  override get origin(): string {
    return 'http://fake-dsh.local';
  }

  override conn(): DshConnection {
    return { origin: 'http://fake-dsh.local', cookie: 'fake-dsh-cookie' };
  }

  override async ensure(): Promise<DshServerInfo> {
    return { origin: this.origin, gen: this.gen };
  }

  override onExit(fn: () => void): () => void {
    this.fakeExitListeners.add(fn);
    return () => this.fakeExitListeners.delete(fn);
  }

  override onCatalogSignal(_fn: (event: string) => void): () => void {
    return () => undefined;
  }

  override onCommandsChanged(_fn: () => void): () => void {
    return () => undefined;
  }

  override onPluginsChanged(_fn: (reason: string) => void): () => void {
    return () => undefined;
  }

  override subscribeSession(sessionId: string, listener: DshMuxListener): () => void {
    const active = this.sessionListeners.get(sessionId) ?? new Set<DshMuxListener>();
    active.add(listener);
    this.sessionListeners.set(sessionId, active);
    const retained = this.retainedListeners.get(sessionId) ?? new Set<DshMuxListener>();
    retained.add(listener);
    this.retainedListeners.set(sessionId, retained);
    return () => {
      active.delete(listener);
      if (active.size === 0) this.sessionListeners.delete(sessionId);
    };
  }

  override subscribeSubagent(): () => void {
    return () => undefined;
  }

  override async readSubagentSnapshot(): Promise<null> {
    return null;
  }

  /** 瀑布应答（审批/提问）的**出站真实载荷**：卡片本地收口之外，引擎侧收到什么必须可断言。 */
  readonly responds: Array<{ eventId: string; outcome: Record<string, unknown> }> = [];

  override async respondEvent(
    eventId: string,
    outcome: Record<string, unknown>,
  ): Promise<{ ok: boolean; reason?: string }> {
    this.responds.push({ eventId, outcome });
    return { ok: true };
  }

  override stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    // 真实 host.stop 只是「杀进程派单」，exit 是稍后的事件；看门狗 kill 用例要
    // 观察「派单已发、exit 未到」的窗口（契约 303），故 exit 广播落在下一个宏任务。
    setImmediate(() => this.emitExit());
  }

  /** 宿主进程真正退出：广播 onExit（适配器据此收尾在途回合）。 */
  emitExit(): void {
    if (this.exitDelivered) return;
    this.exitDelivered = true;
    for (const fn of [...this.fakeExitListeners]) fn();
  }

  /** 原始 follow 帧 → 真实 normalizer → 当前会话 listener。 */
  pushWire(frame: unknown): DshNormalizedEvent | null {
    const event = normalizeFollowItem(this.sessionId, frame);
    if (!event) return null;
    for (const listener of this.sessionListeners.get(this.sessionId) ?? []) listener(event);
    return event;
  }

  pushEventWire(frame: unknown): DshNormalizedEvent | null {
    const event = normalizeEventsItem(frame);
    if (!event || event.kind === 'ready' || event.kind === 'catalogSignal' || event.kind === 'commandsChange' || event.kind === 'pluginsChange') {
      return null;
    }
    for (const listener of this.sessionListeners.get(this.sessionId) ?? []) listener(event);
    return event;
  }

  /** 退订后仍投给原 listener（适配器应自行丢弃，证明 disposed 闸门有效）。 */
  pushLateWire(frame: unknown): DshNormalizedEvent | null {
    const event = normalizeFollowItem(this.sessionId, frame);
    if (!event) return null;
    for (const listener of this.retainedListeners.get(this.sessionId) ?? []) listener(event);
    return event;
  }
}

export class DshTestDriver extends EngineTestDriver {
  readonly adapter: DshAdapter;
  readonly host: FakeDshHost;
  private readonly source: EngineEventSource;
  private promptCount: number;
  private nextSeq: number;
  private disposed: boolean;

  constructor(options: DshTestDriverOptions) {
    const host = new FakeDshHost(options.sessionId);
    const source = createEngineEventSource();
    const adapter = new DshAdapter(
      {
        cwd: options.cwd,
        sessionId: options.sessionId,
        ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
        ...(options.agentPreset !== undefined ? { agentPreset: options.agentPreset } : {}),
        permissionMode: options.permissionMode ?? 'default',
        turnTimeoutMin: 0,
      },
      host,
      source.emit,
    );
    super({
      adapter,
      engine: 'dsh',
      sessionId: options.sessionId,
      cwd: options.cwd,
      eventSource: source,
      ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
      ...(options.agentPreset !== undefined ? { agentPreset: options.agentPreset } : {}),
    });
    this.adapter = adapter;
    this.host = host;
    this.source = source;
    this.promptCount = 0;
    this.nextSeq = 10_000;
    this.disposed = false;
  }

  override async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    this.promptCount += 1;
    return super.prompt(text, attachments, effort);
  }

  /** 按当前 prompt 序号派生 turn 号（录制原值 3 → 本次第 1 回合 = 1）。 */
  replaySnapshot(frames: readonly unknown[], options: { deriveTurn?: boolean } = {}): DshNormalizedEvent[] {
    const turn = Math.max(1, this.promptCount);
    const out: DshNormalizedEvent[] = [];
    for (const frame of frames) {
      const event = this.host.pushWire(options.deriveTurn === false ? frame : deriveTurn(frame, turn));
      if (event) out.push(event);
    }
    return out;
  }

  pushWire(frame: unknown): DshNormalizedEvent | null {
    return this.host.pushWire(frame);
  }

  pushEventWire(frame: unknown): DshNormalizedEvent | null {
    return this.host.pushEventWire(frame);
  }

  pushLateWire(frame: unknown): DshNormalizedEvent | null {
    return this.host.pushLateWire(frame);
  }

  /** 分配一个单调递增的 wire seq（步长 2，留出反证探针的间隙）。
   *
   *  测试注入帧必须与 `turn/end` 共用同一水位：适配器的 `seq <= lastSeq` 闸门会
   *  把固定 seq 的迟到帧静默丢弃，令「不产生确认」这类负例空过（红队实证）。
   *  步长 2 还让「上一帧是否真的进了适配器」可以用 `seq - 1` 的探针帧反证：
   *  上一帧被接受时水位=seq，探针必被丢弃；被丢弃时水位 < seq - 1，探针必被接受。 */
  allocSeq(): number {
    const seq = this.nextSeq;
    this.nextSeq += 2;
    return seq;
  }

  /** 用真实 wire 形状收尾当前 prompt（cancel 场景用）。 */
  pushTurnEnd(reason: DshTurnEndReason = 'aborted'): DshNormalizedEvent | null {
    const seq = this.allocSeq();
    return this.pushWire({
      type: 'event',
      event: {
        type: 'turn/end',
        seq,
        time: seq,
        data: { turn: Math.max(1, this.promptCount), reason: { kind: reason } },
      },
    });
  }

  /** 直接把迟到 EngineEvent 投到共享 sink：正确 dispose 的适配器会吞掉 host 帧，
   *  这是唯一能触达 monitor after-seal 判据的测试接缝（不伪造适配器事件）。 */
  emitLateEvent(event: EngineEvent): void {
    this.source.emit(event);
  }

  override async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await super.dispose();
  }
}
