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
    host.setSecondaryModelProvider(() => ({ key: 'k1', payload: { default_model: 'kimi-k2', force: false } }));

    await host.ensure();

    expect(envOf(0).KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL).toBe('1');
    const post = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/api/v1/config') && (c[1] as { method?: string })?.method === 'POST');
    expect(post).toBeDefined();
    const body = JSON.parse(String((post![1] as { body: string }).body)) as { secondary_model: unknown };
    // 无池子时只写 default_model + force：**刻意不写 models**，否则 force 与池互斥、
    // 「强制覆盖」永久不可达（引擎 FORCE_EXCLUDES_MODELS）。
    expect(body.secondary_model).toEqual({ default_model: 'kimi-k2', force: false });
  });

  it('force 必须显式下发 true（引擎侧否则读不到强制覆盖）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58631, 'tok-f'));
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'kf', payload: { default_model: 'kimi-k2', force: true } }));

    await host.ensure();

    const post = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/api/v1/config') && (c[1] as { method?: string })?.method === 'POST');
    const body = JSON.parse(String((post![1] as { body: string }).body)) as { secondary_model: { force?: boolean } };
    expect(body.secondary_model.force).toBe(true);
  });

  it('关掉 force 也要显式发 false —— 缺键会被 merge 语义保留为 true（显示≠实际）', async () => {
    // 引擎 POST /config 是 deepMerge：缺 force 键 = 不动旧值。若只在 true 时才带 force，
    // 用户关掉开关后引擎侧仍残留 force:true，子代理继续被强制钉住（2026-10-04 实测）。
    state.spawn.mockImplementation(() => fakeChild(58632, 'tok-g'));
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'kg', payload: { default_model: 'kimi-k2', force: false } }));

    await host.ensure();

    const post = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/api/v1/config') && (c[1] as { method?: string })?.method === 'POST');
    const body = JSON.parse(String((post![1] as { body: string }).body)) as { secondary_model: Record<string, unknown> };
    expect(body.secondary_model).toHaveProperty('force', false);
  });

  it('引擎侧已有 models 池：force 降级为 false 且把目标别名补进池（否则配置非法）', async () => {
    // 池子删不掉（实测任何 payload 都删不掉 [secondary_model.models]），而 force 与池
    // 互斥 —— 只能顺从现状：force 降级 + 补池键，否则子代理派发直接抛 CONFIG_INVALID。
    state.spawn.mockImplementation(() => fakeChild(58633, 'tok-h'));
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).endsWith('/api/v1/config') && init?.method !== 'POST') {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { secondary_model: { defaultModel: 'm3', models: { m3: '' } } } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'kh', payload: { default_model: 'kimi-k2', force: true } }));

    await host.ensure();

    const post = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/api/v1/config') && (c[1] as { method?: string })?.method === 'POST');
    const body = JSON.parse(String((post![1] as { body: string }).body)) as { secondary_model: { force?: boolean; models?: Record<string, string> } };
    expect(body.secondary_model.force).toBe(false);
    expect(body.secondary_model.models).toEqual({ m3: '', 'kimi-k2': '' });
  });

  it('写后自愈：POST 后池子才出现（读-改-写竞争）→ 再纠正一次为 force:false', async () => {
    // 引擎可能在读与写之间重载 config.toml（用户手改文件），刚 POST 的 force 便落进
    // 此刻才出现的池子 → force+models 非法组合（子代理派发抛 CONFIG_INVALID）。
    // 实测可复现（2026-10-04）；这里锁「检测到即纠正一次」。
    state.spawn.mockImplementation(() => fakeChild(58636, 'tok-i'));
    const posts: Array<Record<string, unknown>> = [];
    let reads = 0;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      if (!String(url).endsWith('/api/v1/config')) return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
      if (init?.method === 'POST') {
        const sent = (JSON.parse(String(init.body)) as { secondary_model: Record<string, unknown> }).secondary_model;
        posts.push(sent);
        return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
      }
      reads += 1;
      // 读 #1（ensure 预读）与 #2（PATCH 前读）都是干净的无池态 → host 发 force:true；
      // 读 #3（写后回读）池子「突然」出现 → 触发一次纠正。
      const sec = reads <= 2 ? { defaultModel: 'kimi-k2', force: false } : { defaultModel: 'kimi-k2', force: true, models: { m3: '' } };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { secondary_model: sec } }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'ki', payload: { default_model: 'kimi-k2', force: true } }));

    await host.ensure();

    expect(posts).toHaveLength(2);
    expect(posts[0]).toEqual({ default_model: 'kimi-k2', force: true });
    // 纠正帧：force 降级 + 把目标别名补进池（保住 default_model 是池键）。
    expect(posts[1]).toEqual({ default_model: 'kimi-k2', force: false, models: { m3: '', 'kimi-k2': '' } });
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
    const postsAfterFirst = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/config') && (c[1] as { method?: string })?.method === 'POST').length;
    expect(postsAfterFirst).toBe(1);

    cfg = undefined;
    host.stop();
    await host.ensure();

    expect(envOf(1).KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL).toBe('0');
    const postsAfterSecond = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/config') && (c[1] as { method?: string })?.method === 'POST').length;
    expect(postsAfterSecond).toBe(1); // 没有第二次 PATCH：旧值不再被写回去
    expect(host.adoptedExternal).toBe(false);
  });

  it('引擎侧仍有残留统一模型 + 本应用已改回跟随默认 → hasResidualSecondary 如实为真', async () => {
    // 引擎的 POST /config 删不掉 [secondary_model]（merge 语义，实测穷举无解），
    // 而 default_model 单独存在即构成隐式单条目池 → 子代理仍绑它。
    // 这种情况 UI 必须如实说明，不能显示「跟随引擎默认」了事。
    state.spawn.mockImplementation(() => fakeChild(58634, 'tok-r'));
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).endsWith('/api/v1/config') && init?.method !== 'POST') {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { secondary_model: { defaultModel: 'm3' } } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => undefined); // 用户已改回「跟随引擎默认」

    await host.ensure();

    expect(host.hasResidualSecondary).toBe(true);
    expect(host.liveSecondaryModel).toBe('m3');
  });

  it('引擎侧干净（无 secondary_model）→ 不误报残留', async () => {
    state.spawn.mockImplementation(() => fakeChild(58635, 'tok-s'));
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => undefined);

    await host.ensure();

    expect(host.hasResidualSecondary).toBe(false);
  });

  it('adopt 外部实例时也回读残留（用户自跑的 server 可能带着旧 [secondary_model]）', async () => {
    // 外部实例里若残留统一模型、而本应用已改回「跟随引擎默认」，同样要如实上报 ——
    // 「配置写不进去」不等于「什么都没发生」。
    const home = process.env.KIMI_CODE_HOME!;
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'tok-ext2');
    writeFileSync(
      join(home, 'server', 'instances', 'probe2.json'),
      JSON.stringify({ server_id: 'probe2', pid: process.pid, host: '127.0.0.1', port: 58637 }),
    );
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/config')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { secondary_model: { defaultModel: 'k3-256k' } } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => undefined); // 本应用：跟随引擎默认

    await host.ensure();

    expect(host.adoptedExternal).toBe(true);
    expect(host.hasResidualSecondary).toBe(true);
    expect(host.liveSecondaryModel).toBe('k3-256k');
    host.stop();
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
