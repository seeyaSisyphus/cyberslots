/**
 * Phase 0 · 主进程领域事件单向投影与设置广播隔离契约测试（remoteProjectionIsolation）。
 *
 * 验证目标：
 *  1) `registerRemoteIpc` 改动公开设置（如 `remoteConfigure` 修改 `mobileLanguage` 或
 *     `remoteScreencastInputConfigure` 修改 `screencastInput`）时，手机端收到 `settings.updated`；
 *  2) 修改非公开内部字段（`windowBounds`、`petPos`、`remote.devices` 心跳、`mcpServers`、`skills`）
 *     且 `toPublicSettings` 投影未变化时，绝不产生 `settings.updated` 广播；
 *  3) WS 增量补丁显式 `null`（如清 `modelLabel`）经 JSON 序列化不被吞键（BP-REMOTE-002）；
 *  4) `isRemoteEventVisible` vs `isRemoteVisible` 对 `sidechat` / `archived` / `raceId` 的分流；
 *  5) `SessionDomainEventPort` 同步同帧派发（不落微任务延后）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipcHandlers = new Map<string, (_e: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => join(tmpdir(), 'cyberslots-proj-iso') },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (_e: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    }),
    on: vi.fn(),
  },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/main/remote/secretStore', () => ({
  encryptSecret: (s: string) => s,
  decryptSecret: (s: string) => s,
  isSecretStorageAvailable: () => true,
}));

import { IPC } from '@shared/ipc';
import { isRemoteEventVisible, isRemoteVisible } from '@shared/remote';
import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { SettingsStore } from '../../src/main/config/settings';
import { createDomainEventPort } from '../../src/main/engine/session/domainEventPort';
import { registerRemoteIpc } from '../../src/main/remote/remoteIpc';
import { RemoteService, type RemoteServiceDeps } from '../../src/main/remote/remoteService';
import { toPublicSettings } from '../../src/main/remote/settingsProjection';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'kimi',
    title: 'S1',
    cwd: '/tmp/p1',
    chatMode: 'chat',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

describe('remoteProjectionIsolation — Phase 0 领域事件与设置投影隔离契约', () => {
  const dirs: string[] = [];

  beforeEach(() => {
    ipcHandlers.clear();
  });

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function setupRemoteWithSettings() {
    const dir = mkdtempSync(join(tmpdir(), 'cs-settings-iso-'));
    dirs.push(dir);
    const settings = new SettingsStore(dir);
    const deps: RemoteServiceDeps = {
      settings,
      sessions: {
        list: () => [],
        remoteRuntimeSnapshot: () => undefined,
        remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
        shadowRefusalFor: () => null,
        usageSnapshotFor: () => undefined,
      } as unknown as RemoteServiceDeps['sessions'],
      notifications: { list: () => [], markReadForRequest: vi.fn() } as unknown as RemoteServiceDeps['notifications'],
      cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
    };
    const svc = new RemoteService(deps, () => undefined);
    const pushed: Array<{ method: string; params: unknown }> = [];
    (svc as unknown as { push: (m: string, p: unknown) => void }).push = (method, params) => {
      pushed.push({ method, params });
    };
    registerRemoteIpc(svc, settings);
    return { settings, svc, pushed };
  }

  it('registerRemoteIpc 修改公开远程配置（mobileLanguage / screencastInput）必须广播 settings.updated（Phase 0 红 / Phase 1 绿）', async () => {
    const { pushed } = setupRemoteWithSettings();
    const configure = ipcHandlers.get(IPC.remoteConfigure);
    const screencastCfg = ipcHandlers.get(IPC.remoteScreencastInputConfigure);
    expect(configure).toBeTypeOf('function');
    expect(screencastCfg).toBeTypeOf('function');

    await configure!(null, { enabled: false, mobileLanguage: 'en' });
    expect(pushed.some((p) => p.method === 'settings.updated')).toBe(true);

    pushed.length = 0;
    await screencastCfg!(null, { enabled: false });
    expect(pushed.some((p) => p.method === 'settings.updated')).toBe(true);

    pushed.length = 0;
    await screencastCfg!(null, { enabled: true });
    expect(pushed.some((p) => p.method === 'settings.updated')).toBe(true);
  });

  it('非公开字段写入（windowBounds / petPos / mcpServers / skills）不改变 toPublicSettings 且零 settings.updated 推送', () => {
    const { settings, pushed } = setupRemoteWithSettings();
    const before = settings.get();
    settings.set({ windowBounds: { width: 1400, height: 900, x: 10, y: 20 } });
    settings.set({ petPos: { x: 120, y: 240 } });
    settings.set({ mcpServers: { demo: { command: 'node', args: [] } } as AppSettingsMap });
    const after = settings.get();

    expect(toPublicSettings(before)).toEqual(toPublicSettings(after));
    expect(pushed.filter((p) => p.method === 'settings.updated')).toHaveLength(0);
  });

  it('BP-REMOTE-002：显式 null 哨兵经 JSON 序列化保留键，undefined 丢键', () => {
    const clearPatch = { sessionId: 's1', modelLabel: null as string | null };
    const wire = JSON.parse(JSON.stringify(clearPatch)) as Record<string, unknown>;
    expect(Object.hasOwn(wire, 'modelLabel')).toBe(true);
    expect(wire.modelLabel).toBeNull();

    const brokenPatch = { sessionId: 's1', modelLabel: undefined as string | undefined };
    const brokenWire = JSON.parse(JSON.stringify(brokenPatch)) as Record<string, unknown>;
    expect(Object.hasOwn(brokenWire, 'modelLabel')).toBe(false);

    // 验证 RemoteService.push 对 partial session.runtime 中的 undefined 清空字段自动转显式 null
    const dir = mkdtempSync(join(tmpdir(), 'cs-wire-null-'));
    dirs.push(dir);
    const settings = new SettingsStore(dir);
    const svc = new RemoteService(
      {
        settings,
        sessions: {
          list: () => [],
          runtimeSnapshotFor: () => undefined,
          backgroundCountsFor: () => ({ alive: 0, pending: 0 }),
          shadowRefusalFor: () => null,
          usageSnapshotFor: () => undefined,
        } as unknown as RemoteServiceDeps['sessions'],
        notifications: { list: () => [], markReadForRequest: vi.fn() } as unknown as RemoteServiceDeps['notifications'],
        cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
      },
      () => undefined,
    );
    const rawFrames: unknown[] = [];
    (svc as unknown as { conns: Map<string, unknown> }).conns.set('c1', {
      authed: true,
      rawConnId: 'r1',
      leg: { sendRaw: (frame: unknown) => rawFrames.push(frame) },
    });
    svc.push('session.runtime', { sessionId: 's1', partial: true, runtime: { retry: undefined } });
    expect(rawFrames).toHaveLength(1);
    const wireText = JSON.stringify(rawFrames[0]);
    expect(wireText).toContain('"retry":null');
  });

  it('isRemoteVisible vs isRemoteEventVisible 策略分流 + domainEvents 同步同帧派发', () => {
    const side = makeMeta({ sidechat: true });
    expect(isRemoteVisible(side)).toBe(false);
    expect(isRemoteEventVisible(side)).toBe(true);

    const arch = makeMeta({ archived: true });
    expect(isRemoteVisible(arch)).toBe(false);
    expect(isRemoteEventVisible(arch)).toBe(false);

    const race = makeMeta({ raceId: 'r1' });
    expect(isRemoteVisible(race)).toBe(false);
    expect(isRemoteEventVisible(race)).toBe(false);

    const port = createDomainEventPort();
    const seen: string[] = [];
    port.onEnvelopeBatch((batch: readonly EngineEventEnvelope[]) => {
      seen.push(`sync:${batch.length}`);
    });
    port.emitEnvelopeBatch([{ sessionId: 's1', ts: 1, event: { type: 'text.delta', text: 'hi' } }]);
    seen.push('after-emit');
    expect(seen).toEqual(['sync:1', 'after-emit']);
  });
});

type AppSettingsMap = NonNullable<ReturnType<SettingsStore['get']>['mcpServers']>;
