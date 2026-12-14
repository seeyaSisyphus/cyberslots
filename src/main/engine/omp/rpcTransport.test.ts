/**
 * OmpTransport 单测（握手序列 + v2 `rpc_chunk` 重组）。
 *
 * 框架：**只桩 `node:child_process` 的外部世界**（`spawn` 换成受控 EventEmitter 假子进程），
 * 被测的是**真身**传输层（与 KapServerHost / OpencodeServerHost 单测同一手法）。假子进程的
 * stdin 收到出站帧即按探针实测形态**同步回**自动应答（negotiate / set_event_filter）。
 *
 * 钉住的契约（32 报告 §A1/§A5 真机实测）：
 *   · 握手 = `ready` → `negotiate_protocol{2}` → `set_event_filter{messageUpdates:"delta"}`；
 *     ready 之前**不下发任何命令**；任一环节不成立一律**抛错**（不降级到有损 v1）；
 *   · v2 `rpc_chunk` 严格重组：正常交付 / 乱序丢弃并复位 / 累计字节不符丢弃 / 非法 base64 丢弃。
 *
 * 帧样本来自 `./fixtures/rpcSamples`（探针原始帧的脱敏副本，代码不引用 `.dev` 路径）。
 */
import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ spawn: vi.fn() }));
const ownership = vi.hoisted(() => ({
  register: vi.fn(),
  unregister: vi.fn(),
}));
const isolation = vi.hoisted(() => ({
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));
vi.mock('node:child_process', () => ({ spawn: state.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: vi.fn(), awaitEngineTreeExit: vi.fn(async () => true) }));
vi.mock('../../platform/processOwnership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/processOwnership')>();
  return {
    ...actual,
    registerDarwinManagedChild: ownership.register,
    unregisterDarwinManagedChild: ownership.unregister,
  };
});
vi.mock('../../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: isolation.isolate,
}));

/** 传输层降级记账户（`ompAudit` 是 rpcTransport 的**唯一**依赖自 resolveOmp 的出口）。 */
const audit = vi.hoisted(() => ({ calls: [] as Array<{ kind: string; detail: string }> }));
vi.mock('./identity', () => ({
  ompAudit: (kind: string, detail: string) => {
    audit.calls.push({ kind, detail });
  },
}));

import {
  READY_NO_V2,
  READY_V2,
  negotiateAck,
  negotiateAckV1,
  setEventFilterAck,
  setEventFilterRejected,
} from './fixtures/rpcSamples';
import { OmpTransport } from './rpcTransport';

type Json = Record<string, unknown>;

/** 与 rpcTransport.ts 的 `CHUNK_BYTES` 同值（分片构造用）。 */
const CHUNK_BYTES = 256 * 1024;

type Stream = EventEmitter & { setEncoding: (enc?: string) => void };

function makeStream(): Stream {
  const s = new EventEmitter() as Stream;
  s.setEncoding = () => {};
  return s;
}

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  stdout: Stream;
  stderr: Stream;
  stdin: { write(chunk: string): boolean; end(): void; writable: boolean; destroyed: boolean };
}

interface Harness {
  transport: OmpTransport;
  written: Json[];
  onFrame: ReturnType<typeof vi.fn>;
  onExit: ReturnType<typeof vi.fn>;
  feed(frame: Json): void;
  setResponder(fn: (frame: Json) => Json | undefined): void;
}

function makeHarness(): Harness {
  const written: Json[] = [];
  let responder: (frame: Json) => Json | undefined = (frame) => {
    const id = String(frame.id ?? '');
    if (frame.type === 'negotiate_protocol') return negotiateAck(id);
    if (frame.type === 'set_event_filter') return setEventFilterAck(id);
    return undefined;
  };
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdout = makeStream();
  child.stderr = makeStream();
  child.stdin = {
    writable: true,
    destroyed: false,
    write(chunk: string): boolean {
      const line = chunk.trim();
      if (!line) return true;
      const frame = JSON.parse(line) as Json;
      written.push(frame);
      const reply = responder(frame);
      if (reply) child.stdout.emit('data', `${JSON.stringify(reply)}\n`);
      return true;
    },
    end(): void {
      // 关 stdin = 协议规定的最优雅退出：让 `exit` 事件落地，dispose 不必等 4s 优雅窗口。
      child.stdin.writable = false;
      queueMicrotask(() => child.emit('exit', 0, null));
    },
  };
  state.spawn.mockImplementation(() => child);
  const onFrame = vi.fn();
  const onExit = vi.fn();
  const transport = new OmpTransport({
    command: 'omp',
    args: ['--mode', 'rpc-ui'],
    cwd: '.',
    env: {},
    onFrame,
    onExit,
  });
  return {
    transport,
    written,
    onFrame,
    onExit,
    feed(frame) {
      child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
    },
    setResponder(fn) {
      responder = fn;
    },
  };
}

/** 走完握手并把 onFrame 清空（握手期的 ready 帧会先到一次）。 */
async function handshake(h: Harness): Promise<void> {
  const p = h.transport.start();
  h.feed(READY_V2);
  await p;
  h.onFrame.mockClear();
}

/** 把逻辑帧切成 v2 `rpc_chunk` 行（`declaredBytes` 可故意与真实字节数不符）。 */
function splitChunks(buf: Buffer, declaredBytes: number = buf.byteLength, chunkId = 'rpc-1'): Json[] {
  const count = Math.ceil(buf.byteLength / CHUNK_BYTES);
  const out: Json[] = [];
  for (let i = 0; i < count; i += 1) {
    const slice = buf.subarray(i * CHUNK_BYTES, Math.min((i + 1) * CHUNK_BYTES, buf.byteLength));
    out.push({ type: 'rpc_chunk', chunkId, index: i, count, byteLength: declaredBytes, data: slice.toString('base64') });
  }
  return out;
}

/** 超过物理帧上限（1MiB）才会被引擎分片 —— 逻辑帧必须够大。 */
function bigFrame(): { frame: Json; text: string } {
  const payload = `你好-${'x'.repeat(1_100_000)}`;
  const frame: Json = { type: 'get_available_models_result', payload };
  return { frame, text: JSON.stringify(frame) };
}

// --------------------------------------------------------------------- 握手

describe('OmpTransport 握手', () => {
  it('ready → negotiate v2 → set_event_filter{delta}：顺序与载荷逐字，ready 前不下发', async () => {
    const h = makeHarness();
    const p = h.transport.start();
    expect(h.written).toHaveLength(0); // 未收到 ready 之前不得下发任何命令
    h.feed(READY_V2);
    await p;
    expect(h.written.map((f) => f.type)).toEqual(['negotiate_protocol', 'set_event_filter']);
    expect(h.written[0]).toMatchObject({ type: 'negotiate_protocol', protocolVersion: 2 });
    expect(h.written[1]).toMatchObject({ type: 'set_event_filter', events: null, messageUpdates: 'delta' });
    await h.transport.dispose();
  });

  it('ready 声明不含 v2 → 抛错（拒绝降级到有损 v1）', async () => {
    const h = makeHarness();
    const p = h.transport.start();
    h.feed(READY_NO_V2);
    await expect(p).rejects.toThrow(/协议 v2/);
    await h.transport.dispose();
  });

  it('negotiate 回执非 protocolVersion===2 → 抛错', async () => {
    const h = makeHarness();
    h.setResponder((frame) =>
      frame.type === 'negotiate_protocol' ? negotiateAckV1(String(frame.id ?? '')) : setEventFilterAck(String(frame.id ?? '')),
    );
    const p = h.transport.start();
    h.feed(READY_V2);
    await expect(p).rejects.toThrow(/negotiate_protocol v2 失败/);
    await h.transport.dispose();
  });

  it('set_event_filter 回执 success!==true → 抛错', async () => {
    const h = makeHarness();
    h.setResponder((frame) =>
      frame.type === 'negotiate_protocol' ? negotiateAck(String(frame.id ?? '')) : setEventFilterRejected(String(frame.id ?? '')),
    );
    const p = h.transport.start();
    h.feed(READY_V2);
    await expect(p).rejects.toThrow(/set_event_filter\(delta\) 失败/);
    await h.transport.dispose();
  });
});

// -------------------------------------------------------- v2 rpc_chunk 重组

describe('OmpTransport v2 rpc_chunk 重组', () => {
  beforeEach(() => {
    audit.calls.length = 0;
  });

  it('正常：多片按序重组 → UTF-8 解码 → JSON 原样交付 onFrame', async () => {
    const h = makeHarness();
    await handshake(h);
    const { frame, text } = bigFrame();
    const buf = Buffer.from(text, 'utf8');
    expect(buf.byteLength).toBeGreaterThan(1024 * 1024); // 超物理帧上限才会分片
    const chunks = splitChunks(buf);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) h.feed(c);
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    const got = h.onFrame.mock.calls[0]![0] as Json;
    expect(got.type).toBe('get_available_models_result');
    expect(got.payload).toBe(frame.payload);
    await h.transport.dispose();
  });

  it('乱序：跳片即丢弃该逻辑帧，且复位后一段新的重组仍能交付（不卡死）', async () => {
    const h = makeHarness();
    await handshake(h);
    const { text } = bigFrame();
    const buf = Buffer.from(text, 'utf8');
    const chunks = splitChunks(buf);
    h.feed(chunks[0]!);
    h.feed(chunks[2]!); // 跳过 index=1 → 丢弃
    expect(h.onFrame).not.toHaveBeenCalled();
    expect(audit.calls.map((c) => c.detail)).toContain('out-of-order-chunk');

    for (const c of splitChunks(buf)) h.feed(c); // 复位后重来一遍（全新 chunkId 无关，index 从 0 起）
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    await h.transport.dispose();
  });

  it('字节不符：声明 byteLength 与累计不符 → 丢弃（不交付半成品）', async () => {
    const h = makeHarness();
    await handshake(h);
    const { text } = bigFrame();
    const buf = Buffer.from(text, 'utf8');
    for (const c of splitChunks(buf, buf.byteLength + 1)) h.feed(c);
    expect(h.onFrame).not.toHaveBeenCalled();
    expect(audit.calls.map((c) => c.detail)).toContain('chunk-length-mismatch');
    await h.transport.dispose();
  });

  it('非法 base64：载荷无法回环解码 → 丢弃该分片', async () => {
    const h = makeHarness();
    await handshake(h);
    h.feed({ type: 'rpc_chunk', chunkId: 'rpc-1', index: 0, count: 2, byteLength: 1653516, data: '!!!!' });
    expect(h.onFrame).not.toHaveBeenCalled();
    expect(audit.calls.map((c) => c.detail)).toContain('invalid-rpc-chunk-payload');
    await h.transport.dispose();
  });

  it('darwin：dispose() 正常关闭时必须按捕获的 pid 注销受管子进程台账，不因提前清空 this.child 漏注销', async () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    ownership.register.mockClear();
    ownership.unregister.mockClear();
    try {
      const h = makeHarness();
      await handshake(h);
      expect(ownership.register).toHaveBeenCalledWith(
        expect.objectContaining({ pid: 4242, kind: 'omp' }),
      );
      await h.transport.dispose();
      expect(ownership.unregister).toHaveBeenCalledWith(4242);
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it('spawn 后触发 Linux 子进程 cgroup 隔离（engine-session / omp）', async () => {
    isolation.isolate.mockClear();
    const h = makeHarness();
    await handshake(h);
    expect(isolation.isolate).toHaveBeenCalledWith({
      pid: 4242,
      kind: 'engine-session',
      tag: 'omp',
    });
    await h.transport.dispose();
  });
});

// ------------------------------------------- 超大进度帧背压（omp details.trace 风暴）

describe('OmpTransport 超大进度帧背压', () => {
  /** 事故同形态：details.trace 随进度帧全量重发，单帧 > 1MiB。 */
  function oversizedFrame(type: string): Json {
    return {
      type,
      toolCallId: 'call_1',
      toolName: 'bash',
      partialResult: {
        content: [{ type: 'text', text: 'syntax ok' }],
        details: { trace: { seq: 16961, pad: 'x'.repeat(1_100_000) } },
      },
    };
  }

  async function feedChunked(h: Harness, frame: Json): Promise<void> {
    const text = JSON.stringify(frame);
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(1024 * 1024);
    for (const chunk of splitChunks(Buffer.from(text, 'utf8'))) h.feed(chunk);
  }

  it('分片重组的超大 tool_execution_update 不交付（终态帧随后照常交付）', async () => {
    const h = makeHarness();
    await handshake(h);
    await feedChunked(h, oversizedFrame('tool_execution_update'));
    expect(h.onFrame).not.toHaveBeenCalled();
    // 背压只丢中间进度：同一工具的终态帧必须完整到达，否则工具卡会永远 in_progress。
    await feedChunked(h, oversizedFrame('tool_execution_end'));
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    expect(h.onFrame.mock.calls[0]![0]).toMatchObject({ type: 'tool_execution_end', toolCallId: 'call_1' });
    await h.transport.dispose();
  });

  it('小于 1MiB 的进度帧照常交付（常规命令零行为变化）', async () => {
    const h = makeHarness();
    await handshake(h);
    h.feed({ type: 'tool_execution_update', toolCallId: 'call_2', partialResult: { content: [{ type: 'text', text: 'ok' }] } });
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    await h.transport.dispose();
  });

  it('type 不在帧头可判位置时宁可放行（不为背压误判其它大帧）', async () => {
    const h = makeHarness();
    await handshake(h);
    const frame = { pad: 'y'.repeat(600), ...oversizedFrame('tool_execution_update') };
    await feedChunked(h, frame);
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    await h.transport.dispose();
  });

  it('单行路径同样背压（ready 声明更大的 maxFrameBytes 时物理上限不再先拦截）', async () => {
    const h = makeHarness();
    const p = h.transport.start();
    h.feed({ ...READY_V2, maxFrameBytes: 4 * 1024 * 1024 });
    await p;
    h.onFrame.mockClear();
    h.feed(oversizedFrame('tool_execution_update'));
    expect(h.onFrame).not.toHaveBeenCalled();
    h.feed({ type: 'tool_execution_update', toolCallId: 'call_3', partialResult: { content: [] } });
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    await h.transport.dispose();
  });
});
