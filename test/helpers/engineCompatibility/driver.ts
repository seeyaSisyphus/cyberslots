/**
 * EngineTestDriver — 三引擎 fake 驱动共享的公开动作与真实下游管线。
 *
 * 规则边界：
 *   · 只调用适配器公开方法，不碰私有字段；
 *   · 事件 → EngineInvariantMonitor → 真实 `foldMessages` → 真实 `ChangeTracker`
 *     → 真实 `toRemoteMessages`，不另造折叠/归因/投影；
 *   · 不拉 SessionManager / RemoteService，不伪造 `user.echo`。
 *
 * `EngineAdapter` 的事件 sink 在构造器注入、接口没有公开 attach 口，故本驱动额外
 * 接收 `eventSource`：引擎专用驱动先 `createEngineEventSource()`，把 `source.emit`
 * 交给适配器构造器，再把它交给本驱动。source 会缓冲订阅前的事件，构造顺序不丢帧。
 *
 * electron mock 由消费测试负责（`ChangeTracker` 构造时会读 `app.getPath`）。
 */
import type { SessionChangeEntry } from '@shared/ipc';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import { buildFoldCtx } from '@shared/foldContext';
import { foldMessages, type FoldCtx } from '@shared/messageFold';
import type { RemoteMessage } from '@shared/remote';
import type {
  EngineEvent,
  EngineId,
  PermissionMode,
  SteerCancelResult,
  UnifiedMessage,
} from '@shared/types';

import type { EmittedEventSink } from '../../../src/main/engine/ir';
import type { FacetedEngineAdapter } from '../../../src/main/engine/EngineAdapter';
import { ChangeTracker } from '../../../src/main/engine/changeTracker';
import { trackToolUpsertAttribution } from '../../../src/main/engine/fileMutationRisk';
import { toRemoteMessages } from '../../../src/main/remote/settingsProjection';

import {
  EngineInvariantMonitor,
  type EngineInvariantReport,
} from './invariantMonitor';

export interface EngineEventSource {
  /** 适配器构造器要的 sink；事件在无订阅者时先缓冲。 */
  readonly emit: EmittedEventSink;
  /** 订阅后按到达顺序重放缓冲，再持续转发。 */
  subscribe(listener: EmittedEventSink): () => void;
}

export function createEngineEventSource(): EngineEventSource {
  const listeners = new Set<EmittedEventSink>();
  const buffered: EngineEvent[] = [];
  return {
    emit(event) {
      if (listeners.size === 0) {
        buffered.push(event);
        return;
      }
      for (const listener of listeners) listener(event);
    },
    subscribe(listener) {
      listeners.add(listener);
      for (const event of buffered.splice(0)) listener(event);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface EngineTestDriverOptions {
  adapter: FacetedEngineAdapter;
  engine: EngineId;
  sessionId: string;
  cwd: string;
  /** 见文件头：适配器构造时使用的 source（不是适配器私有字段）。 */
  eventSource: EngineEventSource;
  /** FoldCtx.modelId（turn_end 盖章）。 */
  modelId?: string;
  /** FoldCtx.agentPreset（dsh 的 plan 闸口按 preset 分档）。 */
  agentPreset?: string;
  /** 传给 EngineInvariantMonitor；默认 false（后台任务可合法跨回合存活）。 */
  requireBackgroundQuiescence?: boolean;
  /** 无虚拟时钟的录播线回放可跳过 `usage.timing-conservation`。 */
  skipTimingConservation?: boolean;
}

export class EngineTestDriver {
  private readonly monitor: EngineInvariantMonitor;
  private readonly changeTracker: ChangeTracker;
  private readonly eventLog: EngineEvent[] = [];
  private messageList: UnifiedMessage[] = [];
  private changeChain: Promise<void> = Promise.resolve();
  private readonly changeErrors: unknown[] = [];
  private foldClock = 0;
  private uuidCounter = 0;
  private planMode = false;
  private readonly foldNow = (): number => 1_700_000_000_000 + ++this.foldClock;
  private readonly foldUuid = (): string => `engine-test-${++this.uuidCounter}`;

  constructor(private readonly opts: EngineTestDriverOptions) {
    this.monitor = new EngineInvariantMonitor({
      requireBackgroundQuiescence: opts.requireBackgroundQuiescence,
      engine: opts.engine,
      skipTimingConservation: opts.skipTimingConservation,
    });
    this.changeTracker = new ChangeTracker();
    opts.eventSource.subscribe((event) => this.ingest(event));
  }

  /** 只读事件流；dispose 之后的迟到帧也会留在末尾（monitor 同时记违例）。 */
  get events(): readonly EngineEvent[] {
    return this.eventLog;
  }

  get messages(): readonly UnifiedMessage[] {
    return this.messageList;
  }

  /** 每次按当前消息真实投影；与手机端 `toRemoteMessages` 同源。 */
  get remoteMessages(): readonly RemoteMessage[] {
    return toRemoteMessages(this.messageList);
  }

  /** 变更串行链里捕获的异步错误（settleChanges 会重抛）。 */
  get errors(): readonly unknown[] {
    return this.changeErrors;
  }

  async start(): Promise<{ engineSessionId: string }> {
    return this.opts.adapter.start();
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    return this.opts.adapter.prompt(text, attachments, effort);
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    const adapter = this.opts.adapter;
    if (typeof adapter.answerPermission !== 'function') {
      throw new Error('EngineTestDriver: adapter does not implement answerPermission');
    }
    this.monitor.notePermissionAnswer(requestId, optionId, note);
    // 同步透传：消费用例在调用后立刻断言 permission.resolved / reply POST（异步分支由引擎
    // 事件驱动）；改成 async 会让数十处消费调用变成新的未处理 Promise，超出驱动职责。
    void adapter.answerPermission(requestId, optionId, note);
  }

  async cancel(): Promise<void> {
    return this.opts.adapter.cancel();
  }

  /**
   * 公开模式/模型热切透传。
   *
   * 这里刻意只搬运调用、不登记「期望生效」——各引擎的真实语义不同
   * （dsh/opencode 成功后才翻本地；claude/codex 乐观本地并由后续回合兜底），
   * 期望值必须由每个用例按 `modelSwitchEffect` 登记，不能在驱动层统一假设。
   */
  async setModel(modelId: string): Promise<ModelSwitchEffect | void> {
    return this.opts.adapter.setModel(modelId);
  }

  async setMode(mode: PermissionMode): Promise<void> {
    return this.opts.adapter.setMode(mode);
  }

  async setPlanMode(active: boolean): Promise<void> {
    return this.opts.adapter.setPlanMode(active);
  }

  /** 公开 `steer` 透传；`false` = 当前没有可引导的回合（不是错误）。 */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    const adapter = this.opts.adapter;
    if (typeof adapter.steer !== 'function') {
      throw new Error('EngineTestDriver: adapter does not implement steer');
    }
    if (messageId) {
      const activeTurnId = [...this.eventLog].reverse().find((event) => event.type === 'turn.started')?.turnId;
      this.monitor.noteSteerAccepted(this.opts.sessionId, messageId, {
        hostManaged: false,
        ...(activeTurnId !== undefined && activeTurnId > 0 ? { turnId: activeTurnId } : {}),
      });
    }
    let accepted = false;
    try {
      accepted = await adapter.steer(text, attachments, messageId);
    } finally {
      if (!accepted && messageId) {
        this.monitor.rollbackSteerAccepted(this.opts.sessionId, messageId);
      }
    }
    return accepted;
  }

  /** 公开 `cancelSteer` 透传；无撤回通道的引擎返回 `'unsupported'`（同生产口径）。 */
  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    const adapter = this.opts.adapter;
    if (typeof adapter.cancelSteer !== 'function') return 'unsupported';
    return adapter.cancelSteer(messageId);
  }

  /** 公开 `compact` 透传；无压缩通道的引擎抛错（测试据此显式跳过）。 */
  async compact(): Promise<void> {
    const adapter = this.opts.adapter;
    if (typeof adapter.compact !== 'function') {
      throw new Error('EngineTestDriver: adapter does not implement compact');
    }
    return adapter.compact();
  }

  /**
   * 先等适配器 dispose 完成（含其合法清账事件），完成后才 seal。
   *
   * `waitForSettle`：kimi/pi 的终态由 prompt 的 `finally` 在 `dispose()` 返回后的
   * 微任务里补发（dispose 只解挂 active，不等 finally）。需要断言「dispose 恰好一条
   * 终态」的用例应传 true —— 让出一轮**宏任务**等 finally 落地，否则这条合法终态会
   * 被记成 `event.after-seal` + `turn.open-at-finalize`（2026-11-10 实测 5 跑 3 红）。
   * 默认 false：假时钟用例（watchdog）不能等真实 `setTimeout`，保持原 seal 时机。
   */
  async dispose(options: { waitForSettle?: boolean } = {}): Promise<void> {
    try {
      await this.opts.adapter.dispose();
      if (options.waitForSettle) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    } finally {
      this.monitor.seal('disposed');
    }
  }

  finalize(): EngineInvariantReport {
    return this.monitor.finalize();
  }

  /** 等变更串行链排空（期间新入队的事件也纳入），然后重抛异步错误。 */
  async settleChanges(): Promise<void> {
    for (;;) {
      const tail = this.changeChain;
      await tail;
      if (tail === this.changeChain) break;
    }
    if (this.changeErrors.length === 1) {
      throw this.changeErrors[0];
    }
    if (this.changeErrors.length > 1) {
      throw new AggregateError(this.changeErrors, 'EngineTestDriver: change pipeline failed');
    }
  }

  /** settleChanges 后才读清单，避免与 scanTurnEnd 抢跑。 */
  async changes(): Promise<readonly SessionChangeEntry[]> {
    await this.settleChanges();
    return this.changeTracker.list(this.opts.sessionId, this.opts.cwd);
  }

  private ingest(event: EngineEvent): void {
    this.eventLog.push(event);
    this.monitor.observe(event);
    // seal 后的迟到旧代帧只留证，不再改消息/归因（旧代不得污染新结论）。
    if (this.monitor.isSealed) return;

    this.messageList = foldMessages(this.messageList, event, this.foldCtx(event));
    if (event.type === 'modes.update') this.planMode = event.planMode;

    switch (event.type) {
      case 'turn.started':
        this.enqueueChange(() => this.changeTracker.onTurnStart(this.opts.sessionId, this.opts.cwd));
        break;
      case 'tool.upsert':
        trackToolUpsertAttribution(this.changeTracker, this.opts.sessionId, this.opts.cwd, event);
        break;
      case 'turn.ended':
        this.changeTracker.noteTurnEnded(this.opts.sessionId);
        this.enqueueChange(() => this.changeTracker.scanTurnEnd(this.opts.sessionId, this.opts.cwd));
        break;
    }
  }

  private foldCtx(event: EngineEvent): FoldCtx {
    return {
      ...buildFoldCtx({
        event,
        engine: this.opts.engine,
        modelId: this.opts.modelId,
        agentPreset: this.opts.agentPreset,
        planMode: this.planMode,
        planModeBefore: event.type === 'modes.update' ? this.planMode : undefined,
        lang: 'zh',
      }),
      now: this.foldNow,
      uuid: this.foldUuid,
    };
  }

  private enqueueChange(task: () => Promise<void>): void {
    this.changeChain = this.changeChain.then(task).catch((error: unknown) => {
      this.changeErrors.push(error);
    });
  }
}
