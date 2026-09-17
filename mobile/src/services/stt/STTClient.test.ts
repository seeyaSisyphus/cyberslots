/**
 * @vitest-environment jsdom
 *
 * STTClient（腾讯云 ASR 实时语音客户端）回归测试：
 * 1. stop() 的 600ms 收尾冲刷定时器必须被跟踪——停止后 600ms 内重开 start()，
 *    旧定时器不得在新会话中段触发 cleanup() 杀死新录音（关 WS/停采集，识别静默死亡）；
 * 2. stop() 冲刷窗口内迟到的 slice_type=2 稳态结果照常派发 onFinal，
 *    final=1 到达即结束冲刷并派发一次 onStopped；
 * 3. 冲刷窗口无 final=1 时 600ms 兜底定时器结束冲刷并派发 onStopped；
 * 4. slice_type=0（新分句开始）即使文本为空也必须派发 onInterim（上层据此提升结算）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { STTClientCallbacks } from './STTClient';

// ── 假 WebSocket：记录实例，手动驱动服务端帧 ──
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = 'arraybuffer';
  readyState = FakeWebSocket.CONNECTING;
  sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.({ type: 'open' } as Event);
    });
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = FakeWebSocket.CLOSED;
    queueMicrotask(() => {
      this.onclose?.({ code: code ?? 1000, reason: reason ?? '', wasClean: true } as CloseEvent);
    });
  }

  /** 模拟服务端下发一帧 JSON */
  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

// ── AudioCapture 桩：记录回调，不碰真实麦克风 ──
let lastCaptureCallbacks: { onChunk?: (b64: string) => void } | null = null;
const captureStartMock = vi.fn((callbacks: { onChunk?: (b64: string) => void }) => {
  lastCaptureCallbacks = callbacks;
  return Promise.resolve();
});
const captureStopMock = vi.fn();
vi.mock('./AudioCapture', () => ({
  AudioCapture: class {
    start = captureStartMock;
    stop = captureStopMock;
  },
}));

// ── remoteStore 桩：签名 RPC 秒回 ──
vi.mock('../../store/remoteStore', () => ({
  client: {
    state: 'ready',
    isConnected: () => true,
    ensureForegroundConnection: () => undefined,
    onState: () => () => undefined,
    call: vi.fn(() => Promise.resolve({ wsUrl: 'wss://fake.example.com/asr/v2/123?signature=x', voiceId: 'v-test' })),
  },
}));

import { STTClient } from './STTClient';

function makeCallbacks(): STTClientCallbacks & {
  ready: ReturnType<typeof vi.fn>;
  interim: ReturnType<typeof vi.fn>;
  final: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  stopped: ReturnType<typeof vi.fn>;
} {
  const cb = {
    ready: vi.fn(),
    interim: vi.fn(),
    final: vi.fn(),
    error: vi.fn(),
    stopped: vi.fn(),
  };
  return {
    ...cb,
    onReady: cb.ready,
    onInterim: cb.interim,
    onFinal: cb.final,
    onError: cb.error,
    onStopped: cb.stopped,
  };
}

/** 推进微任务队列（queueMicrotask / promise 链），假定时器下不受影响的等待手段。 */
async function flushMicro(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** 完成一次完整握手：start → 服务端首帧确认 → 返回 ws 实例。 */
async function startAndHandshake(client: STTClient, cb: STTClientCallbacks, index: number): Promise<FakeWebSocket> {
  const p = client.start('sess', cb);
  await flushMicro();
  const ws = FakeWebSocket.instances[index]!;
  ws.emit({ code: 0, message: 'success', voice_id: 'v-test' });
  await p;
  await flushMicro();
  return ws;
}

describe('STTClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    captureStartMock.mockClear();
    captureStopMock.mockClear();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stop() 后 600ms 内重开 start()：旧冲刷定时器不得杀死新会话', async () => {
    const client = new STTClient();
    const cb1 = makeCallbacks();
    const ws1 = await startAndHandshake(client, cb1, 0);

    // 停止第一轮：发送 end 帧并挂起 600ms 冲刷定时器
    client.stop();
    expect(ws1.sent.some((d) => typeof d === 'string' && d.includes('"end"'))).toBe(true);

    // 600ms 窗口内立即开始第二轮
    const cb2 = makeCallbacks();
    const ws2 = await startAndHandshake(client, cb2, 1);

    // 推进时间越过旧定时器到点 —— 若旧定时器未被取消，这里会关闭新会话
    await vi.advanceTimersByTimeAsync(1500);

    // 新会话必须存活：ws2 未被关闭、未派发错误、仍能收到识别结果
    expect(ws2.closed).toBeNull();
    expect(cb2.error).not.toHaveBeenCalled();
    ws2.emit({ code: 0, result: { slice_type: 2, voice_text_str: '第二轮识别' } });
    expect(cb2.final).toHaveBeenCalledWith('第二轮识别');

    client.abort();
  });

  it('stop() 冲刷窗口内迟到的稳态结果照常派发 onFinal，final=1 结束冲刷并派发一次 onStopped', async () => {
    const client = new STTClient();
    const cb = makeCallbacks();
    const ws = await startAndHandshake(client, cb, 0);

    client.stop();
    // 冲刷窗口内：服务端回冲当前分句的 slice_type=2 稳态结果
    ws.emit({ code: 0, result: { slice_type: 2, voice_text_str: '最后的句尾' } });
    expect(cb.final).toHaveBeenCalledWith('最后的句尾');
    expect(cb.stopped).not.toHaveBeenCalled();

    // final=1 到达：冲刷立即结束（不等 600ms），onStopped 恰好一次
    ws.emit({ code: 0, final: 1 });
    expect(cb.stopped).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(cb.stopped).toHaveBeenCalledTimes(1);
  });

  it('stop() 冲刷窗口无 final=1 时 600ms 兜底定时器结束冲刷并派发 onStopped', async () => {
    const client = new STTClient();
    const cb = makeCallbacks();
    const ws = await startAndHandshake(client, cb, 0);

    client.stop();
    expect(cb.stopped).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);
    expect(cb.stopped).toHaveBeenCalledTimes(1);
    expect(ws.closed).not.toBeNull();
  });

  it('slice_type=0（新分句开始）即使文本为空也必须派发 onInterim', async () => {
    const client = new STTClient();
    const cb = makeCallbacks();
    const ws = await startAndHandshake(client, cb, 0);

    ws.emit({ code: 0, result: { slice_type: 1, voice_text_str: '第一句话' } });
    expect(cb.interim).toHaveBeenCalledWith('第一句话', 1);

    ws.emit({ code: 0, result: { slice_type: 0, voice_text_str: '' } });
    expect(cb.interim).toHaveBeenCalledWith('', 0);

    client.abort();
  });

  it('未在录音时调用 stop() 为空操作，不派发 onStopped', async () => {
    const client = new STTClient();
    const cb = makeCallbacks();
    client.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(cb.stopped).not.toHaveBeenCalled();
  });

  it('stop() 必须先冲刷采集尾包再发 end 帧：尾包不得落在 end 之后', async () => {
    const client = new STTClient();
    const cb = makeCallbacks();
    const ws = await startAndHandshake(client, cb, 0);
    ws.sent.length = 0;

    // 停采集时冲刷末尾残余样本（真实 AudioCapture 同语义：stop() 内回调 onChunk）
    captureStopMock.mockImplementationOnce(() => {
      lastCaptureCallbacks?.onChunk?.('QUJD'); // 合法 base64（3 字节 PCM 片段）
    });

    client.stop();

    expect(ws.sent.length).toBe(2);
    expect(ws.sent[1]).toBe(JSON.stringify({ type: 'end' }));
    expect(ws.sent[0]).not.toBe(JSON.stringify({ type: 'end' }));
  });

  it('连接确认晚于中止：不得派发 onReady、不得重开麦克风', async () => {
    const client = new STTClient();
    const cb = makeCallbacks();
    const started = client.start('sess', cb);
    await flushMicro();
    const ws = FakeWebSocket.instances[0]!;

    client.abort(); // 连接期中止（组件 stop/切会话/出错）
    ws.readyState = FakeWebSocket.OPEN;
    ws.emit({ code: 0, message: 'success', voice_id: 'v-test' }); // 迟到的服务端确认
    await flushMicro();

    expect(cb.ready).not.toHaveBeenCalled();
    expect(captureStartMock).not.toHaveBeenCalled();
    await started.catch(() => undefined);
  });

  it('onReady 回调抛异常不得阻断协议推进：resolve 照常、采集照常启动', async () => {
    const client = new STTClient();
    const cb = makeCallbacks();
    cb.onReady = vi.fn(() => {
      throw new Error('haptics boom');
    });
    const started = client.start('sess', cb);
    await flushMicro();
    const ws = FakeWebSocket.instances[0]!;

    ws.emit({ code: 0, message: 'success', voice_id: 'v-test' });
    await expect(started).resolves.toBeUndefined();
    await flushMicro();

    expect(captureStartMock).toHaveBeenCalledTimes(1);
    client.abort();
  });

  it('onFinal 回调抛异常不得吞掉 final=1 收尾（onStopped 照常结算）', async () => {
    const client = new STTClient();
    const cb = makeCallbacks();
    cb.onFinal = vi.fn(() => {
      throw new Error('ui boom');
    });
    const ws = await startAndHandshake(client, cb, 0);

    client.stop();
    ws.emit({ code: 0, result: { slice_type: 2, voice_text_str: '句尾内容' } }); // 回调抛异常
    ws.emit({ code: 0, final: 1 }); // 收尾标志仍必须被处理
    await flushMicro();

    expect(cb.stopped).toHaveBeenCalledTimes(1);
  });
});
