/**
 * OmpHostToolsBridge 单测：命名口径 + MCP client 全链（真起一个零依赖 stdio server）。
 *
 * 与 11 号探针同一形态（手写 newline-delimited JSON-RPC client 连最小 server），
 * 钉住的契约：
 *   · 命名 `mcp__<server>__<tool>` 与 CS 既有 `mcpInjectedToolHint()` 口径**同源**；
 *     超长才退化为带 hash 的形态（退化必须仍唯一）；
 *   · server 连不上 / 连接失败 → **记账**（不静默当作「没有工具」）；
 *   · sse 传输显式记账跳过；
 *   · `tools/call` 的 content / structuredContent / isError 三路映射；
 *   · 未注册工具名 → 抛错（由适配器转成帧级 isError 回包）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { CompatAuditKind } from '@shared/types';

import { OmpHostToolsBridge, hostToolName, type HostMcpServerSpec } from './hostToolsBridge';

/** 最小 MCP stdio server（零依赖）：initialize / tools/list / tools/call。 */
const SERVER_SOURCE = `
import readline from 'node:readline';
const MODE = process.argv[2] || '';
const TOOLS = MODE === 'bad-schema'
  ? [{ name: 'probe_bad', description: 'bad schema tool', inputSchema: null }]
  : [
      { name: 'probe_echo', description: 'echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
      { name: 'probe_fail', description: 'always fails', inputSchema: { type: 'object', properties: {} } },
      { name: 'probe_progress', description: 'emits progress', inputSchema: { type: 'object', properties: {} } },
    ];
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '0.1.0' } } });
  } else if (method === 'tools/list') {
    if (MODE === 'no-tools') send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'tools/list unavailable' } });
    else send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  } else if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    if (name === 'probe_echo') {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ECHO: ' + args.text }], structuredContent: { n: 1 } } });
    } else if (name === 'probe_fail') {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'boom' }], isError: true } });
    } else if (name === 'probe_progress') {
      const token = params && params._meta && params._meta.progressToken;
      if (token) send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 50, total: 100, message: 'halfway' } });
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'done' }] } });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown tool: ' + name } });
    }
  } else {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  }
});
`;

const tempDirs: string[] = [];

function makeServer(mode = ''): { dir: string; spec: HostMcpServerSpec } {
  const dir = mkdtempSync(join(tmpdir(), 'omp-mcp-'));
  tempDirs.push(dir);
  const script = join(dir, 'server.mjs');
  writeFileSync(script, SERVER_SOURCE, 'utf8');
  return { dir, spec: { name: 'probe', command: process.execPath, args: mode ? [script, mode] : [script] } };
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function collectAudit(): { kinds: string[]; audit: (kind: CompatAuditKind, detail: string) => void } {
  const kinds: string[] = [];
  return { kinds, audit: (kind, detail) => kinds.push(`${kind}:${detail}`) };
}

describe('hostToolName 命名口径', () => {
  it('CS 单一口径 mcp__<server>__<tool>（与 mcpInjectedToolHint 声明的名字逐字一致）', () => {
    expect(hostToolName('cyberslots-browser', 'navigate_page')).toBe('mcp__cyberslots-browser__navigate_page');
    expect(hostToolName('cyberslots-computer', 'screenshot')).toBe('mcp__cyberslots-computer__screenshot');
    // 非法字符（模型侧 function name 只允许 [A-Za-z0-9_-]）被替换。
    expect(hostToolName('my srv', 'a.b')).toBe('mcp__my_srv__a_b');
  });

  it('超长退化为带 hash 的形态且仍唯一（<=64 字符）', () => {
    const long = hostToolName('a'.repeat(40), 'b'.repeat(60));
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long.startsWith('mcp__')).toBe(true);
    const other = hostToolName('a'.repeat(40), 'b'.repeat(59) + 'c');
    expect(other).not.toBe(long);
  });
});

describe('OmpHostToolsBridge 连接与调用（真起 stdio server）', () => {
  it('listTools → definitions（命名 / label / inputSchema 作 parameters）', async () => {
    const { dir, spec } = makeServer();
    const { audit } = collectAudit();
    const bridge = await OmpHostToolsBridge.connect([spec], { cwd: dir, audit });
    try {
      expect(bridge.definitions.map((d) => d.name)).toEqual([
        'mcp__probe__probe_echo',
        'mcp__probe__probe_fail',
        'mcp__probe__probe_progress',
      ]);
      expect(bridge.definitions[0]).toMatchObject({
        label: 'probe / probe_echo',
        description: 'echo text',
        loadMode: 'essential',
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
      });
      expect(bridge.identityOf('mcp__probe__probe_echo')).toEqual({ server: 'probe', tool: 'probe_echo' });
      expect(bridge.has('mcp__probe__probe_fail')).toBe(true);
      expect(bridge.size).toBe(3);
    } finally {
      await bridge.close();
    }
  });

  it('进度：MCP notifications/progress → onProgress 回调（partialResult 形态）', async () => {
    const { dir, spec } = makeServer();
    const { audit } = collectAudit();
    const bridge = await OmpHostToolsBridge.connect([spec], { cwd: dir, audit });
    try {
      const partials: unknown[] = [];
      const outcome = await bridge.call('mcp__probe__probe_progress', {}, {
        onProgress: (partial) => partials.push(partial),
      });
      expect(outcome).toEqual({ content: [{ type: 'text', text: 'done' }] });
      expect(partials).toEqual([
        { content: [{ type: 'text', text: 'halfway' }], details: { progress: 50, total: 100 } },
      ]);
    } finally {
      await bridge.close();
    }
  });

  it('tools/call：content + structuredContent → details；isError 透传', async () => {
    const { dir, spec } = makeServer();
    const { audit } = collectAudit();
    const bridge = await OmpHostToolsBridge.connect([spec], { cwd: dir, audit });
    try {
      const ok = await bridge.call('mcp__probe__probe_echo', { text: 'hi' });
      expect(ok).toEqual({ content: [{ type: 'text', text: 'ECHO: hi' }], details: { n: 1 } });
      const failed = await bridge.call('mcp__probe__probe_fail', {});
      expect(failed).toEqual({ content: [{ type: 'text', text: 'boom' }], isError: true });
    } finally {
      await bridge.close();
    }
  });

  it('非对象 inputSchema → 退化为空对象 schema **并记账**（红线 1：降级点必须留痕）', async () => {
    const { dir, spec } = makeServer('bad-schema');
    const { kinds, audit } = collectAudit();
    const bridge = await OmpHostToolsBridge.connect([spec], { cwd: dir, audit });
    try {
      const def = bridge.definitions.find((d) => d.name === 'mcp__probe__probe_bad');
      expect(def).toBeDefined();
      // 退化值：空对象 schema（模型看到「无参」工具，但至少不是崩溃）。
      expect(def!.parameters).toEqual({ type: 'object', properties: {} });
      // 记账：注释宣称的「记账」必须真的发生（否则错注释会变成护身符）。
      expect(kinds).toContain('protocol-mismatch:host-mcp-tool-schema-not-object');
    } finally {
      await bridge.close();
    }
  });

  it('未注册的工具名 → 抛错（适配器据此回帧级 isError）', async () => {
    const { dir, spec } = makeServer();
    const { audit } = collectAudit();
    const bridge = await OmpHostToolsBridge.connect([spec], { cwd: dir, audit });
    try {
      await expect(bridge.call('mcp__probe__nope', {})).rejects.toThrow(/not registered/);
    } finally {
      await bridge.close();
    }
  });

  it('server 启动失败 → 记账 + 空目录（不抛、不静默）', async () => {
    const { kinds, audit } = collectAudit();
    const warnings: string[] = [];
    const bridge = await OmpHostToolsBridge.connect(
      [{ name: 'broken', command: process.execPath, args: [join(tmpdir(), 'definitely-missing-server.mjs')] }],
      { cwd: tmpdir(), audit, warn: (message) => warnings.push(message) },
    );
    await bridge.close();
    expect(bridge.definitions).toEqual([]);
    expect(kinds).toContain('rejected-method:host-mcp-connect-failed');
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('连上但 tools/list 失败 → 记账 + 空目录（且已收掉 client）', async () => {
    const { dir, spec } = makeServer();
    const { kinds, audit } = collectAudit();
    const bridge = await OmpHostToolsBridge.connect(
      [{ ...(spec as { name: string; command: string; args: string[] }), args: [...(spec as { args: string[] }).args, 'no-tools'] }],
      { cwd: dir, audit },
    );
    await bridge.close();
    expect(bridge.definitions).toEqual([]);
    expect(kinds).toContain('rejected-method:host-mcp-connect-failed');
  });

  it('sse 传输显式记账跳过（不静默当作没有工具）', async () => {
    const { kinds, audit } = collectAudit();
    const bridge = await OmpHostToolsBridge.connect(
      [{ name: 'legacy', type: 'sse', url: 'http://127.0.0.1:1/sse' }],
      { cwd: tmpdir(), audit },
    );
    await bridge.close();
    expect(bridge.definitions).toEqual([]);
    expect(kinds).toContain('rejected-method:host-mcp-sse-transport-unsupported');
  });

  it('in-process 变体零子进程直调 listTools / callTool / close 与取消信号', async () => {
    const { audit } = collectAudit();
    let closed = false;
    const called: Array<{ name: string; args: Record<string, unknown> }> = [];
    const bridge = await OmpHostToolsBridge.connect(
      [
        {
          name: 'cyberslots-browser',
          type: 'in-process',
          listTools: () => [
            {
              name: 'snapshot',
              description: 'Take snapshot',
              inputSchema: { type: 'object', properties: { depth: { type: 'number' } } },
            },
          ],
          callTool: async (name, args) => {
            called.push({ name, args });
            return { content: [{ type: 'text', text: `ok:${name}:${String(args.depth ?? 0)}` }] };
          },
          close: () => {
            closed = true;
          },
        },
      ],
      { cwd: tmpdir(), audit },
    );
    try {
      expect(bridge.definitions.map((d) => d.name)).toEqual(['mcp__cyberslots-browser__snapshot']);
      const res = await bridge.call('mcp__cyberslots-browser__snapshot', { depth: 3 });
      expect(res.content).toEqual([{ type: 'text', text: 'ok:snapshot:3' }]);
      expect(called).toEqual([{ name: 'snapshot', args: { depth: 3 } }]);

      const ac = new AbortController();
      ac.abort();
      await expect(
        bridge.call('mcp__cyberslots-browser__snapshot', {}, { signal: ac.signal }),
      ).rejects.toThrow(/aborted/i);
    } finally {
      await bridge.close();
    }
    expect(closed).toBe(true);
  });
});
