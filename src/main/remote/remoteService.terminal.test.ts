import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  // enabled() 判定链含 isSecretStorageAvailable() —— mock 成可用。
  safeStorage: { isEncryptionAvailable: () => true },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RemoteSettings, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { REMOTE_TERMINAL_PREFIX, remoteTerminalKey } from './rpcHandler';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import type { RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function meta(partial: Partial<SessionMeta>): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: 'C:\\work',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...partial,
  };
}

function settingsStore(remote: RemoteSettings): SettingsStore {
  let cur: { remote: RemoteSettings } = { remote };
  return {
    get: () => cur,
    set: (patch: Partial<{ remote: RemoteSettings }>) => {
      cur = { ...cur, ...patch };
      return cur;
    },
  } as unknown as SettingsStore;
}

/** TerminalService 假身：记录全部调用；disposeWhere 按真实语义遍历存活 key。 */
class FakeTerminal {
  created: { id: string; cwd: string }[] = [];
  inputs: { id: string; data: string }[] = [];
  resized: { id: string; cols: number; rows: number }[] = [];
  disposed: string[] = [];
  tap: ((id: string, data: string) => void) | undefined;
  private live = new Set<string>();
  private owners = new Map<string, string>();
  replay = '';

  create(id: string, cwd: string, owner?: string): string {
    this.created.push({ id, cwd });
    this.live.add(id);
    if (owner) this.owners.set(id, owner);
    return this.replay;
  }
  input(id: string, data: string): void {
    this.inputs.push({ id, data });
  }
  resize(id: string, cols: number, rows: number): void {
    this.resized.push({ id, cols, rows });
  }
  dispose(id: string): void {
    this.disposed.push(id);
    this.live.delete(id);
    this.owners.delete(id);
  }
  disposeWhere(pred: (id: string) => boolean): string[] {
    const removed: string[] = [];
    for (const id of [...this.live]) {
      if (!pred(id)) continue;
      this.dispose(id);
      removed.push(id);
    }
    return removed;
  }
  setRemoteTap(tap: ((id: string, data: string) => void) | undefined): void {
    this.tap = tap;
  }
  has(id: string): boolean {
    return this.live.has(id);
  }
  replayOf(id: string): string | undefined {
    return this.live.has(id) ? this.replay : undefined;
  }
  ownerOf(id: string): string | undefined {
    return this.owners.get(id);
  }
  listByOwner(owner: string): { id: string; cwd: string }[] {
    return [...this.live]
      .filter((id) => this.owners.get(id) === owner)
      .map((id) => ({ id, cwd: 'C:\\work' }));
  }
}

function makeService(metas: SessionMeta[], opts?: { noTerminal?: boolean }): { svc: RemoteService; term: FakeTerminal } {
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: 'enc-stub',
    devices: [],
    deviceTrustHours: 168,
  };
  const term = new FakeTerminal();
  const deps: RemoteServiceDeps = {
    settings: settingsStore(remote),
    sessions: { list: () => metas } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
    ...(opts?.noTerminal ? {} : { terminal: term as unknown as NonNullable<RemoteServiceDeps['terminal']> }),
  };
  return { svc: new RemoteService(deps, () => undefined), term };
}

async function codeOf(p: Promise<unknown>): Promise<number | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return (err as { code?: number }).code;
  }
}

describe('远程终端 RPC', () => {
  it('terminal.open：key = remote:<sessionId>，cwd = 会话工作目录，带尺寸即 resize', async () => {
    const { svc, term } = makeService([meta({})]);
    term.replay = 'REPLAY';
    const r = (await svc.rpc.handle('terminal.open', { sessionId: 's1', cols: 120, rows: 30 }, ctx)) as { replay: string };
    expect(r.replay).toBe('REPLAY');
    expect(term.created).toEqual([{ id: 'remote:s1', cwd: 'C:\\work' }]);
    expect(term.resized).toEqual([{ id: 'remote:s1', cols: 120, rows: 30 }]);
    svc.dispose();
  });

  it('terminal.open：会话不存在 → 4004；无 terminal dep → -32603', async () => {
    const { svc } = makeService([meta({})]);
    expect(await codeOf(svc.rpc.handle('terminal.open', { sessionId: 'ghost' }, ctx))).toBe(4004);
    svc.dispose();

    const bare = makeService([meta({})], { noTerminal: true });
    expect(await codeOf(bare.svc.rpc.handle('terminal.open', { sessionId: 's1' }, ctx))).toBe(-32603);
    bare.svc.dispose();
  });

  it('terminal.input/resize/dispose 转发到正确 key；非法参数 -32602', async () => {
    const { svc, term } = makeService([meta({})]);
    await svc.rpc.handle('terminal.input', { sessionId: 's1', data: 'ls\r' }, ctx);
    expect(term.inputs).toEqual([{ id: 'remote:s1', data: 'ls\r' }]);
    expect(await codeOf(svc.rpc.handle('terminal.input', { sessionId: 's1' }, ctx))).toBe(-32602);

    await svc.rpc.handle('terminal.resize', { sessionId: 's1', cols: 100, rows: 40 }, ctx);
    expect(term.resized).toEqual([{ id: 'remote:s1', cols: 100, rows: 40 }]);
    expect(await codeOf(svc.rpc.handle('terminal.resize', { sessionId: 's1', cols: 0, rows: 40 }, ctx))).toBe(-32602);

    await svc.rpc.handle('terminal.dispose', { sessionId: 's1' }, ctx);
    expect(term.disposed).toEqual(['remote:s1']);
    svc.dispose();
  });

  it('remoteTerminalKey 前缀与桌面 tab uuid 隔离', () => {
    expect(remoteTerminalKey('s1')).toBe(`${REMOTE_TERMINAL_PREFIX}s1`);
    expect(REMOTE_TERMINAL_PREFIX).toBe('remote:');
  });
});

describe('远程终端输出攒批', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function connectedSvc(metas: SessionMeta[]): { svc: RemoteService; term: FakeTerminal; pushes: { method: string; params: unknown }[] } {
    const { svc, term } = makeService(metas);
    (svc as unknown as { legs: Map<string, { connected: boolean; dispose: () => void }> }).legs.set('test-leg', { connected: true, dispose: () => undefined });
    const pushes: { method: string; params: unknown }[] = [];
    (svc as unknown as { push: (m: string, p: unknown) => void }).push = (method, params) => pushes.push({ method, params });
    return { svc, term, pushes };
  }

  it('同窗口 chunk 合并成一条 terminal.data；桌面 tab（uuid key）不转发', () => {
    const { svc, pushes } = connectedSvc([meta({})]);
    const tap = (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.bind(svc);
    tap('remote:s1', 'a');
    tap('remote:s1', 'b');
    tap('desktop-uuid', 'x');
    vi.advanceTimersByTime(200);
    expect(pushes).toEqual([{ method: 'terminal.data', params: { sessionId: 's1', data: 'ab' } }]);
    svc.dispose();
  });

  it('断线期输出直接丢（connected=false 不入栈）', () => {
    const { svc, pushes } = connectedSvc([meta({})]);
    (svc as unknown as { legs: Map<string, unknown> }).legs.clear();
    (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.call(svc, 'remote:s1', 'a');
    vi.advanceTimersByTime(200);
    expect(pushes).toEqual([]);
    svc.dispose();
  });

  it('会话删除对账：回收 remote:<已删会话> PTY，存活会话与桌面 tab 不动', () => {
    const { svc, term } = connectedSvc([meta({ id: 's2' })]);
    // 台账里只剩 s2；PTY 侧残留 s1（已删）/s2（存活）/桌面 tab。
    term.create('remote:s1', 'C:\\work');
    term.create('remote:s2', 'C:\\work');
    term.create('desktop-uuid', 'C:\\work');
    term.disposed.length = 0;
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(term.disposed).toEqual(['remote:s1']);
    svc.dispose();
  });
});

describe('桌面终端只读查看（attach 模型）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function connectedSvc(metas: SessionMeta[]): { svc: RemoteService; term: FakeTerminal; pushes: { method: string; params: unknown }[] } {
    const { svc, term } = makeService(metas);
    (svc as unknown as { legs: Map<string, { connected: boolean; dispose: () => void }> }).legs.set('test-leg', { connected: true, dispose: () => undefined });
    const pushes: { method: string; params: unknown }[] = [];
    (svc as unknown as { push: (m: string, p: unknown) => void }).push = (method, params) => pushes.push({ method, params });
    return { svc, term, pushes };
  }

  it('terminal.list 只列本会话名下桌面 tab（remote: 终端无 owner 天然排除）', async () => {
    const { svc, term } = connectedSvc([meta({}), meta({ id: 's2' })]);
    term.create('uuid-a', 'C:\\work', 's1');
    term.create('uuid-b', 'C:\\work', 's2');
    term.create('remote:s1', 'C:\\work');
    const r = (await svc.rpc.handle('terminal.list', { sessionId: 's1' }, ctx)) as { terminals: { id: string }[] };
    expect(r.terminals).toEqual([{ id: 'uuid-a', cwd: 'C:\\work' }]);
    svc.dispose();
  });

  it('terminal.attach 归属守卫：remote: 前缀 / 他人会话 / 不存在一律 4004', async () => {
    const { svc, term } = connectedSvc([meta({}), meta({ id: 's2' })]);
    term.create('uuid-b', 'C:\\work', 's2');
    term.create('remote:s1', 'C:\\work');
    expect(await codeOf(svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'remote:s1' }, ctx))).toBe(4004);
    expect(await codeOf(svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'uuid-b' }, ctx))).toBe(4004);
    expect(await codeOf(svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'ghost' }, ctx))).toBe(4004);
    svc.dispose();
  });

  it('attach 后桌面 PTY 输出带 terminalId 转发；detach 即止', async () => {
    const { svc, term, pushes } = connectedSvc([meta({})]);
    term.create('uuid-a', 'C:\\work', 's1');
    term.replay = 'DESK';
    const r = (await svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'uuid-a' }, ctx)) as { replay: string };
    expect(r.replay).toBe('DESK');

    const tap = (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.bind(svc);
    tap('uuid-a', 'hello');
    vi.advanceTimersByTime(200);
    expect(pushes).toEqual([{ method: 'terminal.data', params: { sessionId: 's1', terminalId: 'uuid-a', data: 'hello' } }]);

    await svc.rpc.handle('terminal.detach', { sessionId: 's1', terminalId: 'uuid-a' }, ctx);
    tap('uuid-a', 'more');
    vi.advanceTimersByTime(200);
    expect(pushes).toHaveLength(1);
    svc.dispose();
  });

  it('对账摘除死附着：PTY 已死（桌面关 tab）后不再转发', async () => {
    const { svc, term, pushes } = connectedSvc([meta({})]);
    term.create('uuid-a', 'C:\\work', 's1');
    await svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'uuid-a' }, ctx);
    term.dispose('uuid-a'); // 桌面关 tab
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);

    (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.call(svc, 'uuid-a', 'x');
    vi.advanceTimersByTime(200);
    expect(pushes.filter((p) => p.method === 'terminal.data')).toEqual([]);
    svc.dispose();
  });
});
