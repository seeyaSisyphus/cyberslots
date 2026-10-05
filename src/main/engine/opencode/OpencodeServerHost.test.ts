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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ spawn: vi.fn(), fetchWithTimeout: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => process.env.TEMP ?? '/tmp' } }));
vi.mock('node:child_process', () => ({ spawn: state.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: vi.fn() }));
// v2 起 host 还消费 `rejectNonV2` 与 `probeOpencodeVersion`（版本门）——**夹具必须补全**，
// 否则漏接线在测试里永远不报错（「stub 不覆盖新字段」那类假绿）。
vi.mock('./resolveOpencode', () => ({
  resolveOpencodeCli: () => ({ command: 'opencode', args: ['serve'] }),
  probeOpencodeVersion: () => '2.0.20',
  rejectNonV2: () => undefined,
}));
vi.mock('./opencodeHttp', () => ({
  opencodeFetch: vi.fn(),
  // 指向 hoisted 的 state（用例可覆写以模拟目录响应；**必须给 text()** ——
  // v2 的 api() 走 text + 首字节判 HTML 假成功，只给 json() 会被当空数据）。
  opencodeFetchWithTimeout: (...args: unknown[]) => state.fetchWithTimeout(...args),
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

// 每个用例前装默认桩：健康检查 / 目录都回空 JSON 的 200（用例可覆写模拟目录响应）。
// 放在 beforeEach（而非模块顶层）—— afterEach 的 clearAllMocks 会清掉实现。
beforeEach(() => {
  state.fetchWithTimeout.mockImplementation(async () => ({
    ok: true,
    status: 200,
    text: async () => '{}',
    json: async () => ({}),
  }));
});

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

/**
 * 真机 e2e 踩出来的坑位锚点（2026-09-30）—— 53 项 stub 单测全绿时**照踩**，
 * 故这里把判据钉死，防日后「顺手改成 force」把在跑的回合杀掉。
 */
describe('OpencodeServerHost 模型目录（v2 冷启动 + force 语义）', () => {
  /** 让 /api/model 按调用序返回给定的 data 数组。 */
  function stubCatalog(seq: Array<unknown[]>) {
    let n = 0;
    state.fetchWithTimeout.mockImplementation(async () =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ location: { directory: '.' }, data: seq[Math.min(n++, seq.length - 1)] }),
      }),
    );
  }

  it('★ 冷启动回空 → 重试到非空（真机实测：首次 200+[] ，第二次 79 条）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41250));
    stubCatalog([[], [{ id: 'm1', modelID: 'm1', providerID: 'p' }]]);
    const host = new OpencodeServerHost();
    const cat = await host.getCatalog();
    // 第一次空被重试掉，最终拿到非空目录（若把空结果缓存，这里会是 0）。
    expect(cat.models.map((m) => m.slug)).toEqual(['p/m1']);
  });

  it('★ 空目录**不缓存**：下次调用仍会重试（而非整个代次都锁死为空）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41251));
    stubCatalog([[], [], [], [], [], []]); // 始终空
    const host = new OpencodeServerHost();
    const first = await host.getCatalog();
    expect(first.models).toHaveLength(0);
    const callsAfterFirst = state.fetchWithTimeout.mock.calls.length;
    await host.getCatalog();
    // 未被缓存 → 第二次仍发起了请求（缓存了就会提前 return，调用数不变）。
    expect(state.fetchWithTimeout.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('★ force=true 语义 = 重启进程（目录**事件**刷新绝不能传它）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41252 + state.spawn.mock.calls.length));
    stubCatalog([[{ id: 'm1', modelID: 'm1', providerID: 'p' }]]);
    const host = new OpencodeServerHost();
    await host.ensure();
    expect(state.spawn).toHaveBeenCalledTimes(1);

    await host.getCatalog(true); // force

    // 重启 = 又 spawn 了一次（这就是「目录事件传 force 会杀掉在跑回合」的机制）。
    expect(state.spawn.mock.calls.length).toBeGreaterThan(1);
  });

  it('★ refresh=true 跳过缓存但**不重启**（目录变更事件的正确姿势）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41260));
    stubCatalog([[{ id: 'm1', modelID: 'm1', providerID: 'p' }]]);
    const host = new OpencodeServerHost();
    await host.ensure();
    const spawnsBefore = state.spawn.mock.calls.length;
    const callsBefore = state.fetchWithTimeout.mock.calls.length;

    await host.getCatalog(false, true); // refresh

    // 不重启：spawn 次数不变。
    expect(state.spawn.mock.calls.length).toBe(spawnsBefore);
    // 不走缓存：确实又拉了一次。
    expect(state.fetchWithTimeout.mock.calls.length).toBeGreaterThan(callsBefore);
  });
});
