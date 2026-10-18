/**
 * hostToolsBridge — 把 CS 既有的 MCP server（browser / computer / vision 内建形态，
 * 以及扩展注册表里的通用 stdio / http 条目）桥接成 omp RPC 的 **host tools**。
 *
 * 为什么需要桥（决策 ④）：旧 omp（ACP）走 `newSession.mcpServers` 把 MCP server 交给
 * 引擎自己连；RPC 面**没有这个字段** —— 只有 `set_host_tools`（引擎把工具目录交回宿主，
 * 由宿主在进程内执行）。于是 CS 变成 **MCP client**：自己连 server、自己 listTools、
 * 自己执行，再把结果经 `host_tool_result` 回填。旧 omp 的 ACP 注入**一行不动**。
 *
 * 协议事实（11 号探针真机全链，逐条都有帧）：
 *   · `set_host_tools{tools:[{name,label?,description,loadMode?,parameters}]}` → 回执
 *     `{success:true,data:{toolNames:[…]}}`；**整批原子**且**失败保留旧集**（V9/V10）——
 *     校验失败位是纪律，不是可选项（红线 1）。
 *   · 与内建工具**重名会被整批拒**（`RPC host tool "read" conflicts with an existing tool`）
 *     → 宿主工具名必须带前缀（本文件用 CS 单一口径 `mcp__<server>__<tool>`）。
 *   · `parameters` **必须是 JSON Schema 对象**（缺/非对象 → 整批拒）。
 *   · 回环：入 `host_tool_call{id,toolCallId,toolName,arguments}`；出
 *     `host_tool_result{id,result:{content,details?},isError?}` —— 错误态是**帧级**
 *     `isError`（`result` 内恒 `[content,details]`，塞里面会被丢，V15）。
 *   · 进度 `host_tool_update{id,partialResult}`；取消 `host_tool_cancel{id,targetId}`
 *     （targetId = `host_tool_call.id`）；陈旧/未知 id 的 result **静默忽略**（V19）。
 *   · stdin 关闭 → 引擎把挂起工具收成 `isError:true` 后 exit 0（V20）→ 桥须把
 *     「会话终止」当成 abort all + close all。
 *
 * 与 Paseo（`mcp-bridge.ts` / `host-tools.ts`）的**刻意差异**：
 *   ① 命名不用 `mcp_<server>__<tool>_<hash12>`，而用 **`mcp__<server>__<tool>`** ——
 *      与 CS 既有 `mcpInjectedToolHint()`（`src/main/engine/mcpToolHints.ts:59-61`）声明的
 *      工具名口径**同源**（codex/claude 也是 `mcp__<server>__<tool>`）。omp 的 13 个内建
 *      工具名（read/bash/edit/eval/glob/grep/find/task/wait/todo/web_search/write/ask）
 *      **无一以 `mcp__` 开头**，故不触发重名整批拒；长度超 64 时才退化为
 *      `mcp__<server>__<tool>_<hash6>` 并**记账**（让 hint 与实际的漂移可见）。
 *   ② 不用 `@modelcontextprotocol/sdk`（CS 无此依赖）——自写 newline-delimited JSON-RPC
 *      客户端（11 号探针已用同形态手写 client 跑通 initialize/tools/list/tools/call）。
 *   ③ 进程清理走共享 `killEngineTree` / `awaitEngineTreeExit`（红线 10，不手搓平台层）。
 *
 * 本文件**只负责传输与工具目录**：`set_host_tools` 注册、在途调用台账、帧路由留在
 * `OmpRpcAdapter`（它才握有传输与回合状态）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

import type { CompatAuditKind } from '@shared/types';

import { awaitEngineTreeExit, killEngineTree } from '../killTree';

/** ACP `McpServer` 的 stdio 变体（`{name,command,args,env:[{name,value}]}`）结构同形。 */
export interface HostMcpServerStdio {
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

/** 远程变体（streamable HTTP）。`sse` 见 `OmpHostToolsBridge.connect` 的显式跳过。 */
export interface HostMcpServerRemote {
  name: string;
  type: 'http' | 'sse';
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export type HostMcpServerSpec = HostMcpServerStdio | HostMcpServerRemote;

/** `set_host_tools` 的工具定义（`RpcHostToolDefinition` 的宿主侧投影）。 */
export interface HostToolDefinition {
  name: string;
  label?: string;
  description: string;
  loadMode: 'essential';
  parameters: Record<string, unknown>;
}

/** 宿主工具调用结果（`AgentToolResult` 的宿主侧形态）。 */
export interface HostToolCallOutcome {
  content: Array<Record<string, unknown>>;
  /** 结构化内容（null 不建键）→ 引擎侧落到 `tool_execution_end.result.details`。 */
  details?: unknown;
  isError?: boolean;
}

/** 调用期进度回调（MCP `notifications/progress` → 引擎 `host_tool_update`）。 */
export type HostToolProgressSink = (partial: HostToolCallOutcome) => void;

export interface HostToolCallOptions {
  signal?: AbortSignal;
  /** 进度汇聚点；**取消后调用方必须自行停止回灌**（引擎侧 cancel 与结果是互斥的）。 */
  onProgress?: HostToolProgressSink;
}

export interface HostToolsBridgeOptions {
  /** MCP server 子进程的工作目录（与引擎会话同 cwd）。 */
  cwd: string;
  /** 连接 + `tools/list` 的预算（Paseo `SERVER_TIMEOUT_MS` 同款 10s）。 */
  connectTimeoutMs?: number;
  /** 关停等待（优雅窗口后的树杀）超时。 */
  closeTimeoutMs?: number;
  /** 记账入口（`ompRpcAudit` 包装注入，便于单测断言「不静默」）。 */
  audit: (kind: CompatAuditKind, detail: string, raw?: unknown) => void;
  /** 诊断日志（可选）。 */
  warn?: (message: string, data?: Record<string, unknown>) => void;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const CLIENT_INFO = { name: 'cyberslots-omp-rpc', version: '1.0.0' } as const;
const MCP_PROTOCOL_VERSION = '2024-11-05';
/** 工具名总长上限（模型侧 function name 普遍 64 字符）。 */
const HOST_TOOL_NAME_MAX = 64;

interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** 桥对某个宿主工具名的归属（诊断与日志用）。 */
export interface HostToolIdentity {
  server: string;
  tool: string;
}

/**
 * 宿主工具名（**CS 单一口径**）：`mcp__<server>__<tool>`。
 * 超长时退化为 `mcp__<server>__<clean(tool)>_<hash6>`（哈希取自 `server\0tool`，防碰撞）。
 */
export function hostToolName(server: string, tool: string): string {
  const clean = (value: string, max: number): string => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, max);
  const plain = `mcp__${clean(server, 24)}__${clean(tool, 40)}`;
  if (plain.length <= HOST_TOOL_NAME_MAX) return plain;
  const hash = createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 6);
  const head = `mcp__${clean(server, 16)}__`;
  const room = HOST_TOOL_NAME_MAX - head.length - hash.length - 1;
  return `${head}${clean(tool, Math.max(1, room))}_${hash}`;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  abort?: () => void;
}

/** 极简 MCP client 接口（stdio / http 两实现）。 */
interface McpClient {
  readonly serverName: string;
  listTools(): Promise<RawMcpTool[]>;
  callTool(name: string, args: Record<string, unknown>, options?: HostToolCallOptions): Promise<HostToolCallOutcome>;
  close(): Promise<void>;
}

/** MCP `tools/call` 结果 → 宿主结果（content 原样透传；`structuredContent` → details）。 */
function toOutcome(result: unknown): HostToolCallOutcome {
  if (!isRecord(result)) return { content: [], isError: true };
  const content = Array.isArray(result.content)
    ? result.content.filter(isRecord).map((item) => ({ ...item }))
    : [];
  const outcome: HostToolCallOutcome = { content };
  if (result.structuredContent !== undefined) outcome.details = result.structuredContent;
  if (result.isError === true) outcome.isError = true;
  return outcome;
}

/** `notifications/progress` 载荷 → 进度结果（引擎侧 `tool_execution_update.partialResult`）。 */
function progressOutcome(params: Record<string, unknown>): HostToolCallOutcome | undefined {
  const done = typeof params.progress === 'number' ? params.progress : undefined;
  const total = typeof params.total === 'number' ? params.total : undefined;
  const message = typeof params.message === 'string' ? params.message : undefined;
  const text =
    message ??
    (done !== undefined && total !== undefined
      ? `${done}/${total}`
      : done !== undefined
        ? String(done)
        : undefined);
  if (text === undefined) return undefined;
  return {
    content: [{ type: 'text', text }],
    ...(done !== undefined || total !== undefined ? { details: { progress: done, total } } : {}),
  };
}

// ------------------------------------------------------------------ stdio

class McpStdioClient implements McpClient {
  private readonly pending = new Map<string, PendingRpc>();
  /** 在途 `tools/call` 的 progressToken → 进度汇聚点（`notifications/progress` 按它分发）。 */
  private readonly progressSinks = new Map<string, HostToolProgressSink>();
  private buffer = '';
  private stderrTail = '';
  private closed = false;
  private exited = false;

  private constructor(
    readonly serverName: string,
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly audit: HostToolsBridgeOptions['audit'],
  ) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      // 只留尾沿（诊断用；正文不进日志/证据）。
      this.stderrTail = (this.stderrTail + chunk).slice(-2_000);
    });
    child.on('error', (err: Error) => this.failAll(new Error(`MCP server ${serverName} spawn failed: ${err.message}`)));
    child.on('exit', (code, signal) => {
      this.exited = true;
      this.failAll(
        new Error(`MCP server ${serverName} exited (code=${code ?? 'null'} signal=${signal ?? 'none'})`),
      );
    });
  }

  static async spawn(
    spec: HostMcpServerStdio,
    options: HostToolsBridgeOptions,
  ): Promise<McpStdioClient> {
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    for (const entry of spec.env ?? []) env[entry.name] = entry.value;
    const child = spawn(spec.command, spec.args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const client = new McpStdioClient(spec.name, child, options.audit);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', (err) => reject(err instanceof Error ? err : new Error(String(err))));
        child.once('spawn', () => resolve());
      });
      await client.handshake(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    } catch (err) {
      // 握手失败也必须把子进程收掉（否则每次失败的连接留一个僵尸 MCP server）。
      await client.close().catch(() => undefined);
      throw err;
    }
    return client;
  }

  private async handshake(timeoutMs: number): Promise<void> {
    await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }, { timeoutMs });
    this.notify('notifications/initialized');
  }

  async listTools(): Promise<RawMcpTool[]> {
    const result = await this.request('tools/list', {}, { timeoutMs: DEFAULT_CONNECT_TIMEOUT_MS });
    const tools = isRecord(result) && Array.isArray(result.tools) ? result.tools : [];
    const out: RawMcpTool[] = [];
    for (const item of tools) {
      if (!isRecord(item) || typeof item.name !== 'string' || item.name.length === 0) continue;
      out.push({
        name: item.name,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(item.inputSchema !== undefined ? { inputSchema: item.inputSchema } : {}),
      });
    }
    return out;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: HostToolCallOptions = {},
  ): Promise<HostToolCallOutcome> {
    // progressToken：服务端据此发 `notifications/progress`（CS 内建 server 目前不发，
    // 但协议面必须完整 —— 不发就等于把进度面静默丢掉）。
    const token = randomUUID();
    if (options.onProgress) this.progressSinks.set(token, options.onProgress);
    try {
      const result = await this.request(
        'tools/call',
        { name, arguments: args, _meta: { progressToken: token } },
        options.signal !== undefined ? { signal: options.signal } : {},
      );
      return toOutcome(result);
    } finally {
      this.progressSinks.delete(token);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error(`MCP server ${this.serverName} closed`));
    try {
      this.child.stdin.end();
    } catch {
      /* 清理竞态：忽略 */
    }
    if (!this.exited) {
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => this.child.once('exit', () => resolve(true))),
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), DEFAULT_CLOSE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (!exited) killEngineTree(this.child);
    }
    await awaitEngineTreeExit(this.child, DEFAULT_CLOSE_TIMEOUT_MS + 1_000);
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (this.exited || this.closed) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
    } catch (err) {
      this.audit('protocol-mismatch', 'host-mcp-notify-failed', { server: this.serverName, method, detail: String(err) });
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (this.exited || this.closed) {
      return Promise.reject(new Error(`MCP server ${this.serverName} is not running`));
    }
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRpc = { resolve, reject };
      if (opts.timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`MCP ${method} on ${this.serverName} timed out (${opts.timeoutMs}ms)`));
        }, opts.timeoutMs);
        entry.timer.unref?.();
      }
      if (opts.signal) {
        const onAbort = (): void => {
          this.pending.delete(id);
          this.clearTimer(entry);
          reject(abortError(`MCP ${method} on ${this.serverName} aborted`));
        };
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
        entry.abort = () => opts.signal?.removeEventListener('abort', onAbort);
      }
      this.pending.set(id, entry);
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        this.clearTimer(entry);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.handleLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // 非 JSON 行（server 的噪声输出）：留痕不吞（红线 1）。
      this.audit('parse-error', 'host-mcp-non-json-line', { server: this.serverName, line: line.slice(0, 200) });
      return;
    }
    if (!isRecord(message)) return;
    const id = typeof message.id === 'string' ? message.id : undefined;
    if (!id) {
      // 通知：只认 `notifications/progress`（→ 引擎 host_tool_update），其余忽略。
      if (message.method === 'notifications/progress' && isRecord(message.params)) {
        const token = typeof message.params.progressToken === 'string' ? message.params.progressToken : undefined;
        const sink = token ? this.progressSinks.get(token) : undefined;
        if (sink) {
          const partial = progressOutcome(message.params);
          if (partial) sink(partial);
        }
      }
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.clearTimer(pending);
    pending.abort?.();
    if (isRecord(message.error)) {
      const text = typeof message.error.message === 'string' ? message.error.message : 'MCP error';
      pending.reject(new Error(`${text} (${this.serverName})`));
      return;
    }
    pending.resolve(message.result);
  }

  private clearTimer(entry: PendingRpc): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  private failAll(error: Error): void {
    for (const [, entry] of this.pending) {
      this.clearTimer(entry);
      entry.abort?.();
      entry.reject(error);
    }
    this.pending.clear();
    if (this.stderrTail) {
      this.audit('rejected-method', 'host-mcp-server-stderr-tail', {
        server: this.serverName,
        tail: this.stderrTail.slice(-500),
      });
      this.stderrTail = '';
    }
  }
}

// ------------------------------------------------------------------ http

/**
 * streamable HTTP 变体：单个 endpoint 上 POST JSON-RPC，响应可能是
 * `application/json` 或 `text/event-stream`（`data:` 行）。initialize 若回
 * `mcp-session-id` 头则后续请求回带（协议要求）。
 * `sse`（旧 HTTP+SSE 双通道传输）**不支持** —— `connect` 显式跳过并记账。
 */
class McpHttpClient implements McpClient {
  private sessionId: string | undefined;
  private closed = false;

  constructor(
    readonly serverName: string,
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly audit: HostToolsBridgeOptions['audit'],
  ) {}

  static async connect(
    spec: HostMcpServerRemote,
    timeoutMs: number,
    audit: HostToolsBridgeOptions['audit'],
  ): Promise<McpHttpClient> {
    const client = new McpHttpClient(
      spec.name,
      spec.url,
      Object.fromEntries((spec.headers ?? []).map((h) => [h.name, h.value])),
      audit,
    );
    await client.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }, { timeoutMs });
    return client;
  }

  async listTools(): Promise<RawMcpTool[]> {
    const result = await this.request('tools/list', {}, { timeoutMs: DEFAULT_CONNECT_TIMEOUT_MS });
    const tools = isRecord(result) && Array.isArray(result.tools) ? result.tools : [];
    const out: RawMcpTool[] = [];
    for (const item of tools) {
      if (!isRecord(item) || typeof item.name !== 'string' || item.name.length === 0) continue;
      out.push({
        name: item.name,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        ...(item.inputSchema !== undefined ? { inputSchema: item.inputSchema } : {}),
      });
    }
    return out;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: HostToolCallOptions = {},
  ): Promise<HostToolCallOutcome> {
    // 进度：HTTP 传输的响应体只为**匹配 id** 的那条结果解析，SSE 流里夹带的
    // notifications/progress 被丢弃 —— 如实登记（不是「静默当作不支持」）。
    if (options.onProgress) this.audit('rejected-method', 'host-mcp-http-progress-unsupported', { server: this.serverName });
    const result = await this.request(
      'tools/call',
      { name, arguments: args },
      options.signal !== undefined ? { signal: options.signal } : {},
    );
    return toOutcome(result);
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (this.closed) throw new Error(`MCP server ${this.serverName} closed`);
    const id = randomUUID();
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) throw abortError(`MCP ${method} on ${this.serverName} aborted`);
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => controller.abort(), opts.timeoutMs)
        : undefined;
    timer?.unref?.();
    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
          ...this.headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      });
      const session = response.headers.get('mcp-session-id');
      if (session) this.sessionId = session;
      const text = await response.text();
      if (!response.ok) throw new Error(`MCP ${method} on ${this.serverName} HTTP ${response.status}`);
      const payload = parseMcpHttpBody(text, id);
      if (!payload) throw new Error(`MCP ${method} on ${this.serverName} returned no matching response`);
      if (isRecord(payload.error)) {
        const message = typeof payload.error.message === 'string' ? payload.error.message : 'MCP error';
        throw new Error(`${message} (${this.serverName})`);
      }
      return payload.result;
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** 解析 JSON 或 SSE（`data:` 行）响应体，取 id 匹配的那条。 */
function parseMcpHttpBody(text: string, id: string): Record<string, unknown> | undefined {
  const candidates: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) candidates.push(trimmed);
  else {
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('data:')) candidates.push(line.slice(5).trim());
    }
  }
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (isRecord(parsed) && parsed.id === id) return parsed;
  }
  return undefined;
}

// ------------------------------------------------------------------ 桥

export class OmpHostToolsBridge {
  private readonly clients: McpClient[] = [];
  private readonly identities = new Map<string, HostToolIdentity>();
  private closed = false;

  /** 宿主工具目录（`set_host_tools` 的入参，注册由适配器负责）。 */
  readonly definitions: HostToolDefinition[] = [];

  private constructor(private readonly options: HostToolsBridgeOptions) {}

  /**
   * 连接全部 server、拉取工具目录。**单个 server 失败不阻断其它 server**
   * （只记账 + 跳过）——与 Paseo 同口径；但失败**必须留痕**（红线 1）。
   */
  static async connect(
    specs: HostMcpServerSpec[],
    options: HostToolsBridgeOptions,
  ): Promise<OmpHostToolsBridge> {
    const bridge = new OmpHostToolsBridge(options);
    if (specs.length === 0) return bridge;
    const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const results = await Promise.all(
      specs.map(async (spec) => {
        try {
          if ('type' in spec && spec.type === 'sse') {
            // 旧 HTTP+SSE 双通道传输未实现（需要常驻 GET 流 + endpoint 事件）——
            // 显式跳过并记账，绝不静默当作「没有工具」。
            options.audit('rejected-method', 'host-mcp-sse-transport-unsupported', { server: spec.name });
            return undefined;
          }
          const client =
            'type' in spec && spec.type === 'http'
              ? await McpHttpClient.connect(spec, timeoutMs, options.audit)
              : await McpStdioClient.spawn(spec as HostMcpServerStdio, options);
          let tools: RawMcpTool[];
          try {
            tools = await client.listTools();
          } catch (err) {
            // 连上了但 `tools/list` 失败：同样收掉 client（进程不留在后台）。
            await client.close().catch(() => undefined);
            throw err;
          }
          return { client, server: spec.name, tools };
        } catch (err) {
          options.warn?.('host MCP server unavailable', { server: spec.name, detail: String(err) });
          options.audit('rejected-method', 'host-mcp-connect-failed', {
            server: spec.name,
            detail: String(err),
          });
          return undefined;
        }
      }),
    );
    for (const result of results) {
      if (!result) continue;
      bridge.clients.push(result.client);
      for (const tool of result.tools) {
        const name = hostToolName(result.server, tool.name);
        if (bridge.identities.has(name)) {
          // 名字碰撞（同 server 重名工具 / 长名退化后相撞）：记账并跳过后者，
          // 不覆盖已注册项（覆盖会让模型看到的名字指向另一个工具）。
          options.audit('protocol-mismatch', 'host-mcp-tool-name-collision', {
            server: result.server,
            tool: tool.name,
            name,
          });
          continue;
        }
        bridge.identities.set(name, { server: result.server, tool: tool.name });
        bridge.definitions.push({
          name,
          label: `${result.server} / ${tool.name}`,
          description: tool.description || `${tool.name} from ${result.server}`,
          loadMode: 'essential',
          parameters: jsonSchemaObject(tool.inputSchema, options.audit, { server: result.server, tool: tool.name }),
        });
      }
    }
    return bridge;
  }

  get size(): number {
    return this.identities.size;
  }

  identityOf(name: string): HostToolIdentity | undefined {
    return this.identities.get(name);
  }

  has(name: string): boolean {
    return this.identities.has(name);
  }

  /** 执行一次宿主工具调用（取消经 `signal`、进度经 `onProgress`）。 */
  async call(
    name: string,
    args: Record<string, unknown>,
    options: HostToolCallOptions = {},
  ): Promise<HostToolCallOutcome> {
    const identity = this.identities.get(name);
    if (!identity) throw new Error(`Host tool "${name}" is not registered`);
    if (this.closed) throw new Error(`Host tool "${name}" is unavailable (bridge closed)`);
    const client = this.clients.find((candidate) => candidate.serverName === identity.server);
    if (!client) throw new Error(`Host tool "${name}" MCP server is not connected`);
    return client.callTool(identity.tool, args, options);
  }

  /** 断连收口：关掉全部 MCP client（在途调用由适配器的 AbortController 先取消）。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(this.clients.map((client) => client.close().catch(() => undefined)));
    this.clients.length = 0;
    this.identities.clear();
    this.definitions.length = 0;
  }
}

/** 引擎要求 `parameters` 是 JSON Schema 对象；非对象一律退化为空对象 schema **并记账**
 *  （否则模型会看到一个「无参」工具而无人知晓 —— 红线 1：降级点必须留痕）。 */
function jsonSchemaObject(
  value: unknown,
  audit: HostToolsBridgeOptions['audit'],
  context: { server: string; tool: string },
): Record<string, unknown> {
  if (isRecord(value)) return value;
  audit('protocol-mismatch', 'host-mcp-tool-schema-not-object', {
    ...context,
    got: value === null ? 'null' : typeof value,
  });
  return { type: 'object', properties: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function abortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}
