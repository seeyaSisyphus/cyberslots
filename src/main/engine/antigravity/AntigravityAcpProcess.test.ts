import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createAntigravityAcpProcess } from './AntigravityAcpProcess';
import { probeAntigravityAcp } from './probeAntigravityAcp';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const initialize = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
    _meta: { antigravity: { systemPrompt: { append: true } } },
  },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
  authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
};

function fakeAgent(sourceBody: string): string {
  return `
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\\n');
    if (index < 0) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    ${sourceBody}
  }
});
process.stdin.resume();
`;
}

function fixture(sourceBody: string): { dir: string; script: string; resolveSpawn: () => { command: string; args: string[]; label: string; installType: 'native' } } {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-fake-'));
  dirs.push(dir);
  const script = join(dir, 'agent.cjs');
  writeFileSync(script, fakeAgent(sourceBody));
  return {
    dir,
    script,
    resolveSpawn: () => ({ command: process.execPath, args: [script], label: 'fake agy', installType: 'native' }),
  };
}

const respondInitialize = `
if (message.method === 'initialize') {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: ${JSON.stringify(initialize)} }) + '\\n');
}
`;

describe('AntigravityAcpProcess + probeAntigravityAcp', () => {
  it('真实 stdio 握手后把 -32000 归为未登录，并等待进程退出', async () => {
    const fake = fixture(`${respondInitialize}
      if (message.method === 'session/new') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Authentication required' } }) + '\\n');
      }
    `);
    let exited = false;
    const result = await probeAntigravityAcp({
      cwd: fake.dir,
      resolveSpawn: fake.resolveSpawn,
      createProcess: (options) => createAntigravityAcpProcess({ ...options, onExit: () => { exited = true; } }),
    });
    expect(result.status).toBe('auth-required');
    expect(result.initialize.agentVersion).toBe('1.5.3');
    expect(result.initialize.capabilities.sessions.fork).toBe(false);
    expect(exited).toBe(true);
  });

  it('已登录形态返回会话元数据，并在销毁进程前关闭探针会话', async () => {
    const fake = fixture(`${respondInitialize}
      if (message.method === 'session/new') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'session-1' } }) + '\\n');
      }
      if (message.method === 'session/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessions: [{ sessionId: 'session-1', cwd: process.cwd(), title: 'Probe' }] } }) + '\\n');
      }
      if (message.method === 'session/close') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n');
      }
    `);
    const result = await probeAntigravityAcp({ cwd: fake.dir, resolveSpawn: fake.resolveSpawn });
    expect(result.status).toBe('session-created');
    if (result.status === 'session-created') {
      expect(result.session.sessionId).toBe('session-1');
      expect(result.sessions).toEqual([{ sessionId: 'session-1', cwd: fake.dir, title: 'Probe' }]);
    }
  });

  it('只探测 initialize 时不创建会话', async () => {
    const fake = fixture(`${respondInitialize}
      throw new Error('unexpected method ' + message.method);
    `);
    const result = await probeAntigravityAcp({ cwd: fake.dir, resolveSpawn: fake.resolveSpawn, createSession: false });
    expect(result.status).toBe('initialized');
  });

  it('session/new 的非认证错误不被误报为未登录', async () => {
    const fake = fixture(`${respondInitialize}
      if (message.method === 'session/new') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Caller does not have required permission' } }) + '\\n');
      }
    `);
    const phases: string[] = [];
    await expect(probeAntigravityAcp({
      cwd: fake.dir,
      resolveSpawn: fake.resolveSpawn,
      onError: (phase) => phases.push(phase),
    })).rejects.toThrow('Caller does not have required permission');
    expect(phases).toEqual(['session/new']);
  });

  it('session/close 失败保留准确相位，不重复记成 session/new', async () => {
    const fake = fixture(`${respondInitialize}
      if (message.method === 'session/new') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'session-1' } }) + '\\n');
      }
      if (message.method === 'session/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessions: [] } }) + '\\n');
      }
      if (message.method === 'session/close') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'close rejected' } }) + '\\n');
      }
    `);
    const phases: string[] = [];
    await expect(probeAntigravityAcp({
      cwd: fake.dir,
      resolveSpawn: fake.resolveSpawn,
      onError: (phase) => phases.push(phase),
    })).rejects.toThrow('close rejected');
    expect(phases).toEqual(['session/close']);
  });

  it('tap 只读透传原始 NDJSON 分片（录制器接缝），不改变握手结果', async () => {
    const fake = fixture(respondInitialize);
    const written: string[] = [];
    const read: string[] = [];
    const result = await probeAntigravityAcp({
      cwd: fake.dir,
      resolveSpawn: fake.resolveSpawn,
      createSession: false,
      createProcess: (options) =>
        createAntigravityAcpProcess({
          ...options,
          tap: {
            onWrite: (chunk) => written.push(Buffer.from(chunk).toString('utf8')),
            onRead: (chunk) => read.push(Buffer.from(chunk).toString('utf8')),
          },
        }),
    });
    expect(result.status).toBe('initialized');
    expect(written.join('')).toContain('initialize');
    expect(read.join('')).toContain('agentInfo');
  });

  it('握手超时与协议畸形都显式报错，并完成进程清理', async () => {
    const silent = fixture('void message;');
    const phases: string[] = [];
    await expect(probeAntigravityAcp({
      cwd: silent.dir,
      resolveSpawn: silent.resolveSpawn,
      requestTimeoutMs: 100,
      onError: (phase) => phases.push(phase),
    })).rejects.toThrow('timed out');
    expect(phases).toEqual(['initialize']);

    const malformed = fixture(`
      if (message.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 'one' } }) + '\\n');
      }
    `);
    await expect(probeAntigravityAcp({ cwd: malformed.dir, resolveSpawn: malformed.resolveSpawn }))
      .rejects.toThrow('protocolVersion must be an integer');
  });
});
