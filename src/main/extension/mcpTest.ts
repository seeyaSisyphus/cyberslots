/**
 * mcpTest — MCP 服务器连通性测试（设置页「测试连接」）。
 *
 * 只做 initialize → tools/list 两次最小 JSON-RPC 往返，不调用任何工具。
 * 按 cyberslots 现有依赖原生实现（child_process + fetch），不引入 MCP SDK。
 * stdio 失败原因不包含 env 值；HTTP 错误只保留状态码与首段文本。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import type { McpServerEntry, McpTestResult, McpToolInfo } from '@shared/types';

const TEST_TIMEOUT_MS = 10_000;
const CLIENT_NAME = 'cyberslots-mcp-test';
const CLIENT_VERSION = '0.1.0';

interface RpcError {
  code: number;
  message: string;
}

function isRpcError(v: unknown): v is RpcError {
  return !!v && typeof v === 'object' && typeof (v as RpcError).message === 'string';
}

function truncate(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 服务端 tools/list 响应可能包在 {tools:...} 或 {result:{tools:...}} 里。 */
export function extractTools(payload: unknown): McpToolInfo[] {
  let list: unknown[] | undefined;
  if (Array.isArray(payload)) {
    list = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const result = obj.result;
    const resultObj = result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : undefined;
    if (Array.isArray(obj.tools)) list = obj.tools;
    else if (resultObj && Array.isArray(resultObj.tools)) list = resultObj.tools;
    else if (Array.isArray(result)) list = result;
  }
  if (!list) return [];
  const out: McpToolInfo[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const tool = raw as Record<string, unknown>;
    if (typeof tool.name !== 'string' || !tool.name.trim()) continue;
    const info: McpToolInfo = { name: tool.name.trim() };
    if (typeof tool.description === 'string' && tool.description.trim()) info.description = tool.description.trim();
    if (tool.inputSchema !== undefined) info.inputSchema = tool.inputSchema;
    out.push(info);
    if (out.length >= 200) break;
  }
  return out;
}

// ----------------------------------------------------------------- stdio

interface PendingRpc {
  resolve: (payload: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function rpcRequest(id: number, method: string, params?: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n';
}

function stdioTest(entry: McpServerEntry): Promise<{ tools: McpToolInfo[]; serverName?: string }> {
  const transport = entry.transport;
  if (transport.type !== 'stdio') throw new Error('stdio transport required');
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams | undefined;
    let settled = false;
    let buffer = '';
    let nextId = 1;
    const pending = new Map<number, PendingRpc>();
    let stderr = '';

    const settleReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('MCP test aborted'));
      }
      pending.clear();
      if (child && !child.killed) {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }
    };

    const parseLines = (): void => {
      while (true) {
        const idx = buffer.indexOf('\n');
        if (idx < 0) return;
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg: { id?: unknown; result?: unknown; error?: unknown } | null = null;
        try {
          msg = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
        } catch {
          continue; // MCP stdio 可能夹带非 JSON 日志行
        }
        if (!msg || typeof msg.id !== 'number') continue;
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error !== undefined && msg.error !== null) {
          p.reject(new Error(isRpcError(msg.error) ? truncate(msg.error.message, 300) : truncate(JSON.stringify(msg.error), 300)));
        } else {
          p.resolve(msg.result);
        }
      }
    };

    const call = (method: string, params?: Record<string, unknown>, timeoutMs = TEST_TIMEOUT_MS): Promise<unknown> => {
      const id = nextId++;
      const raw = rpcRequest(id, method, params);
      return new Promise<unknown>((res, rej) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`${method} timeout after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        pending.set(id, { resolve: res, reject: rej, timer });
        try {
          child!.stdin.write(raw);
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          rej(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    const launch = (): void => {
      const env: Record<string, string> = { ...(process.env as Record<string, string>) };
      for (const [key, value] of Object.entries(transport.env)) {
        if (typeof value === 'string') env[key] = value;
      }
      const childOpts = {
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      };
      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = spawn(transport.command, transport.args, childOpts);
      } catch (err) {
        settleReject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      child = proc;
      proc.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        parseLines();
      });
      proc.stderr.on('data', (chunk: Buffer) => {
        stderr = truncate(stderr + chunk.toString('utf8'), 500);
      });
      proc.on('error', (err) => {
        const code = (err as NodeJS.ErrnoException).code;
        const command = transport.command || 'command';
        if (code === 'ENOENT') settleReject(new Error(`Command not found: ${command}`));
        else if (code === 'EACCES' || code === 'EPERM') settleReject(new Error(`Command permission denied: ${command}`));
        else settleReject(new Error(truncate(err.message, 300)));
      });
      proc.on('exit', (code, signal) => {
        if (settled) return;
        const suffix = stderr ? ` · ${truncate(stderr, 160)}` : '';
        settleReject(new Error(`MCP server exited before tools/list${code === null ? '' : ` (exit ${code})`}${signal ? ` signal ${signal}` : ''}${suffix}`));
      });
    };

    const run = async (): Promise<void> => {
      launch();
      await call('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
      }, 8_000);
      try {
        child!.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      } catch {
        /* non-fatal */
      }
      const result = await call('tools/list', undefined, 8_000);
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ tools: extractTools(result) });
    };

    void run().catch((err) => settleReject(err instanceof Error ? err : new Error(String(err))));
  });
}

// ----------------------------------------------------------------- HTTP

function httpResultText(status: number, body: string): string {
  const clean = truncate(body, 180);
  return `HTTP ${status}${clean ? ` · ${clean}` : ''}`;
}

async function postJson(url: string, init: Record<string, unknown>, headers: Record<string, string>, timeoutMs = TEST_TIMEOUT_MS): Promise<{ status: number; body: string; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(init),
      signal: controller.signal,
    });
    const body = await res.text();
    return { status: res.status, body, contentType: res.headers.get('content-type') ?? '' };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw new Error('HTTP request timeout');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 从 SSE 文本或普通 JSON 文本中提取 endpoint / 单个 RPC result。 */
function parseHttpRpc(body: string, contentType: string): { endpoint?: string; payload?: unknown } {
  if (contentType.includes('text/event-stream') || body.includes('event:')) {
    let endpoint: string | undefined;
    let data: string | undefined;
    let event = '';
    for (const line of body.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data = (data ?? '') + line.slice(5).trim();
      else if (line.trim() === '' && event) {
        if (event === 'endpoint' && data) endpoint = data.trim();
        else if (event === 'message' && data && data !== '[DONE]') {
          try {
            return { endpoint, payload: JSON.parse(data) };
          } catch {
            return { endpoint, payload: data };
          }
        }
        event = '';
        data = undefined;
      }
    }
    return { endpoint };
  }
  try {
    return { payload: JSON.parse(body) };
  } catch {
    return {};
  }
}

async function httpTest(entry: McpServerEntry): Promise<{ tools: McpToolInfo[]; serverName?: string }> {
  const transport = entry.transport;
  if (transport.type === 'stdio') throw new Error('http transport required');
  const headers = { ...transport.headers };
  const first = await postJson(transport.url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
    },
  }, headers, 8_000);
  if (first.status < 200 || first.status >= 300) throw new Error(httpResultText(first.status, first.body));
  const init = parseHttpRpc(first.body, first.contentType);
  if (init.payload !== undefined) {
    const payload = init.payload as { error?: unknown };
    if (payload && typeof payload === 'object' && payload.error !== undefined && payload.error !== null) {
      throw new Error(isRpcError(payload.error) ? truncate(payload.error.message, 300) : truncate(JSON.stringify(payload.error), 300));
    }
  }
  const endpoint = init.endpoint ?? transport.url;
  // 初始化后的 notifications/initialized（部分 server 不强制，失败不阻断）。
  try {
    await postJson(endpoint, { jsonrpc: '2.0', method: 'notifications/initialized' }, headers, 3_000);
  } catch {
    /* ignore */
  }
  const second = await postJson(endpoint, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
  }, headers, 8_000);
  if (second.status < 200 || second.status >= 300) throw new Error(httpResultText(second.status, second.body));
  const listed = parseHttpRpc(second.body, second.contentType);
  if (listed.payload === undefined) throw new Error('MCP server returned no tools/list result');
  const payload = listed.payload as { error?: unknown; result?: unknown };
  if (payload && typeof payload === 'object' && payload.error !== undefined && payload.error !== null) {
    throw new Error(isRpcError(payload.error) ? truncate(payload.error.message, 300) : truncate(JSON.stringify(payload.error), 300));
  }
  return { tools: extractTools(payload && typeof payload === 'object' ? payload.result : payload) };
}

// ---------------------------------------------------------------- public

export async function testMcpServer(entry: McpServerEntry): Promise<McpTestResult> {
  const started = Date.now();
  try {
    const result = entry.transport.type === 'stdio' ? await stdioTest(entry) : await httpTest(entry);
    return { ok: true, status: 'connected', tools: result.tools, ms: Date.now() - started };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status: McpTestResult['status'] = /timeout|aborted/i.test(message) ? 'timeout' : 'error';
    return { ok: false, status, error: truncate(message, 500), tools: [], ms: Date.now() - started };
  }
}
