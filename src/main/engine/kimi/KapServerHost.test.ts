/**
 * KapServerHost 单元测试（2026-09-16）。
 *
 * 桩掉外部世界（child_process / CLI 解析 / fetch），被测的是**真身** host。
 * 锁两件事：
 *   1) 有统一子代理模型时 spawn env 打开实验开关，并在 server 起好后 PATCH 下发；
 *   2) 改回「跟随主模型」时必须**显式关开关**（env='0'）且不再 PATCH —— KAP 的
 *      config 是 merge 语义，早期版本写进 config.toml 的 [secondary_model] 无法用
 *      空对象清除，只有这个 env 能压过它。
 */

import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => process.env.TEMP ?? '/tmp' } }));
vi.mock('node:child_process', () => ({ spawn: state.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: vi.fn() }));
vi.mock('../npmGlobal', () => ({ newestNpmPackage: () => undefined }));
vi.mock('./resolveKimi', () => ({
  resolveKimiCli: () => ({ command: 'kimi', args: ['web', '--no-open', '--log-level', 'error'] }),
  kimiSpawnEnv: () => ({} as Record<string, string>),
}));

import { KapServerHost } from './KapServerHost';

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  killed: boolean;
  kill: () => void;
  stdout: EventEmitter & { setEncoding: () => void };
  stderr: EventEmitter & { setEncoding: () => void };
}

function fakeChild(port: number, token: string): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 5150;
  child.exitCode = null;
  child.killed = false;
  child.kill = vi.fn(() => { child.exitCode = 0; child.emit('exit', 0); });
  const stream = (): EventEmitter & { setEncoding: () => void } => {
    const s = new EventEmitter() as EventEmitter & { setEncoding: () => void };
    s.setEncoding = () => undefined;
    return s;
  };
  child.stdout = stream();
  child.stderr = stream();
  setTimeout(
    () => child.stdout.emit('data', `Kimi server: http://127.0.0.1:${port}/#token=${token}\n`),
    0,
  );
  return child;
}

const envOf = (call: number): Record<string, string> => {
  const args = state.spawn.mock.calls[call] as unknown as [string, string[], { env: Record<string, string> }];
  return args[2].env;
};

const homeDirs: string[] = [];
const origHome = process.env.KIMI_CODE_HOME;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'kap-home-'));
  homeDirs.push(home);
  process.env.KIMI_CODE_HOME = home;
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  if (origHome === undefined) delete process.env.KIMI_CODE_HOME;
  else process.env.KIMI_CODE_HOME = origHome;
  for (const d of homeDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('KapServerHost 统一子代理模型语义', () => {
  it('有配置：env 开开关 + 起好 server 后 PATCH 下发', async () => {
    state.spawn.mockImplementation(() => fakeChild(58627, 'tok-a'));
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'k1', payload: { default_model: 'kimi-k2' } }));

    await host.ensure();

    expect(envOf(0).KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL).toBe('1');
    const post = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/api/v1/config'));
    expect(post).toBeDefined();
    const body = JSON.parse(String((post![1] as { body: string }).body)) as { secondary_model: unknown };
    expect(body.secondary_model).toEqual({ default_model: 'kimi-k2' });
  });

  it('改回跟随主模型：换代后 env 显式关，且不再 PATCH 旧值', async () => {
    state.spawn.mockImplementation(() => fakeChild(58628, 'tok-b'));
    const host = new KapServerHost();
    let cfg: { key: string; payload: Record<string, unknown> } | undefined = {
      key: 'k1',
      payload: { default_model: 'kimi-k2', force: true },
    };
    host.setSecondaryModelProvider(() => cfg);

    await host.ensure();
    const postsAfterFirst = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/config')).length;
    expect(postsAfterFirst).toBe(1);

    cfg = undefined;
    host.stop();
    await host.ensure();

    expect(envOf(1).KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL).toBe('0');
    const postsAfterSecond = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/config')).length;
    expect(postsAfterSecond).toBe(1); // 没有第二次 PATCH：旧值不再被写回去
    expect(host.adoptedExternal).toBe(false);
  });

  it('自有 server 起好后通知归属变化（degraded 实时判据的数据源）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58629, 'tok-c'));
    const host = new KapServerHost();
    const seen: boolean[] = [];
    host.onServerOwnershipChange(() => seen.push(host.adoptedExternal));

    await host.ensure();

    expect(seen).toEqual([false]); // 自有进程：配置可写
  });

  it('adopt 用户自跑实例时也通知（外部实例：配置写不进去）', async () => {
    const home = process.env.KIMI_CODE_HOME!;
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'tok-ext');
    // pid 用本进程：scanLiveInstance 的存活判定（signal 0）必然为真
    writeFileSync(
      join(home, 'server', 'instances', 'probe.json'),
      JSON.stringify({ server_id: 'probe', pid: process.pid, host: '127.0.0.1', port: 58630 }),
    );
    const host = new KapServerHost();
    const seen: boolean[] = [];
    host.onServerOwnershipChange(() => seen.push(host.adoptedExternal));

    const info = await host.ensure();
    host.stop(); // 外部实例只掉引用，不杀（本进程 pid 不会被 kill）

    expect(info.origin).toBe('http://127.0.0.1:58630');
    expect(seen).toEqual([true]);
    expect(state.spawn).not.toHaveBeenCalled(); // 复用了外来实例，不再 spawn
  });
});
