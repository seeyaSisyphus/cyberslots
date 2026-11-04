/**
 * FakeQoderChannel — `QoderAdapter` 单测/锚点用的 ACP 通道替身（不 spawn、不连网）。
 *
 * 只实现 `QoderChannel` 的公开面：request/notify/respond/respondError/dispose。
 * 测试用 `onRequest` 决定每个 JSON-RPC 请求的回执；用 `push()` 注入 agent → client
 * 的通知或反向请求。
 */

import type { JsonRpcMessage } from '../qoderProtocol';
import type { QoderChannel, QoderRequestOptions } from '../QoderTransport';

export type FakeQoderResponder = (method: string, params: unknown) => unknown | Promise<unknown>;

export class FakeQoderChannel implements QoderChannel {
  readonly pid = 4242;
  readonly calls: Array<{ method: string; params: unknown; opts?: QoderRequestOptions }> = [];
  readonly notifications: Array<{ method: string; params: unknown }> = [];
  readonly responses: Array<{ id: number | string; result: unknown }> = [];
  readonly errors: Array<{ id: number | string; code: number; message: string }> = [];
  disposed = false;
  private readonly onMessage: (msg: JsonRpcMessage) => void;
  private readonly onExit: (info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string[];
    error?: Error;
  }) => void;
  private responder: FakeQoderResponder = () => ({});

  constructor(opts: {
    onMessage: (msg: JsonRpcMessage) => void;
    onExit: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string[]; error?: Error }) => void;
    respond?: FakeQoderResponder;
  }) {
    this.onMessage = opts.onMessage;
    this.onExit = opts.onExit;
    if (opts.respond) this.responder = opts.respond;
  }

  setResponder(fn: FakeQoderResponder): void {
    this.responder = fn;
  }

  async request(method: string, params: unknown, opts?: QoderRequestOptions): Promise<unknown> {
    this.calls.push({ method, params, opts });
    return this.responder(method, params);
  }

  notify(method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }

  respond(id: number | string, result: unknown): void {
    this.responses.push({ id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.errors.push({ id, code, message });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  /** 注入一条 agent → client 消息（通知或反向请求）。 */
  push(msg: JsonRpcMessage): void {
    this.onMessage(msg);
  }

  /** 模拟进程退出。 */
  exit(code: number | null = 0): void {
    this.onExit({ code, signal: null, stderrTail: [] });
  }
}
