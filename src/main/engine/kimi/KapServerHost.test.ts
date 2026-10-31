/**
 * KapServerHost 单元测试（2026-09-16）。
 *
 * 桩掉外部世界（child_process / CLI 解析 / fetch），被测的是**真身** host。
 * 锁三件事：
 *   1) 有统一子代理模型时在 server 起好后 PATCH 下发；
 *   2) 改回「跟随主模型」时不再 PATCH 旧值（KAP 的 config 是 merge 语义，早期
 *      版本写进 config.toml 的 [secondary_model] 清不掉，只能靠回读对账如实上报）；
 *   3) spawn env **不再写** `KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL` —— 该实验开关
 *      已随 kimi-code 0.42.0 删除，写它是空操作（契约 334）。
 */

import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ spawn: vi.fn() }));
const logState = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => process.env.TEMP ?? '/tmp' } }));
vi.mock('node:child_process', () => ({ spawn: state.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: vi.fn() }));
vi.mock('../npmGlobal', () => ({ newestNpmPackage: () => undefined }));
vi.mock('../../log/logger', () => ({ log: logState }));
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
  it('有配置：起好 server 后 PATCH 下发；spawn env 不写已删除的实验开关', async () => {
    state.spawn.mockImplementation(() => fakeChild(58627, 'tok-a'));
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'k1', payload: { default_model: 'kimi-k2', force: false } }));

    await host.ensure();

    // 该 env 已随 kimi-code 0.42.0（PR #3634）删除，全包零读取点：写它既无效、
    // 又会让人误以为「跟随主模型」有 env 通道可压过引擎残留（契约 334 明令禁止）。
    expect(envOf(0)).not.toHaveProperty('KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL');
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

  it('改回跟随主模型：换代后不再 PATCH 旧值，且 spawn env 保持不写实验开关', async () => {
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

    expect(envOf(1)).not.toHaveProperty('KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL');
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

/** 目录测试（`GET /api/v1/models` 的解析与缓存）：锁 wire 字段名 → 消费端形状的
 *  映射，以及档位合成（`@shared/kimiEfforts`）在目录侧同样生效。字段名一旦漂移
 *  （如 `display_name` 改名），这里必须先红 —— 否则桌面选择器会静默退回裸技术 id。 */
describe('KapServerHost 模型目录（/models）', () => {
  const catalogBody = {
    code: 0,
    data: {
      items: [
        {
          provider: 'kimi',
          model: 'kimi/k3',
          display_name: 'Kimi K3',
          max_context_size: 262144,
          capabilities: ['thinking'],
          support_efforts: ['low', 'high'],
          default_effort: 'high',
        },
        {
          provider: 'kimi',
          model: 'kimi/k3-256k',
          capabilities: ['always_thinking'],
          support_efforts: ['low', 'high'],
          upgrade: { model: 'kimi/k3', migration_markdown: '改用 k3', retirement_at: '2026-12-01' },
        },
        { provider: 'kimi', model: 'kimi/plain' },
      ],
    },
  };

  const withCatalog = (): void => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) return { ok: true, status: 200, json: async () => catalogBody };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
  };

  it('解析 wire 字段并合成档位：非 always_thinking 前置 off、always_thinking 不前置', async () => {
    state.spawn.mockImplementation(() => fakeChild(58641, 'tok-c1'));
    withCatalog();
    const host = new KapServerHost();

    const entries = await host.fetchModelCatalog();

    expect(entries).toEqual([
      {
        model: 'kimi/k3',
        // provider 是分组权威面（wire `provider`）；`model` 可能是 config.toml 的
        // 用户别名键（`GLM 5.3` 无 `/`），手机端不得按 id 前缀推 provider。
        provider: 'kimi',
        displayName: 'Kimi K3',
        maxContextSize: 262144,
        efforts: ['off', 'low', 'high'],
        defaultEffort: 'high',
      },
      {
        model: 'kimi/k3-256k',
        provider: 'kimi',
        efforts: ['low', 'high'],
        defaultEffort: 'high',
        upgrade: { model: 'kimi/k3', migrationMarkdown: '改用 k3', retirementAt: '2026-12-01' },
      },
      // 无 capabilities/support_efforts → 无档位面；其余字段缺省即不出现（绝不猜值）。
      { model: 'kimi/plain', provider: 'kimi' },
    ]);
  });

  it('二次调用命中缓存：不重复请求 /models', async () => {
    state.spawn.mockImplementation(() => fakeChild(58642, 'tok-c2'));
    withCatalog();
    const host = new KapServerHost();

    await host.fetchModelCatalog();
    await host.fetchModelCatalog();

    const calls = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/models'));
    expect(calls).toHaveLength(1);
  });

  it('force=true 绕过 60s 缓存；并发 force 合并为一次请求', async () => {
    state.spawn.mockImplementation(() => fakeChild(58644, 'tok-c4'));
    withCatalog();
    const host = new KapServerHost();

    await host.fetchModelCatalog();
    await Promise.all([host.fetchModelCatalog(true), host.fetchModelCatalog(true)]);

    const calls = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/models'));
    expect(calls).toHaveLength(2);
  });

  it('server 换代（reset）后缓存作废：新 CLI 的目录必须重新拉', async () => {
    state.spawn.mockImplementation(() => fakeChild(58643, 'tok-c3'));
    withCatalog();
    const host = new KapServerHost();

    await host.fetchModelCatalog();
    host.stop();
    await host.fetchModelCatalog();

    const calls = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/models'));
    expect(calls).toHaveLength(2);
  });
});

/** `/api/v1/meta`（server 身份面）：版本选路与「同端口换进程」识别都依赖它。
 *  这里锁 TTL 边界、single-flight、代次守卫与失败形状 —— 任何一项退化都会让
 *  适配器把「没探测到」当成旧版本，或把旧 server 的版本挂到新进程上。 */
describe('KapServerHost server meta（/meta）', () => {
  const META_SUFFIX = '/api/v1/meta';

  const metaCalls = (): number => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith(META_SUFFIX)).length;

  const metaBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    code: 0,
    data: {
      server_version: '2.4.1',
      server_id: 'srv-a',
      started_at: '2026-10-30T00:00:00Z',
      capabilities: { subscribe_v2: true },
      ...overrides,
    },
  });

  const success = (body: unknown): Record<string, unknown> => ({ ok: true, status: 200, json: async () => body });

  /** 只接管 `/meta`；ensure 的 healthz/config 仍走成功默认回包。 */
  const routeMeta = (handler: () => unknown): void => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith(META_SUFFIX)) return handler();
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
  };

  const deferred = <T,>(): { promise: Promise<T>; resolve: (value: T) => void } => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  it('200：解析 server_version/server_id/started_at/capabilities，Bearer 鉴权且 3s 超时', async () => {
    state.spawn.mockImplementation(() => fakeChild(58650, 'tok-meta'));
    routeMeta(() => success(metaBody()));
    const host = new KapServerHost();
    await host.ensure();

    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const meta = await host.fetchServerMeta();

      expect(meta).toMatchObject({
        serverVersion: '2.4.1',
        serverId: 'srv-a',
        startedAt: '2026-10-30T00:00:00Z',
        capabilities: { subscribe_v2: true },
      });
      expect(meta.failure).toBeUndefined();
      expect(meta.fetchedAt).toBeTypeOf('number');
      expect(timeoutSpy).toHaveBeenCalledWith(3000);
      // token 只用于 Authorization 头，绝不进入返回值（更不应进日志）。
      expect(JSON.stringify(meta)).not.toContain('tok-meta');
      const logged = JSON.stringify([...logState.info.mock.calls, ...logState.warn.mock.calls]);
      expect(logged).toContain('server meta');
      expect(logged).not.toContain('tok-meta');
    } finally {
      timeoutSpy.mockRestore();
    }

    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith(META_SUFFIX));
    expect(call?.[0]).toBe('http://127.0.0.1:58650/api/v1/meta');
    expect((call?.[1] as { headers?: Record<string, string> } | undefined)?.headers).toEqual({
      Authorization: 'Bearer tok-meta',
    });
  });

  it('401：failure=unauthorized + httpStatus/errorCode，失败缓存 15s（不是 60s）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58651, 'tok-401'));
    routeMeta(() => ({ ok: false, status: 401, json: async () => ({ code: 40101, msg: 'unauthorized' }) }));
    const host = new KapServerHost();
    await host.ensure();

    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const first = await host.fetchServerMeta();
      expect(first).toMatchObject({
        failure: 'unauthorized',
        httpStatus: 401,
        errorCode: 40101,
        capabilities: {},
      });

      clock += 14_999;
      expect(await host.fetchServerMeta()).toBe(first);
      expect(metaCalls()).toBe(1);

      clock += 1; // 刚好 15s：失败缓存过期，重新探测
      const third = await host.fetchServerMeta();
      expect(third.failure).toBe('unauthorized');
      expect(metaCalls()).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('超时：failure=timeout，仍返回完整失败对象（不是 undefined）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58652, 'tok-timeout'));
    routeMeta(() => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    const host = new KapServerHost();
    await host.ensure();

    const meta = await host.fetchServerMeta();

    expect(meta).toMatchObject({ failure: 'timeout', capabilities: {} });
    expect(meta.serverVersion).toBeUndefined();
    expect(meta.httpStatus).toBeUndefined();
  });

  it('非 JSON：failure=bad-json 且不采信响应里的任何版本字段', async () => {
    state.spawn.mockImplementation(() => fakeChild(58653, 'tok-json'));
    routeMeta(() => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    }));
    const host = new KapServerHost();
    await host.ensure();

    const meta = await host.fetchServerMeta();

    expect(meta).toMatchObject({ failure: 'bad-json', httpStatus: 200, capabilities: {} });
    expect(meta.serverVersion).toBeUndefined();
  });

  it('只解析 code===0 的 data：业务码非 0 时不能把 server_version 当真', async () => {
    state.spawn.mockImplementation(() => fakeChild(58654, 'tok-code'));
    routeMeta(() =>
      success({ code: 7, data: { server_version: '9.9.9', server_id: 'bad', capabilities: { future: true } } }),
    );
    const host = new KapServerHost();
    await host.ensure();

    const meta = await host.fetchServerMeta();

    expect(meta.failure).toBe('bad-json');
    expect(meta.serverVersion).toBeUndefined();
    expect(meta.serverId).toBeUndefined();
    expect(meta.capabilities).toEqual({});
  });

  it('成功缓存 60s：59.999s 命中缓存，60s 边界重新探测', async () => {
    state.spawn.mockImplementation(() => fakeChild(58655, 'tok-ttl'));
    routeMeta(() => success(metaBody()));
    const host = new KapServerHost();
    await host.ensure();

    let clock = 2_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      await host.fetchServerMeta();
      clock += 59_999;
      await host.fetchServerMeta();
      expect(metaCalls()).toBe(1);

      clock += 1;
      await host.fetchServerMeta();
      expect(metaCalls()).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('single-flight：并发非 force / 并发 force 都只发一次 GET', async () => {
    state.spawn.mockImplementation(() => fakeChild(58656, 'tok-sf'));
    const firstGate = deferred<unknown>();
    const secondGate = deferred<unknown>();
    let handled = 0;
    routeMeta(() => {
      handled += 1;
      return handled === 1 ? firstGate.promise : secondGate.promise;
    });
    const host = new KapServerHost();
    await host.ensure();

    const a = host.fetchServerMeta();
    const b = host.fetchServerMeta();
    await vi.waitFor(() => expect(metaCalls()).toBe(1));
    firstGate.resolve(success(metaBody()));
    const [first, second] = await Promise.all([a, b]);
    expect(metaCalls()).toBe(1);
    expect(first).toBe(second);
    expect(first.serverId).toBe('srv-a');

    // force 并发同样合并（否则重连时 N 个适配器会各打一次 meta）。
    const c = host.fetchServerMeta(true);
    const d = host.fetchServerMeta(true);
    await vi.waitFor(() => expect(metaCalls()).toBe(2));
    secondGate.resolve(success(metaBody({ server_id: 'srv-b' })));
    const [third, fourth] = await Promise.all([c, d]);
    expect(metaCalls()).toBe(2);
    expect(third).toBe(fourth);
    expect(third.serverId).toBe('srv-b');
  });

  it('force=true 绕过 60s TTL：同端口换进程的 serverId/startedAt 变化可见', async () => {
    state.spawn.mockImplementation(() => fakeChild(58657, 'tok-force'));
    let body = metaBody();
    routeMeta(() => success(body));
    const host = new KapServerHost();
    await host.ensure();

    expect((await host.fetchServerMeta()).serverId).toBe('srv-a');

    body = metaBody({
      server_version: '2.5.0-canary',
      server_id: 'srv-b',
      started_at: '2026-10-30T01:00:00Z',
    });
    const next = await host.fetchServerMeta(true);

    expect(next).toMatchObject({
      serverVersion: '2.5.0-canary',
      serverId: 'srv-b',
      startedAt: '2026-10-30T01:00:00Z',
    });
    expect(next.failure).toBeUndefined();
    expect(metaCalls()).toBe(2);
  });

  it('代次守卫：stop 后在途响应返回 failure=http，且不污染新 server 的 meta 缓存', async () => {
    state.spawn.mockImplementation(() => fakeChild(58658, 'tok-gen'));
    const gate = deferred<unknown>();
    let handled = 0;
    routeMeta(() => {
      handled += 1;
      return handled === 1
        ? gate.promise
        : success(metaBody({ server_version: '2.5.0', server_id: 'srv-new', started_at: '2026-10-30T02:00:00Z' }));
    });
    const host = new KapServerHost();
    await host.ensure();

    const stalePromise = host.fetchServerMeta();
    await vi.waitFor(() => expect(metaCalls()).toBe(1));
    host.stop();
    gate.resolve(success(metaBody({ server_id: 'srv-old' })));

    const stale = await stalePromise;
    expect(stale.failure).toBe('http');
    expect(stale.serverVersion).toBeUndefined();
    expect(stale.serverId).toBeUndefined();

    await host.ensure();
    const fresh = await host.fetchServerMeta();
    expect(fresh.serverId).toBe('srv-new');
    expect(metaCalls()).toBe(2);
    host.stop();
  });

  it('reset 清成功缓存：新 server 首次探测必须重新 GET', async () => {
    state.spawn.mockImplementation(() => fakeChild(58659, 'tok-reset'));
    let handled = 0;
    routeMeta(() => {
      handled += 1;
      return success(metaBody({ server_id: handled === 1 ? 'srv-a' : 'srv-b' }));
    });
    const host = new KapServerHost();
    await host.ensure();

    expect((await host.fetchServerMeta()).serverId).toBe('srv-a');
    host.stop();
    await host.ensure();
    expect((await host.fetchServerMeta()).serverId).toBe('srv-b');
    expect(metaCalls()).toBe(2);
    host.stop();
  });
});
