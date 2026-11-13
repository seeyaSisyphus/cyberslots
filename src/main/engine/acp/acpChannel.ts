/**
 * ACP 通道窄接口 —— 基座与传输方言（SDK `ClientSideConnection` / 手写 NDJSON）的
 * 唯一接缝。基座只认本接口，不认 `@agentclientprotocol/sdk` 或 qoder 的 JSON-RPC
 * 消息类型（否则第二个 ACP 引擎无法复用握手/会话逻辑）。
 *
 * AG 的适配实现把 SDK 的 typed 方法收进一张 method → 调用表；qoder 将来用自己
 * 的 pending 表实现同一接口即可（`request/notify` 语义天然对齐）。
 */

import {
  ClientSideConnection,
  ndJsonStream,
  type CancelNotification,
  type Client,
  type CloseSessionRequest,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type ForkSessionRequest,
  type InitializeRequest,
  type ListSessionsRequest,
  type LoadSessionRequest,
  type NewSessionRequest,
  type PromptRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionModeRequest,
  type SetSessionModelRequest,
} from '@agentclientprotocol/sdk';

import { withDeadline } from '../../util/async';

/** ACP wire 方法名（与两家录制/断言里的字面量一致）。 */
export const ACP_METHOD = {
  initialize: 'initialize',
  sessionNew: 'session/new',
  sessionLoad: 'session/load',
  sessionResume: 'session/resume',
  sessionPrompt: 'session/prompt',
  sessionCancel: 'session/cancel',
  sessionSetModel: 'session/set_model',
  sessionSetConfigOption: 'session/set_config_option',
  sessionSetMode: 'session/set_mode',
  sessionFork: 'session/fork',
  sessionClose: 'session/close',
  sessionList: 'session/list',
  sessionUpdate: 'session/update',
  requestPermission: 'session/request_permission',
  elicitationCreate: 'elicitation/create',
} as const;

export type AcpRequestHandler = (params: unknown) => Promise<unknown> | unknown;

/** 握手/开会话的最小接缝：只发请求（qoder 的 `{timeoutMs}` 方言无需重签）。 */
export interface AcpRequestChannel {
  request(method: string, params: unknown): Promise<unknown>;
}

export interface AcpChannel extends AcpRequestChannel {
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params: unknown): void;
  /** 注册 agent → client 请求/通知的处理器（方法名见 {@link ACP_METHOD}）。 */
  onRequest(method: string, handler: AcpRequestHandler): void;
  /** 回执 agent → client 请求（qoder 审批）；SDK 方言不实现，AG 出站帧不变。 */
  respond?(id: number | string, result: unknown): void;
  respondError?(id: number | string, code: number, message: string): void;
  close(): Promise<void>;
}

/** AG 的 client 处理器（与 `AntigravityAcpClientHandlers` 同形）。 */
export interface SdkAcpClientHandlers {
  sessionUpdate(params: SessionNotification): Promise<void>;
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  createElicitation?(params: CreateElicitationRequest): Promise<CreateElicitationResponse>;
}

export interface CreateSdkAcpChannelOptions {
  writable: WritableStream<Uint8Array>;
  readable: ReadableStream<Uint8Array>;
  handlers: SdkAcpClientHandlers;
  /** 通道关闭（通常 = 进程 dispose）。 */
  close: () => Promise<void>;
}

export interface SdkAcpChannel extends AcpChannel {
  readonly connection: ClientSideConnection;
}

const REQUESTS: Record<string, (connection: ClientSideConnection, params: unknown) => Promise<unknown>> = {
  [ACP_METHOD.initialize]: (connection, params) => connection.initialize(params as InitializeRequest),
  [ACP_METHOD.sessionNew]: (connection, params) => connection.newSession(params as NewSessionRequest),
  [ACP_METHOD.sessionLoad]: (connection, params) => connection.loadSession(params as LoadSessionRequest),
  [ACP_METHOD.sessionResume]: (connection, params) => connection.resumeSession(params as ResumeSessionRequest),
  [ACP_METHOD.sessionPrompt]: (connection, params) => connection.prompt(params as PromptRequest),
  [ACP_METHOD.sessionSetModel]: (connection, params) => connection.unstable_setSessionModel(params as SetSessionModelRequest),
  [ACP_METHOD.sessionSetConfigOption]: (connection, params) =>
    connection.setSessionConfigOption(params as SetSessionConfigOptionRequest),
  [ACP_METHOD.sessionSetMode]: (connection, params) => connection.setSessionMode(params as SetSessionModeRequest),
  [ACP_METHOD.sessionFork]: (connection, params) => connection.unstable_forkSession(params as ForkSessionRequest),
  [ACP_METHOD.sessionClose]: (connection, params) => connection.closeSession(params as CloseSessionRequest),
  [ACP_METHOD.sessionList]: (connection, params) => connection.listSessions(params as ListSessionsRequest),
};

function requestViaConnection(
  connection: ClientSideConnection,
  method: string,
  params: unknown,
  timeoutMs?: number,
): Promise<unknown> {
  const send = REQUESTS[method];
  if (!send) return Promise.reject(new Error(`unsupported ACP method: ${method}`));
  const promise = send(connection, params);
  return timeoutMs && timeoutMs > 0
    ? withDeadline(promise, timeoutMs, () => new Error(`ACP ${method} timed out after ${timeoutMs}ms`))
    : promise;
}

function notifyViaConnection(connection: ClientSideConnection, method: string, params: unknown): void {
  if (method === ACP_METHOD.sessionCancel) {
    // SDK 的 cancel 就是一条 jsonrpc 通知（无 id），不要降级成请求。
    void connection.cancel(params as CancelNotification);
    return;
  }
  throw new Error(`unsupported ACP notification: ${method}`);
}

export function createSdkAcpChannel(options: CreateSdkAcpChannelOptions): SdkAcpChannel {
  const handlers = new Map<string, AcpRequestHandler>([
    [ACP_METHOD.sessionUpdate, (params) => options.handlers.sessionUpdate(params as SessionNotification)],
    [ACP_METHOD.requestPermission, (params) => options.handlers.requestPermission(params as RequestPermissionRequest)],
  ]);
  if (options.handlers.createElicitation) {
    handlers.set(ACP_METHOD.elicitationCreate, (params) =>
      options.handlers.createElicitation!(params as CreateElicitationRequest),
    );
  }
  const dispatch = (method: string, params: unknown): Promise<unknown> => {
    const handler = handlers.get(method);
    if (!handler) return Promise.reject(new Error(`no ACP client handler for ${method}`));
    return Promise.resolve(handler(params));
  };
  const client: Client = {
    sessionUpdate: (params) => dispatch(ACP_METHOD.sessionUpdate, params) as Promise<void>,
    requestPermission: (params) =>
      dispatch(ACP_METHOD.requestPermission, params) as Promise<RequestPermissionResponse>,
    ...(options.handlers.createElicitation
      ? {
          unstable_createElicitation: (params: CreateElicitationRequest) =>
            dispatch(ACP_METHOD.elicitationCreate, params) as Promise<CreateElicitationResponse>,
        }
      : {}),
  };
  const connection = new ClientSideConnection(() => client, ndJsonStream(options.writable, options.readable));
  let closed = false;
  return {
    connection,
    request: (method, params, timeoutMs) => requestViaConnection(connection, method, params, timeoutMs),
    notify: (method, params) => notifyViaConnection(connection, method, params),
    onRequest(method, handler) {
      handlers.set(method, handler);
    },
    async close() {
      if (closed) return;
      closed = true;
      await options.close();
    },
  };
}

/**
 * 把**已构造**的 SDK 连接收成通道，供测试的 `createProcess` 注入缝（只给
 * `connection` 的假进程）使用。client 处理器在连接构造时已固定，故 `onRequest`
 * 只对在构造前注册的处理器生效 —— 真实路径走 {@link createSdkAcpChannel}。
 */
export function sdkChannelFromConnection(connection: ClientSideConnection): AcpChannel {
  return {
    request: (method, params, timeoutMs) => requestViaConnection(connection, method, params, timeoutMs),
    notify: (method, params) => notifyViaConnection(connection, method, params),
    onRequest() {
      throw new Error('ACP SDK handlers must be registered before the connection is created');
    },
    async close() {
      // 连接由注入方（假进程）持有，生命周期仍归其 dispose。
    },
  };
}
