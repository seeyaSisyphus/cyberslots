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
  // getCatalog 用「头 + body 整体限时」版本；mock 必须同源转调 state。
  opencodeFetchWithTimeoutBody: async (...args: unknown[]) => {
    const res = (await state.fetchWithTimeout(...args)) as { text: () => Promise<string> };
    return { res, text: await res.text() };
  },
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

  it('★ spawn 同时注入 OPENCODE_PASSWORD 与 OPENCODE_SERVER_PASSWORD（覆盖父环境同名值）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41237));
    const host = new OpencodeServerHost();
    const prev = process.env.OPENCODE_PASSWORD;
    process.env.OPENCODE_PASSWORD = 'PARENT-VALUE';
    try {
      await host.ensure();

      const env = spawnEnvOf(0);
      expect(env.OPENCODE_PASSWORD).toBeTruthy();
      // 父环境里的旧值必须被本次生成的密码压过（CLI 读取 OPENCODE_PASSWORD 优先）。
      expect(env.OPENCODE_PASSWORD).not.toBe('PARENT-VALUE');
      expect(env.OPENCODE_SERVER_PASSWORD).toBe(env.OPENCODE_PASSWORD);
    } finally {
      if (prev === undefined) delete process.env.OPENCODE_PASSWORD;
      else process.env.OPENCODE_PASSWORD = prev;
    }
  });

  it('★ spawn 钉住 OPENCODE_SERVER_USERNAME=opencode（覆盖父环境自定义用户名）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41238));
    const host = new OpencodeServerHost();
    const prev = process.env.OPENCODE_SERVER_USERNAME;
    process.env.OPENCODE_SERVER_USERNAME = 'CUSTOM-USER';
    try {
      await host.ensure();

      // v2.1.4+ 的 serve 采纳该变量；本端 Basic 头固定 `opencode:<password>`，
      // 父环境若设过自定义用户名，升级后所有请求会被打成 401。必须显式压过。
      expect(spawnEnvOf(0).OPENCODE_SERVER_USERNAME).toBe('opencode');
    } finally {
      if (prev === undefined) delete process.env.OPENCODE_SERVER_USERNAME;
      else process.env.OPENCODE_SERVER_USERNAME = prev;
    }
  });
});

/**
 * 真机 e2e 踩出来的坑位锚点（2026-09-30）—— 53 项 stub 单测全绿时**照踩**，
 * 故这里把判据钉死，防日后「顺手改成 force」把在跑的回合杀掉。
 */
describe('OpencodeServerHost 模型目录（v2 冷启动 + force 语义）', () => {
  /**
   * **按 URL 分派**的桩（旧版忽略 URL，所有端点回同一份 —— 那会让「插件表」与
   * 「目录」无法分别表达，相关锚点全成假绿）。
   *
   * `modelSeq` 按调用序推进；`pluginSeq` 同理（缺省 = 始终空表）。
   */
  function stubEndpoints(opts: { modelSeq: Array<unknown[]>; pluginSeq?: Array<unknown[]> }) {
    let modelN = 0;
    let pluginN = 0;
    const pluginSeq = opts.pluginSeq ?? [[]];
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) {
        const data = pluginSeq[Math.min(pluginN++, pluginSeq.length - 1)];
        return { ok: true, status: 200, text: async () => JSON.stringify({ data }) };
      }
      if (u.includes('/api/model')) {
        const data = opts.modelSeq[Math.min(modelN++, opts.modelSeq.length - 1)];
        return { ok: true, status: 200, text: async () => JSON.stringify({ location: { directory: '.' }, data }) };
      }
      // 其它（健康检查等）回空 200。
      return { ok: true, status: 200, text: async () => '{}' };
    });
  }

  const model = (id: string, providerID: string) => ({ id, modelID: id, providerID });
  /** 插件表非空（= activation 已落地）。 */
  const PLUGINS_ON = [{ id: 'opencode.config.provider' }];
  /** 测试用短预算：避免真等 8s（生产常量见 CATALOG_SETTLE_DEADLINE_MS）。 */
  const FAST = [600, 0] as const;

  it('★ 冷启动回空 → 重试到非空（真机实测：首次 200+[] ，第二次 79 条）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41250));
    stubEndpoints({ modelSeq: [[], [model('m1', 'p')]], pluginSeq: [[], PLUGINS_ON] });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    // 第一次空被重试掉，最终拿到非空目录（若把空结果缓存，这里会是 0）。
    expect(cat.models.map((m) => m.slug)).toEqual(['p/m1']);
  });

  it('★ 空目录**不缓存**：下次调用仍会重试（而非整个代次都锁死为空）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41251));
    stubEndpoints({ modelSeq: [[], [], [], [], [], []] }); // 始终空
    const host = new OpencodeServerHost(...FAST);
    const first = await host.getCatalog();
    expect(first.models).toHaveLength(0);
    const callsAfterFirst = state.fetchWithTimeout.mock.calls.length;
    await host.getCatalog();
    // 未被缓存 → 第二次仍发起了请求（缓存了就会提前 return，调用数不变）。
    expect(state.fetchWithTimeout.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('★ force=true 语义 = 重启进程（目录**事件**刷新绝不能传它）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41252 + state.spawn.mock.calls.length));
    stubEndpoints({ modelSeq: [[model('m1', 'p')]], pluginSeq: [PLUGINS_ON] });
    const host = new OpencodeServerHost(...FAST);
    await host.ensure();
    expect(state.spawn).toHaveBeenCalledTimes(1);

    await host.getCatalog(true); // force

    // 重启 = 又 spawn 了一次（这就是「目录事件传 force 会杀掉在跑回合」的机制）。
    expect(state.spawn.mock.calls.length).toBeGreaterThan(1);
  });

  it('★ refresh=true 跳过缓存但**不重启**（目录变更事件的正确姿势）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41260));
    stubEndpoints({ modelSeq: [[model('m1', 'p')]], pluginSeq: [PLUGINS_ON] });
    const host = new OpencodeServerHost(...FAST);
    await host.ensure();
    const spawnsBefore = state.spawn.mock.calls.length;
    const callsBefore = state.fetchWithTimeout.mock.calls.length;

    await host.getCatalog(false, true); // refresh

    // 不重启：spawn 次数不变。
    expect(state.spawn.mock.calls.length).toBe(spawnsBefore);
    // 不走缓存：确实又拉了一次。
    expect(state.fetchWithTimeout.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  /**
   * **凭据不外泄不变量**（2026-10-27，opencode 2.1.3 真机探针）：`GET /api/model`
   * 的条目带 `settings`（实测含 `apiKey` 明文）与 `headers`（可能含 Authorization）。
   * `normalizeCatalog` 必须保持白名单构造 —— 一旦有人改成 `{...m}` 或把原始 body
   * 记进日志/审计，用户密钥就会进磁盘与跨端 RPC（契约 36 红线）。
   */
  it('★ 目录条目的 settings/headers（含 apiKey）不得进入 OpencodeCatalog', async () => {
    state.spawn.mockImplementation(() => fakeChild(41261));
    const sensitive = {
      ...model('m1', 'p'),
      settings: { apiKey: 'sk-SECRET-KEY', baseURL: 'https://example.invalid' },
      headers: { Authorization: 'Bearer SECRET-TOKEN' },
    };
    stubEndpoints({ modelSeq: [[sensitive], [sensitive]], pluginSeq: [PLUGINS_ON, PLUGINS_ON] });
    const host = new OpencodeServerHost(...FAST);

    const cat = await host.getCatalog();

    expect(cat.models.map((m) => m.slug)).toEqual(['p/m1']);
    // 整个返回体都不许出现密钥原文（防未来某天有人把条目 spread 进来）。
    expect(JSON.stringify(cat)).not.toContain('SECRET');
    expect(cat.models[0]).not.toHaveProperty('settings');
    expect(cat.models[0]).not.toHaveProperty('headers');
  });
});

/**
 * 目录**就绪判据**回归（2026-10-07 用户报障「自加模型选不了思考深度」）。
 *
 * 根因：v2 的 provider 注册分两阶段（内置 models.dev 在 `pre`、用户配置的 provider 在
 * `post`），`/api/model` 会先给**只有内置 provider 的残缺集**（实测 83 条），
 * 1.6~2.1s 后才给完整集（442 条）。旧实现把「首个非空」按 server 代次缓存 →
 * 整个代次锁死在残缺态 → `effort.ts` 按目录条目取 `efforts` 查不到 → 思考深度控件整块消失。
 */
describe('OpencodeServerHost 目录就绪判据（残缺集不得当就绪）', () => {
  const model = (id: string, providerID: string) => ({ id, modelID: id, providerID });
  const PLUGINS_ON = [{ id: 'opencode.config.provider' }];
  const FAST = [600, 0] as const;

  function stubEndpoints(opts: { modelSeq: Array<unknown[]>; pluginSeq?: Array<unknown[]> }) {
    let modelN = 0;
    let pluginN = 0;
    const pluginSeq = opts.pluginSeq ?? [[]];
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) {
        const data = pluginSeq[Math.min(pluginN++, pluginSeq.length - 1)];
        return { ok: true, status: 200, text: async () => JSON.stringify({ data }) };
      }
      if (u.includes('/api/model')) {
        const data = opts.modelSeq[Math.min(modelN++, opts.modelSeq.length - 1)];
        return { ok: true, status: 200, text: async () => JSON.stringify({ location: { directory: '.' }, data }) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
  }

  it('★ 插件表空 + 目录非空（残缺态）→ **继续轮询**，直到插件表非空且目录稳定才 settled', async () => {
    state.spawn.mockImplementation(() => fakeChild(41270));
    stubEndpoints({
      // 前两次：只有内置 provider 的残缺集（模拟 pre 阶段）；第三次起含用户 provider。
      modelSeq: [
        [model('a', 'opencode')],
        [model('a', 'opencode')],
        [model('a', 'opencode'), model('b', 'wb')],
        [model('a', 'opencode'), model('b', 'wb')],
      ],
      pluginSeq: [[], [], PLUGINS_ON, PLUGINS_ON],
    });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    // 关键：**不能**停在第一份非空残缺集上。
    expect(cat.models.map((m) => m.slug)).toEqual(['opencode/a', 'wb/b']);
    expect(cat.settled).toBe(true);
  });

  it('★ 插件表始终为空（activation 未落地）→ 预算到点返回最好结果 + settled:false，不谎报', async () => {
    state.spawn.mockImplementation(() => fakeChild(41271));
    stubEndpoints({ modelSeq: [[model('a', 'opencode')]], pluginSeq: [[]] });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    expect(cat.models.map((m) => m.slug)).toEqual(['opencode/a']);
    expect(cat.settled).toBe(false);
  });

  it('★ 插件表端点不可得（404/异常）→ 降级只看稳定性判据，不抛不死等', async () => {
    state.spawn.mockImplementation(() => fakeChild(41272));
    let modelN = 0;
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) return { ok: false, status: 404, text: async () => 'not found' };
      if (u.includes('/api/model')) {
        const data = [[model('a', 'opencode')]][Math.min(modelN++, 0)];
        return { ok: true, status: 200, text: async () => JSON.stringify({ data }) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    // 端点不可得**不等于**未激活：降级后仍能判就绪（稳定性满足）。
    expect(cat.models.map((m) => m.slug)).toEqual(['opencode/a']);
    expect(cat.settled).toBe(true);
  });

  it('★★ 未就绪目录**不被代次缓存短路**：第二次 getCatalog 仍真发请求（当前最大盲区）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41273));
    stubEndpoints({ modelSeq: [[model('a', 'opencode')]], pluginSeq: [[]] }); // 永远未就绪
    // 节流窗设 0 → 允许立刻重拉（本用例验证的是「不短路」，节流由下一条覆盖）。
    const host = new OpencodeServerHost(600, 0);
    const first = await host.getCatalog();
    expect(first.settled).toBe(false);

    const callsAfterFirst = state.fetchWithTimeout.mock.calls.length;
    await host.getCatalog();
    // 若短路条件漏了 `settled !== false`，这里调用数不变 → 整个代次锁死残缺态（原 bug）。
    expect(state.fetchWithTimeout.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('★ 未就绪目录的重拉**受节流**（同代次窗内不重复付费，防停顿风暴）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41274));
    stubEndpoints({ modelSeq: [[model('a', 'opencode')]], pluginSeq: [[]] });
    // 节流窗给很大：第二次调用应直接吃缓存。
    const host = new OpencodeServerHost(200, 60_000);
    await host.getCatalog();
    const callsAfterFirst = state.fetchWithTimeout.mock.calls.length;
    const second = await host.getCatalog();
    expect(second.settled).toBe(false);
    expect(state.fetchWithTimeout.mock.calls.length).toBe(callsAfterFirst);
  });

  it('★ 已就绪目录走缓存短路（不重复拉）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41275));
    stubEndpoints({ modelSeq: [[model('a', 'opencode')]], pluginSeq: [PLUGINS_ON] });
    const host = new OpencodeServerHost(...FAST);
    const first = await host.getCatalog();
    expect(first.settled).toBe(true);
    const callsAfterFirst = state.fetchWithTimeout.mock.calls.length;
    await host.getCatalog();
    expect(state.fetchWithTimeout.mock.calls.length).toBe(callsAfterFirst);
  });

  it('★ /api/model 首次 503（awaitPlugins 超时）→ 预算内重试到 200，不把瞬态当硬失败', async () => {
    state.spawn.mockImplementation(() => fakeChild(41276));
    let modelN = 0;
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      }
      if (u.includes('/api/model')) {
        modelN++;
        if (modelN === 1) {
          return { ok: false, status: 503, text: async () => '{"_tag":"ServiceUnavailableError"}' };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ location: { directory: '.' }, data: [model('m1', 'p')] }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    // 首次 503 被重试掉；若当硬失败，这里会是空目录 + error。
    expect(cat.models.map((m) => m.slug)).toEqual(['p/m1']);
    expect(cat.settled).toBe(true);
    expect(cat.error).toBeUndefined();
  });

  it('★ /api/model 持续 503 → 预算内多次重试，到点返回 settled:false + error（可重试，不谎报就绪）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41277));
    let modelCalls = 0;
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      }
      if (u.includes('/api/model')) {
        modelCalls++;
        return { ok: false, status: 503, text: async () => '{"_tag":"ServiceUnavailableError"}' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    // 必须真的重试过（把 503 改成立即返回时这条会红）。
    expect(modelCalls).toBeGreaterThan(1);
    expect(cat.models).toEqual([]);
    expect(cat.settled).toBe(false);
    expect(cat.error).toContain('503');
  });

  it('★ 网络层异常（fetch reject）→ 预算内重试到 200', async () => {
    state.spawn.mockImplementation(() => fakeChild(41278));
    let modelN = 0;
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      }
      if (u.includes('/api/model')) {
        modelN++;
        if (modelN === 1) throw new Error('fetch failed');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ location: { directory: '.' }, data: [model('m1', 'p')] }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    expect(cat.models.map((m) => m.slug)).toEqual(['p/m1']);
    expect(cat.settled).toBe(true);
  });

  it('★ /api/model 401 → 立即硬失败（不重试、不缓存）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41279));
    let modelCalls = 0;
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/model')) {
        modelCalls++;
        return { ok: false, status: 401, text: async () => 'unauthorized' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    expect(cat.error).toContain('401');
    expect(cat.settled).toBe(false);
    expect(modelCalls).toBe(1);
  });

  it('★ 已就绪目录 refresh 遇 503 风暴 → 保留旧目录，不被空错误覆盖', async () => {
    state.spawn.mockImplementation(() => fakeChild(41280));
    let modelN = 0;
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      }
      if (u.includes('/api/model')) {
        modelN++;
        if (modelN <= 2) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ location: { directory: '.' }, data: [model('m1', 'p')] }),
          };
        }
        return { ok: false, status: 503, text: async () => '{"_tag":"ServiceUnavailableError"}' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost(...FAST);
    const first = await host.getCatalog();
    expect(first.settled).toBe(true);

    // refresh 期间插件重激活 → 持续 503：必须保留旧目录，而不是写空错误缓存。
    const refreshed = await host.getCatalog(false, true);
    expect(refreshed.models.map((m) => m.slug)).toEqual(['p/m1']);
    expect(refreshed.settled).toBe(true);
    expect(refreshed.error).toBeUndefined();

    // 后续普通调用仍走旧目录缓存，不被 10s 节流挡成空错误。
    const after = await host.getCatalog(false);
    expect(after.models.map((m) => m.slug)).toEqual(['p/m1']);
    expect(after.error).toBeUndefined();
  });

  it('★ 循环中 server 换代 → 不把旧代次空结果写进新代次缓存', async () => {
    let firstChild: FakeChild | undefined;
    state.spawn.mockImplementation(() => {
      const child = fakeChild(41281 + state.spawn.mock.calls.length);
      if (!firstChild) firstChild = child;
      return child;
    });
    let modelN = 0;
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      }
      if (u.includes('/api/model')) {
        modelN++;
        if (modelN === 1) {
          // 第一次请求返回 503 的同时 server 崩溃换代（generation++）。
          firstChild!.emit('exit', 1);
          return { ok: false, status: 503, text: async () => '{"_tag":"ServiceUnavailableError"}' };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ location: { directory: '.' }, data: [model('m1', 'p')] }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost(...FAST);
    const first = await host.getCatalog();
    expect(first.models).toEqual([]);
    // 新代次必须真的重新拉取，而不是被旧代次写入的空错误缓存 + 节流短路。
    const callsBefore = modelN;
    const second = await host.getCatalog();
    expect(modelN).toBeGreaterThan(callsBefore);
    expect(second.models.map((m) => m.slug)).toEqual(['p/m1']);
  });
});

