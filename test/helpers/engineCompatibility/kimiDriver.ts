/**
 * Kimi KAP 公开驱动（仅测试基建）。
 *
 * 边界：
 *  · 只经 `KimiKapAdapter` 的公开构造器与 `start/prompt/cancel/dispose` 驱动；
 *    不读私有字段、不做 `as unknown as` / `as any` / `@ts-ignore`；
 *  · 适配器内部走**真实** `fetch` 与 `ws` 客户端：本驱动的本地 HTTP + WebSocket
 *    服务就是 KAP 对端，Conversation v1 `subscribe`/`response`、REST `/sessions`、
 *    `turns`/`turn.*`/`item.*`/`agent`/`context`/`goal`/`todo`/`interaction` 都按
 *    2.7.2 (KAP 1.0) wire 形状真实收发；
 *  · `KapServerHost` 用结构子类替换公开方法（`ensure` / `fetchServerMeta` /
 *    `fetchModelCatalog`），不绕过类型、不 spawn 真 CLI；
 *  · 本驱动发出的所有帧都带 `synthetic: true` —— 它们是**合成**的 2.7.2 wire 帧，
 *    不是真机录制，不得当作 recorded cassette 使用。
 *
 * 事件仍交给共享 `EngineTestDriver`：真实 `foldMessages` → `ChangeTracker` →
 * `toRemoteMessages`，本文件不复制折叠/归因语义。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { WebSocket as WsSocket, WebSocketServer, type RawData } from 'ws';

import type { EngineEvent, KimiCatalogModel } from '@shared/types';

import { KimiKapAdapter } from '../../../src/main/engine/kimi/KimiKapAdapter';
import {
  KapServerHost,
  type KapServerInfo,
  type KapServerMeta,
} from '../../../src/main/engine/kimi/KapServerHost';
import type {
  ConversationItem,
  ConversationRetryState,
  ConversationStepSummary,
  ConversationTurn,
  ConversationTurnHeader,
} from '../../../src/main/engine/kimi/kapTranscriptTypes';

import {
  createEngineEventSource,
  EngineTestDriver,
  type EngineEventSource,
} from './driver';

type Json = Record<string, unknown>;

/** 与 fake HTTP/WS 服务共用的固定身份（适配器从这里读到什么就是什么）。 */
export const FAKE_KAP_SESSION_ID = 'fake-kap-session';
export const FAKE_KAP_PROMPT_ID = 'fake-kap-prompt';
const FAKE_KAP_TOKEN = 'fake-kap-token';
const FAKE_KAP_ORIGIN_VERSION = '2.7.2';

export interface FakeKapRequest {
  method: string;
  /** URL pathname（含 `:abort` 这类 action 后缀；不含 query）。 */
  path: string;
  /** URL query（对账 transcript GET 的 agent_id 走这里）。 */
  query?: Record<string, string>;
  body: unknown;
  at: number;
}

export interface FakeKapStatusGate {
  /** 下一次 `GET /sessions/:id/status` 已抵达并挂起。 */
  entered: Promise<void>;
  /** 放行该响应；挂起期间可安全 dispose。 */
  release(): void;
}

/** 扁平 interaction 帧的合成入参（字段形状对齐 `KapInteractionFrame`）。 */
export interface FakeKapInteractionInput {
  interactionId: string;
  kind: 'approval' | 'question';
  request: Json;
  status?: 'pending' | 'ended';
  outcome?: 'approved' | 'rejected' | 'cancelled' | 'answered' | 'dismissed';
  agentId?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function withDeadline<T>(promise: Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export async function waitUntil(
  check: () => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

export interface FakeKapRecordedHttp {
  method: string;
  path: string;
  status: number;
  body: unknown;
}

export interface FakeKapServerOptions {
  sessionId?: string;
  promptId?: string;
  /** 录制里配对好的 HTTP 响应（method+path → status/body）。优先于内置路由。 */
  recordedHttp?: readonly FakeKapRecordedHttp[];
  catalog?: readonly KimiCatalogModel[];
}

/**
 * 本地 Fake KAP：一个 HTTP server + 同端口 `/api/v1/ws`。
 *
 * REST 默认覆盖适配器启动与回合所需端点，信封形状与 KAP 一致
 *（`{code,msg,data,request_id}`，code 0 = 成功）；录制回放模式可注入
 * `recordedHttp`，按 method+path 原样返回录制响应。WebSocket 按 Conversation v1 握手
 * 回应 `subscribe` `response`（code: 0），之后由测试显式推进 turns / items / feed。
 */
export class FakeKapServer {
  readonly sessionId: string;
  readonly token = FAKE_KAP_TOKEN;
  readonly requests: FakeKapRequest[] = [];
  /** 适配器向本服务发来的 WS 帧（subscribe / unsubscribe / pong…）。 */
  readonly inboundFrames: Json[] = [];
  /** 本服务发往适配器的 WS 帧（合成场景带 synthetic；录制回放保持原样）。 */
  readonly outboundFrames: Json[] = [];
  readonly connections: { protocol: string | undefined }[] = [];
  readonly catalog: KimiCatalogModel[];

  private readonly recordedHttp: FakeKapRecordedHttp[];
  private readonly recordedHttpCursor = new Map<string, number>();
  /** 按 agent 记录当前仍 pending 的 interaction id（transcript GET 的真实数据源）。 */
  private readonly pendingInteractions = new Map<string, Set<string>>();
  /** KAP 每个 prompt 都分配**唯一** id（同名 id 会被适配器的终态去重表当成重放）。 */
  private readonly basePromptId: string;
  private readonly issuedPromptIds: string[] = [];
  private readonly http: Server;
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly clients = new Set<WsSocket>();
  private port = 0;
  private subscribeAcks = 0;
  private statusGate: { entered: Deferred<void>; release: Deferred<void> } | undefined;
  private closed = false;

  private constructor(options: FakeKapServerOptions = {}) {
    this.sessionId = options.sessionId ?? FAKE_KAP_SESSION_ID;
    this.basePromptId = options.promptId ?? FAKE_KAP_PROMPT_ID;
    this.recordedHttp = [...(options.recordedHttp ?? [])];
    this.catalog = options.catalog
      ? [...options.catalog]
      : [{ model: 'kimi-fake-1', provider: 'fake', displayName: 'Kimi Fake 1', maxContextSize: 200_000 }];
    this.http = createServer((req, res) => {
      void this.onRequest(req, res);
    });
    this.http.on('upgrade', (req, socket, head) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname !== '/api/v1/ws') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
    });
    this.wss.on('connection', (ws, req) => {
      this.connections.push({ protocol: req.headers['sec-websocket-protocol'] });
      this.clients.add(ws);
      ws.on('close', () => this.clients.delete(ws));
      ws.on('error', () => this.clients.delete(ws));
      ws.on('message', (raw) => this.onWsMessage(ws, raw));
    });
  }

  static async start(options: FakeKapServerOptions = {}): Promise<FakeKapServer> {
    const server = new FakeKapServer(options);
    await server.listen();
    return server;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get info(): KapServerInfo {
    return { origin: this.origin, token: this.token, gen: 1 };
  }

  /** 最近一次 POST /prompts 分配的 id（新 prompt 唯一，不复用）。 */
  get promptId(): string {
    return this.issuedPromptIds.at(-1) ?? this.basePromptId;
  }

  get subscribeRequests(): Json[] {
    return this.inboundFrames.filter((frame) => frame.type === 'subscribe');
  }

  get subscribeAckCount(): number {
    return this.subscribeAcks;
  }

  /** 等待适配器的 WS Conversation v1 `subscribe` → `response` 完成。 */
  async waitForSubscription(): Promise<void> {
    await waitUntil(
      () => this.subscribeRequests.length > 0 && this.subscribeAcks > 0,
      'KAP v1 subscribe response',
    );
  }

  async waitForRequest(
    predicate: (request: FakeKapRequest) => boolean,
    label: string,
    timeoutMs = 15_000,
  ): Promise<FakeKapRequest> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.requests.findLast(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }

  waitForPrompt(): Promise<FakeKapRequest> {
    return this.waitForRequest(
      (request) =>
        request.method === 'POST' && request.path === `/api/v1/sessions/${this.sessionId}/prompts`,
      'POST /sessions/:id/prompts',
    );
  }

  /** 挂起下一次 status 读取；用于验证「响应迟到于 dispose」的真实异步出口。 */
  holdNextStatus(): FakeKapStatusGate {
    const entered = deferred<void>();
    const release = deferred<void>();
    this.statusGate = { entered, release };
    return {
      entered: entered.promise,
      release: () => release.resolve(),
    };
  }

  /** 广播 Conversation v1 任意帧（自动补 session_id / agent_id / event_created_at / synthetic）。 */
  sendConvFrame(frame: Json, agentId = 'main'): number {
    return this.broadcast({
      session_id: this.sessionId,
      agent_id: agentId,
      event_created_at: new Date().toISOString(),
      synthetic: true,
      ...frame,
    });
  }

  sendTurns(
    turns: ConversationTurn[] = [],
    options: { agentId?: string; hasMore?: boolean } = {},
  ): number {
    return this.sendConvFrame(
      {
        type: 'turns',
        turns,
        has_more: options.hasMore ?? false,
      },
      options.agentId ?? 'main',
    );
  }

  sendTurnStarted(turn: ConversationTurnHeader, agentId = 'main'): number {
    return this.sendConvFrame({ type: 'turn.started', turn }, agentId);
  }

  sendTurnEnded(turn: ConversationTurnHeader, agentId = 'main'): number {
    return this.sendConvFrame({ type: 'turn.ended', turn }, agentId);
  }

  sendTurnUpdated(
    turnId: string,
    options: { step?: ConversationStepSummary; retry?: ConversationRetryState; agentId?: string } = {},
  ): number {
    return this.sendConvFrame(
      {
        type: 'turn.updated',
        turn_id: turnId,
        ...(options.step === undefined ? {} : { step: options.step }),
        ...(options.retry === undefined ? {} : { retry: options.retry }),
      },
      options.agentId ?? 'main',
    );
  }

  sendItemStarted(turnId: string, item: ConversationItem, agentId = 'main'): number {
    return this.sendConvFrame({ type: 'item.started', turn_id: turnId, item }, agentId);
  }

  sendItemEnded(turnId: string, item: ConversationItem, agentId = 'main'): number {
    return this.sendConvFrame({ type: 'item.ended', turn_id: turnId, item }, agentId);
  }

  sendItemUpdated(turnId: string, itemId: string, set: Json, agentId = 'main'): number {
    return this.sendConvFrame({ type: 'item.updated', turn_id: turnId, item_id: itemId, set }, agentId);
  }

  sendItemDelta(
    turnId: string,
    itemId: string,
    delta: string,
    field: 'text' | 'input_text' | 'output' = 'text',
    agentId = 'main',
  ): number {
    return this.sendConvFrame(
      { type: 'item.delta', turn_id: turnId, item_id: itemId, field, delta },
      agentId,
    );
  }

  sendNotice(input: {
    level: 'info' | 'warning' | 'error';
    title: string;
    detail?: string;
    code?: string;
    agentId?: string;
  }): number {
    return this.sendConvFrame(
      {
        type: 'notice',
        level: input.level,
        title: input.title,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        ...(input.code === undefined ? {} : { code: input.code }),
      },
      input.agentId ?? 'main',
    );
  }

  sendAgentFeed(over: Json = {}, agentId = 'main'): number {
    return this.sendConvFrame(
      {
        type: 'agent',
        status: 'idle',
        compacting: false,
        plan_mode: false,
        swarm_mode: false,
        tower_mode: false,
        ...over,
      },
      agentId,
    );
  }

  sendGoalFeed(goal?: Json, agentId = 'main'): number {
    return this.sendConvFrame(
      { type: 'goal', ...(goal === undefined ? {} : { goal }) },
      agentId,
    );
  }

  sendTodoFeed(
    items: Array<{ title: string; status: 'pending' | 'in_progress' | 'done' }>,
    agentId = 'main',
  ): number {
    return this.sendConvFrame({ type: 'todo', items }, agentId);
  }

  sendTask(frame: Json, agentId = 'main'): number {
    return this.broadcast({
      type: 'task',
      session_id: this.sessionId,
      agent_id: agentId,
      status: 'running',
      synthetic: true,
      ...frame,
    });
  }

  sendTaskList(tasks: Json[], agentId = 'main'): number {
    return this.broadcast({
      type: 'task.list',
      session_id: this.sessionId,
      agent_id: agentId,
      tasks,
      synthetic: true,
    });
  }

  /** 会话作用域事件帧（如 `event.session.archived` / `event.session.deleted`）。 */
  sendSessionEvent(type: string, payload: Json = {}): number {
    return this.broadcast({
      type,
      session_id: this.sessionId,
      payload,
      synthetic: true,
    });
  }

  /** 原样广播一条录制 WS 帧（不带 synthetic 标记，也不改写 session_id/时间占位）。 */
  sendRecordedFrame(payload: Json): number {
    return this.broadcast(payload);
  }

  /** 测试控制面：直接设定某 agent 的 pending interaction 列表（覆盖自动跟踪）。 */
  setPendingInteractions(agentId: string, ids: readonly string[]): void {
    this.pendingInteractions.set(agentId, new Set(ids));
  }

  pendingInteractionsOf(agentId: string): string[] {
    return [...(this.pendingInteractions.get(agentId) ?? [])];
  }

  /** 扁平 interaction 帧（2.5：无 seq/epoch/payload 包装）。 */
  sendInteraction(input: FakeKapInteractionInput): number {
    const status = input.status ?? 'pending';
    return this.broadcast({
      type: 'interaction',
      session_id: this.sessionId,
      agent_id: input.agentId ?? 'main',
      event_created_at: new Date().toISOString(),
      interaction_id: input.interactionId,
      status,
      kind: input.kind,
      request: input.request,
      synthetic: true,
      ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
      ...(status === 'ended' ? { ended_at: new Date().toISOString() } : {}),
    });
  }

  get openClientCount(): number {
    let count = 0;
    for (const client of this.clients) if (client.readyState === WsSocket.OPEN) count += 1;
    return count;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.releaseStatus();
    for (const client of [...this.clients]) {
      try {
        client.terminate();
      } catch {
        /* already gone */
      }
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    this.http.closeAllConnections?.();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  private async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: unknown): void => reject(error);
      this.http.once('error', onError);
      this.http.listen(0, '127.0.0.1', () => {
        this.http.off('error', onError);
        resolve();
      });
    });
    this.port = (this.http.address() as AddressInfo).port;
  }

  private issuePromptId(): string {
    const index = this.issuedPromptIds.length;
    const id = index === 0 ? this.basePromptId : `${this.basePromptId}-${index + 1}`;
    this.issuedPromptIds.push(id);
    return id;
  }

  private trackInteractionFrame(frame: Json): void {
    if (frame.type !== 'interaction' || typeof frame.interaction_id !== 'string') return;
    const agentId = typeof frame.agent_id === 'string' && frame.agent_id ? frame.agent_id : 'main';
    let ids = this.pendingInteractions.get(agentId);
    if (!ids) {
      ids = new Set<string>();
      this.pendingInteractions.set(agentId, ids);
    }
    if (frame.status === 'pending') ids.add(frame.interaction_id);
    else if (frame.status === 'ended') ids.delete(frame.interaction_id);
  }

  private broadcast(frame: Json): number {
    this.trackInteractionFrame(frame);
    this.outboundFrames.push(frame);
    const raw = JSON.stringify(frame);
    let sent = 0;
    for (const client of this.clients) {
      if (client.readyState !== WsSocket.OPEN) continue;
      client.send(raw);
      sent += 1;
    }
    return sent;
  }

  private onWsMessage(ws: WsSocket, raw: RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const frame = parsed;
    this.inboundFrames.push(frame);
    if (frame.type === 'subscribe') {
      this.subscribeAcks += 1;
      ws.send(
        JSON.stringify({
          type: 'response',
          request_id: String(frame.request_id ?? ''),
          code: 0,
          msg: 'ok',
          synthetic: true,
        }),
      );
    }
  }

  private releaseStatus(): void {
    const gate = this.statusGate;
    this.statusGate = undefined;
    gate?.release.resolve();
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const raw = await readBody(req);
      let body: unknown;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        body = raw;
      }
      const request: FakeKapRequest = {
        method: req.method ?? '',
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        body,
        at: Date.now(),
      };
      this.requests.push(request);
      await this.route(request, res);
    } catch (error) {
      this.sendEnvelope(res, 500, -1, String(error), null);
    }
  }

  private async route(request: FakeKapRequest, res: ServerResponse): Promise<void> {
    const { method, path } = request;
    const recorded = this.takeRecorded(method, path);
    if (recorded) {
      this.sendBody(res, recorded.status, recorded.body);
      return;
    }
    if (method === 'GET' && path === '/api/v1/meta') {
      this.sendEnvelope(res, 200, 0, 'ok', {
        server_version: FAKE_KAP_ORIGIN_VERSION,
        server_id: 'fake-kap-server',
        started_at: '2026-01-01T00:00:00.000Z',
        capabilities: { websocket: true, file_upload: true, fs_query: true, mcp: true, tasks: true },
      });
      return;
    }
    if (method === 'GET' && path === '/api/v1/models') {
      this.sendEnvelope(res, 200, 0, 'ok', this.catalog);
      return;
    }
    if (method === 'POST' && path === '/api/v1/sessions') {
      this.sendEnvelope(res, 200, 0, 'ok', { id: this.sessionId });
      return;
    }
    if (method === 'GET' && path === `/api/v1/sessions/${this.sessionId}/transcript`) {
      const agentId = request.query?.agent_id || 'main';
      this.sendEnvelope(res, 200, 0, 'ok', {
        agent_id: agentId,
        items: [],
        has_more: false,
        pending_interactions: this.pendingInteractionsOf(agentId),
      });
      return;
    }
    if (method === 'GET' && path === `/api/v1/sessions/${this.sessionId}`) {
      await this.awaitStatusGate();
      this.sendEnvelope(res, 200, 0, 'ok', {
        id: this.sessionId,
        archived: false,
        main_turn_active: false,
        agent_config: {
          model: 'kimi-fake-1',
          permission_mode: 'manual',
          plan_mode: false,
          swarm_mode: false,
          tower_mode: false,
        },
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          context_tokens: 0,
          context_limit: 0,
        },
      });
      return;
    }
    if (method === 'GET' && path.startsWith(`/api/v1/sessions/${this.sessionId}/agents/`) && path.endsWith('/turns')) {
      this.sendEnvelope(res, 200, 0, 'ok', { turns: [], has_more: false });
      return;
    }
    if (method === 'GET' && path === `/api/v1/sessions/${this.sessionId}/skills`) {
      this.sendEnvelope(res, 200, 0, 'ok', { skills: [] });
      return;
    }
    if (method === 'GET' && path === `/api/v1/sessions/${this.sessionId}/goal`) {
      this.sendEnvelope(res, 200, 0, 'ok', null);
      return;
    }
    if (method === 'POST' && path === `/api/v1/sessions/${this.sessionId}/profile`) {
      this.sendEnvelope(res, 200, 0, 'ok', {});
      return;
    }
    if (method === 'POST' && path === `/api/v1/sessions/${this.sessionId}/prompts`) {
      this.sendEnvelope(res, 200, 0, 'ok', { prompt_id: this.issuePromptId() });
      return;
    }
    if (method === 'POST' && path === `/api/v1/sessions/${this.sessionId}/prompts:steer`) {
      const ids =
        isRecord(request.body) && Array.isArray(request.body.prompt_ids)
          ? request.body.prompt_ids
          : [];
      this.sendEnvelope(res, 200, 0, 'ok', { steered: true, prompt_ids: ids });
      return;
    }
    if (method === 'POST' && path === `/api/v1/sessions/${this.sessionId}:compact`) {
      this.sendEnvelope(res, 200, 0, 'ok', {});
      return;
    }
    if (method === 'POST' && path.startsWith(`/api/v1/sessions/${this.sessionId}/interactions/`)) {
      this.sendEnvelope(res, 200, 0, 'ok', {});
      return;
    }
    if (
      method === 'POST' &&
      ((path.startsWith(`/api/v1/sessions/${this.sessionId}/prompts/`) && path.endsWith(':abort')) ||
        path === `/api/v1/sessions/${this.sessionId}:abort` ||
        path === `/api/v1/sessions/${this.sessionId}:cancel`)
    ) {
      this.sendEnvelope(res, 200, 0, 'ok', {});
      return;
    }
    this.sendEnvelope(res, 404, 40401, `fake KAP has no route for ${method} ${path}`, null);
  }

  private async awaitStatusGate(): Promise<void> {
    const gate = this.statusGate;
    if (!gate) return;
    this.statusGate = undefined;
    gate.entered.resolve();
    await gate.release.promise;
  }

  private takeRecorded(method: string, path: string): FakeKapRecordedHttp | undefined {
    const key = `${method} ${path}`;
    const matches = this.recordedHttp.filter((entry) => `${entry.method} ${entry.path}` === key);
    if (matches.length === 0) return undefined;
    const cursor = this.recordedHttpCursor.get(key) ?? 0;
    this.recordedHttpCursor.set(key, cursor + 1);
    // 同一路由重复请求时复用最后一条录制响应（如 status 录制了两条 404）。
    return matches[Math.min(cursor, matches.length - 1)];
  }

  private sendBody(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  private sendEnvelope(
    res: ServerResponse,
    status: number,
    code: number,
    msg: string,
    data: unknown,
  ): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code, msg, data, request_id: `fake-${Date.now()}` }));
  }
}

/**
 * 公开方法子类：只替换宿主的外向能力，保留 `KapServerHost` 的类型面与 stop 语义。
 * 不触碰私有字段、不伪造 `KapServerInfo` 的生成逻辑（仍在子类里显式返回）。
 */
export class FakeKimiKapHost extends KapServerHost {
  readonly calls = { ensure: 0, meta: 0, catalog: 0 };

  constructor(private readonly fakeServer: FakeKapServer) {
    super();
  }

  override async ensure(): Promise<KapServerInfo> {
    this.calls.ensure += 1;
    return this.fakeServer.info;
  }

  override async fetchServerMeta(): Promise<KapServerMeta> {
    this.calls.meta += 1;
    return {
      serverVersion: FAKE_KAP_ORIGIN_VERSION,
      serverId: 'fake-kap-server',
      startedAt: '2026-01-01T00:00:00.000Z',
      capabilities: { websocket: true, file_upload: true, fs_query: true, mcp: true, tasks: true },
      fetchedAt: Date.now(),
    };
  }

  override async fetchModelCatalog(): Promise<KimiCatalogModel[]> {
    this.calls.catalog += 1;
    return this.fakeServer.catalog;
  }
}

export interface KimiPublicPipeline {
  readonly server: FakeKapServer;
  readonly host: FakeKimiKapHost;
  readonly adapter: KimiKapAdapter;
  readonly driver: EngineTestDriver;
  readonly eventSource: EngineEventSource;
  readonly sessionId: string;
  readonly cwd: string;
  readonly events: readonly EngineEvent[];
  start(): Promise<{ engineSessionId: string }>;
  waitForSubagentTurnsSettled(agentId?: string): Promise<void>;
  teardown(): Promise<void>;
}

/**
 * 组装真实 adapter + 共享下游管线。调用方负责 `teardown()`（幂等）：
 * 先 `driver.dispose()`（含 monitor seal），再关 fake WS/HTTP。
 */
export async function startKimiPublicPipeline(options: {
  cwd: string;
  modelId?: string;
  /** 复用调用方已配置的 Fake KAP（录制回放）；缺省新建默认 fake。 */
  server?: FakeKapServer;
  /** resume 场景：续接的引擎会话 id（生产就是 opts.resumeSessionId）。 */
  resumeSessionId?: string;
}): Promise<KimiPublicPipeline> {
  const server = options.server ?? (await FakeKapServer.start());
  const host = new FakeKimiKapHost(server);
  const eventSource = createEngineEventSource();
  const turnsSeedFetches: Array<{ agentId: string; done: Promise<void> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const match = /\/agents\/([^/?]+)\/turns(?:\?|$)/.exec(url);
    const agentId = match ? decodeURIComponent(match[1]!) : undefined;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    if (agentId !== undefined) turnsSeedFetches.push({ agentId, done });
    try {
      const res = await fetch(input, init);
      if (agentId === undefined) return res;
      const origJson = res.json.bind(res);
      res.json = async () => {
        try {
          return await origJson();
        } finally {
          resolveDone();
        }
      };
      return res;
    } catch (err) {
      resolveDone();
      throw err;
    }
  };
  const adapter = new KimiKapAdapter(
    {
      host,
      cwd: options.cwd,
      modelId: options.modelId ?? 'kimi-fake-1',
      fetchImpl,
      ...(options.resumeSessionId === undefined ? {} : { resumeSessionId: options.resumeSessionId }),
    },
    eventSource.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'kimi',
    sessionId: server.sessionId,
    cwd: options.cwd,
    eventSource,
    modelId: options.modelId ?? 'kimi-fake-1',
  });
  let tornDown = false;
  return {
    server,
    host,
    adapter,
    driver,
    eventSource,
    sessionId: server.sessionId,
    cwd: options.cwd,
    get events() {
      return driver.events;
    },
    start: () => driver.start(),
    async waitForSubagentTurnsSettled(agentId?: string) {
      const matches = (entry: { agentId: string }) => agentId === undefined || entry.agentId === agentId;
      await waitUntil(
        () => turnsSeedFetches.some(matches),
        `client GET /agents/${agentId ?? '*'}/turns`,
      );
      let processed = 0;
      while (processed < turnsSeedFetches.length) {
        const batch = turnsSeedFetches.slice(processed).filter(matches).map((e) => e.done);
        processed = turnsSeedFetches.length;
        if (batch.length > 0) await Promise.all(batch);
      }
      // 让 KapSubagentHistory.seed 在 res.json() 之后的同步收尾与 onSubagentHistorySeedDone 落账完成
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    },
    async teardown() {
      if (tornDown) return;
      tornDown = true;
      try {
        await driver.dispose();
      } finally {
        await driver.settleChanges();
        await server.close();
      }
    },
  };
}

/**
 * 适配录制脱敏（不是协议归一化）：
 *   · `item.delta` 的片段经脱敏变成 `<text:length=N>`，拼接结果与 `item.ended` 的完整
 *     `<text:length=M>` 不满足前缀重合（会触发 `transcript-frame-rewrite` 告警并截断正文）；
 *     故丢弃 `item.delta`，并清空 `item.started` 上 `assistant_message`/`reasoning` 的局部前缀，
 *     由 `item.ended` 一次性投递完整占位文本。
 *   · `<text:length=0>` 代表原本为空串的正文/思考条目，还原为 `''`，避免把占位字面量当正文投出。
 */
export function sanitizeRecordedKimiConvFrame(frame: Json): Json | undefined {
  if (frame.type === 'item.delta') return undefined;
  if (frame.type === 'item.started' || frame.type === 'item.ended') {
    const item = isRecord(frame.item) ? frame.item : undefined;
    if (!item || (item.type !== 'assistant_message' && item.type !== 'reasoning')) return frame;
    if (frame.type === 'item.started') {
      return { ...frame, item: { ...item, text: '' } };
    }
    return item.text === '<text:length=0>' ? { ...frame, item: { ...item, text: '' } } : frame;
  }
  if (frame.type === 'turns' && Array.isArray(frame.turns)) {
    return {
      ...frame,
      turns: frame.turns.map((rawTurn) => {
        if (!isRecord(rawTurn) || !Array.isArray(rawTurn.items)) return rawTurn;
        return {
          ...rawTurn,
          items: rawTurn.items.map((rawItem) => {
            if (!isRecord(rawItem)) return rawItem;
            if (rawItem.type !== 'assistant_message' && rawItem.type !== 'reasoning') return rawItem;
            return rawItem.text === '<text:length=0>' ? { ...rawItem, text: '' } : rawItem;
          }),
        };
      }),
    };
  }
  return frame;
}
