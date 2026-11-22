/**
 * Pi 适配器测试夹具：**假传输通道** + 1.6.0 真实帧样本（协议面自 1.4.0 未变）。
 *
 * 为什么不 spawn 真 CLI：Pi 1.6.0 需要 Node ≥ 22.19 与用户凭据；单测必须零网络、
 * 零凭据、可在 CI 跑。假通道实现 `PiChannel` 的**全部四个出口**（write / request /
 * dispose / 退出通知），因此测试走的是与生产同一条 `PiAdapter` 事件路径，只是
 * 「进程」换成了脚本化应答。
 *
 * 帧形状逐字取自官方文档（`docs/rpc-commands.md` / `docs/json.md` /
 * `docs/rpc-extension-ui.md`）与 `src/modes/rpc/rpc-types.ts`；`wire.jsonl` 回放
 * 样本见 `test/snapshots/pi/`。
 */

import type { PiChannel, PiCommand, PiExit, PiTransportOptions } from '../PiTransport';
import type { PiExtensionUIResponse, PiFrame, PiModel, PiResponseFrame } from '../piProtocol';

/** 测试用模型目录（覆盖：支持 max 的 reasoning 模型 / 只到 high 的 / 非 reasoning / 带图片）。 */
export const PI_TEST_MODELS: PiModel[] = [
  {
    id: 'claude-sonnet-4',
    name: 'Claude Sonnet 4',
    provider: 'anthropic',
    api: 'anthropic-messages',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 200_000,
    maxTokens: 16_384,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    // xhigh/max 均显式映射 → 两档都可用（1.4.0 的 GPT-5.6 同型）。
    thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
  },
  {
    id: 'claude-haiku-4',
    name: 'Claude Haiku 4',
    provider: 'anthropic',
    reasoning: true,
    input: ['text'],
    contextWindow: 200_000,
    maxTokens: 8_192,
    // 只到 high：xhigh/max 缺映射 → 不支持（本端必须向下收敛）。
    thinkingLevelMap: {},
  },
  {
    id: 'text-only',
    name: 'Text Only',
    provider: 'local',
    reasoning: false,
    input: ['text'],
    contextWindow: 32_000,
  },
];

export interface FakeChannelReply {
  success?: boolean;
  data?: unknown;
  error?: string;
}

/** 脚本化应答：`undefined` = 使用默认表。 */
export type FakeResponder = (cmd: PiCommand) => FakeChannelReply | undefined;

const DEFAULT_STATE = {
  model: PI_TEST_MODELS[0],
  thinkingLevel: 'max',
  isStreaming: false,
  isCompacting: false,
  sessionFile: '/tmp/pi-sessions/-work/sess-1.jsonl',
  sessionId: 'sess-1',
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

/** 默认应答表（覆盖 `start()` 与常用命令；未知命令回成功空数据）。 */
export function defaultPiResponder(cmd: PiCommand): FakeChannelReply | undefined {
  switch (cmd.type) {
    case 'get_state':
      return { success: true, data: DEFAULT_STATE };
    case 'get_available_models':
      return { success: true, data: { models: PI_TEST_MODELS } };
    case 'get_available_thinking_levels':
      return { success: true, data: { levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] } };
    case 'get_commands':
      return {
        success: true,
        data: {
          commands: [
            { name: 'review', description: 'Review the diff', source: 'prompt' },
            { name: 'skill:deploy', description: 'Deploy', source: 'skill' },
          ],
        },
      };
    case 'get_session_stats':
      return { success: true, data: { contextUsage: { tokens: 1_200, contextWindow: 200_000 }, cost: 0.02 } };
    case 'set_model': {
      const provider = typeof cmd.provider === 'string' ? cmd.provider : '';
      const modelId = typeof cmd.modelId === 'string' ? cmd.modelId : '';
      const model = PI_TEST_MODELS.find((m) => m.provider === provider && m.id === modelId);
      return model ? { success: true, data: model } : { success: false, error: `Model not found: ${provider}/${modelId}` };
    }
    case 'set_thinking_level':
      return { success: true };
    case 'prompt':
      return { success: true, data: { disposition: 'started' } };
    case 'steer':
    case 'follow_up':
      return { success: true, data: { disposition: 'queued' } };
    case 'abort':
    case 'abort_retry':
      return { success: true };
    case 'compact':
      return {
        success: true,
        data: {
          summary: 'Summary',
          firstKeptEntryId: 'e1',
          tokensBefore: 150_000,
          estimatedTokensAfter: 32_000,
          usage: { input: 30_000, output: 1_000, cacheRead: 0, cacheWrite: 0, totalTokens: 31_000, cost: { total: 0.01 } },
        },
      };
    case 'clone':
      return { success: true, data: { cancelled: false } };
    case 'switch_session':
      return { success: true, data: { cancelled: false } };
    default:
      return { success: true };
  }
}

/** 假传输：记录出站命令，允许测试逐帧注入入站帧。 */
export class FakePiChannel implements PiChannel {
  readonly sent: PiCommand[] = [];
  readonly uiResponses: PiExtensionUIResponse[] = [];
  readonly transportOptions: PiTransportOptions | undefined;
  exited = false;
  stderrTail = '';
  pid = 42;
  /** 覆盖默认应答（返回 undefined 时回落默认表）。 */
  responder: FakeResponder | undefined;
  /** `get_state` 之后的会话文件（fork/clone 场景由测试改写）。 */
  stateOverride: Partial<typeof DEFAULT_STATE> | undefined;
  private onFrameCb: ((frame: PiFrame) => void) | undefined;
  private onExitCb: ((exit: PiExit) => void) | undefined;

  constructor(responder?: FakeResponder) {
    this.responder = responder;
  }

  /** 作为 `PiAdapterOptions.createChannel` 的返回值：接上适配器的回调。 */
  attach(options: PiTransportOptions): FakePiChannel {
    this.onFrameCb = options.onFrame;
    this.onExitCb = options.onExit;
    (this as { transportOptions?: PiTransportOptions }).transportOptions = options;
    return this;
  }

  write(frame: PiCommand | PiExtensionUIResponse): void {
    if (frame.type === 'extension_ui_response') this.uiResponses.push(frame as PiExtensionUIResponse);
    else this.sent.push(frame as PiCommand);
  }

  request(command: PiCommand, _opts?: { timeoutMs?: number | null }): Promise<PiResponseFrame> {
    this.sent.push(command);
    const custom = this.responder?.(command);
    const reply = custom ?? defaultPiResponder(command) ?? { success: true };
    if (command.type === 'get_state' && this.stateOverride) {
      return Promise.resolve({
        type: 'response',
        command: 'get_state',
        success: true,
        data: { ...DEFAULT_STATE, ...this.stateOverride },
      });
    }
    return Promise.resolve({
      type: 'response',
      command: command.type,
      success: reply.success !== false,
      ...(reply.data !== undefined ? { data: reply.data } : {}),
      ...(reply.error !== undefined ? { error: reply.error } : {}),
    });
  }

  dispose(): Promise<void> {
    this.exited = true;
    return Promise.resolve();
  }

  /** 注入一帧（模拟引擎 stdout）。 */
  emit(frame: PiFrame): void {
    this.onFrameCb?.(frame);
  }

  /** 模拟进程退出。 */
  exit(error?: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.onExitCb?.({ code: 1, signal: null, error: error ?? new Error('pi process exited (code=1 signal=null)') });
  }

  /** 出站命令类型序列（断言协议顺序用）。 */
  types(): string[] {
    return this.sent.map((c) => c.type);
  }

  last(type: string): PiCommand | undefined {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      if (this.sent[i]?.type === type) return this.sent[i];
    }
    return undefined;
  }
}
