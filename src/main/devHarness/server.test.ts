import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { createDomainEventBus } from '../app/domainEventBus';
import { startDevHarnessServer, type DevHarnessServer } from './server';
import type { DevHarnessPorts, HarnessInstanceInfo } from './types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cs-harness-server-test' },
  ipcMain: { handle: vi.fn() },
}));

let root = '';
let server: DevHarnessServer | undefined;
let ports: DevHarnessPorts;
let defaultAppDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  defaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
  Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
  vi.stubEnv('CS_TEST_HARNESS', '1');
  vi.stubEnv('HMR_OFF', '1');
  root = mkdtempSync(join(tmpdir(), 'cs-harness-server-'));
  const home = join(root, 'home');
  for (const [key, value] of Object.entries({
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
    TMPDIR: join(home, 'tmp'),
    CS_USER_DATA_DIR: join(root, 'userdata'),
    CODEX_HOME: join(root, 'engine-homes', 'codex'),
    CLAUDE_CONFIG_DIR: join(root, 'engine-homes', 'claude'),
    KIMI_CODE_HOME: join(root, 'engine-homes', 'kimi'),
    PI_CODING_AGENT_DIR: join(root, 'engine-homes', 'pi'),
    OPENCODE_CONFIG_DIR: join(root, 'engine-homes', 'opencode', 'config'),
    DSH_HOME: join(root, 'engine-homes', 'dsh'),
    GEMINI_HOME: join(root, 'engine-homes', 'antigravity'),
  })) vi.stubEnv(key, value);
  ports = {
    bootId: 'boot-test',
    processStartedAt: 100,
    appReadyAt: 200,
    packaged: false,
    profileDir: root,
    sandboxDir: join(root, 'sandboxes'),
    userDataDir: join(root, 'userdata'),
    cdpPort: 9222,
    sessions: {
      flushMessageWrites: vi.fn(async () => undefined),
      persistMetasOrThrow: vi.fn(async () => undefined),
      metaOf: vi.fn((): SessionMeta => ({
        id: 's-1',
        engine: 'kimi',
        title: 'Harness',
        cwd: join(root, 'sandboxes'),
        chatMode: 'work',
        modelId: 'synthetic',
        permissionMode: 'default',
        planMode: false,
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      })),
      hasPendingWork: vi.fn(() => false),
      outboxList: vi.fn(() => []),
      backgroundTasksSnapshot: vi.fn(() => null),
      getMessages: vi.fn(() => []),
      list: vi.fn(() => []),
    },
    domainBus: createDomainEventBus(),
    mainWindow: () => undefined,
    collectMainPerfSample: () => ({
      heapUsedMb: 1,
      oldSpaceMb: 1,
      largeObjectMb: 0,
      processCount: 1,
      processByType: { browser: 1 },
      processCpuPercent: 0,
      processMemoryMb: 1,
    }),
    compatAuditSnapshot: () => ({ engines: {}, logFile: '' }),
    managedChildPids: () => [],
    requestQuit: vi.fn(),
  };
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (defaultAppDescriptor) Object.defineProperty(process, 'defaultApp', defaultAppDescriptor);
  else Reflect.deleteProperty(process, 'defaultApp');
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function start(): Promise<HarnessInstanceInfo> {
  server = await startDevHarnessServer(ports);
  expect(server).toBeDefined();
  return JSON.parse(readFileSync(join(root, 'instance.json'), 'utf8')) as HarnessInstanceInfo;
}

function url(info: HarnessInstanceInfo, path: string): string {
  return `http://127.0.0.1:${info.harnessPort}${path}`;
}

function headers(info: HarnessInstanceInfo): Record<string, string> {
  return { authorization: `Bearer ${info.token}` };
}

describe('DevHarnessServer HTTP 契约', () => {
  it('严格鉴权并回报真实隔离目录与启动状态', async () => {
    const info = await start();
    const healthUrl = url(info, '/health');
    expect((await fetch(healthUrl)).status).toBe(401);
    expect((await fetch(healthUrl, { headers: { ...headers(info), origin: 'null' } })).status).toBe(401);
    const response = await fetch(healthUrl, { headers: headers(info) });
    expect(response.status).toBe(200);
    const health = await response.json() as { identity: string };
    expect(health).toMatchObject({
      bootId: 'boot-test',
      pid: process.pid,
      identity: expect.any(String),
      canonicalUserData: expect.stringContaining('cs-harness-server-'),
      profileDir: root,
      sandboxDir: join(root, 'sandboxes'),
      mainReady: true,
      rendererReady: false,
      windowVisible: false,
      windowMinimized: false,
      hmr: false,
      headless: false,
      ports: { harness: info.harnessPort, cdp: 9222 },
      perfLoggingEnabled: { main: true },
    });
    expect(health.identity.length).toBeGreaterThan(0);
  });

  it('settle 先等真实写链，再汇总后台与队列状态', async () => {
    const info = await start();
    const response = await fetch(url(info, '/session/settle'), {
      method: 'POST',
      headers: { ...headers(info), 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-1' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ settled: false, reason: 'background-unknown', backgroundLedger: 'null', activeBackground: 0 });
    expect(ports.sessions.flushMessageWrites).toHaveBeenCalledWith('s-1');
    expect(ports.sessions.persistMetasOrThrow).toHaveBeenCalledTimes(1);
  });

  it('meta 严格写盘失败不返回 settled，turnId 非法形状显式拒绝', async () => {
    ports.sessions.backgroundTasksSnapshot = vi.fn(() => ({ tasks: [] } as never));
    ports.sessions.persistMetasOrThrow = vi.fn(async () => {
      throw new Error('meta write failed');
    });
    const info = await start();
    const failed = await fetch(url(info, '/session/settle'), {
      method: 'POST',
      headers: { ...headers(info), 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-1' }),
    });
    expect(failed.status).toBe(400);
    expect(await failed.json()).toMatchObject({ error: 'meta write failed' });
    for (const turnId of ['2', 0, -1, 1.5]) {
      const invalid = await fetch(url(info, '/session/settle'), {
        method: 'POST',
        headers: { ...headers(info), 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-1', turnId }),
      });
      expect(invalid.status).toBe(400);
    }
  });

  it('settle 只认明确空后台与真实 turn_end，未知 turnId 不假绑定', async () => {
    ports.sessions.backgroundTasksSnapshot = vi.fn(() => ({ tasks: [] } as never));
    ports.sessions.getMessages = vi.fn(() => [{ kind: 'turn_end', turnId: 7 } as never]);
    const info = await start();
    const settled = await (await fetch(url(info, '/session/settle'), {
      method: 'POST',
      headers: { ...headers(info), 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-1', turnId: 7 }),
    })).json();
    expect(settled).toMatchObject({ settled: true, matchedTurnId: 7 });
    const missing = await (await fetch(url(info, '/session/settle'), {
      method: 'POST',
      headers: { ...headers(info), 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-1', turnId: 999 }),
    })).json() as { matchedTurnId?: number };
    expect(missing).toMatchObject({ settled: false, reason: 'turn-mismatch' });
    expect(missing.matchedTurnId).toBeUndefined();
  });

  it('跨 boot 游标显式 reset，run 租约不一致的 mark 被拒绝', async () => {
    const info = await start();
    const ring = await (await fetch(url(info, '/events/ring?since=old-boot:2'), { headers: headers(info) })).json();
    expect(ring).toMatchObject({ gap: true, reset: true, events: [] });
    const run = await fetch(url(info, '/trace/run'), {
      method: 'POST',
      headers: { ...headers(info), 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'run-1' }),
    });
    expect(run.status).toBe(200);
    const mark = await fetch(url(info, '/trace/mark'), {
      method: 'POST',
      headers: { ...headers(info), 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'other-run', name: 'x' }),
    });
    expect(mark.status).toBe(409);
  });

  it('renderer hook 返回 null 时 flush 不残留 ACK 定时器或未处理拒绝', async () => {
    vi.useFakeTimers();
    try {
      ports.mainWindow = () => ({
        isDestroyed: () => false,
        webContents: { executeJavaScript: vi.fn(async () => null) },
      } as never);
      const info = await start();
      const response = await fetch(url(info, '/logs/flush'), { method: 'POST', headers: headers(info) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ renderer: { degraded: 'renderer-hook-unavailable' } });
      await vi.advanceTimersByTimeAsync(5000);
      expect((Reflect.get(server!, 'pendingAcks') as Map<string, unknown>).size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('无渲染 Hook 时 flush 如实 degraded，不伪造 ACK', async () => {
    const info = await start();
    const response = await fetch(url(info, '/logs/flush'), { method: 'POST', headers: headers(info) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      renderer: { degraded: 'window-unavailable' },
      mobile: { unavailable: true },
    });
  });
});
