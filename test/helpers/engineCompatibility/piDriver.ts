/**
 * Pi 公开驱动 — FakePiChannel（不 spawn）+ 真实 `PiAdapter` + 共享 `EngineTestDriver`。
 *
 * 边界：
 *   · 只经 `PiAdapterOptions.createChannel` 注入假通道（生产默认 `createPiProcessChannel`），
 *     不触碰任何适配器私有字段；
 *   · CLI 版本探测与 spawn 解析全部注入为常量，`start()` 只走真实适配器状态机；
 *   · 入站帧仍走适配器真实的 `onFrame` 入口（`FakePiChannel.emit`），不是绕过它直发事件；
 *   · 事件交给共享驱动：真实 `foldMessages` → `ChangeTracker` → `toRemoteMessages`。
 *
 * 帧形状取自 `src/main/engine/pi/fixtures/fakeChannel.ts` 与官方 wire（1.4.0 起未变）
 * （`message_update{assistantMessageEvent:{type:'text_delta'}}`、
 * `tool_execution_start/end`、唯一回合静止边界 `agent_settled`）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineEvent } from '@shared/types';

import type { PiFrame } from '../../../src/main/engine/pi/piProtocol';
import { PiAdapter, type PiAdapterOptions } from '../../../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../../../src/main/engine/pi/fixtures/fakeChannel';
import {
  createEngineEventSource,
  EngineTestDriver,
  type EngineEventSource,
} from './driver';

/** 测试会话 id（与 FakePiChannel 的 `get_state.sessionFile` 解耦）。 */
export const PI_TEST_SESSION_ID = 'pi-public-pipeline';

const PI_TEST_MODEL = 'anthropic/claude-sonnet-4';

export interface PiTestDriverOptions {
  cwd: string;
  sessionDir: string;
  sessionId?: string;
  modelId?: string;
}

/** 一条 assistant 消息的真实帧形（字段来自 `json.md`；数值为测试值）。 */
export interface PiAssistantMessageOptions {
  text: string;
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  stopReason?: string;
}

function assistantMessage(options: PiAssistantMessageOptions): Record<string, unknown> {
  const usage = options.usage;
  return {
    role: 'assistant',
    content: [{ type: 'text', text: options.text }],
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    usage: usage
      ? {
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead ?? 0,
          cacheWrite: usage.cacheWrite ?? 0,
          totalTokens:
            usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + usage.output,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        }
      : undefined,
    stopReason: options.stopReason ?? 'stop',
  };
}

export class PiTestDriver extends EngineTestDriver {
  readonly adapter: PiAdapter;
  readonly channel: FakePiChannel;
  private readonly source: EngineEventSource;
  private disposed = false;

  constructor(options: PiTestDriverOptions) {
    const source = createEngineEventSource();
    const channel = new FakePiChannel();
    mkdirSync(options.sessionDir, { recursive: true });
    const sessionFile = join(options.sessionDir, `${options.sessionId ?? PI_TEST_SESSION_ID}.jsonl`);
    writeFileSync(sessionFile, '');
    channel.stateOverride = { sessionFile };
    const adapterOptions: PiAdapterOptions = {
      cwd: options.cwd,
      sessionDir: options.sessionDir,
      permissionMode: 'default',
      ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
      // 看门狗在测试里没有意义，关闭避免长定时器。
      turnTimeoutMin: 0,
      createChannel: (transport) => channel.attach(transport),
      probeVersion: () => '1.6.0',
      resolveSpawn: (args) => ({ command: 'pi', args }),
    };
    const adapter = new PiAdapter(adapterOptions, source.emit);
    super({
      adapter,
      engine: 'pi',
      sessionId: options.sessionId ?? PI_TEST_SESSION_ID,
      cwd: options.cwd,
      eventSource: source,
      modelId: options.modelId ?? PI_TEST_MODEL,
    });
    this.adapter = adapter;
    this.channel = channel;
    this.source = source;
  }

  /** 注入一帧（与真实 stdout 同一条 `handleFrame` 入口）。 */
  emit(frame: PiFrame): void {
    this.channel.emit(frame);
  }

  /** `message_start` → 若干 `text_delta` → `message_end`（delta-only wire）。 */
  emitAssistantText(text: string, options: Omit<PiAssistantMessageOptions, 'text'> & { deltas?: readonly string[] } = {}): void {
    this.emit({ type: 'message_start', message: { role: 'assistant' } });
    const deltas = options.deltas ?? [text];
    for (const delta of deltas) {
      this.emit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta },
      });
    }
    this.emit({
      type: 'message_end',
      message: assistantMessage({
        text,
        ...(options.usage !== undefined ? { usage: options.usage } : {}),
        ...(options.stopReason !== undefined ? { stopReason: options.stopReason } : {}),
      }),
    });
  }

  emitToolStart(toolCallId: string, toolName: string, args: Record<string, unknown>): void {
    this.emit({ type: 'tool_execution_start', toolCallId, toolName, args });
  }

  emitToolEnd(
    toolCallId: string,
    toolName: string,
    result: unknown,
    options: { isError?: boolean } = {},
  ): void {
    this.emit({
      type: 'tool_execution_end',
      toolCallId,
      toolName,
      result,
      ...(options.isError === true ? { isError: true } : {}),
    });
  }

  /** Pi 的唯一回合静止边界。 */
  settleTurn(aborted = false): void {
    this.emit({ type: 'agent_settled', aborted });
  }

  /** 直接把迟到帧投到共享 sink（dispose 后 monitor 的 after-seal 判据用）。 */
  emitLate(event: EngineEvent): void {
    this.source.emit(event);
  }

  override async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await super.dispose();
  }
}
