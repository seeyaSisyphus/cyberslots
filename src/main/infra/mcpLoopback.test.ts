/**
 * McpLoopback 单测（loopback 出口 + 注册面叶子模块，三服务共用）。
 *
 * 覆盖审计要求的行为修正：
 *  · /health 在线探测、Bearer 鉴权（无 token / 未绑定 token 一律 401，无 fallback 旁路）、
 *    /call 转发 onCall 并回传；
 *  · 缺 x-cyberslots-client 头留痕（logger spy），带标记头不记；
 *  · args 双重编码容错（字符串形态能解则解）；
 *  · /call body 上限按域取：browser/computer 64KB 超限拒绝；vision 32MB 接受
 *    约 1MB 的 dataUrl 图片（旧实现三域共用 64KB → 真实截图全被拒）；
 *  · listen / endpoint 落盘失败后清 http 状态，下一次 ensure 可重试成功（审计 ①）；
 *  · close 与 ensure 并发不丢 endpoint（close 收尾绝不删新 listener 的 endpoint）；
 *  · close 关端口 + 删 endpoint.json（幂等）；close 后 ensure 可重新拉起；
 *  · forgetSession 只删本会话 claude 配置与 codex manifest（全局单份文件绝不动）；
 *  · 注册面：脚本物化 / ACP spec / env 注入 / codex 参数 / claude 配置合并与原子写；
 *  · 契约 513：codex 的完整工具清单只落每会话文件、argv 只传路径（大型清单不内联、
 *    原子写不留 .tmp-、forgetSession 清理）。
 *
 * 不依赖 electron：目录由用例传入临时目录，logger 走 mock。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createConnection, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../log/logger', () => ({ log: logger }));

import { MCP_CALL_BODY_MAX, McpLoopback, type McpLoopbackCfg } from './mcpLoopback';
import { MCP_MANIFEST_FILE_ENV } from './mcpServerScript';

const SERVER_NAME = 'cyberslots-browser';
const MANIFEST = JSON.stringify([
  { name: 'click', description: 'click', inputSchema: { type: 'object', properties: {} } },
]);
const SCRIPT = '// CyberSlots builtin MCP server (test)\n';

let dir: string;
const loops: McpLoopback[] = [];

function makeLoop(overrides: Partial<McpLoopbackCfg> = {}): McpLoopback {
  const loop = new McpLoopback({
    dir,
    scope: 'browser',
    manifestJson: () => MANIFEST,
    onCall: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    serverName: SERVER_NAME,
    serverScript: SCRIPT,
    maxBodyBytes: MCP_CALL_BODY_MAX,
    ...overrides,
  });
  loops.push(loop);
  return loop;
}

/** 脚本侧共享的 Bearer token（生产路径由 env 注入；测试从 manifestEnv 取）。 */
function tokenOf(loop: McpLoopback): string {
  return loop.manifestEnv('s1').CYBERSLOTS_MCP_TOKEN!;
}

interface Reply {
  status: number;
  body: string;
}

/** 直连 loopback（agent: false：每次请求用完即断，close() 不会等 keep-alive）。 */
function call(
  port: number,
  opts: {
    method?: string;
    path?: string;
    token?: string;
    client?: string;
    body?: string;
  } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.client) headers['x-cyberslots-client'] = opts.client;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'POST',
        path: opts.path ?? '/call',
        headers,
        agent: false,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (data += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cs-mcp-loopback-'));
});

afterEach(async () => {
  for (const loop of loops.splice(0)) await loop.close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('loopback HTTP 出口', () => {
  it('域上限口径：browser/computer 共用 64KB（vision 域与其 32MB 特例已随子系统移除）', () => {
    expect(MCP_CALL_BODY_MAX).toBe(64 * 1024);
  });

  it('GET /health 无需鉴权返回在线，并落盘 endpoint.json（脚本现读的端口真源）', async () => {
    const loop = makeLoop();
    await loop.ensure();

    const health = await call(loop.port, { method: 'GET', path: '/health' });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true });

    const endpoint = join(dir, 'endpoint.json');
    expect(existsSync(endpoint)).toBe(true);
    expect(JSON.parse(readFileSync(endpoint, 'utf8'))).toEqual({ port: loop.port });
  });

  it('POST /call 无 Bearer token → 401，且不触达工具出口', async () => {
    const onCall = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const loop = makeLoop({ onCall });
    await loop.ensure();

    const r = await call(loop.port, {
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: {} }),
    });
    expect(r.status).toBe(401);
    expect(JSON.parse(r.body)).toEqual({ error: 'unauthorized' });
    expect(onCall).not.toHaveBeenCalled();
  });

  it('POST /call 无绑定 Bearer token 一律 401：payload 伪造 sessionId 不能回升执行（旧 fallback 旁路已删除）', async () => {
    const onCall = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const loop = makeLoop({ onCall });
    await loop.ensure();

    // 尚无任何会话 token 时，任意伪 token + payload.sessionId → 401
    const unbound = await call(loop.port, {
      token: '0123456789abcdef0123456789abcdef',
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: {} }),
    });
    expect(unbound.status).toBe(401);
    expect(JSON.parse(unbound.body)).toEqual({ error: 'unauthorized' });

    // 已签发其他会话 token 后，仍不能凭未绑定 token + 伪造 sessionId 调用
    loop.manifestEnv('s1');
    const unboundAfter = await call(loop.port, {
      token: 'fedcba9876543210fedcba9876543210',
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: {} }),
    });
    expect(unboundAfter.status).toBe(401);
    expect(JSON.parse(unboundAfter.body)).toEqual({ error: 'unauthorized' });
    expect(onCall).not.toHaveBeenCalled();
  });

  it('POST /call 带 token + 身份头 → 转发 onCall 并原样回传结果', async () => {
    const onCall = vi.fn(async (sessionId: string, name: string, args: Record<string, unknown>) => ({
      content: [{ type: 'text' as const, text: `ok:${sessionId}:${name}:${String(args.uid)}` }],
    }));
    const loop = makeLoop({ onCall });
    await loop.ensure();

    const r = await call(loop.port, {
      token: tokenOf(loop),
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: { uid: 1 } }),
    });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ content: [{ type: 'text', text: 'ok:s1:click:1' }] });
    expect(onCall).toHaveBeenCalledWith('s1', 'click', { uid: 1 });
  });

  it('args 双重编码容错：字符串形态的 arguments 能解则解（审计 ③）', async () => {
    const onCall = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const loop = makeLoop({ onCall });
    await loop.ensure();

    const r = await call(loop.port, {
      token: tokenOf(loop),
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: JSON.stringify({ uid: 7 }) }),
    });
    expect(r.status).toBe(200);
    expect(onCall).toHaveBeenCalledWith('s1', 'click', { uid: 7 });
  });

  it('缺 x-cyberslots-client 头 → 留痕但不阻断；带标记头不记（三域统一口径）', async () => {
    const loop = makeLoop();
    await loop.ensure();
    logger.warn.mockClear();

    const r1 = await call(loop.port, {
      token: tokenOf(loop),
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: {} }),
    });
    expect(r1.status).toBe(200);
    expect(logger.warn).toHaveBeenCalledWith('browser', 'external MCP caller (no stdio client marker)', {
      tool: 'click',
      sessionId: 's1',
    });

    logger.warn.mockClear();
    const r2 = await call(loop.port, {
      token: tokenOf(loop),
      client: 'mcp-stdio pid=1234',
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: {} }),
    });
    expect(r2.status).toBe(200);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('onCall 抛错 → 500 + error 文案（错误不被吞掉）', async () => {
    const loop = makeLoop({
      onCall: async () => {
        throw new Error('boom');
      },
    });
    await loop.ensure();

    const r = await call(loop.port, {
      token: tokenOf(loop),
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: {} }),
    });
    expect(r.status).toBe(500);
    expect(JSON.parse(r.body)).toEqual({ error: 'boom' });
  });

  it('per-session token binding 拒绝跨会话伪造 sessionId，forgetSession 后注销该会话令牌', async () => {
    const onCall = vi.fn(async (sessionId: string) => ({
      content: [{ type: 'text' as const, text: `caller:${sessionId}` }],
    }));
    const loop = makeLoop({ onCall });
    await loop.ensure();

    const s1Token = loop.manifestEnv('s1').CYBERSLOTS_MCP_TOKEN!;
    const s2Token = loop.manifestEnv('s2').CYBERSLOTS_MCP_TOKEN!;
    expect(s1Token).not.toBe(s2Token);

    // s1 持有令牌企图冒充 s2 -> 403 且不触发 onCall
    const spoofed = await call(loop.port, {
      token: s1Token,
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's2', name: 'click', args: {} }),
    });
    expect(spoofed.status).toBe(403);
    expect(JSON.parse(spoofed.body)).toEqual({ error: 'session_mismatch' });
    expect(onCall).not.toHaveBeenCalled();

    // 省略 body.sessionId 时也严格采用 token 绑定的真实 s2 身份
    const ok = await call(loop.port, {
      token: s2Token,
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ name: 'click', args: {} }),
    });
    expect(ok.status).toBe(200);
    expect(onCall).toHaveBeenCalledWith('s2', 'click', {});

    // forgetSession 后注销 s1 令牌 -> 401
    loop.forgetSession('s1');
    const revoked = await call(loop.port, {
      token: s1Token,
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: {} }),
    });
    expect(revoked.status).toBe(401);
  });

  it('browser scope 64KB 上限仍生效：超长 body 拒绝，onCall 一次都不被调用', async () => {
    const onCall = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const loop = makeLoop({ onCall, scope: 'browser', maxBodyBytes: MCP_CALL_BODY_MAX });
    await loop.ensure();

    const huge = 'x'.repeat(MCP_CALL_BODY_MAX + 1024);
    // readBody 超限后 reject + req.destroy()：客户端可能拿到 500，也可能先撞
    // 连接重置 —— 两条路径都成立，唯一不变量是「超大载荷绝不进工具层」。
    const settled = await call(loop.port, {
      token: tokenOf(loop),
      body: JSON.stringify({ sessionId: 's1', name: 'click', args: { blob: huge } }),
    }).then(
      (r) => ({ kind: 'reply' as const, r }),
      (e: Error) => ({ kind: 'error' as const, e }),
    );

    expect(onCall).not.toHaveBeenCalled();
    if (settled.kind === 'reply') expect(settled.r.status).toBe(500);
    else expect(settled.e.message).toMatch(/ECONNRESET|socket hang up|aborted/i);
  });
});

describe('生命周期（ensure / close）', () => {
  it('listen 失败清 http 状态：下一次 ensure 可重试成功（审计 ①）', async () => {
    const loop = makeLoop();
    // 模拟端口占用：真实 listen 未发生，只异步 emit 'error'。
    const spy = vi.spyOn(NetServer.prototype, 'listen').mockImplementationOnce(function (this: NetServer) {
      process.nextTick(() => this.emit('error', new Error('listen EADDRINUSE: address already in use')));
      return this;
    } as unknown as typeof NetServer.prototype.listen);

    try {
      await expect(loop.ensure()).rejects.toThrow(/EADDRINUSE/);
    } finally {
      spy.mockRestore();
    }

    // 旧实现把失败的 server 留在 http 字段上 → 之后每次 ensure 都早退（永久不可用）。
    expect(loop.port).toBe(0);
    expect(existsSync(join(dir, 'endpoint.json'))).toBe(false);

    await loop.ensure();
    expect(loop.port).toBeGreaterThan(0);
    const health = await call(loop.port, { method: 'GET', path: '/health' });
    expect(health.status).toBe(200);
  });

  it('endpoint 写失败回滚 listener：下一次 ensure 重写陈旧端口并恢复真实调用', async () => {
    const loop = makeLoop();
    const endpoint = join(dir, 'endpoint.json');
    mkdirSync(endpoint);

    await expect(loop.ensure()).rejects.toThrow();
    expect(loop.port).toBe(0);

    rmSync(endpoint, { recursive: true, force: true });
    writeFileSync(endpoint, JSON.stringify({ port: 1 }));
    await loop.ensure();

    expect(loop.port).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(endpoint, 'utf8'))).toEqual({ port: loop.port });
    const health = await call(loop.port, { method: 'GET', path: '/health' });
    expect(health.status).toBe(200);
    const response = await call(loop.port, {
      token: tokenOf(loop),
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', name: 'agent_status', args: {} }),
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ content: [{ type: 'text', text: 'ok' }] });
  });

  it('listening 后的 server error 走持久监听留痕（不会变成 unhandled error）', async () => {
    const loop = makeLoop();
    await loop.ensure();
    const server = (loop as unknown as { http: NetServer }).http;
    logger.warn.mockClear();

    // 没有持久监听时 emit('error') 会直接抛出（unhandled 'error'）。
    expect(() => server.emit('error', new Error('post-listen boom'))).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(
      'browser',
      'mcp loopback server error',
      {},
      expect.any(Error),
    );
  });

  it('close 关端口并删 endpoint.json（重复 close 幂等）', async () => {
    const loop = makeLoop();
    await loop.ensure();
    const port = loop.port;
    expect(existsSync(join(dir, 'endpoint.json'))).toBe(true);

    await loop.close();
    await loop.close();

    expect(loop.port).toBe(0);
    expect(existsSync(join(dir, 'endpoint.json'))).toBe(false);
    await expect(call(port, { method: 'GET', path: '/health' })).rejects.toThrow();
  });

  it('close 与 ensure 并发：不丢 endpoint（close 收尾后重新拉起，端口与 endpoint 一致）', async () => {
    const loop = makeLoop();
    await loop.ensure();
    const oldPort = loop.port;
    const endpoint = join(dir, 'endpoint.json');
    expect(JSON.parse(readFileSync(endpoint, 'utf8'))).toEqual({ port: oldPort });

    // 确定性撑开「close 在途」窗口：挂一条不发请求的 TCP 连接，server.close()
    // 会等它结束。旧实现此时已同步清掉 http/httpPort，并发的 ensure() 便会在
    // 窗口里新起 listener 并落盘 endpoint，随后 close 收尾的 removeEndpoint()
    // 把新 endpoint 删掉 —— 端口在、endpoint 没了（工具永久不可用）。
    const sock = createConnection({ host: '127.0.0.1', port: oldPort });
    await once(sock, 'connect');
    const closing = loop.close();
    const restarting = loop.ensure();
    try {
      await new Promise((r) => setTimeout(r, 100));
      // 关监听窗口里绝不新起 listener：端口仍是旧端口（旧实现会在这里换成新端口）。
      expect(loop.port).toBe(oldPort);
    } finally {
      sock.destroy();
    }
    await Promise.all([closing, restarting]);

    expect(loop.port).toBeGreaterThan(0);
    expect(existsSync(endpoint)).toBe(true);
    expect(JSON.parse(readFileSync(endpoint, 'utf8'))).toEqual({ port: loop.port });
    const health = await call(loop.port, { method: 'GET', path: '/health' });
    expect(health.status).toBe(200);
  });

  it('并发 ensure 只拉起一个监听（去重：listen 恰好 1 次、端口不变）', async () => {
    const loop = makeLoop();
    // 计数真 listen 调用：只断言「port > 0」抓不到「并发各起一个 listener」的
    // 退化（后起的会覆盖端口、旧 listener 泄漏），必须数调用次数。
    const listenSpy = vi.spyOn(NetServer.prototype, 'listen');
    let port = 0;
    try {
      // 冷启动并发：同一 tick 三个 ensure，只许真正 listen 一次。
      await Promise.all([loop.ensure(), loop.ensure(), loop.ensure()]);
      port = loop.port;
      expect(port).toBeGreaterThan(0);
      expect(listenSpy).toHaveBeenCalledTimes(1);

      // 已就绪后再并发 ensure：端口不变、不再 listen（幂等早退）。
      // 删掉 ensure() 里的 `if (this.http) return Promise.resolve()` 早退
      // → 这里会重新 listen 并把端口换掉，两条断言都红。
      await Promise.all([loop.ensure(), loop.ensure(), loop.ensure()]);
      expect(loop.port).toBe(port);
      expect(listenSpy).toHaveBeenCalledTimes(1);
    } finally {
      listenSpy.mockRestore();
    }

    await loop.close();
    // close 后再 ensure 可重新拉起（stop 后会话再建档的场景）。
    await loop.ensure();
    expect(loop.port).toBeGreaterThan(0);
  });

  it('顺序两次 ensure 端口不变（幂等，不重建监听）', async () => {
    const loop = makeLoop();
    const listenSpy = vi.spyOn(NetServer.prototype, 'listen');
    try {
      await loop.ensure();
      const port = loop.port;
      expect(port).toBeGreaterThan(0);
      expect(JSON.parse(readFileSync(join(dir, 'endpoint.json'), 'utf8'))).toEqual({ port });

      await loop.ensure();
      expect(loop.port).toBe(port);
      expect(listenSpy).toHaveBeenCalledTimes(1);
      // endpoint 仍是同一份真源，健康探测可答。
      expect(JSON.parse(readFileSync(join(dir, 'endpoint.json'), 'utf8'))).toEqual({ port });
      const health = await call(port, { method: 'GET', path: '/health' });
      expect(health.status).toBe(200);
    } finally {
      listenSpy.mockRestore();
    }
  });
});

describe('会话文件回收', () => {
  it('forgetSession 只删本会话 claude 配置与 codex manifest（全局单份文件绝不动）', async () => {
    const loop = makeLoop();
    const s1 = loop.claudeConfigPath('s1');
    const s2 = loop.claudeConfigPath('s2');
    loop.codexArgs('s1');
    loop.codexArgs('s2');
    const manifest1 = join(dir, 'codex-manifest-s1.json');
    const manifest2 = join(dir, 'codex-manifest-s2.json');
    const script = join(dir, 'server.mjs');
    expect(existsSync(manifest1)).toBe(true);
    expect(existsSync(manifest2)).toBe(true);
    expect(existsSync(s1)).toBe(true);
    expect(existsSync(script)).toBe(true);

    loop.forgetSession('s1');

    expect(existsSync(s1)).toBe(false);
    expect(existsSync(s2)).toBe(true);
    expect(existsSync(manifest1)).toBe(false);
    expect(existsSync(manifest2)).toBe(true);
    expect(existsSync(script)).toBe(true);

    // 空 id / 不存在的会话：幂等，不抛也不误删。
    loop.forgetSession('');
    loop.forgetSession('never-created');
    expect(existsSync(s2)).toBe(true);
  });
});

describe('注册面（脚本物化 / ACP / claude / codex）', () => {
  it('空 sessionId fail-closed：manifestEnv/acpServer/claudeConfigPath/codexArgs 明确抛错且不物化配置', () => {
    const loop = makeLoop();

    expect(() => loop.manifestEnv('')).toThrow(/sessionId/i);
    expect(() => loop.acpServer('')).toThrow(/sessionId/i);
    expect(() => loop.claudeConfigPath('')).toThrow(/sessionId/i);
    expect(() => loop.codexArgs('')).toThrow(/sessionId/i);

    expect(existsSync(join(dir, 'claude-mcp-.json'))).toBe(false);
    expect(existsSync(join(dir, 'codex-manifest-.json'))).toBe(false);
  });

  it('脚本物化幂等；env 注入 manifest / portfile / token / sessionId', async () => {
    const loop = makeLoop();

    const script = loop.scriptPath();
    expect(readFileSync(script, 'utf8')).toBe(SCRIPT);
    expect(loop.scriptPath()).toBe(script);

    const env = loop.manifestEnv('s1');
    expect(env).toMatchObject({
      ELECTRON_RUN_AS_NODE: '1',
      CYBERSLOTS_MCP_MANIFEST: MANIFEST,
      CYBERSLOTS_MCP_PORTFILE: join(dir, 'endpoint.json'),
      CYBERSLOTS_SESSION_ID: 's1',
    });
    expect(env.CYBERSLOTS_MCP_TOKEN).toMatch(/^[0-9a-f]{32}$/);

    // 显式 manifest 覆盖默认现算（预热/自检用）。
    expect(loop.manifestEnv('s1', '[]').CYBERSLOTS_MCP_MANIFEST).toBe('[]');
  });

  it('ACP spec / codex 参数走同一 server 名与脚本路径', async () => {
    const loop = makeLoop();

    const spec = loop.acpServer('s1');
    expect(spec.name).toBe(SERVER_NAME);
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toEqual([join(dir, 'server.mjs')]);
    expect(Object.fromEntries(spec.env.map((e) => [e.name, e.value]))).toEqual(loop.manifestEnv('s1'));

    const codex = loop.codexArgs('s1');
    expect(codex.join(' ')).toContain(SERVER_NAME);
    expect(codex.join(' ')).toContain('server.mjs');
    expect(codex.join(' ')).toContain(`${MCP_MANIFEST_FILE_ENV}=`);
    expect(codex.join(' ')).not.toContain('CYBERSLOTS_MCP_MANIFEST=');
    expect(codex.join(' ')).not.toContain(MANIFEST);
    expect(codex.join(' ').length).toBeLessThan(8000);
    const manifestFile = join(dir, 'codex-manifest-s1.json');
    expect(readFileSync(manifestFile, 'utf8')).toBe(MANIFEST);
    expect(codex.join(' ')).toContain(manifestFile);
  });

  it('大型 codex manifest 不内联 argv，文件逐字保真（Windows 32767 上限回归）', () => {
    const manifest = JSON.stringify(
      Array.from({ length: 45 }, (_, index) => ({
        name: `tool_${index}`,
        description: `user's tool ${index} ${'x'.repeat(700)}`,
        inputSchema: { type: 'object', properties: {} },
      })),
    );
    expect(manifest.length).toBeGreaterThan(30_000);
    const loop = makeLoop({ manifestJson: () => manifest });

    const args = loop.codexArgs('large');
    expect(args.join(' ').length).toBeLessThan(8000);
    expect(args.join(' ')).not.toContain(manifest);
    expect(readFileSync(join(dir, 'codex-manifest-large.json'), 'utf8')).toBe(manifest);
    expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('claude 配置：合并用户 mcpServers，坏 JSON 只留受管项并留痕；原子写不留 tmp', async () => {
    const loop = makeLoop();
    const userPath = join(dir, 'user-claude.json');
    writeFileSync(userPath, JSON.stringify({ mcpServers: { user: { command: 'x' } } }));

    const file = loop.claudeConfigPath('s1', userPath);
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(parsed.mcpServers).sort()).toEqual([SERVER_NAME, 'user'].sort());
    expect(parsed.mcpServers[SERVER_NAME]).toMatchObject({ command: process.execPath });

    writeFileSync(userPath, '{ not json');
    logger.warn.mockClear();
    const file2 = loop.claudeConfigPath('s2', userPath);
    const parsed2 = JSON.parse(readFileSync(file2, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(parsed2.mcpServers)).toEqual([SERVER_NAME]);
    expect(logger.warn).toHaveBeenCalledWith(
      'browser',
      '用户 claudeMcpConfig 解析失败，仅注册受管 MCP',
      { userPath },
      expect.anything(),
    );

    // 原子写：tmp 文件必须已被 rename 吃掉，不在目录里残留。
    expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('扩展 scope（如 xagent.call）与 callId 按需透传', async () => {
    const receivedMeta: Array<string | undefined> = [];
    const loop = makeLoop({
      scope: 'xagent.call',
      serverName: 'cyberslots-agents',
      onCall: async (_sid, _name, _args, meta) => {
        receivedMeta.push(meta?.callId);
        return { content: [{ type: 'text', text: meta?.callId ?? 'none' }] };
      },
    });
    await loop.ensure();
    const token = tokenOf(loop);

    const resExplicit = await call(loop.port, {
      token,
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', callId: 'cid-123', name: 'delegate', args: {} }),
    });
    expect(resExplicit.status).toBe(200);
    expect(receivedMeta[0]).toBe('cid-123');

    const resOmitted = await call(loop.port, {
      token,
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', name: 'delegate', args: {} }),
    });
    expect(resOmitted.status).toBe(200);
    expect(receivedMeta[1]).toBeUndefined();
  });

  it('onDeliverySettled：HTTP 200 写完回调 true；客户端中止与序列化失败回调 false（且仅触发一次）', async () => {
    const settledEvents: boolean[] = [];
    let releaseSlow!: () => void;
    let enteredSlow!: () => void;
    let mode: 'ok' | 'slow-abort' | 'unserializable' = 'ok';

    const loop = makeLoop({
      scope: 'xagent.call',
      serverName: 'cyberslots-agents',
      onCall: async (_sid, _name, _args, meta) => {
        meta?.onDeliverySettled?.((ok) => settledEvents.push(ok));
        if (mode === 'slow-abort') {
          enteredSlow();
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
          return { content: [{ type: 'text', text: 'late-after-abort' }] };
        }
        if (mode === 'unserializable') {
          return { content: [{ type: 'text', text: 'x' }], bad: BigInt(1) } as unknown as {
            content: Array<{ type: 'text'; text: string }>;
          };
        }
        return { content: [{ type: 'text', text: 'delivered-ok' }] };
      },
    });
    await loop.ensure();
    const token = tokenOf(loop);

    // 1. 正常响应完成 -> true
    const okRes = await call(loop.port, {
      token,
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', callId: 'c-ok', name: 'agent_wait', args: {} }),
    });
    expect(okRes.status).toBe(200);
    expect(settledEvents).toEqual([true]);

    // 2. 在途连接被对端断开后再返回 -> false
    mode = 'slow-abort';
    settledEvents.length = 0;
    const slowReady = new Promise<void>((resolve) => {
      enteredSlow = resolve;
    });
    const abortReq = httpRequest({
      host: '127.0.0.1',
      port: loop.port,
      method: 'POST',
      path: '/call',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-cyberslots-client': 'mcp-stdio pid=1',
      },
      agent: false,
    });
    abortReq.on('error', () => undefined);
    abortReq.end(JSON.stringify({ sessionId: 's1', callId: 'c-abort', name: 'agent_wait', args: {} }));
    await slowReady;
    const abortedClosed = new Promise<void>((resolve) => abortReq.once('close', () => resolve()));
    abortReq.destroy();
    await abortedClosed;
    // 让服务端事件循环经历一次 I/O poll 读到对端 TCP FIN/RST，再让慢调用返回
    await new Promise((r) => setTimeout(r, 20));
    releaseSlow();
    await new Promise((r) => setTimeout(r, 20));
    expect(settledEvents).toEqual([false]);

    // 3. 结果 JSON.stringify 抛错 -> 500 + false
    mode = 'unserializable';
    settledEvents.length = 0;
    const badRes = await call(loop.port, {
      token,
      client: 'mcp-stdio pid=1',
      body: JSON.stringify({ sessionId: 's1', callId: 'c-bad', name: 'agent_wait', args: {} }),
    });
    expect(badRes.status).toBe(500);
    expect(settledEvents).toEqual([false]);
  });

  it('inProcessHostServer：不启动 HTTP 监听即可 listTools/callTool，并保持 onDeliverySettled 与 AbortSignal 语义', async () => {
    const settledEvents: boolean[] = [];
    let releaseSlow!: () => void;
    let mode: 'ok' | 'slow' = 'ok';
    const loop = makeLoop({
      scope: 'xagent.call',
      serverName: 'cyberslots-agents',
      manifestJson: () => JSON.stringify([{ name: 'agent_status', description: 'Status', inputSchema: { type: 'object' } }]),
      onCall: async (sid, name, args, meta) => {
        meta?.onDeliverySettled?.((ok) => settledEvents.push(ok));
        if (mode === 'slow') {
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
        }
        return { content: [{ type: 'text', text: `${sid}:${name}:${String(args.x ?? '')}` }] };
      },
    });

    // 未调用 loop.ensure()（port === 0），进程内直调无需起 HTTP server
    expect(loop.port).toBe(0);
    const spec = loop.inProcessHostServer('s-inproc');
    expect(spec.type).toBe('in-process');
    expect(spec.listTools()).toHaveLength(1);
    const out = await spec.callTool('agent_status', { x: 42 });
    expect(out.content).toEqual([{ type: 'text', text: 's-inproc:agent_status:42' }]);
    expect(settledEvents).toEqual([true]);
    expect(loop.port).toBe(0);

    // AbortSignal 中止在途调用 → 回调 onDeliverySettled(false) 且不产生未捕获拒绝
    mode = 'slow';
    settledEvents.length = 0;
    const ac = new AbortController();
    const pending = spec.callTool('agent_status', {}, { signal: ac.signal });
    ac.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
    releaseSlow();
    expect(settledEvents).toEqual([false]);
  });

  it('scope=browser 且 forwardMeta=true 时，HTTP（无 callId）/ inProcessHostServer / gatewayServer 均透传 AbortSignal', async () => {
    const seenSignals: Array<boolean> = [];
    const loop = makeLoop({
      scope: 'browser',
      forwardMeta: true,
      serverName: 'cyberslots-browser',
      manifestJson: () => JSON.stringify([{ name: 'click', description: 'Click', inputSchema: { type: 'object' } }]),
      onCall: async (_sid, _name, _args, meta) => {
        seenSignals.push(Boolean(meta?.signal));
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
    await loop.ensure();
    const token = tokenOf(loop);
    try {
      // HTTP without callId
      const httpRes = await call(loop.port, {
        token,
        client: 'mcp-stdio pid=9',
        body: JSON.stringify({ sessionId: 's1', name: 'click', args: { uid: 1 } }),
      });
      expect(httpRes.status).toBe(200);

      // inProcessHostServer
      const inProc = loop.inProcessHostServer('s1');
      await inProc.callTool('click', { uid: 1 }, { signal: new AbortController().signal });

      // gatewayServer without callId
      const gw = loop.gatewayServer('s1', 5000);
      await gw.execute('s1', 'click', { uid: 1 }, { signal: new AbortController().signal });

      expect(seenSignals).toEqual([true, true, true]);
    } finally {
      await loop.close();
    }
  });
});
