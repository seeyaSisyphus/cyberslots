/**
 * piMcp / MCP 注入扩展单测 —— 凭据跨服务泄漏回归 + 配置投影。
 *
 * 背景（R1 审查 P1-3）：Pi 官方 MCP stdio 传输默认继承宿主 `process.env`
 * （`packages/mcp/src/transports/stdio.ts`），而本程序把**全部** server 的
 * 配置（含 browser/computer 的 CYBERSLOTS_MCP_TOKEN、用户 HTTP Authorization）
 * 聚合进一个 env 传给 Pi 进程。若不消费后立即删除，任一 MCP 子进程都能读到
 * 其它服务的凭据。这里直接执行**生成出来的扩展文件**，验证：
 *   ① 工厂在注册前删除聚合 env（子进程不可能继承）；
 *   ② 每个 server 的配置原样交给 `pi.registerMcpServer`；
 *   ③ 生成的扩展文件本身不含任何凭据明文。
 */

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import { MCP_SCRIPT_TIMEOUT_MS } from '../../infra/mcpServerScript';
import { PI_MCP_ENV, PI_MCP_GLOBAL_KEY, writePiMcpExtension } from './resolvePi';
import {
  mergePiMcpServers,
  PI_ACP_MCP_TIMEOUT_SECONDS,
  PI_AGENTS_MCP_TIMEOUT_SECONDS,
  piMcpConfigFromAcp,
  piMcpServersFromRegistry,
} from './piMcp';
import type { McpServerEntry } from '@shared/types';

describe('piMcp · 配置投影', () => {
  it('ACP stdio → Pi 配置（env 名值对转对象，exposure=direct，timeout 区分 browser/computer 180s 与 agents 3660s 预算）', () => {
    expect(
      piMcpConfigFromAcp({
        name: BUILTIN_MCP_SERVER_NAMES.browser,
        command: 'node',
        args: ['server.js'],
        env: [{ name: 'CYBERSLOTS_MCP_TOKEN', value: 'secret-token' }],
      }),
    ).toEqual({
      command: 'node',
      args: ['server.js'],
      env: { CYBERSLOTS_MCP_TOKEN: 'secret-token' },
      exposure: 'direct',
      timeout: PI_ACP_MCP_TIMEOUT_SECONDS,
    });
    expect(PI_ACP_MCP_TIMEOUT_SECONDS).toBeGreaterThan(Math.ceil(MCP_SCRIPT_TIMEOUT_MS / 1000));

    expect(
      piMcpConfigFromAcp({
        name: BUILTIN_MCP_SERVER_NAMES.agents,
        command: 'node',
        args: ['agents.js'],
        env: [],
      }),
    ).toEqual({
      command: 'node',
      args: ['agents.js'],
      exposure: 'direct',
      timeout: PI_AGENTS_MCP_TIMEOUT_SECONDS,
    });
    expect(PI_AGENTS_MCP_TIMEOUT_SECONDS).toBeGreaterThan(3_660);
  });

  it('ACP http → Pi 配置（headers 转对象，带 timeout）；SSE 明确跳过（Pi 不支持旧 SSE）', () => {
    expect(
      piMcpConfigFromAcp({ type: 'http', name: 'docs', url: 'https://x/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] }),
    ).toEqual({ url: 'https://x/mcp', headers: { Authorization: 'Bearer t' }, exposure: 'direct', timeout: PI_ACP_MCP_TIMEOUT_SECONDS });
    expect(piMcpConfigFromAcp({ type: 'sse', name: 'old', url: 'https://x/sse', headers: [] })).toBeUndefined();
  });

  it('注册表只投影 engines.pi=true 的非 builtin 条目；SSE 跳过', () => {
    const entries: McpServerEntry[] = [
      {
        id: 'e1',
        name: 'stdio-one',
        transport: { type: 'stdio', command: 'npx', args: ['-y', 'pkg'], env: { KEY: 'v' } },
        engines: { pi: true },
      },
      {
        id: 'e2',
        name: 'http-one',
        transport: { type: 'streamableHttp', url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } },
        engines: { pi: true },
      },
      {
        id: 'e3',
        name: 'sse-one',
        transport: { type: 'sse', url: 'https://x/sse', headers: {} },
        engines: { pi: true },
      },
      {
        id: 'e4',
        name: 'not-for-pi',
        transport: { type: 'stdio', command: 'x', args: [], env: {} },
        engines: { codex: true },
      },
      {
        id: 'e5',
        name: 'builtin',
        builtin: 'browser',
        transport: { type: 'stdio', command: 'x', args: [], env: {} },
        engines: { pi: true },
      },
    ];
    const specs = piMcpServersFromRegistry(entries);
    expect(specs.map((s) => s.name)).toEqual(['stdio-one', 'http-one']);
    expect(specs[0]?.config).toMatchObject({ command: 'npx', args: ['-y', 'pkg'], env: { KEY: 'v' }, exposure: 'direct' });
    expect(specs[1]?.config).toMatchObject({ url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } });
  });

  it('merge：同名后者覆盖前者（与 Pi 的「同名注册替换」一致）', () => {
    const merged = mergePiMcpServers(
      [{ name: 'a', config: { command: 'old' } }],
      [{ name: 'a', config: { command: 'new' } }, { name: 'b', config: { command: 'b' } }],
    );
    expect(merged).toEqual([
      { name: 'a', config: { command: 'new' } },
      { name: 'b', config: { command: 'b' } },
    ]);
  });
});

/** 清掉进程级复用键（同一 vitest 进程内多个用例共享 globalThis）。 */
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for(PI_MCP_GLOBAL_KEY));
  delete process.env[PI_MCP_ENV];
});

describe('piMcp · 生成扩展（凭据泄漏回归）', () => {
  it('★ 工厂在任何注册前删除聚合 env（MCP 子进程无法继承其它服务的凭据）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-pi-mcp-'));
    try {
      const path = writePiMcpExtension(dir);
      const body = readFileSync(path, 'utf8');
      // 生成文件本身不得包含凭据明文（载荷只经 env 传入）。
      expect(body).not.toContain('secret-token');
      expect(body).not.toContain('Bearer');
      const servers = {
        browser: { command: 'node', args: ['b.js'], env: { CYBERSLOTS_MCP_TOKEN: 'secret-token' }, exposure: 'direct' },
        docs: { url: 'https://x/mcp', headers: { Authorization: 'Bearer t' }, exposure: 'direct' },
      };
      process.env[PI_MCP_ENV] = JSON.stringify(servers);
      try {
        // 带 cache-busting 查询串，避免跨用例模块缓存。
        const mod = (await import(`${pathToFileURL(path).href}?t=${Date.now()}`)) as {
          default: (pi: { registerMcpServer: (name: string, config: unknown) => void }) => void;
        };
        const registered: Array<[string, unknown]> = [];
        mod.default({ registerMcpServer: (name, config) => registered.push([name, config]) });
        // ① env 已被删除（后续 MCP 子进程的 {...process.env} 不再含它）。
        expect(process.env[PI_MCP_ENV]).toBeUndefined();
        // ② 每个 server 的配置原样注册。
        expect(registered.map(([name]) => name)).toEqual(['browser', 'docs']);
        expect(registered[0]?.[1]).toEqual(servers.browser);
        expect(registered[1]?.[1]).toEqual(servers.docs);

        // ③ 同一 factory 再执行（runtime 重建 / clone→switch / reload）：**重新注册**。
        const second: Array<[string, unknown]> = [];
        mod.default({ registerMcpServer: (name, config) => second.push([name, config]) });
        expect(second.map(([name]) => name)).toEqual(['browser', 'docs']);

        // ④ 新的模块实例（loader 重新 import，moduleCache:false）也能从 globalThis 复用。
        const mod2 = (await import(`${pathToFileURL(path).href}?t=${Date.now()}-b`)) as typeof mod;
        const third: Array<[string, unknown]> = [];
        mod2.default({ registerMcpServer: (name, config) => third.push([name, config]) });
        expect(third.map(([name]) => name)).toEqual(['browser', 'docs']);
        expect(third[0]?.[1]).toEqual(servers.browser);
      } finally {
        delete process.env[PI_MCP_ENV];
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 单个 server 非法：其余仍注册，聚合抛错（内置工具不被一个用户条目带走）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-pi-mcp-partial-'));
    try {
      const path = writePiMcpExtension(dir);
      process.env[PI_MCP_ENV] = JSON.stringify({
        bad: { command: 'x' },
        good: { command: 'node', args: ['g.js'], exposure: 'direct' },
      });
      try {
        const mod = (await import(`${pathToFileURL(path).href}?t=${Date.now()}`)) as {
          default: (pi: { registerMcpServer: (name: string, config: unknown) => void }) => void;
        };
        const registered: string[] = [];
        const pi = {
          registerMcpServer: (name: string) => {
            if (name === 'bad') throw new Error('invalid config');
            registered.push(name);
          },
        };
        expect(() => mod.default(pi)).toThrow(/bad: invalid config/);
        expect(registered).toEqual(['good']);
      } finally {
        delete process.env[PI_MCP_ENV];
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('扩展文件以 0600 写入（同机其它用户不可读）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-pi-mcp-mode-'));
    try {
      const path = writePiMcpExtension(dir);
      if (process.platform !== 'win32') {
        // 只断言「组/其他无权限位」——umask 不影响 owner 位（Windows NTFS 不支持 POSIX 权限位）。
        expect(statSync(path).mode & 0o077).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 载荷畸形：先删 env 再抛错（不静默退化成「没有工具」）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-pi-mcp-bad-'));
    try {
      const path = writePiMcpExtension(dir);
      process.env[PI_MCP_ENV] = '{oops';
      try {
        const mod = (await import(`${pathToFileURL(path).href}?t=${Date.now()}`)) as {
          default: (pi: { registerMcpServer: (name: string, config: unknown) => void }) => void;
        };
        expect(() => mod.default({ registerMcpServer: () => undefined })).toThrow();
        expect(process.env[PI_MCP_ENV]).toBeUndefined();
      } finally {
        delete process.env[PI_MCP_ENV];
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
