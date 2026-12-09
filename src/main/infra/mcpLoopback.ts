/**
 * mcpLoopback — 内置 MCP 工具服务（browser / computer）的 loopback 出口
 * 与注册面叶子模块（两服务共用，状态所有权唯一）。
 *
 * 为什么收口：两域各自手写了一份「Bearer token + /health + /call 转发 +
 * endpoint.json 落盘 + server.mjs 物化 + ACP/claude/codex 注册规格」——实现逐字
 * 近似却已开始漂移（client 身份头审计只有 computer 有、listen 失败不清 http 状态
 * 导致本次运行内永久不可用）。差异只该是目录 / 日志 scope / manifest / 工具执行
 * 出口 / server 名与脚本 / `/call` body 上限，故统一到本模块；服务侧只留一行委托
 * （契约 202「公共件提取禁止半迁移」）。
 *
 * 叶子模块：不 import electron、不 import 任何服务或适配器；目录由调用方传入
 * （生产侧 = userData/<domain>-mcp），任意进程与单测可直接求值（契约 448）。
 *
 * 状态所有权：token / http / httpPort / endpoint.json / server.mjs 物化状态只在
 * 本类持有 —— 服务侧对应字段已删除，禁止双写。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';

import type { McpServerStdio } from '@agentclientprotocol/sdk';

import { redactErrorRaw } from '@shared/errorDetail';
import { codexMcpOverrideArgs } from '../extension/mcpProjection';
import { MCP_MANIFEST_FILE_ENV } from './mcpServerScript';
import { log } from '../log/logger';
import { writeFileAtomicSync, writeJsonAtomicSync } from '../util/atomicFile';

/** /call 请求体上限（browser / computer 工具参数远小于此）：超限立刻拒绝并销毁连接，
 *  防超大 body 打满内存。 */
export const MCP_CALL_BODY_MAX = 64 * 1024;

/** 日志 scope（按域传入，如 browser / computer / xagent.call）。 */
export type McpLoopbackScope = 'browser' | 'computer' | 'xagent.call' | (string & {});

/** MCP 工具调用结果（MCP content 数组形状，stdio 脚本侧原样透传）。 */
export interface McpToolResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

export interface McpToolCallMeta {
  /** server.mjs 侧或 loopback 自动分配的调用追踪 id。 */
  callId?: string;
  /** 响应写回终局回调（HTTP 200 完整写完=true / 序列化失败、断连或写入异常=false）。 */
  onDeliverySettled?: (cb: (ok: boolean) => void) => void;
}

/** 进程内直调 MCP 规格（结构与 `HostMcpServerInProcess` 同形，叶子层零反向依赖 engine/）。 */
export interface InProcessMcpServerSpec {
  name: string;
  type: 'in-process';
  listTools: () => Array<{ name: string; description?: string; inputSchema?: unknown }>;
  callTool: (
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }>;
}

export interface McpLoopbackCfg {
  /** 物化目录（endpoint.json / server.mjs / claude-mcp-<sid>.json 都在这里）。 */
  dir: string;
  /** 日志 scope。 */
  scope: McpLoopbackScope;
  /** tools/list 清单（每会话经 env 或 manifest 文件注入；调用方按设置现算，故为函数）。 */
  manifestJson: () => string;
  /** /call 转发到服务侧工具执行出口（审批/审计/预算都在那里完成）。 */
  onCall: (
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    meta?: McpToolCallMeta,
  ) => Promise<McpToolResult>;
  /** MCP server 名（取自 @shared/extensionRegistry 的 BUILTIN_MCP_SERVER_NAMES）。 */
  serverName: string;
  /** 预生成的 stdio 脚本或按当前语言现算的工厂（infra/mcpServerScript 工厂产物）。 */
  serverScript: string | (() => string);
  /** /call 请求体上限（两域当前同为 MCP_CALL_BODY_MAX；字段留作按域覆盖的单一旋钮）。 */
  maxBodyBytes: number;
}

export class McpLoopback {
  /** 无 sessionId 兜底令牌（正常受管会话一律按 sessionId 签发独立随机 Bearer token）。 */
  private readonly fallbackToken = randomBytes(16).toString('hex');
  private readonly sessionTokens = new Map<string, string>();
  private readonly tokenToSession = new Map<string, string>();
  private http: Server | undefined;
  private httpPort = 0;
  /** 进行中的 listen（并发 ensure 去重；失败/成功后清空，保证可重试）。 */
  private starting: Promise<void> | undefined;
  /** 进行中的 close：期间到达的 ensure 必须排在它之后重新拉起，绝不能插进
   *  「正在关监听」的窗口（否则新 listener 写好的 endpoint.json 会被收尾的
   *  removeEndpoint 删掉 → 端口在而 endpoint 没了，工具永久不可用）。 */
  private closing: Promise<void> | undefined;

  constructor(private readonly cfg: McpLoopbackCfg) {}

  /** 监听端口（未就绪 = 0；脚本从不读它，每次调用现读 endpoint.json）。 */
  get port(): number {
    return this.httpPort;
  }

  /** 懒启动 HTTP 出口（幂等、可重试）。
   *
   *  审计修正 ①：listen / endpoint 落盘失败必须清 http 状态 —— 旧实现把失败的
   *  server 留在 `this.http` 上，之后每次 ensure() 都早退，「重试」实际是永久不可用
   *  （本次运行内该域工具全挂）。
   *  审计修正 ②：close 在途时到达的 ensure 先等 close 收尾再重新 listen，
   *  不与「正在关监听」重叠。 */
  ensure(): Promise<void> {
    if (this.closing) return this.closing.then(() => this.ensure());
    if (this.http) return Promise.resolve();
    if (this.starting) return this.starting;
    const task = this.listen();
    this.starting = task;
    const clear = (): void => {
      if (this.starting === task) this.starting = undefined;
    };
    void task.then(clear, clear);
    return task;
  }

  /** spec 创建前预热（捕获失败不抛）：引擎会话建档即注册 MCP，此时先把
   *  endpoint.json 落盘，首次 tools/call 才不会撞「未就绪」。 */
  warm(): void {
    void this.ensure().catch((err) =>
      log.warn(
        this.cfg.scope,
        'mcp loopback warm failed',
        {},
        err instanceof Error ? err : String(err),
      ),
    );
  }

  /** 关停（幂等）：等在途 listen 收敛 → 关监听 → 清端口 → 删 endpoint.json。
   *
   *  审计修正 ②（close/ensure 竞态）：**不能先清 this.http/httpPort 再 await
   *  server.close()** —— 清早了并发 ensure() 会看到 http=undefined 而新起一个
   *  listener 并落盘 endpoint.json，随后本函数收尾的 removeEndpoint() 会把那份
   *  新 endpoint 删掉：端口在、endpoint 没了，脚本每次调用都读不到端口（本次
   *  运行内工具永久不可用）。改为先 await close，再清字段、删 endpoint；期间的
   *  ensure() 由 this.closing 排队，close 收尾后重新拉起。 */
  async close(): Promise<void> {
    if (this.closing) return this.closing;
    const task = this.doClose();
    this.closing = task;
    const clear = (): void => {
      if (this.closing === task) this.closing = undefined;
    };
    void task.then(clear, clear);
    return task;
  }

  private async doClose(): Promise<void> {
    const starting = this.starting;
    if (starting) await starting.catch(() => undefined);
    // 此时 http 仍是旧 server（并发 ensure 被 closing 挡住，不会新起 listener）。
    const server = this.http;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    this.http = undefined;
    this.httpPort = 0;
    this.removeEndpoint();
    log.info(this.cfg.scope, 'mcp loopback closed');
  }

  /** 会话回收（幂等）：只删本会话物化的 claude 配置与 codex manifest（每次 spawn
   *  都会重新物化，删之安全）。`server.mjs` / `endpoint.json` 是全局单份，绝不能在此删。
   *  空 sessionId 早退，避免删成不带会话身份的文件。 */
  forgetSession(sessionId: string): void {
    if (!sessionId) return;
    const tok = this.sessionTokens.get(sessionId);
    if (tok) {
      this.sessionTokens.delete(sessionId);
      this.tokenToSession.delete(tok);
    }
    for (const file of [this.claudeConfigFile(sessionId), this.codexManifestFile(sessionId)]) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* 忽略：文件不存在/被占用都不影响会话销毁本身 */
      }
    }
  }

  /** ACP（kimi/omp）newSession 的 mcpServers 规格（stdio，每会话携带 sessionId）。 */
  acpServer(sessionId: string): McpServerStdio {
    this.warm();
    return {
      name: this.cfg.serverName,
      command: process.execPath,
      args: [this.scriptPath()],
      env: Object.entries(this.manifestEnv(sessionId)).map(([name, value]) => ({ name, value })),
    };
  }

  /**
   * 进程内直调规格（OMP host tools 用）：跳过 `ELECTRON_RUN_AS_NODE=1` 派生
   * `CyberSlots.exe` 子进程 + loopback HTTP 回环，直接在同一主进程内读 manifest 与执行 `onCall`。
   * 保留完整的 `callId` / `onDeliverySettled` / `AbortSignal` 语义（与 HTTP 通道同口径）。
   */
  inProcessHostServer(sessionId: string): InProcessMcpServerSpec {
    return {
      name: this.cfg.serverName,
      type: 'in-process',
      listTools: () => {
        const parsed = JSON.parse(this.cfg.manifestJson()) as unknown;
        return Array.isArray(parsed)
          ? (parsed as Array<{ name: string; description?: string; inputSchema?: unknown }>)
          : [];
      },
      callTool: async (name, args, options) => {
        const signal = options?.signal;
        if (signal?.aborted) {
          const err = new Error(`MCP call aborted (${this.cfg.serverName}/${name})`);
          err.name = 'AbortError';
          throw err;
        }
        const normArgs = args && typeof args === 'object' ? args : {};
        const callId = randomUUID();
        let deliveryOutcome: boolean | undefined;
        let deliveryListener: ((ok: boolean) => void) | undefined;
        const notifyDelivery = (ok: boolean): void => {
          if (deliveryOutcome !== undefined) return;
          deliveryOutcome = ok;
          try {
            deliveryListener?.(ok);
          } catch {
            // ignore observer failures
          }
        };
        const meta: McpToolCallMeta = {
          callId,
          onDeliverySettled: (cb) => {
            deliveryListener = cb;
            if (deliveryOutcome !== undefined) {
              try {
                cb(deliveryOutcome);
              } catch {
                // ignore observer failures
              }
            }
          },
        };
        const passMeta = this.cfg.scope === 'xagent.call';
        const callPromise = passMeta
          ? this.cfg.onCall(sessionId, name, normArgs, meta)
          : this.cfg.onCall(sessionId, name, normArgs);
        let result: McpToolResult;
        if (signal) {
          let onAbort: (() => void) | undefined;
          const abortPromise = new Promise<never>((_, reject) => {
            onAbort = () => {
              const err = new Error(`MCP call aborted (${this.cfg.serverName}/${name})`);
              err.name = 'AbortError';
              reject(err);
            };
            signal.addEventListener('abort', onAbort, { once: true });
          });
          try {
            result = await Promise.race([callPromise, abortPromise]);
          } catch (err) {
            notifyDelivery(false);
            // 防止 abort 抢先返回后底层 callPromise 晚到拒绝对进程抛出 unhandledRejection。
            void callPromise.catch(() => undefined);
            throw err;
          } finally {
            if (onAbort) signal.removeEventListener('abort', onAbort);
          }
        } else {
          try {
            result = await callPromise;
          } catch (err) {
            notifyDelivery(false);
            throw err;
          }
        }
        if (signal?.aborted) {
          notifyDelivery(false);
          const err = new Error(`MCP call aborted (${this.cfg.serverName}/${name})`);
          err.name = 'AbortError';
          throw err;
        }
        notifyDelivery(true);
        return {
          content: result.content as Array<Record<string, unknown>>,
          ...(result.isError ? { isError: true } : {}),
        };
      },
    };
  }

  /** claude --mcp-config 配置文件路径：与用户 claudeMcpConfig（可选）合并后按会话
   *  物化（per-session 文件：sessionId env 随会话不同，共享文件会互相覆写）。
   *  该文件会被外部引擎进程直接读取：截断即整个 MCP 配置解析失败 → 原子写。 */
  claudeConfigPath(sessionId: string, userConfigPath?: string): string {
    this.warm();
    const ours = {
      [this.cfg.serverName]: {
        command: process.execPath,
        args: [this.scriptPath()],
        env: this.manifestEnv(sessionId),
      },
    };
    let merged: Record<string, unknown> = {};
    if (userConfigPath && existsSync(userConfigPath)) {
      try {
        const parsed = JSON.parse(readFileSync(userConfigPath, 'utf8')) as {
          mcpServers?: Record<string, unknown>;
        };
        merged = parsed.mcpServers ?? {};
      } catch (err) {
        log.warn(
          this.cfg.scope,
          '用户 claudeMcpConfig 解析失败，仅注册受管 MCP',
          { userPath: userConfigPath },
          err instanceof Error ? err : String(err),
        );
      }
    }
    const file = this.claudeConfigFile(sessionId);
    writeJsonAtomicSync(file, { mcpServers: { ...merged, ...ours } });
    return file;
  }

  /** codex `-c mcp_servers.*` 配置覆盖参数（值一律 smol-toml 序列化，见
   *  mcpProjection；spawn 走 argv 无 shell 转义）。 */
  codexArgs(sessionId: string): string[] {
    this.warm();
    // codex 只能经 argv 注入 MCP env；browser + computer 的完整 manifest 内联后会
    // 超过 Windows CreateProcess 的 32767 字符上限。清单原样落每会话文件，argv 只传路径。
    const manifest = this.cfg.manifestJson();
    const env = this.manifestEnv(sessionId, manifest);
    delete env.CYBERSLOTS_MCP_MANIFEST;
    env[MCP_MANIFEST_FILE_ENV] = this.writeCodexManifest(sessionId, manifest);
    return codexMcpOverrideArgs(this.cfg.serverName, {
      command: process.execPath,
      args: [this.scriptPath()],
      env,
    });
  }

  private tokenForSession(sessionId: string): string {
    if (!sessionId) return this.fallbackToken;
    const existing = this.sessionTokens.get(sessionId);
    if (existing) return existing;
    const tok = randomBytes(16).toString('hex');
    this.sessionTokens.set(sessionId, tok);
    this.tokenToSession.set(tok, sessionId);
    return tok;
  }

  /** 脚本 env（每会话注入）：manifest 默认现算，也可显式传入（预热/自检用）。 */
  manifestEnv(sessionId: string, manifest: string = this.cfg.manifestJson()): Record<string, string> {
    return {
      ELECTRON_RUN_AS_NODE: '1',
      CYBERSLOTS_MCP_MANIFEST: manifest,
      // 端口不烘进 spec：会话创建时 HTTP 出口可能尚未拉起。脚本每次调用现读
      // endpoint.json（ensure 落盘），杜绝「spec 端口=0」竞态。
      CYBERSLOTS_MCP_PORTFILE: this.endpointFile(),
      CYBERSLOTS_MCP_TOKEN: this.tokenForSession(sessionId),
      CYBERSLOTS_SESSION_ID: sessionId,
    };
  }

  /** 物化脚本路径（内容比对后幂等覆写，版本升级自动刷新）。
   *  spec 创建可能早于 ensure()（引擎会话建档即注册 MCP）—— 物化必须随取随做。 */
  scriptPath(): string {
    this.ensureDir();
    const file = join(this.cfg.dir, 'server.mjs');
    const script = typeof this.cfg.serverScript === 'function' ? this.cfg.serverScript() : this.cfg.serverScript;
    let stale = true;
    try {
      stale = readFileSync(file, 'utf8') !== script;
    } catch {
      /* 不存在 → 直接写 */
    }
    if (stale) writeFileSync(file, script, 'utf8');
    return file;
  }

  // ------------------------------------------------------------ 内部实现

  private async listen(): Promise<void> {
    this.ensureDir();
    this.scriptPath();
    const server = createServer((req, res) => {
      void this.onRequest(req, res);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = (): void => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(0, '127.0.0.1');
      });
    } catch (err) {
      // 失败清场（审计 ①）：http/httpPort 一律归零，下一次 ensure() 重新 listen。
      this.http = undefined;
      this.httpPort = 0;
      try {
        server.close(() => undefined);
      } catch {
        /* 从未监听：close 可能抛 ERR_SERVER_NOT_RUNNING */
      }
      throw err;
    }
    // listening 后一次性 error 监听已摘除：不挂持久监听的话，之后任何 server
    // error 都会变成 unhandled 'error'（进程级异常）。这里只留痕，端口与
    // endpoint 生命周期仍由 ensure/close 决定（不因单次错误把出口判死）。
    server.on('error', (err) => {
      log.warn(this.cfg.scope, 'mcp loopback server error', {}, err);
    });
    const address = server.address();
    const httpPort = typeof address === 'object' && address ? address.port : 0;
    // 端点落盘：MCP 脚本每次调用现读（spec 创建早于 HTTP 拉起的竞态解）。
    // 裸写被截断会让 JSON.parse 失败且本函数不会重写 → 本次运行内工具永久不可用，故原子写。
    try {
      writeJsonAtomicSync(this.endpointFile(), { port: httpPort });
    } catch (err) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw err;
    }
    this.http = server;
    this.httpPort = httpPort;
    log.info(this.cfg.scope, 'mcp loopback listening', { port: this.httpPort });
  }

  /** 统一路由：/health 在线探测；/call 经 Bearer 鉴权后转发服务侧工具出口。 */
  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        return;
      }
      if (req.method !== 'POST' || req.url !== '/call') {
        res.writeHead(404).end();
        return;
      }
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      const boundSessionId = bearer ? this.tokenToSession.get(bearer) : undefined;
      const isFallback = Boolean(bearer) && bearer === this.fallbackToken && this.tokenToSession.size === 0;
      if (!boundSessionId && !isFallback) {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      // 上限按域取（各服务传入自己的 maxBodyBytes）。
      const body = await readBody(req, this.cfg.maxBodyBytes);
      const payload = JSON.parse(body) as { sessionId?: string; callId?: string; name?: string; args?: unknown };
      if (!payload.name) throw new Error('missing tool name');
      const claimedSessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
      if (boundSessionId && claimedSessionId && claimedSessionId !== boundSessionId) {
        log.warn(this.cfg.scope, 'MCP caller session mismatch blocked', {
          boundSessionId,
          claimedSessionId,
          tool: payload.name,
        });
        res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"session_mismatch"}');
        return;
      }
      const effectiveSessionId = boundSessionId ?? claimedSessionId;
      const callId = typeof payload.callId === 'string' && payload.callId ? payload.callId : undefined;
      // 审计：受管 stdio MCP 子进程一律带 X-Cyberslots-Client 头（见
      // mcpServerScript）；缺头多半是本机其它进程读到 token 直连 loopback ——
      // 不阻断（token 已鉴权），但留痕供排查（三域统一口径，审计修正 ③）。
      const client = req.headers['x-cyberslots-client'];
      if (typeof client !== 'string' || !client) {
        log.warn(this.cfg.scope, 'external MCP caller (no stdio client marker)', {
          tool: payload.name,
          sessionId: effectiveSessionId,
        });
      }
      const normArgs = normalizeArgs(payload.args);
      let deliveryListener: ((ok: boolean) => void) | undefined;
      let deliveryOutcome: boolean | undefined;
      let clientAborted = false;
      const notifyDelivery = (ok: boolean): void => {
        if (deliveryOutcome !== undefined) return;
        deliveryOutcome = ok;
        try {
          deliveryListener?.(ok);
        } catch {
          // ignore observer failures
        }
      };
      req.once('aborted', () => {
        clientAborted = true;
        notifyDelivery(false);
      });
      res.once('error', () => notifyDelivery(false));
      res.once('close', () => {
        if (!res.writableFinished) {
          clientAborted = true;
          notifyDelivery(false);
        }
      });
      const meta: McpToolCallMeta = {
        ...(callId ? { callId } : {}),
        onDeliverySettled: (cb) => {
          deliveryListener = cb;
          if (deliveryOutcome !== undefined) {
            try {
              cb(deliveryOutcome);
            } catch {
              // ignore observer failures
            }
          }
        },
      };
      try {
        const passMeta = Boolean(callId) || this.cfg.scope === 'xagent.call';
        const result = passMeta
          ? await this.cfg.onCall(effectiveSessionId, payload.name, normArgs, meta)
          : await this.cfg.onCall(effectiveSessionId, payload.name, normArgs);
        const json = JSON.stringify(result);
        // 注：Node Readable 默认 autoDestroy=true，readBody 读完后 req.destroyed 即变 true，不能用作断连判据。
        if (clientAborted || res.destroyed || res.writableEnded) {
          notifyDelivery(false);
          if (!res.destroyed && !res.writableEnded) res.destroy();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(json, () => {
          notifyDelivery(!clientAborted && !res.destroyed && res.writableFinished);
        });
      } catch (callErr) {
        notifyDelivery(false);
        throw callErr;
      }
    } catch (err) {
      const msg = redactErrorRaw(err instanceof Error ? err.message : String(err));
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: msg }));
    }
  }

  private writeCodexManifest(sessionId: string, manifest: string): string {
    this.ensureDir();
    const file = this.codexManifestFile(sessionId);
    writeFileAtomicSync(file, manifest);
    return file;
  }

  private ensureDir(): void {
    mkdirSync(this.cfg.dir, { recursive: true });
  }

  private endpointFile(): string {
    return join(this.cfg.dir, 'endpoint.json');
  }

  private claudeConfigFile(sessionId: string): string {
    return join(this.cfg.dir, `claude-mcp-${sessionId}.json`);
  }

  private codexManifestFile(sessionId: string): string {
    return join(this.cfg.dir, `codex-manifest-${sessionId}.json`);
  }

  private removeEndpoint(): void {
    try {
      rmSync(this.endpointFile(), { force: true });
    } catch {
      /* 忽略 */
    }
  }
}

/** 读请求体（UTF-8）：超过 max 立刻拒绝并销毁连接。 */
function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.setEncoding('utf8');
    req.on('data', (d: string) => {
      buf += d;
      if (buf.length > max) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}

/** 参数容错：个别引擎的 MCP 客户端会把 arguments 双重编码成 JSON 字符串传来
 *  （对象形态才是 MCP 标准）—— 能解则解，解不开交给工具参数校验如实报错
 *  （两域统一口径，审计修正 ③）。 */
function normalizeArgs(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed;
    } catch {
      /* 保持原值，工具侧参数错误会如实反馈给模型 */
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
