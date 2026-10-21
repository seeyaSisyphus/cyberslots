/**
 * MCP 注册表投影层单测：toml 标量/内联表往返、codex `-c` 覆盖参数形态与长度预算、
 * ACP/claude 投影形状、N 源 mcpServers map 合并去重改名。
 */

import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';

import { validateMcpEntry } from '@shared/extensionRegistry';
import type { McpServerEntry } from '@shared/types';

import {
  CODEX_ARGS_BUDGET,
  McpProjectionError,
  codexMcpOverrideArgs,
  mergeMcpServerMaps,
  registryAcpServers,
  registryClaudeServers,
  registryCodexArgs,
  tomlInlineTable,
  tomlScalar,
} from './mcpProjection';

/** 构造注册表条目的便捷工厂。 */
function entry(partial: Partial<McpServerEntry> & Pick<McpServerEntry, 'name' | 'transport'>): McpServerEntry {
  return { id: `id-${partial.name}`, engines: {}, ...partial };
}

describe('tomlScalar', () => {
  it('特殊字符串往返：双引号 / Windows 反斜杠路径 / unicode 中文 / 换行符', () => {
    const cases = ['say "hi"', 'C:\\Users\\x', '中文 unicode 混合', 'line1\nline2', 'plain', ''];
    for (const x of cases) {
      expect(parse(`v = ${tomlScalar(x)}`).v).toBe(x);
    }
  });

  it('优先 literal string（反斜杠不转义，规避 codex 0.146.0 回归）；含引号/换行回落 basic string', () => {
    expect(tomlScalar('C:\\Users\\x')).toBe("'C:\\Users\\x'");
    expect(tomlScalar('say "hi"')).toBe("'say \"hi\"'");
    // 含单引号 → 回落 basic string（双引号 + 转义）
    expect(tomlScalar("a'b")).toBe('"a\'b"');
    // 含换行 → 回落 basic string，仍单行（\n 内联转义）
    expect(tomlScalar('a\nb')).not.toContain('\n');
  });
});

describe('tomlInlineTable', () => {
  it('普通键压成 K=V 逗号连接', () => {
    expect(tomlInlineTable({ A: '1', B: '2' })).toBe("{A='1',B='2'}");
  });

  it('需要引号的键（含空格/点）由 smol-toml 自动加引号，且值可往返', () => {
    const dict = { 'a b': '1', 'a.b': '2' };
    const table = tomlInlineTable(dict);
    expect(table).toBe('{"a b"=\'1\',"a.b"=\'2\'}');
    expect(parse(`v = ${table}`).v).toEqual(dict);
  });

  it('空字典 → {}', () => {
    expect(tomlInlineTable({})).toBe('{}');
  });
});

describe('registryCodexArgs', () => {
  it('stdio 条目投影为六参形态，key 保留原名（连字符合法，对齐 claude 工具命名）', () => {
    const { args, skipped } = registryCodexArgs([
      entry({
        name: 'my-server',
        engines: { codex: true },
        transport: { type: 'stdio', command: 'C:\\mcp\\srv.exe', args: ['--port', '8080'], env: { TOKEN: 'a"b' } },
      }),
    ]);
    expect(skipped).toEqual([]);
    expect(args).toEqual([
      '-c',
      `mcp_servers.my-server.command=${tomlScalar('C:\\mcp\\srv.exe')}`,
      '-c',
      `mcp_servers.my-server.args=[${tomlScalar('--port')},${tomlScalar('8080')}]`,
      '-c',
      `mcp_servers.my-server.env={TOKEN=${tomlScalar('a"b')}}`,
    ]);
    expect(args).toHaveLength(6);
  });

  it('stdio 空 args → []，空 env → {}', () => {
    const { args } = registryCodexArgs([
      entry({ name: 'bare', engines: { codex: true }, transport: { type: 'stdio', command: 'x', args: [], env: {} } }),
    ]);
    expect(args[3]).toBe('mcp_servers.bare.args=[]');
    expect(args[5]).toBe('mcp_servers.bare.env={}');
  });

  it('streamableHttp 投影 url 与非空 http_headers', () => {
    const { args } = registryCodexArgs([
      entry({
        name: 'remote',
        engines: { codex: true },
        transport: { type: 'streamableHttp', url: 'https://mcp.example.com/x', headers: { Authorization: 'Bearer t' } },
      }),
    ]);
    expect(args).toEqual([
      '-c',
      `mcp_servers.remote.url=${tomlScalar('https://mcp.example.com/x')}`,
      '-c',
      "mcp_servers.remote.http_headers={Authorization='Bearer t'}",
    ]);
  });

  it('streamableHttp 空 headers 时省略 http_headers 参数', () => {
    const { args } = registryCodexArgs([
      entry({
        name: 'remote',
        engines: { codex: true },
        transport: { type: 'streamableHttp', url: 'https://x', headers: {} },
      }),
    ]);
    expect(args).toEqual(['-c', `mcp_servers.remote.url=${tomlScalar('https://x')}`]);
  });

  it('sse 条目跳过并记入 skipped，其余 transport 照常投影', () => {
    const { args, skipped } = registryCodexArgs([
      entry({ name: 'sse-srv', engines: { codex: true }, transport: { type: 'sse', url: 'https://x/sse', headers: {} } }),
      entry({ name: 'ok', engines: { codex: true }, transport: { type: 'stdio', command: 'c', args: [], env: {} } }),
      entry({ name: 'off', engines: { codex: false }, transport: { type: 'stdio', command: 'c', args: [], env: {} } }),
    ]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.name).toBe('sse-srv');
    expect(skipped[0]!.reason).toContain('sse');
    expect(args.join(' ')).toContain('mcp_servers.ok.command');
    expect(args.join(' ')).not.toContain('sse-srv');
    expect(args.join(' ')).not.toContain('mcp_servers.off');
  });

  it('超长投影触发 McpProjectionError（显式失败，不静默截断）', () => {
    const huge: Record<string, string> = {};
    for (let i = 0; i < 50; i += 1) huge[`K${i}`] = 'v'.repeat(200);
    const entries = [
      entry({ name: 'fat', engines: { codex: true }, transport: { type: 'stdio', command: 'c', args: [], env: huge } }),
    ];
    expect(() => registryCodexArgs(entries)).toThrowError(McpProjectionError);
    expect(() => registryCodexArgs(entries)).toThrowError(/超过预算/);
    //  sanity：构造的用例确实超预算
    expect(JSON.stringify(huge).length).toBeGreaterThan(CODEX_ARGS_BUDGET);
  });
});

describe('registryAcpServers', () => {
  const entries = [
    entry({
      name: 'stdio-srv',
      engines: { kimi: true, 'omp-rpc': true },
      transport: { type: 'stdio', command: 'srv', args: ['--x'], env: { A: '1' } },
    }),
    entry({
      name: 'sse-srv',
      engines: { kimi: true },
      transport: { type: 'sse', url: 'https://x/sse', headers: { H: 'v' } },
    }),
    entry({
      name: 'http-srv',
      engines: { 'omp-rpc': true },
      transport: { type: 'streamableHttp', url: 'https://x/mcp', headers: {} },
    }),
  ];

  it('三种 transport 投影为 ACP 形状（stdio / sse / http）', () => {
    const kimi = registryAcpServers(entries, 'kimi');
    expect(kimi).toEqual([
      { name: 'stdio-srv', command: 'srv', args: ['--x'], env: [{ name: 'A', value: '1' }] },
      { type: 'sse', name: 'sse-srv', url: 'https://x/sse', headers: [{ name: 'H', value: 'v' }] },
    ]);
    const omp = registryAcpServers(entries, 'omp-rpc');
    expect(omp).toEqual([
      { name: 'stdio-srv', command: 'srv', args: ['--x'], env: [{ name: 'A', value: '1' }] },
      { type: 'http', name: 'http-srv', url: 'https://x/mcp', headers: [] },
    ]);
  });

  it('engines 布尔集过滤：只投影勾选引擎的条目，builtin 条目被忽略', () => {
    const mixed = [
      ...entries,
      entry({ name: 'builtin-srv', builtin: 'browser', engines: { kimi: true, 'omp-rpc': true }, transport: { type: 'stdio', command: 'b', args: [], env: {} } }),
      entry({ name: 'off-srv', engines: {}, transport: { type: 'stdio', command: 'o', args: [], env: {} } }),
    ];
    expect(registryAcpServers(mixed, 'kimi').map((s) => s.name)).toEqual(['stdio-srv', 'sse-srv']);
    expect(registryAcpServers(mixed, 'omp-rpc').map((s) => s.name)).toEqual(['stdio-srv', 'http-srv']);
  });

  it('旧 engines.omp 条目经注册表校验后映射为 omp-rpc 并参与投影（目标显式值优先）', () => {
    const legacy = validateMcpEntry({
      id: 'legacy',
      name: 'legacy-srv',
      transport: { type: 'stdio', command: 'legacy', args: [], env: {} },
      engines: { omp: true },
    });
    expect(legacy?.engines).toEqual({ 'omp-rpc': true });
    expect(registryAcpServers(legacy ? [legacy] : [], 'omp-rpc').map((s) => s.name)).toEqual(['legacy-srv']);

    // 目标已有显式 false：不补 true，且旧键不进入结果（不静默改写用户选择）
    const explicitOff = validateMcpEntry({
      id: 'legacy-off',
      name: 'legacy-off',
      transport: { type: 'stdio', command: 'legacy', args: [], env: {} },
      engines: { omp: true, 'omp-rpc': false },
    });
    expect(explicitOff?.engines).toEqual({ 'omp-rpc': false });
  });
});

describe('registryClaudeServers', () => {
  it('三种 transport 形状；空 env/headers 省略，非空保留', () => {
    const map = registryClaudeServers([
      entry({ name: 'a', engines: { claude: true }, transport: { type: 'stdio', command: 'c', args: ['x'], env: {} } }),
      entry({ name: 'b', engines: { claude: true }, transport: { type: 'stdio', command: 'c', args: [], env: { E: '1' } } }),
      entry({ name: 'c', engines: { claude: true }, transport: { type: 'sse', url: 'https://s', headers: {} } }),
      entry({ name: 'd', engines: { claude: true }, transport: { type: 'streamableHttp', url: 'https://h', headers: { H: 'v' } } }),
      entry({ name: 'e', engines: { codex: true }, transport: { type: 'stdio', command: 'c', args: [], env: {} } }),
      entry({ name: 'f', builtin: 'computer', engines: { claude: true }, transport: { type: 'stdio', command: 'c', args: [], env: {} } }),
    ]);
    expect(map).toEqual({
      a: { command: 'c', args: ['x'] },
      b: { command: 'c', args: [], env: { E: '1' } },
      c: { type: 'sse', url: 'https://s' },
      d: { type: 'http', url: 'https://h', headers: { H: 'v' } },
    });
  });
});

describe('mergeMcpServerMaps', () => {
  it('同名同内容静默去重', () => {
    const spec = { command: 'c', args: ['x'] };
    const { merged, renames } = mergeMcpServerMaps([
      { origin: 'registry', servers: { srv: spec } },
      // 键序不同但内容相等，稳定序列化后仍判同
      { origin: 'legacy', servers: { srv: { args: ['x'], command: 'c' } } },
    ]);
    expect(Object.keys(merged)).toEqual(['srv']);
    expect(renames).toEqual([]);
  });

  it('同名不同内容后者改名 origin__name，先源优先', () => {
    const { merged, renames } = mergeMcpServerMaps([
      { origin: 'registry', servers: { srv: { command: 'a' } } },
      { origin: 'legacy', servers: { srv: { command: 'b' } } },
    ]);
    expect(merged).toEqual({ srv: { command: 'a' }, legacy__srv: { command: 'b' } });
    expect(renames).toEqual([{ from: 'srv', to: 'legacy__srv', origin: 'legacy' }]);
  });

  it('改名后仍撞名追加 __2/__3', () => {
    const { merged, renames } = mergeMcpServerMaps([
      { origin: 'a', servers: { srv: { v: 1 }, legacy__srv: { v: 9 } } },
      { origin: 'legacy', servers: { srv: { v: 2 } } },
      { origin: 'legacy', servers: { srv: { v: 3 } } },
    ]);
    expect(merged).toEqual({
      srv: { v: 1 },
      legacy__srv: { v: 9 },
      legacy__srv__2: { v: 2 },
      legacy__srv__3: { v: 3 },
    });
    expect(renames.map((r) => r.to)).toEqual(['legacy__srv__2', 'legacy__srv__3']);
  });

  it('顺序保持：先源 key 在前，改名 key 追加在后', () => {
    const { merged } = mergeMcpServerMaps([
      { origin: 'a', servers: { one: { v: 1 }, two: { v: 2 } } },
      { origin: 'b', servers: { three: { v: 3 }, two: { v: 22 } } },
    ]);
    expect(Object.keys(merged)).toEqual(['one', 'two', 'three', 'b__two']);
  });
});

describe('codexMcpOverrideArgs', () => {
  it('六参形态：command/args/env 全覆盖，env 走内联表', () => {
    const args = codexMcpOverrideArgs('cyberslots-browser', {
      command: 'C:\\app\\node.exe',
      args: ['D:\\mcp\\server.js'],
      env: { SESSION_ID: 's-1', 'WEIRD KEY': 'v"v' },
    });
    expect(args).toEqual([
      '-c',
      `mcp_servers.cyberslots-browser.command=${tomlScalar('C:\\app\\node.exe')}`,
      '-c',
      `mcp_servers.cyberslots-browser.args=[${tomlScalar('D:\\mcp\\server.js')}]`,
      '-c',
      `mcp_servers.cyberslots-browser.env={SESSION_ID='s-1',"WEIRD KEY"=${tomlScalar('v"v')}}`,
    ]);
    expect(args).toHaveLength(6);
  });
});
