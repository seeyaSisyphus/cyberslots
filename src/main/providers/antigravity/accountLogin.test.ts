import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AntigravityLoginView } from '@shared/antigravity';

import type { AntigravityAccountEnvironment } from './accountEnvironment';
import {
  authorizationCodeFromInput,
  startAntigravityLogin,
  type AntigravityLoginProcess,
} from './accountLogin';
import { createFakeLoginCli, type FakeLoginCli } from './fixtures/fakeLoginCli';

const logins: AntigravityLoginProcess[] = [];
const fakeClis: FakeLoginCli[] = [];

afterEach(async () => {
  await Promise.allSettled(logins.splice(0).map((login) => login.cancel()));
  for (const cli of fakeClis.splice(0)) cli.cleanup();
});

function fakeCli(options?: Parameters<typeof createFakeLoginCli>[0]): FakeLoginCli {
  const cli = createFakeLoginCli(options);
  fakeClis.push(cli);
  return cli;
}

function account(): AntigravityAccountEnvironment {
  return { slot: 2, isolated: true, credentialIsolated: true, acpArgs: ['acp'], catalogKey: 'fake#account-2', env: { ...process.env } };
}

function start(cli: FakeLoginCli, hooks: { onState?: (state: AntigravityLoginView) => void; onSuccess?: () => Promise<void> } = {}) {
  const login = startAntigravityLogin({
    account: account(),
    cliPath: cli.cliPath,
    onState: hooks.onState ?? (() => undefined),
    onSuccess: hooks.onSuccess ?? (async () => undefined),
  });
  logins.push(login);
  return login;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const startAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startAt > timeoutMs) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// fake CLI 先创建 pids.json 再写入内容：Windows 上 existsSync 可早于写入完成观察到空文件，
// 直接 readFileSync + JSON.parse 会撞 `Unexpected end of JSON input`（CI 分片 4/4 实证）。
async function waitForJson<T>(filePath: string, timeoutMs = 3_000): Promise<T> {
  let parsed: T | undefined;
  await waitFor(() => {
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8')) as T;
      return true;
    } catch {
      return false;
    }
  }, timeoutMs);
  return parsed as T;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('authorizationCodeFromInput', () => {
  it('接受授权码原文与 localhost / 127.0.0.1 / [::1] 三种完整回调', () => {
    expect(authorizationCodeFromInput('FAKE_AUTH_CODE')).toBe('FAKE_AUTH_CODE');
    expect(authorizationCodeFromInput('  FAKE_AUTH_CODE  ')).toBe('FAKE_AUTH_CODE');
    expect(authorizationCodeFromInput('http://localhost:1456/oauth-callback?code=FAKE_LOCAL_CODE')).toBe('FAKE_LOCAL_CODE');
    expect(authorizationCodeFromInput('http://127.0.0.1:1456/oauth-callback?code=FAKE_LOOPBACK_CODE')).toBe('FAKE_LOOPBACK_CODE');
    expect(authorizationCodeFromInput('http://[::1]:1456/oauth-callback?code=FAKE_IPV6_CODE')).toBe('FAKE_IPV6_CODE');
    expect(authorizationCodeFromInput('http://localhost:1456/oauth-callback?code=FAKE%2BCODE')).toBe('FAKE+CODE');
  });

  it('拒绝非 localhost 网页地址、缺 code 的本地回调、换行与超长输入', () => {
    expect(() => authorizationCodeFromInput('https://accounts.google.com/o/oauth2/v2/auth?code=FAKE_CODE')).toThrow(
      /只接受 localhost/,
    );
    expect(() => authorizationCodeFromInput('https://evil.example/callback?code=FAKE_CODE')).toThrow(/只接受 localhost/);
    expect(() => authorizationCodeFromInput('http://localhost:1456/oauth-callback')).toThrow(/没有 code/);
    expect(() => authorizationCodeFromInput('')).toThrow(/完整/);
    expect(() => authorizationCodeFromInput(42)).toThrow(/完整/);
    expect(() => authorizationCodeFromInput('FAKE\nCODE')).toThrow(/完整/);
    expect(() => authorizationCodeFromInput('x'.repeat(8193))).toThrow(/完整/);
  });
});

describe('startAntigravityLogin（真实 Node fake CLI 子进程）', () => {
  it('已登录且无输出时 exit 0 也会结算 ready，不悬挂登录动作', async () => {
    const cli = fakeCli({ silentSuccess: true });
    let succeeded = false;
    const login = start(cli, { onSuccess: async () => { succeeded = true; } });
    await login.ready;
    expect(succeeded).toBe(true);
    expect(login.state.status).not.toBe('starting');
  });

  it('从 CLI 输出提取 accounts.google.com 授权 URL，状态进入 waiting-for-code', async () => {
    const cli = fakeCli({ exitAfterCode: false });
    const states: AntigravityLoginView[] = [];
    const login = start(cli, { onState: (state) => states.push(state) });
    await login.ready;
    expect(login.state.status).toBe('waiting-for-code');
    expect(login.state.authorizationUrl).toContain('https://accounts.google.com/');
    expect(login.state.authorizationUrl).toContain('client_id=FAKE_CLIENT_ID');
    expect(login.state.authorizationUrl).toContain('state=FAKE_STATE');
    expect(states.some((state) => state.status === 'waiting-for-code')).toBe(true);
    const args = readFileSync(cli.argsFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line) as string[]);
    expect(args[0]).toEqual(['acp', '--login']);
  });

  it('localhost 回调转成 code 写入 stdin；CLI 退出 0 后触发 onSuccess', async () => {
    const cli = fakeCli({ exitAfterCode: true });
    let succeeded = false;
    const login = start(cli, {
      onSuccess: async () => {
        succeeded = true;
      },
    });
    await login.ready;
    await login.submit('http://localhost:1456/oauth-callback?code=FAKE_CODE_123');
    await waitFor(() => succeeded);
    expect(readFileSync(cli.codeFile, 'utf8')).toBe('FAKE_CODE_123');
    expect(login.state.status).toBe('ready');
  });

  it('授权码原文也直接写入 stdin（不强制用户粘贴 URL）', async () => {
    const cli = fakeCli({ exitAfterCode: true });
    let succeeded = false;
    const login = start(cli, {
      onSuccess: async () => {
        succeeded = true;
      },
    });
    await login.ready;
    await login.submit('FAKE_RAW_CODE_456');
    await waitFor(() => succeeded);
    expect(readFileSync(cli.codeFile, 'utf8')).toBe('FAKE_RAW_CODE_456');
  });

  it('授权失败显示可操作的重试指引，不裸露 CLI 英文原文', async () => {
    const cli = fakeCli({ failAfterCode: 'Error: authentication failed or timed out' });
    const login = start(cli);
    await login.ready;
    await login.submit('STALE_CODE');
    await waitFor(() => login.state.status === 'error');
    expect(login.state.error).toContain('授权码无效、已使用或已过期');
    expect(login.state.error).toContain('重新点击“登录”');
    expect(login.state.error).not.toContain('authentication failed');
  });

  it('非 localhost 地址在写 stdin 前拒绝，CLI 收不到任何 code', async () => {
    const cli = fakeCli({ exitAfterCode: false });
    const login = start(cli);
    await login.ready;
    await expect(login.submit('https://evil.example/callback?code=FAKE_CODE')).rejects.toThrow(/只接受 localhost/);
    expect(existsSync(cli.codeFile)).toBe(false);
    await login.cancel();
  });

  it('cancel 终止进程树（直接子进程与孙进程都必须消失）', async () => {
    const cli = fakeCli({ spawnGrandchild: true, exitAfterCode: false });
    const login = start(cli);
    await login.ready;
    const pids = await waitForJson<{ self: number; grandchild: number }>(cli.pidsFile);
    try {
      await login.cancel();
      await waitFor(() => !isAlive(pids.self), 60_000);
      await waitFor(() => !isAlive(pids.grandchild), 60_000);
    } finally {
      if (isAlive(pids.grandchild)) {
        try {
          process.kill(pids.grandchild, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  });

  if (process.platform === 'linux') {
    it('Linux 登录时屏蔽 CLI 调用 xdg-open 弹出系统默认浏览器错误窗，且结束后清理临时垫片目录', async () => {
      const root = mkdtempSync(join(tmpdir(), 'agy-login-xdg-'));
      try {
        const binDir = join(root, 'bin');
        mkdirSync(binDir, { recursive: true });
        const markerFile = join(root, 'xdg-open-called.txt');
        const failingXdgOpen = join(binDir, 'xdg-open');
        writeFileSync(failingXdgOpen, `#!/bin/sh\necho "$1" > ${JSON.stringify(markerFile)}\nexit 1\n`, { mode: 0o755 });
        chmodSync(failingXdgOpen, 0o755);

        const cliPath = join(root, 'cli-calling-xdg.cjs');
        const pathCaptureFile = join(root, 'path.txt');
        const url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=FAKE_CLIENT_ID&state=FAKE_STATE';
        writeFileSync(
          cliPath,
          `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
fs.writeFileSync(${JSON.stringify(pathCaptureFile)}, process.env.PATH || '');
execFileSync('xdg-open', [${JSON.stringify(url)}]);
process.stdout.write(${JSON.stringify(url)} + '\\n');
process.stdin.resume();
setInterval(() => {}, 1000);
`,
          { mode: 0o755 },
        );
        chmodSync(cliPath, 0o755);

        const login = startAntigravityLogin({
          account: {
            slot: 1,
            isolated: false,
            credentialIsolated: true,
            acpArgs: ['acp'],
            catalogKey: 'fake#account-1',
            env: { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` },
          },
          cliPath,
          onState: () => undefined,
          onSuccess: async () => undefined,
        });
        logins.push(login);
        await login.ready;

        expect(login.state.status).toBe('waiting-for-code');
        expect(login.state.authorizationUrl).toBe(url);
        expect(existsSync(markerFile)).toBe(false);

        const capturedFirstPath = readFileSync(pathCaptureFile, 'utf8').split(delimiter)[0]!;
        expect(capturedFirstPath).not.toBe(binDir);
        expect(existsSync(capturedFirstPath)).toBe(true);

        await login.cancel();
        expect(existsSync(capturedFirstPath)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
