/**
 * 内置 MCP server 脚本（infra 工厂）集成测试：
 * 三域 cfg 各起一次真子进程（node <domain>.mjs），验证 stdio JSON-RPC 握手、
 * tools/list 清单透传、tools/call 经 portfile 转发到 loopback HTTP 出口并回传；
 * 并断言三份脚本都带受管 stdio 身份头与 AbortSignal 超时（最严口径统一）。
 * （不依赖 electron；HTTP 出口用本地 stub 模拟各域主进程服务。）
 *
 * 错误出口（四路审核补强）：超时下界用**字面量**断言（不引用常量自身，否则常量
 * 被改小测试会跟着变绿）；endpoint 缺失 / HTTP 500 / stdin 非法 JSON 与无 id 通知 /
 * arguments 原样透传各一条真子进程用例。
 *
 * 契约 513：codex 的清单文件优先于 env；文件不可读且无旧 env 时必须显式报错退出，
 * 绝不以 `tools/list = []` 冒充在线。
 */

import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import { setMainLang } from '../i18n';
import {
  BROWSER_MCP,
  COMPUTER_MCP,
  MCP_SCRIPT_TIMEOUT_MS,
  MCP_SERVER_CONFIGS,
  MCP_MANIFEST_FILE_ENV,
  buildMcpServerScript,
} from './mcpServerScript';

interface JsonRpcMsg {
  id?: number;
  result?: unknown;
  error?: { message: string };
}

/** 两域各跑一遍：cfg 与预生成脚本一一对应（服务侧拿到的就是工厂产物）。 */
const DOMAINS = [
  { kind: 'browser', cfg: MCP_SERVER_CONFIGS.browser, mcp: BROWSER_MCP },
  { kind: 'computer', cfg: MCP_SERVER_CONFIGS.computer, mcp: COMPUTER_MCP },
] as const;

describe('MCP server 脚本（stdio → HTTP 转发）', () => {
  let dir: string;
  let stub: Server;
  /** 第二个出口：恒回 HTTP 500 + {error}（错误分支的「服务端已应答但失败」形态）。 */
  let errorStub: Server;
  let lastCall: {
    name?: string;
    sessionId?: string;
    args?: unknown;
    authed?: boolean;
    client?: string | string[];
  } = {};

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cs-mcp-test-'));
    stub = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { name?: string; sessionId?: string; args?: unknown };
        lastCall = {
          ...parsed,
          authed: req.headers.authorization === 'Bearer test-token',
          client: req.headers['x-cyberslots-client'],
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: `stub-ok:${parsed.name ?? '?'}` }] }));
      });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
    const addr = stub.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    writeFileSync(join(dir, 'endpoint.json'), JSON.stringify({ port }), 'utf8');

    errorStub = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'stub exploded: tool failed' }));
      });
    });
    await new Promise<void>((r) => errorStub.listen(0, '127.0.0.1', () => r()));
    const errAddr = errorStub.address();
    const errPort = typeof errAddr === 'object' && errAddr ? errAddr.port : 0;
    writeFileSync(join(dir, 'endpoint-500.json'), JSON.stringify({ port: errPort }), 'utf8');
  });

  afterAll(async () => {
    await new Promise((r) => stub.close(() => r(undefined)));
    await new Promise((r) => errorStub.close(() => r(undefined)));
    rmSync(dir, { recursive: true, force: true });
  });

  interface ScriptProc {
    /** 写一条 JSON-RPC（自动 JSON.stringify）。 */
    send: (msg: unknown) => void;
    /** 写原始行（造非法 JSON 帧）。 */
    sendRaw: (line: string) => void;
    next: () => Promise<JsonRpcMsg>;
    /** 已解析的 stdout 帧总数（判「无回包」用）。 */
    received: () => number;
    kill: () => void;
  }

  function runScript(file: string, env: Record<string, string> = {}): ScriptProc {
    const child = spawn(process.execPath, [file], {
      env: {
        ...process.env,
        CYBERSLOTS_MCP_MANIFEST: JSON.stringify([
          { name: 'take_screenshot', description: 'shot', inputSchema: { type: 'object', properties: {} } },
        ]),
        CYBERSLOTS_MCP_PORTFILE: join(dir, 'endpoint.json'),
        CYBERSLOTS_MCP_TOKEN: 'test-token',
        CYBERSLOTS_SESSION_ID: 'sess-1',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buf = '';
    let received = 0;
    const queue: JsonRpcMsg[] = [];
    const waiters: Array<(m: JsonRpcMsg) => void> = [];
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      buf += d;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as JsonRpcMsg;
        received += 1;
        const w = waiters.shift();
        if (w) w(msg);
        else queue.push(msg);
      }
    });
    return {
      send: (msg) => child.stdin!.write(JSON.stringify(msg) + '\n'),
      sendRaw: (line) => child.stdin!.write(line + '\n'),
      next: () =>
        new Promise<JsonRpcMsg>((resolve, reject) => {
          // 真子进程握手：满载下给足余量（用例级超时 60s，见下）。
          const t = setTimeout(() => reject(new Error('MCP 应答超时')), 20_000);
          const cached = queue.shift();
          if (cached) {
            clearTimeout(t);
            resolve(cached);
            return;
          }
          waiters.push((m) => {
            clearTimeout(t);
            resolve(m);
          });
        }),
      received: () => received,
      kill: () => child.kill(),
    };
  }

  it('脚本超时下界 ≥150s：审批 120s + 工具 30s + 余量（字面量断言，不引用常量自身）', () => {
    // 推导：主进程最坏路径 = 审批挂起 120s + 工具执行 30s = 150s；脚本超时必须在
    // 此之上留余量，否则「审批刚好走满 + 工具刚好走满」的合法调用会被脚本提前掐断
    // （模型侧收到超时文案而主进程其实还在跑）。断言写成字面量 150_000 而不是
    // `120_000 + 30_000` 或常量本身：常量被改小时测试必须红，而不是跟着一起缩。
    // 删掉实现里的「+ 余量」把常量降到 150_000 以下 → 本用例红。
    expect(MCP_SCRIPT_TIMEOUT_MS).toBeGreaterThanOrEqual(150_000);
  });

  it('两域 server 名一律取自 @shared/extensionRegistry（单一真源），且不再有视觉域', () => {
    expect(MCP_SERVER_CONFIGS.browser.name).toBe(BUILTIN_MCP_SERVER_NAMES.browser);
    expect(MCP_SERVER_CONFIGS.computer.name).toBe(BUILTIN_MCP_SERVER_NAMES.computer);
    expect(BROWSER_MCP.name).toBe(BUILTIN_MCP_SERVER_NAMES.browser);
    expect(COMPUTER_MCP.name).toBe(BUILTIN_MCP_SERVER_NAMES.computer);
    // 视觉子系统已移除：配置面恰为两域（把 vision 配置加回 → 红）。
    expect(Object.keys(MCP_SERVER_CONFIGS)).toEqual(['browser', 'computer']);
  });

  it('codex manifest 文件优先于 env，tools/list 返回完整清单；文件不可读时回落 env', async () => {
    const file = join(dir, 'manifest-file.mjs');
    const manifestFile = join(dir, 'manifest.json');
    const fromFile = [
      { name: 'browser_click', description: 'click', inputSchema: { type: 'object', properties: {} } },
      { name: 'computer_type', description: "type user's text", inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    ];
    writeFileSync(file, BROWSER_MCP.script, 'utf8');
    writeFileSync(manifestFile, JSON.stringify(fromFile), 'utf8');

    const fileProc = runScript(file, {
      [MCP_MANIFEST_FILE_ENV]: manifestFile,
      CYBERSLOTS_MCP_MANIFEST: '[]',
    });
    try {
      fileProc.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const reply = await fileProc.next();
      expect((reply.result as { tools: unknown }).tools).toEqual(fromFile);
    } finally {
      fileProc.kill();
    }

    const fallbackProc = runScript(file, { [MCP_MANIFEST_FILE_ENV]: join(dir, 'missing.json') });
    try {
      fallbackProc.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const reply = await fallbackProc.next();
      const tools = (reply.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map((tool) => tool.name)).toEqual(['take_screenshot']);
    } finally {
      fallbackProc.kill();
    }
  }, 60_000);

  it('codex manifest 文件不可读且没有旧 env：明确报错退出，绝不伪装成空工具清单', () => {
    const file = join(dir, 'manifest-unavailable.mjs');
    writeFileSync(file, BROWSER_MCP.script, 'utf8');
    const env: NodeJS.ProcessEnv = { ...process.env, [MCP_MANIFEST_FILE_ENV]: join(dir, 'missing-codex-manifest.json') };
    delete env.CYBERSLOTS_MCP_MANIFEST;

    const result = spawnSync(process.execPath, [file], { env, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CyberSlots MCP manifest file unavailable:');
    expect(result.stderr).toContain('missing-codex-manifest.json');
    expect(result.stdout).toBe('');
  });

  it('cfg 文本按 JSON 字面量转义注入（引号/反斜杠/换行不破坏脚本语法）', () => {
    const tricky = { ...MCP_SERVER_CONFIGS.browser, notReadyText: 'a"b\\c\nd', timeoutTextPrefix: "x'y" };
    const script = buildMcpServerScript(tricky);
    expect(script).toContain(JSON.stringify(tricky.notReadyText));
    expect(script).toContain(JSON.stringify(tricky.timeoutTextPrefix));
    // 原文若被裸插值，生成脚本会因未闭合字符串而解析失败。
    const file = join(dir, 'escaped.mjs');
    writeFileSync(file, script, 'utf8');
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
  });

  describe.each(DOMAINS)('$kind', ({ kind, cfg, mcp }) => {
    it('initialize → tools/list → tools/call → resources 全链路', async () => {
      // 最严口径：三域脚本都带受管 stdio 身份头 + AbortSignal 超时 + 非空状态资源。
      expect(mcp.script).toBe(buildMcpServerScript(cfg));
      expect(mcp.script).toContain("'x-cyberslots-client': 'mcp-stdio pid='");
      expect(mcp.script).toContain(`AbortSignal.timeout(${MCP_SCRIPT_TIMEOUT_MS})`);
      expect(mcp.script).toContain(JSON.stringify(cfg.statusUri));
      expect(mcp.script).toContain(JSON.stringify(cfg.notReadyText));
      expect(mcp.script).toContain(JSON.stringify(cfg.timeoutTextPrefix));

      const file = join(dir, `${kind}.mjs`);
      writeFileSync(file, mcp.script, 'utf8');
      const proc = runScript(file);
      try {
        proc.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
        const init = await proc.next();
        const initResult = init.result as {
          serverInfo: { name: string };
          capabilities: { tools: object; resources: object };
        };
        expect(initResult.serverInfo.name).toBe(cfg.name);
        expect(initResult.capabilities.tools).toBeDefined();
        expect(initResult.capabilities.resources).toBeDefined();

        proc.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        const list = await proc.next();
        const tools = (list.result as { tools: Array<{ name: string }> }).tools;
        expect(tools.map((t) => t.name)).toEqual(['take_screenshot']);

        proc.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'take_screenshot', arguments: {} } });
        const call = await proc.next();
        const content = (call.result as { content: Array<{ type: string; text?: string }> }).content;
        expect(content[0]?.text).toBe('stub-ok:take_screenshot');
        // 转发必须携带 sessionId 与 Bearer token（审批路由 + 鉴权的前提）。
        expect(lastCall.sessionId).toBe('sess-1');
        expect(lastCall.authed).toBe(true);
        // 身份头必须真的发出去（不只是脚本源码里存在）：pid 为本子进程。
        expect(lastCall.client).toMatch(/^mcp-stdio pid=\d+$/);

        // 状态资源：在线探测应答非空（防模型以 resources 为空误判 tools 缺失）。
        proc.send({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
        const res = await proc.next();
        const resources = (res.result as { resources: Array<{ uri: string; name: string }> }).resources;
        expect(resources.map((r) => r.uri)).toEqual([cfg.statusUri]);
        expect(resources[0]?.name).toBe(cfg.statusName);

        proc.send({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: cfg.statusUri } });
        const read = await proc.next();
        const contents = (read.result as { contents: Array<{ text: string }> }).contents;
        expect(contents[0]?.text).toContain(cfg.name);
        expect(contents[0]?.text).toContain('tools/list');

        // 未知方法 → -32601。
        proc.send({ jsonrpc: '2.0', id: 6, method: 'bogus/method' });
        const unknown = await proc.next();
        expect(unknown.error?.message).toContain('Method not found');
      } finally {
        proc.kill();
      }
    }, 60_000);
  });

  /**
   * 工厂脚本的错误出口（四路审核补强）：这些分支此前零覆盖 —— 它们恰好是
   * 模型侧「工具不可用」时唯一能看到的信号，回归时表现为静默挂起/空结果。
   * 全部走真子进程（脚本是工厂产物 BROWSER_MCP.script），不 mock 脚本内部。
   */
  describe('工厂脚本错误出口', () => {
    let file: string;

    beforeAll(() => {
      file = join(dir, 'browser-error.mjs');
      writeFileSync(file, BROWSER_MCP.script, 'utf8');
    });

    it('endpoint.json 缺失 → tools/call 回 NOT_READY_TEXT + isError（删 callTool 的读文件 catch 即红）', async () => {
      // 删掉实现里 `try { fs.readFileSync(PORTFILE) } catch { return NOT_READY }`
      // 这一支 → 异常冒泡到 line 处理器外层 catch，回的是 -32603 error 帧而不是
      // result；本用例的 `expect(reply.error).toBeUndefined()` 当场红。
      const proc = runScript(file, { CYBERSLOTS_MCP_PORTFILE: join(dir, 'endpoint-missing.json') });
      try {
        proc.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'take_screenshot', arguments: {} } });
        const reply = await proc.next();
        expect(reply.error).toBeUndefined();
        const result = reply.result as { content: Array<{ text?: string }>; isError?: boolean };
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toBe(MCP_SERVER_CONFIGS.browser.notReadyText);
      } finally {
        proc.kill();
      }
    }, 60_000);

    it('stub 回 HTTP 500 + {error} → 脚本回 payload.error + isError（删 !res.ok 分支即红）', async () => {
      // 删掉实现里 `if (!res.ok) return { content:[{ text: payload.error || ... }], isError:true }`
      // → 直接 `return payload`（即 `{ error: '...' }`，没有 content/isError）；
      // 本用例读 content[0].text 得到 undefined，红。
      const proc = runScript(file, { CYBERSLOTS_MCP_PORTFILE: join(dir, 'endpoint-500.json') });
      try {
        proc.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'take_screenshot', arguments: {} } });
        const reply = await proc.next();
        expect(reply.error).toBeUndefined();
        const result = reply.result as { content: Array<{ text?: string }>; isError?: boolean };
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toBe('stub exploded: tool failed');
      } finally {
        proc.kill();
      }
    }, 60_000);

    it('stdin 非法 JSON 与无 id 通知 → 无 stdout 回包（再发 ping 只收到 1 个应答）', async () => {
      // 删掉 `if (id === undefined || id === null) return;` → 通知会走 else 分支回
      // 一条 Method not found（id 缺省），它先于 ping 应答到达，`reply.id` 断言红。
      // 非法 JSON 分支（JSON.parse 的 catch）删掉会抛 unhandled rejection / 无应答，
      // ping 的 20s 应答超时红 —— 两条通道都不许产生 stdout 帧。
      const proc = runScript(file);
      try {
        proc.sendRaw('{"jsonrpc":"2.0",');
        proc.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        proc.send({ jsonrpc: '2.0', id: 42, method: 'ping' });
        const reply = await proc.next();
        expect(reply.id).toBe(42);
        expect(reply.result).toEqual({});
        // 留出「若有迟到回包也已到达」的窗口：非法 JSON / 通知各最多 0 条 + ping 1 条。
        await new Promise((r) => setTimeout(r, 200));
        expect(proc.received()).toBe(1);
      } finally {
        proc.kill();
      }
    }, 60_000);

    it('tools/call 的 arguments 原样透传（stub 收到 args.uid === 7）', async () => {
      // 删掉实现 body 里的 `args: args || {}`（改成 `args: {}` 或漏传 arguments）
      // → stub 收到的 args 为空对象，toEqual 红。
      lastCall = {};
      const proc = runScript(file);
      try {
        proc.send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'take_screenshot', arguments: { uid: 7, nested: { ok: true } } },
        });
        const reply = await proc.next();
        expect(reply.error).toBeUndefined();
        expect(lastCall.name).toBe('take_screenshot');
        expect((lastCall.args as { uid?: number } | undefined)?.uid).toBe(7);
        expect(lastCall.args).toEqual({ uid: 7, nested: { ok: true } });
        expect(typeof (lastCall as { callId?: unknown }).callId).toBe('string');
      } finally {
        proc.kill();
      }
    }, 60_000);

    it('支持按域配置 callTimeoutMs（缺省保持 MCP_SCRIPT_TIMEOUT_MS）', () => {
      const custom = buildMcpServerScript({ ...MCP_SERVER_CONFIGS.browser, name: 'cyberslots-agents', callTimeoutMs: 45_000 });
      expect(custom).toContain('AbortSignal.timeout(45000)');
      expect(custom).not.toContain(`AbortSignal.timeout(${MCP_SCRIPT_TIMEOUT_MS})`);
    });

    it('大响应并发写出经串行队列与 stdout drain 背压控制，不交错、不丢包', async () => {
      const hugeText = `HUGE-${'Z'.repeat(350_000)}-END`;
      const largeStub = createServer((req, res) => {
        let body = '';
        req.on('data', (d) => (body += d));
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as { args?: { seq?: number } };
          const seq = parsed.args?.seq ?? 0;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ content: [{ type: 'text', text: `${seq}:${hugeText}` }] }));
        });
      });
      await new Promise<void>((r) => largeStub.listen(0, '127.0.0.1', () => r()));
      const addr = largeStub.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const portFile = join(dir, 'endpoint-large.json');
      writeFileSync(portFile, JSON.stringify({ port }), 'utf8');

      expect(BROWSER_MCP.script).toContain("process.stdout.once('drain'");
      const proc = runScript(file, { CYBERSLOTS_MCP_PORTFILE: portFile });
      try {
        proc.send({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'wait', arguments: { seq: 1 } } });
        proc.send({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'wait', arguments: { seq: 2 } } });
        proc.send({ jsonrpc: '2.0', id: 103, method: 'tools/call', params: { name: 'wait', arguments: { seq: 3 } } });
        const replies = await Promise.all([proc.next(), proc.next(), proc.next()]);
        const byId = new Map(replies.map((r) => [r.id, r]));
        expect(byId.get(101)?.result).toEqual({ content: [{ type: 'text', text: `1:${hugeText}` }] });
        expect(byId.get(102)?.result).toEqual({ content: [{ type: 'text', text: `2:${hugeText}` }] });
        expect(byId.get(103)?.result).toEqual({ content: [{ type: 'text', text: `3:${hugeText}` }] });
      } finally {
        proc.kill();
        await new Promise((r) => largeStub.close(() => r(undefined)));
      }
    }, 60_000);
  });
});


describe('mcpServerScript (English localization)', () => {
  it('embeds English status and not-ready text when mainLang is en', () => {
    setMainLang('en');
    try {
      const browserScript = buildMcpServerScript(MCP_SERVER_CONFIGS.browser);
      expect(browserScript).toContain('"CyberSlots browser use status"');
      expect(browserScript).toContain('"CyberSlots managed browser is not ready (endpoint.json missing); please retry shortly"');
      expect(browserScript).toContain('"cyberslots-browser MCP server online; see tools/list for available tools."');
    } finally {
      setMainLang('zh');
    }
  });
});
