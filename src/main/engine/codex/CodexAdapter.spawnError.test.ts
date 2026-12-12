/** Codex spawn 启动错误归因：同步 throw 与异步 'error' 两条路径都必须可读。
 *
 * 契约 513：argv 过长（ENAMETOOLONG）必须转成带参数字符数与 MCP server 名的可读启动错误，
 * 不得只留原生 errno。 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: mocks.spawn };
});
vi.mock('../../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: mocks.isolate,
}));
vi.mock('../../log/logger', () => ({ log: mocks.logger }));
vi.mock('./resolveCodex', () => ({
  resolveCodexCli: (args: string[]) => ({ command: 'codex.exe', args, label: 'codex.exe' }),
  codexSpawnEnv: () => ({}),
}));

import { CodexAdapter } from './CodexAdapter';
import { EngineStartError } from '../engineError';

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 1234;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('CodexAdapter spawn ENAMETOOLONG', () => {
  it('同步 throw：归因 args-too-long，并带字符数与 MCP server 名', async () => {
    const error = Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG' });
    mocks.spawn.mockImplementation(() => {
      throw error;
    });
    const adapter = new CodexAdapter({
      cwd: '.',
      configOverrideArgs: [
        '-c', 'mcp_servers.cyberslots-browser.command="node"',
        '-c', 'mcp_servers.cyberslots-browser.env={CYBERSLOTS_MCP_MANIFEST_FILE="x"}',
      ],
    }, () => undefined);

    let thrown: unknown;
    try {
      await adapter.start();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(EngineStartError);
    const startError = thrown as EngineStartError;
    expect(startError.detail).toMatchObject({
      source: 'client', cause: 'environment', impact: 'blocking', phase: 'spawn', code: 'cli.args-too-long',
    });
    expect(startError.message).toContain('启动参数过长');
    expect(startError.message).toContain('cyberslots-browser');
    expect(startError.message).toMatch(/约 \d+ 字符/);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      'engine.codex',
      'engine spawn failed: argv too long',
      expect.objectContaining({ command: 'codex.exe', argChars: expect.any(Number), mcpServers: ['cyberslots-browser'] }),
      error,
    );
    await adapter.dispose();
  });

  it("异步 'error'：initialize 失败同样归因 args-too-long，不再退成 cli.not-found", async () => {
    const child = new FakeChild();
    mocks.spawn.mockReturnValue(child);
    const adapter = new CodexAdapter({ cwd: '.' }, () => undefined);
    const starting = adapter.start();
    child.emit('error', Object.assign(new Error('spawn ENAMETOOLONG'), { code: 'ENAMETOOLONG' }));

    let thrown: unknown;
    try {
      await starting;
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(EngineStartError);
    expect(mocks.isolate).toHaveBeenCalledWith({ pid: 1234, kind: 'engine-session', tag: 'codex' });
    expect((thrown as EngineStartError).detail.code).toBe('cli.args-too-long');
    expect((thrown as EngineStartError).message).toContain('启动参数过长');
    expect((thrown as EngineStartError).message).not.toContain('spawn ENAMETOOLONG');
    await adapter.dispose();
  });

  it('普通同步 ENOENT 仍保留原 cli.not-found 归因', async () => {
    mocks.spawn.mockImplementation(() => {
      throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
    });
    const adapter = new CodexAdapter({ cwd: '.' }, () => undefined);

    let thrown: unknown;
    try {
      await adapter.start();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(EngineStartError);
    expect((thrown as EngineStartError).detail.code).toBe('cli.not-found');
    expect((thrown as EngineStartError).message).toContain('spawn codex ENOENT');
    await adapter.dispose();
  });
});
