/**
 * Opencode 公开驱动 — FakeHost（不 spawn）+ **真实 `OpencodeEventHub`** + 真实
 * `OpencodeAdapter` + 共享 `EngineTestDriver`。
 *
 * 接线点（全部是生产公开面或包边界，不碰适配器私有字段）：
 *   · `OpencodeServerHost` 的结构子类只覆写 `ensure/getCatalog/url/headers/running/
 *     gen/stop`，由 `OpencodeEventHub` 真实消费（订阅/分发/重连逻辑原样保留）；
 *   · hub 的 SSE 读取走真实 `opencodeFetch` → 测试用 `vi.stubGlobal('fetch', ...)`
 *     提供可控 `ReadableStream`；控制面 HTTP（建会话 / 选模型 / prompt / 命令目录）
 *     同样由这个假 fetch 以 JSON 应答；
 *   · 事件帧（`session.text.delta` / `session.tool.*` / `session.execution.succeeded`）
 *     经 **v2 SSE 信封** 进入 hub，再由 hub 按 `data.sessionID` 派发给适配器；
 *   · 下游仍是共享驱动：真实 `foldMessages` → `ChangeTracker` → `toRemoteMessages`。
 *
 * 不 spawn 真实 CLI、不连外网：`fetch` 由调用方在测试里 stub，SSE 是本进程内的
 * `ReadableStream`。
 */
import type { EngineEvent, OpencodeCatalog } from '@shared/types';

import { OpencodeAdapter, type OpencodeAdapterOptions } from '../../../src/main/engine/opencode/OpencodeAdapter';
import { OpencodeEventHub, type OpencodeSseEvent } from '../../../src/main/engine/opencode/OpencodeEventHub';
import { OpencodeServerHost } from '../../../src/main/engine/opencode/OpencodeServerHost';
import {
  createEngineEventSource,
  EngineTestDriver,
  type EngineEventSource,
} from './driver';

export const OPENCODE_TEST_SESSION_ID = 'ses_public_pipeline';
export const OPENCODE_TEST_MODEL = 'fake/model-a';

const CATALOG: OpencodeCatalog = {
  models: [
    {
      slug: OPENCODE_TEST_MODEL,
      providerID: 'fake',
      providerName: 'Fake Provider',
      modelID: 'model-a',
      displayName: 'Fake Model A',
      contextWindow: 200_000,
      costInput: 0,
      costOutput: 0,
    },
  ],
  defaults: { fake: 'model-a' },
  settled: true,
};

/** 绝不 spawn 的 server host：只提供 hub/adapter 消费的公开读数。 */
export class FakeOpencodeHost extends OpencodeServerHost {
  private readonly fakeBaseUrl = 'http://fake-opencode.invalid';
  private readonly fakeExitListeners = new Set<() => void>();
  private stopped = false;
  private exitDelivered = false;

  override get running(): boolean {
    return !this.stopped;
  }

  override onExit(fn: () => void): () => void {
    this.fakeExitListeners.add(fn);
    return () => this.fakeExitListeners.delete(fn);
  }

  override get gen(): number {
    return 1;
  }

  override get url(): string {
    return this.fakeBaseUrl;
  }

  override headers(directory?: string): Record<string, string> {
    const out: Record<string, string> = { Authorization: 'Basic fake' };
    if (directory) out['x-opencode-directory'] = directory;
    return out;
  }

  override async ensure(): Promise<string> {
    return this.fakeBaseUrl;
  }

  override async getCatalog(): Promise<OpencodeCatalog> {
    return CATALOG;
  }

  override stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    // 真实 stop 只是杀进程派单，exit 是随后的独立事件（hub 在 exit 时才 abort
    // SSE 连接）。看门狗 kill 用例要观察「派单已发、exit 未到」的旧代帧窗口
    // （契约 303），故 exit 广播落在下一个宏任务。
    setImmediate(() => this.emitExit());
  }

  /** server 进程真正退出：广播 onExit（hub 断流 + 适配器收尾）。 */
  emitExit(): void {
    if (this.exitDelivered) return;
    this.exitDelivered = true;
    for (const fn of [...this.fakeExitListeners]) fn();
  }
}

interface FakeCall {
  path: string;
  method: string;
  body: unknown;
}

interface StreamSink {
  enqueue(chunk: Uint8Array): void;
  close(): void;
}

/** 受控 v2 HTTP + SSE 端点。测试把它装到 `globalThis.fetch`。 */
export class FakeOpencodeHttp {
  readonly calls: FakeCall[] = [];
  /** `/api/event` 连接次数（正常应恰好 1；重连会产生新连接）。 */
  eventConnections = 0;

  private readonly encoder = new TextEncoder();
  private controller: StreamSink | undefined;
  private buffered: Uint8Array[] = [];
  private connected = false;
  private readonly connectedWaiters: Array<() => void> = [];

  constructor(private readonly cwd: string) {}

  /** 等到 hub 真正建立 SSE 连接（`adapter.start()` 之后才能推事件）。 */
  waitForEventStream(): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.connectedWaiters.push(resolve);
    });
  }

  /** 推一帧 v2 SSE（会话键固定在本驱动会话上）。 */
  push(event: OpencodeSseEvent): void {
    const chunk = this.encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    if (!this.controller) {
      this.buffered.push(chunk);
      return;
    }
    this.controller.enqueue(chunk);
  }

  /** `vi.stubGlobal('fetch', http.fetch)` 使用（箭头字段保证 this 绑定）。 */
  readonly fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? this.parseBody(init.body) : undefined;
    this.calls.push({ path, method, body });

    if (path === '/api/event') return this.openEventStream(init?.signal);
    if (path === '/api/session' && method === 'POST') {
      return jsonResponse({ data: { id: OPENCODE_TEST_SESSION_ID } });
    }
    if (path === '/api/command') return jsonResponse({ data: [] });
    if (/^\/api\/session\/[^/]+\/prompt$/.test(path)) {
      // v2 回执精确回显请求里的 inbox id（适配器把 `body.id` 当确认锚点；
      // 假服务固定返回同一个 id 会让多条 steer 互相覆盖登记）。无 id 时用占位。
      const echoedId =
        isJsonRecord(body) && typeof body['id'] === 'string' ? body['id'] : 'msg_fake_prompt';
      return jsonResponse({ data: { id: echoedId } });
    }
    if (/^\/api\/session\/[^/]+\/(model|agent)$/.test(path)) return jsonResponse({});
    if (/^\/api\/session\/[^/]+\/permission\/[^/]+\/reply$/.test(path)) return jsonResponse({});
    if (/^\/api\/session\/[^/]+$/.test(path)) {
      return jsonResponse({ data: { location: { directory: this.cwd } } });
    }
    return jsonResponse({});
  };

  private parseBody(raw: string): unknown {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }

  private openEventStream(signal?: AbortSignal | null): Response {
    this.eventConnections += 1;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
        for (const chunk of this.buffered.splice(0)) controller.enqueue(chunk);
        this.connected = true;
        for (const resolve of this.connectedWaiters.splice(0)) resolve();
      },
    });
    signal?.addEventListener(
      'abort',
      () => {
        this.controller?.close();
        this.controller = undefined;
      },
      { once: true },
    );
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface OpencodeTestDriverOptions {
  cwd: string;
  sessionId?: string;
  modelId?: string;
}

export class OpencodeTestDriver extends EngineTestDriver {
  readonly adapter: OpencodeAdapter;
  readonly host: FakeOpencodeHost;
  readonly hub: OpencodeEventHub;
  readonly http: FakeOpencodeHttp;
  readonly sessionId: string;
  private readonly source: EngineEventSource;
  /** `pushEvent` 的单调序号：保证同类型多帧不撞 id（hub 按 id 去重）。 */
  private eventSeq = 0;

  constructor(options: OpencodeTestDriverOptions) {
    const sessionId = options.sessionId ?? OPENCODE_TEST_SESSION_ID;
    const source = createEngineEventSource();
    const host = new FakeOpencodeHost();
    const hub = new OpencodeEventHub(host);
    const http = new FakeOpencodeHttp(options.cwd);
    const adapterOptions: OpencodeAdapterOptions = {
      cwd: options.cwd,
      modelId: options.modelId ?? OPENCODE_TEST_MODEL,
      permissionMode: 'default',
      // 看门狗在测试里没有意义，关闭避免长定时器。
      turnTimeoutMin: 0,
    };
    const adapter = new OpencodeAdapter(adapterOptions, host, hub, source.emit);
    super({
      adapter,
      engine: 'opencode',
      sessionId,
      cwd: options.cwd,
      eventSource: source,
      modelId: options.modelId ?? OPENCODE_TEST_MODEL,
    });
    this.adapter = adapter;
    this.host = host;
    this.hub = hub;
    this.http = http;
    this.sessionId = sessionId;
    this.source = source;
  }

  /** 先确保 hub 的 SSE 连接已建立，再允许测试推帧。 */
  override async start(): Promise<{ engineSessionId: string }> {
    const started = await super.start();
    await this.http.waitForEventStream();
    return started;
  }

  /**
   * 推一帧会话级 v2 SSE（自动补 `data.sessionID`）。
   *
   * `id` 必须单调唯一：hub 在 dispatch 入口按 id 去重后，同类型多帧若共用
   * `evt_${type}` 会被误判为重放（例如第二条正文直接消失）。需要显式 id /
   * 重放同一帧时用 `pushEventWithId`。
   */
  pushEvent(type: string, data: Record<string, unknown> = {}): void {
    this.eventSeq += 1;
    this.pushEventWithId(`evt_${type}_${this.eventSeq}`, { type, data });
  }

  /** 以显式 id 推一帧会话级 v2 SSE（去重/重放用例用；同样自动补 `data.sessionID`）。 */
  pushEventWithId(
    id: string,
    evt: { type: string; data?: Record<string, unknown>; created?: number; durable?: OpencodeSseEvent['durable'] },
  ): void {
    this.http.push({
      id,
      created: evt.created ?? Date.now(),
      type: evt.type,
      data: { sessionID: this.sessionId, ...evt.data },
      durable: evt.durable,
    });
  }

  pushText(text: string, messageId = 'msg_fake_1', ordinal = 0): void {
    this.pushEvent('session.text.delta', { assistantMessageID: messageId, ordinal, delta: text });
  }

  toolStarted(toolCallId: string, name: string): void {
    this.pushEvent('session.tool.input.started', { assistantMessageID: 'msg_fake_1', id: toolCallId, name });
  }

  toolCalled(toolCallId: string, name: string, input: Record<string, unknown>): void {
    this.pushEvent('session.tool.called', { assistantMessageID: 'msg_fake_1', id: toolCallId, name, input });
  }

  toolSucceeded(toolCallId: string, name: string, text: string): void {
    this.pushEvent('session.tool.success', {
      assistantMessageID: 'msg_fake_1',
      id: toolCallId,
      name,
      content: [{ type: 'text', text }],
      metadata: {},
    });
  }

  /** v2 的唯一回合收尾真源。 */
  succeedTurn(): void {
    this.pushEvent('session.execution.succeeded');
  }

  permissionAsked(id: string, action: string, resources: string[]): void {
    this.pushEvent('permission.asked', { id, action, resources, save: [] });
  }

  /** 直接把迟到帧投到共享 sink（dispose 后 monitor 的 after-seal 判据用）。 */
  emitLate(event: EngineEvent): void {
    this.source.emit(event);
  }
}
