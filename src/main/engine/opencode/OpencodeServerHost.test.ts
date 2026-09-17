/**
 * OpencodeServerHost 单元测试（2026-09-16）。
 *
 * 只桩掉外部世界（child_process / CLI 解析 / HTTP 健康检查），被测的是**真身**
 * host 代码。锁两件事：
 *   1) 共享 serve 的 spawn env 用的是「当下 provider 的配置」，不是构建 adapter
 *      那一刻的旧快照；
 *   2) 配置被清空（改回跟随主模型）时**必须真的清掉**，下次 spawn 不再注入
 *      OPENCODE_CONFIG_CONTENT —— 旧实现 `if (next)` 会把旧值永久留在缓存里，
 *      表现就是「重启了、却没生效」。
 */

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => process.env.TEMP ?? '/tmp' } }));
vi.mock('node:child_process', () => ({ spawn: state.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: vi.fn() }));
vi.mock('./resolveOpencode', () => ({ resolveOpencodeCli: () => ({ command: 'opencode', args: ['serve'] }) }));
vi.mock('./opencodeHttp', () => ({
  opencodeFetch: vi.fn(),
  opencodeFetchWithTimeout: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })),
}));

import { OpencodeServerHost } from './OpencodeServerHost';

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  killed: boolean;
  kill: () => void;
  stdout: EventEmitter & { setEncoding: () => void };
  stderr: EventEmitter & { setEncoding: () => void };
}

function fakeChild(port: number): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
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
  setTimeout(() => child.stdout.emit('data', `opencode server listening on http://127.0.0.1:${port}\n`), 0);
  return child;
}

function spawnEnvOf(call: number): Record<string, string> {
  const args = state.spawn.mock.calls[call] as unknown as [string, string[], { env: Record<string, string> }];
  return args[2].env;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('OpencodeServerHost 共享 server 配置语义', () => {
  it('spawn 用 provider 当前值；provider 变空后下次 spawn 不再注入旧配置', async () => {
    state.spawn.mockImplementation(() => fakeChild(41234));
    const host = new OpencodeServerHost();
    let cfg: { content: string; key: string } | undefined = { content: '{"agent":{"cs-a":{}}}', key: 'k1' };
    host.setSubagentConfigProvider(() => cfg);

    await host.ensure();
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBe('{"agent":{"cs-a":{}}}');

    // 换代 + 配置清空（改回跟随主模型）
    cfg = undefined;
    host.stop();
    await host.ensure();

    expect(state.spawn).toHaveBeenCalledTimes(2);
    expect(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  it('provider 变更后换代即用新配置（旧快照不参战）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41235 + state.spawn.mock.calls.length));
    const host = new OpencodeServerHost();
    let cfg: { content: string; key: string } | undefined = { content: 'OLD', key: 'k-old' };
    host.setSubagentConfigProvider(() => cfg);

    await host.ensure({ content: 'STALE-SNAPSHOT', key: 'k-stale' });
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBe('OLD');

    cfg = { content: 'NEW', key: 'k-new' };
    host.stop();
    await host.ensure();
    expect(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT).toBe('NEW');
  });

  it('没注册 provider 时仍接受显式参数（单测/独立用法）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41236));
    const host = new OpencodeServerHost();

    await host.ensure({ content: 'EXPLICIT', key: 'k' });

    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBe('EXPLICIT');
  });
});
