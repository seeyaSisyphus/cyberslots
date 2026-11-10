/**
 * Qoder 公开驱动 — FakeQoderChannel（不 spawn）+ 真实 `QoderAdapter` + 共享 `EngineTestDriver`。
 *
 * 边界：
 *   · 只经 `QoderAdapterOptions.createChannel` 注入假 ACP 通道；
 *   · 版本探测与 spawn 解析注入常量，`start()` 走真实 ACP 握手（initialize → session/new）；
 *   · `session/update` 通知与 `session/request_permission` 反向请求经
 *     `FakeQoderChannel.push` 进入适配器真实 `onMessage` 入口；
 *   · `session/prompt` 的应答由测试显式兑现（`completeTurn`），因此可在回合进行中
 *     注入正文/工具帧，与真实 ACP 的「长回合 + 通知流」同形。
 */
import type { EngineEvent } from '@shared/types';

import type { JsonRpcMessage } from '../../../src/main/engine/qoder/qoderProtocol';
import { QoderAdapter, type QoderAdapterOptions } from '../../../src/main/engine/qoder/QoderAdapter';
import { FakeQoderChannel } from '../../../src/main/engine/qoder/fixtures/fakeChannel';
import {
  createEngineEventSource,
  EngineTestDriver,
  type EngineEventSource,
} from './driver';

export const QODER_TEST_SESSION_ID = 'qoder-public-pipeline';
export const QODER_TEST_MODEL = 'qwen3-coder';

/** ACP `session/update` 的载荷（`sessionUpdate` 判别字段 + 各自字段）。 */
export type QoderSessionUpdate = Record<string, unknown> & { sessionUpdate: string };

export interface QoderTestDriverOptions {
  cwd: string;
  sessionId?: string;
  modelId?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const TEST_MODELS = {
  currentModelId: QODER_TEST_MODEL,
  availableModels: [
    { modelId: QODER_TEST_MODEL, name: 'Qwen3 Coder' },
    { modelId: 'qwen3-max', name: 'Qwen3 Max' },
  ],
};

const TEST_MODES = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'auto', name: 'Auto' },
    { id: 'bypass_permissions', name: 'Bypass' },
    { id: 'plan', name: 'Plan' },
  ],
};

export class QoderTestDriver extends EngineTestDriver {
  readonly adapter: QoderAdapter;
  private readonly source: EngineEventSource;
  private readonly state: {
    channel: FakeQoderChannel | undefined;
    pendingPrompt: Deferred<unknown> | undefined;
    sessionId: string;
  };

  constructor(options: QoderTestDriverOptions) {
    const source = createEngineEventSource();
    const sessionId = options.sessionId ?? QODER_TEST_SESSION_ID;
    const state: {
      channel: FakeQoderChannel | undefined;
      pendingPrompt: Deferred<unknown> | undefined;
      sessionId: string;
    } = { channel: undefined, pendingPrompt: undefined, sessionId };

    const adapterOptions: QoderAdapterOptions = {
      cwd: options.cwd,
      permissionMode: 'default',
      ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
      // 看门狗在测试里没有意义，关闭避免长定时器。
      turnTimeoutMin: 0,
      probeVersion: () => '1.1.82',
      resolveSpawn: (args) => ({ command: 'qodercli', args, label: 'qodercli', installType: 'native' }),
      createChannel: (transport) => {
        const channel = new FakeQoderChannel({
          onMessage: transport.onMessage,
          onExit: transport.onExit,
          respond: (method) => {
            switch (method) {
              case 'initialize':
                return { protocolVersion: 1, agentInfo: { name: 'qoder-cli', version: '1.1.82' } };
              case 'session/new':
                return { sessionId, models: TEST_MODELS, modes: TEST_MODES };
              case 'session/prompt': {
                const pending = deferred<unknown>();
                state.pendingPrompt = pending;
                return pending.promise;
              }
              default:
                return {};
            }
          },
        });
        state.channel = channel;
        return channel;
      },
    };

    const adapter = new QoderAdapter(adapterOptions, source.emit);
    super({
      adapter,
      engine: 'qoder',
      sessionId,
      cwd: options.cwd,
      eventSource: source,
      modelId: options.modelId ?? QODER_TEST_MODEL,
    });
    this.adapter = adapter;
    this.source = source;
    this.state = state;
  }

  /** 通道在 `start()` 才创建；此前访问给出明确错误（而不是静默 undefined）。 */
  get channel(): FakeQoderChannel {
    if (!this.state.channel) {
      throw new Error('QoderTestDriver: channel 尚未创建（先调用 start()）');
    }
    return this.state.channel;
  }

  /** `session/prompt` 是否已在途（测试据此等应答挂起后再注入帧/收尾）。 */
  get promptPending(): boolean {
    return this.state.pendingPrompt !== undefined;
  }

  /** 注入一条 ACP 通知（agent → client）。 */
  pushUpdate(update: QoderSessionUpdate): void {
    this.channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: this.state.sessionId, update },
    });
  }

  pushText(text: string): void {
    this.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  }

  pushToolCall(update: Record<string, unknown>): void {
    this.pushUpdate({ sessionUpdate: 'tool_call', ...update });
  }

  pushToolUpdate(update: Record<string, unknown>): void {
    this.pushUpdate({ sessionUpdate: 'tool_call_update', ...update });
  }

  /** ACP 反向请求：`session/request_permission`（原生审批面）。 */
  pushPermissionRequest(id: number | string, params: Record<string, unknown>): void {
    this.channel.push({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId: this.state.sessionId, ...params },
    });
  }

  /** 直接注入任意 JSON-RPC 帧（异常/迟到帧场景）。 */
  pushMessage(message: JsonRpcMessage): void {
    this.channel.push(message);
  }

  /** 兑现 `session/prompt` 应答（回合收尾由适配器按 stopReason 落账）。 */
  completeTurn(
    stopReason = 'end_turn',
    usage: Record<string, unknown> = {
      inputTokens: 12,
      outputTokens: 5,
      cachedReadTokens: 2,
      totalTokens: 19,
    },
  ): void {
    const pending = this.state.pendingPrompt;
    if (!pending) throw new Error('QoderTestDriver: 没有在途的 session/prompt');
    this.state.pendingPrompt = undefined;
    pending.resolve({ stopReason, usage });
  }

  /** 直接把迟到帧投到共享 sink（dispose 后 monitor 的 after-seal 判据用）。 */
  emitLate(event: EngineEvent): void {
    this.source.emit(event);
  }
}
