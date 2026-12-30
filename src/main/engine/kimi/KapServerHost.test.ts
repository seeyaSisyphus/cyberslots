/**
 * KapServerHost 单元测试（2026-09-16）。
 *
 * 桩掉外部世界（child_process / CLI 解析 / fetch），被测的是**真身** host。
 * 锁四件事：
 *   1) 有统一子代理模型时在 server 起好后 PATCH 下发；
 *   2) 改回「跟随主模型」时不再 PATCH 旧值（KAP 的 config 是 merge 语义，早期
 *      版本写进 config.toml 的 [secondary_model] 清不掉，只能靠回读对账如实上报）；
 *   3) spawn env **不再写** `KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL` —— 该实验开关
 *      已随 kimi-code 0.42.0 删除，写它是空操作（契约 334）；
 *   4) wire 形态按 server 版本选路：≥2.11 走候选池（单候选 + null 删除其余候选），
 *      <2.11 走 default_model/force；**读配置失败一律不下发**（盲写会造出多候选池
 *      或非法 force+models，两者都会让子代理派发直接失败）；**版本读不到（重试一次
 *      仍失败）同样不下发** —— 两代形态不兼容，猜错代是静默空操作或往候选池塞别名。
 */

import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  spawn: vi.fn<(cmd: string, args: string[], opts: { env: Record<string, string> }) => unknown>(),
}));
const logState = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
/**
 * 看门狗必须独立 mock（R-14）：真看门狗会自己 spawn 一个进程，且**会**出现在
 * `node:child_process` 的调用面上 —— 不隔离的话本文件所有「spawn 序号 / env 索引」
 * 断言都会假红。这里只记录调用并交回可控 fake，序号与宿主逻辑一一对应。
 */
const wdState = vi.hoisted(() => ({
  spawn: vi.fn<(serverPid: number, ownerPid?: number, opts?: { serverIdentity?: string }) => unknown>(),
  created: [] as FakeWatchdog[],
}));
/**
 * 身份原语必须隔离（W5-A2-01）：真实现 win32 分支走 `promisify(execFile)`，
 * 而 `node:child_process` 已被整体桩掉 → 在 Windows CI 上永远 pending，看门狗
 * 不会创建。这里给 `identity` 一个确定值，同时让 T1 能真正钉住身份透传。
 */
const idState = vi.hoisted(() => ({ identity: vi.fn(async (): Promise<string | undefined> => 'linux:12345') }));
const isolation = vi.hoisted(() => ({
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));
vi.mock('electron', () => ({ app: { getPath: () => process.env.TEMP ?? '/tmp' } }));
vi.mock('node:child_process', () => ({ spawn: state.spawn, execFile: vi.fn() }));
vi.mock('../../platform/processIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/processIdentity')>();
  return { ...actual, identity: idState.identity };
});
vi.mock('../../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: isolation.isolate,
}));
vi.mock('../../platform/parentWatchdog', () => ({ spawnParentWatchdog: wdState.spawn }));
vi.mock('../killTree', () => ({
  killEngineTree: vi.fn(),
  // spawnProbe 超时兜底要等树退出（探针在本文件里拿不到真实子进程事件）；
  // 缺这个导出会让超时路径抛 TypeError 而不结算，整个 ensure() 挂到用例超时。
  awaitEngineTreeExit: vi.fn(async () => undefined),
}));
// 本文件把 node:child_process 整体换成假 spawn，系统 Node 的真实探测必然等不到
// 'close' 而耗尽 2.5s 预算；预热只为避开 spawnSync 阻塞，这里直接短路。
vi.mock('../systemNode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../systemNode')>();
  return { ...actual, resolveSystemNodeAsync: vi.fn(async () => undefined) };
});
vi.mock('../npmGlobal', () => ({ newestNpmPackage: () => undefined }));
vi.mock('../../log/logger', () => ({ log: logState }));
vi.mock('./resolveKimi', () => ({
  resolveKimiCli: () => ({ command: 'kimi', args: ['web', '--no-open', '--log-level', 'error'] }),
  kimiSpawnEnv: () => ({} as Record<string, string>),
}));

import { KapServerHost } from './KapServerHost';
import { killEngineTree } from '../killTree';

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  killed: boolean;
  kill: () => void;
  stdout: EventEmitter & { setEncoding: () => void };
  stderr: EventEmitter & { setEncoding: () => void };
}

/** 看门狗 fake：只需覆盖 host 真身触碰到的成员（`stdin.end` / `once` / `kill`）。 */
interface FakeWatchdog extends EventEmitter {
  pid: number;
  stdin: { end: ReturnType<typeof vi.fn> } | null;
  kill: ReturnType<typeof vi.fn>;
}

function makeWatchdog(): FakeWatchdog {
  const wd = new EventEmitter() as FakeWatchdog;
  wd.pid = 9001;
  wd.stdin = { end: vi.fn() };
  wd.kill = vi.fn();
  return wd;
}

function fakeChild(
  port: number,
  token: string,
  pid = 5150,
  opts: { autoReady?: boolean } = {},
): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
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
  // autoReady:false 用于「先等看门狗就位、再由用例手动推就绪行/失败」的确定性用例。
  if (opts.autoReady !== false) {
    setTimeout(
      () => child.stdout.emit('data', `Kimi server: http://127.0.0.1:${port}/#token=${token}\n`),
      0,
    );
  }
  return child;
}

const envOf = (call: number): Record<string, string> => state.spawn.mock.calls[call]![2].env;

/** 等看门狗真正挂上（身份读取是异步的），返回最近一只。 */
async function nextWatchdog(): Promise<FakeWatchdog> {
  await vi.waitFor(() => expect(wdState.created.length).toBeGreaterThan(0), { timeout: 5000 });
  return wdState.created[wdState.created.length - 1]!;
}

const homeDirs: string[] = [];
const origHome = process.env.KIMI_CODE_HOME;
let fetchMock: ReturnType<typeof vi.fn>;

/** 旧代（<2.11）server 的身份面回包：wire 形态按 server 版本选路，读不到版本时 host
 *  一律不下发（见 patchSecondaryModel），故旧形态用例必须显式给出旧版本。 */
const legacyMeta = (): { ok: boolean; status: number; json: () => Promise<unknown> } => ({
  ok: true,
  status: 200,
  json: async () => ({ code: 0, data: { server_version: '2.10.0' } }),
});

/** 只接管 `/api/v1/meta`（回旧代版本），其余沿用干净默认回包。 */
const routeLegacyMeta = (): void => {
  fetchMock.mockImplementation(async (url: string) =>
    String(url).endsWith('/api/v1/meta')
      ? legacyMeta()
      : { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) },
  );
};

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'kap-home-'));
  homeDirs.push(home);
  process.env.KIMI_CODE_HOME = home;
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) }));
  vi.stubGlobal('fetch', fetchMock);
  wdState.created.length = 0;
  wdState.spawn.mockImplementation(() => {
    const wd = makeWatchdog();
    wdState.created.push(wd);
    return wd;
  });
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
    routeLegacyMeta();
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
    routeLegacyMeta();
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
    routeLegacyMeta();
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
      if (String(url).endsWith('/api/v1/meta')) return legacyMeta();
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
      if (String(url).endsWith('/api/v1/meta')) return legacyMeta();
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
    routeLegacyMeta();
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

/** kimi ≥ 2.11 的 `[secondary_model]` 是**候选池**语义（models/providers/follow_main/rule），
 *  `default_model` / `force` 已被 zod 剥离 —— 写旧形态在新 server 上是静默空操作。
 *  「统一子代理模型 = X」在新代只能表达成**单候选池**：候选多于一个时主模型必须显式传
 *  `model`，漏传即 VALIDATION_FAILED。 */
describe('KapServerHost 统一子代理模型 · kimi ≥ 2.11 候选池形态', () => {
  const configPosts = (): unknown[] =>
    fetchMock.mock.calls.filter(
      (c) => String(c[0]).endsWith('/api/v1/config') && (c[1] as { method?: string })?.method === 'POST',
    );
  const metaVersion = (version: string): unknown => ({
    ok: true,
    status: 200,
    json: async () => ({ code: 0, data: { server_version: version } }),
  });

  it('≥2.11：钉成唯一候选（其余候选/providers/follow_main 置 null 删除），不写已下线的旧键', async () => {
    state.spawn.mockImplementation(() => fakeChild(58640, 'tok-pool'));
    const posts: Array<Record<string, unknown>> = [];
    let reads = 0;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      const u = String(url);
      if (u.endsWith('/api/v1/meta')) return metaVersion('2.11.0');
      if (u.endsWith('/api/v1/config')) {
        if (init?.method === 'POST') {
          posts.push((JSON.parse(String(init.body)) as { secondary_model: Record<string, unknown> }).secondary_model);
          return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
        }
        reads += 1;
        // 读 #1（start 预读）与 #2（PATCH 前读）都是多候选池；写后回读已收敛成单候选。
        const sec =
          reads <= 2
            ? {
                models: { 'kimi-k2': { description: 'fast', effort: 'low' }, m3: '' },
                providers: ['managed:kimi-code'],
                followMain: true,
                rule: 'prefer cheap',
              }
            : { models: { 'kimi-k2': { description: 'fast', effort: 'low' } }, rule: 'prefer cheap' };
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { secondary_model: sec } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'kp', payload: { default_model: 'kimi-k2', force: true } }));

    await host.ensure();

    // 目标别名保留自己的 description/effort；其余候选、providers、follow_main 用 null 删除；
    // rule 与单候选无关，不动（引擎侧「选一个模型」的语义：保留所选条目与 rule）。
    expect(posts).toEqual([
      {
        models: { 'kimi-k2': { description: 'fast', effort: 'low' }, m3: null },
        follow_main: null,
        providers: null,
      },
    ]);
    // 旧键在新代被 zod 静默剥离：写了也是空操作，必须不发。
    expect(posts[0]).not.toHaveProperty('default_model');
    expect(posts[0]).not.toHaveProperty('force');
    expect(host.liveSecondaryModel).toBe('kimi-k2');
  });

  it('≥2.11：读配置失败（业务码非 0）→ 不盲写（盲写可能把既有候选池留成多候选）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58641, 'tok-pool-readfail'));
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const u = String(url);
      if (u.endsWith('/api/v1/meta')) return metaVersion('2.11.0');
      if (u.endsWith('/api/v1/config') && init?.method !== 'POST') {
        // 200 但业务码非 0：这是读失败，不是「干净态」。
        return { ok: true, status: 200, json: async () => ({ code: 7, data: {} }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'kq', payload: { default_model: 'kimi-k2', force: false } }));

    await host.ensure();

    expect(configPosts()).toHaveLength(0);
    expect(logState.warn).toHaveBeenCalledWith(
      'host.kap',
      'secondary model pool PATCH skipped — config read failed',
      { model: 'kimi-k2' },
    );
  });

  it('≥2.11：已是唯一候选且无 providers/follow_main → 不重复写（幂等）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58642, 'tok-pool-idem'));
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      const u = String(url);
      if (u.endsWith('/api/v1/meta')) return metaVersion('2.11.0');
      if (u.endsWith('/api/v1/config') && init?.method !== 'POST') {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { secondary_model: { models: { 'kimi-k2': '' } } } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'kr', payload: { default_model: 'kimi-k2', force: false } }));

    await host.ensure();

    expect(configPosts()).toHaveLength(0);
    expect(host.liveSecondaryModel).toBe('kimi-k2');
  });

  it('≥2.11：多候选池回读 → 不谎报统一模型（model 留空、残留如实为真）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58644, 'tok-multi'));
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).endsWith('/api/v1/config') && init?.method !== 'POST') {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { secondary_model: { models: { a: '', b: '' } } } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => undefined); // 本应用：跟随引擎默认

    await host.ensure();

    // 多候选时主模型必须自己传 model，不存在「默认项」—— 报出某个别名就是谎报。
    expect(host.liveSecondaryModel).toBeUndefined();
    expect(host.hasResidualSecondary).toBe(true);
  });

  it('版本读不到（重试一次仍失败）→ 不下发：猜错代是静默空操作或往候选池塞别名', async () => {
    state.spawn.mockImplementation(() => fakeChild(58643, 'tok-nover'));
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/meta')) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'ks', payload: { default_model: 'kimi-k2', force: false } }));

    await host.ensure();

    expect(configPosts()).toHaveLength(0);
    // 失败后直读一次重试（共 2 次探测），仍读不到就放弃本次下发。
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/meta'))).toHaveLength(2);
    expect(logState.warn).toHaveBeenCalledWith('host.kap', 'secondary model PATCH skipped — server version unknown', {
      model: 'kimi-k2',
    });
  });

  it('meta 首次失败、重试成功 → 仍按版本选路（偶发失败不该放弃本次下发）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58660, 'tok-meta-retry'));
    const posts: Array<Record<string, unknown>> = [];
    let metaProbes = 0;
    fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
      const u = String(url);
      if (u.endsWith('/api/v1/meta')) {
        metaProbes += 1;
        return metaProbes === 1 ? { ok: false, status: 503, json: async () => ({}) } : metaVersion('2.11.0');
      }
      if (u.endsWith('/api/v1/config') && init?.method === 'POST') {
        posts.push((JSON.parse(String(init.body)) as { secondary_model: Record<string, unknown> }).secondary_model);
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'ku', payload: { default_model: 'kimi-k2', force: false } }));

    await host.ensure();

    expect(metaProbes).toBe(2);
    // 干净态 + ≥2.11：只写单候选池，绝不发已下线的旧键。
    expect(posts).toEqual([{ models: { 'kimi-k2': '' } }]);
  });

  it('旧代：读配置失败 → 不盲写 {default_model, force}（有池时会组成非法 force+models）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58646, 'tok-legacy-readfail'));
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).endsWith('/api/v1/meta')) return legacyMeta();
      if (String(url).endsWith('/api/v1/config') && init?.method !== 'POST') {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => ({ key: 'kt', payload: { default_model: 'kimi-k2', force: true } }));

    await host.ensure();

    expect(configPosts()).toHaveLength(0);
    expect(logState.warn).toHaveBeenCalledWith('host.kap', 'secondary model PATCH skipped — config read failed', {
      model: 'kimi-k2',
    });
  });

  it('旧代回读：default_model 优先于单条目池键（池存在时引擎要求它是池键）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58645, 'tok-legacy-prec'));
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).endsWith('/api/v1/config') && init?.method !== 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: { secondary_model: { defaultModel: 'kimi-k2', models: { m3: '' } } } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    host.setSecondaryModelProvider(() => undefined);

    await host.ensure();

    expect(host.liveSecondaryModel).toBe('kimi-k2');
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

  it('throwOnError=true 把目录失败显式上抛，默认路径仍回退空表', async () => {
    state.spawn.mockImplementation(() => fakeChild(58645, 'tok-c5'));
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();

    await expect(host.fetchModelCatalog(false, true)).rejects.toThrow('503');
    await expect(host.fetchModelCatalog()).resolves.toEqual([]);
  });

  it('HTTP 200 但业务 code 非零时严格上抛且不写成功缓存', async () => {
    state.spawn.mockImplementation(() => fakeChild(58646, 'tok-c6'));
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) return { ok: true, status: 200, json: async () => ({ code: 500, data: {} }) };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();

    await expect(host.fetchModelCatalog(false, true)).rejects.toThrow('500');
    await expect(host.fetchModelCatalog()).resolves.toEqual([]);
  });

  it('严格调用合流非严格在途请求时仍 reject，非严格调用独立回退', async () => {
    state.spawn.mockImplementation(() => fakeChild(58647, 'tok-c7'));
    let rejectFetch!: (error: Error) => void;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) {
        return new Promise((_resolve, reject) => { rejectFetch = reject; });
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    const fallback = host.fetchModelCatalog();
    const strict = host.fetchModelCatalog(false, true);
    await vi.waitFor(() => expect(rejectFetch).toBeTypeOf('function'));
    rejectFetch(new Error('kap boom'));

    await expect(strict).rejects.toThrow('kap boom');
    await expect(fallback).resolves.toEqual([]);
  });

  it('严格请求先发起时，非严格合流调用仍回退为空表', async () => {
    state.spawn.mockImplementation(() => fakeChild(58648, 'tok-c8'));
    let rejectFetch!: (error: Error) => void;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) {
        return new Promise((_resolve, reject) => { rejectFetch = reject; });
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    const strict = host.fetchModelCatalog(false, true);
    const fallback = host.fetchModelCatalog();
    await vi.waitFor(() => expect(rejectFetch).toBeTypeOf('function'));
    rejectFetch(new Error('kap strict-first boom'));

    await expect(strict).rejects.toThrow('kap strict-first boom');
    await expect(fallback).resolves.toEqual([]);
  });

  it('并发非严格 force 请求失败时两个调用都回退而不 reject', async () => {
    state.spawn.mockImplementation(() => fakeChild(58649, 'tok-c9'));
    let rejectFetch!: (error: Error) => void;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) {
        return new Promise((_resolve, reject) => { rejectFetch = reject; });
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    const first = host.fetchModelCatalog(true);
    const second = host.fetchModelCatalog(true);
    await vi.waitFor(() => expect(rejectFetch).toBeTypeOf('function'));
    rejectFetch(new Error('force boom'));

    await expect(Promise.all([first, second])).resolves.toEqual([[], []]);
  });

  it.each([
    { code: 0, data: {} },
    { code: 0, data: { items: 'invalid' } },
    { code: 0, data: { items: [{ provider: 'kimi' }] } },
  ])('畸形目录载荷严格上抛且不写入成功缓存: %j', async (payload) => {
    state.spawn.mockImplementation(() => fakeChild(58650, 'tok-c10'));
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) return { ok: true, status: 200, json: async () => payload };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();

    await expect(host.fetchModelCatalog(false, true)).rejects.toThrow();
    await expect(host.fetchModelCatalog(false, true)).rejects.toThrow();
    // 失败请求不得永久占住 in-flight：两次都重新发起 HTTP；随后可恢复正常。
    const calls = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/api/v1/models'));
    expect(calls).toHaveLength(2);
    withCatalog();
    const recovered = await host.fetchModelCatalog(false, true);
    expect(recovered.map((m) => m.model)).toContain('kimi/k3');
  });

  it('已有成功缓存时 force 失败：严格上抛、默认回退旧缓存且不清空', async () => {
    state.spawn.mockImplementation(() => fakeChild(58651, 'tok-c11'));
    withCatalog();
    const host = new KapServerHost();
    const initial = await host.fetchModelCatalog(false, true);
    expect(initial.map((m) => m.model)).toContain('kimi/k3');

    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    await expect(host.fetchModelCatalog(true, true)).rejects.toThrow('503');
    // 失败不得覆盖成功缓存；非严格 force 回退上一次成功目录。
    await expect(host.fetchModelCatalog(true)).resolves.toEqual(initial);
    await expect(host.fetchModelCatalog(false, true)).resolves.toEqual(initial);
  });

  it('reset 后同代次旧响应不得覆盖新请求目录', async () => {
    state.spawn.mockImplementationOnce(() => fakeChild(58652, 'tok-c12a'));
    const oldModels = Promise.withResolvers<{ ok: boolean; status: number; json: () => Promise<unknown> }>();
    let modelsCall = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/models')) {
        modelsCall += 1;
        if (modelsCall === 1) return oldModels.promise;
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: { items: [{ provider: 'kimi', model: 'new/model' }] } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    const stale = host.fetchModelCatalog(true, true);
    await vi.waitFor(() => expect(modelsCall).toBe(1));

    host.stop();
    state.spawn.mockImplementationOnce(() => fakeChild(58653, 'tok-c12b'));
    const fresh = await host.fetchModelCatalog(true, true);
    expect(fresh.map((m) => m.model)).toEqual(['new/model']);

    oldModels.resolve({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { items: [{ provider: 'kimi', model: 'old/model' }] } }),
    });
    await expect(stale).rejects.toThrow('superseded');
    await expect(host.fetchModelCatalog(false, true)).resolves.toEqual(fresh);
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

/**
 * 父死看门狗 + 自采纳守卫（孤儿自愈切片 S2）。
 *
 * 用户可见症状：应用异常退出后重启，kimi 升级被「外部实例」永久挡住。两条复发
 * 路径都必须钉死：① 启动段失败后 `this.child` 仍指向活进程，下一次 ensure() 把
 * 自家 child 采纳成 external；② 真外部实例死亡后闸门仍为 true（ghost block）。
 */
describe('KapServerHost 父死看门狗与自采纳守卫', () => {
  const writeInstance = (pid: number, port: number, home = process.env.KIMI_CODE_HOME!): void => {
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'tok-inst');
    writeFileSync(
      join(home, 'server', 'instances', `inst-${port}.json`),
      JSON.stringify({ server_id: `inst-${port}`, pid, host: '127.0.0.1', port }),
    );
  };

  it('T1 spawn 后为自有 server 起看门狗（首参 = server pid）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58660, 'tok-wd1', 999_999));
    const host = new KapServerHost();
    await host.ensure();
    await nextWatchdog();

    expect(wdState.spawn).toHaveBeenCalledTimes(1);
    const [serverPid, ownerPid, opts] = wdState.spawn.mock.calls[0]!;
    expect(serverPid).toBe(999_999);
    expect(ownerPid).toBe(process.pid);
    // 身份必须原样透传（W5-A1-F2：丢掉 serverIdentity 会静默失去 PID 复用保护）。
    expect(opts).toEqual({ serverIdentity: 'linux:12345' });
    expect(idState.identity).toHaveBeenCalledWith(999_999);
    host.stop();
  });

  it('身份读不到时仍起看门狗（不传 serverIdentity）', async () => {
    idState.identity.mockResolvedValueOnce(undefined);
    state.spawn.mockImplementation(() => fakeChild(58667, 'tok-wd-noid'));
    const host = new KapServerHost();
    await host.ensure();
    await nextWatchdog();

    const [, , opts] = wdState.spawn.mock.calls.at(-1)!;
    expect(opts).toBeUndefined();
    host.stop();
  });

  it('T2 看门狗 spawn 报错 → 只降级日志，不杀 server（fail-open）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58661, 'tok-wd2'));
    const host = new KapServerHost();
    await host.ensure();
    const wd = await nextWatchdog();
    vi.mocked(killEngineTree).mockClear();

    wd.emit('error', new Error('spawn ENOENT'));

    expect(host.running).toBe(true);
    expect(killEngineTree).not.toHaveBeenCalled();
    const degraded = logState.error.mock.calls.some(
      (c) => c[0] === 'host.kap' && String(c[1]).includes('parent watchdog unavailable'),
    );
    expect(degraded).toBe(true);
    host.stop();
  });

  it('T3 stop()：先停 server，再让看门狗 EOF 收尾；绝不主动杀看门狗', async () => {
    state.spawn.mockImplementation(() => fakeChild(58662, 'tok-wd3'));
    const host = new KapServerHost();
    await host.ensure();
    const wd = await nextWatchdog();
    vi.mocked(killEngineTree).mockClear();

    host.stop();

    expect(killEngineTree).toHaveBeenCalledTimes(1);
    expect(wd.stdin!.end).toHaveBeenCalledTimes(1);
    const killOrder = vi.mocked(killEngineTree).mock.invocationCallOrder[0]!;
    const endOrder = wd.stdin!.end.mock.invocationCallOrder[0]!;
    // 调换顺序（先收看门狗）会让 server 失去最后的监护人 → 这条必须红。
    expect(killOrder).toBeLessThan(endOrder);
    expect(wd.kill).not.toHaveBeenCalled();
  });

  it('T4a waitHealthy 失败 → server + 看门狗成对清理（不留指向活进程的 child）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58663, 'tok-wd4', process.pid, { autoReady: false }));
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/api/v1/healthz')) throw new Error('connect ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    const starting = host.ensure();
    await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledTimes(1));
    const child = state.spawn.mock.results[0]!.value as FakeChild;
    const wd = await nextWatchdog();
    vi.mocked(killEngineTree).mockClear();

    // 让 waitHealthy 的 10s 预算立刻用完（每读一次时钟跳 60s），不真等。
    const realNow = Date.now;
    let ticks = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ticks++ * 60_000);
    try {
      child.stdout.emit('data', 'Kimi server: http://127.0.0.1:58663/#token=tok-wd4\n');
      await expect(starting).rejects.toThrow(/健康检查超时|health check timed out/);
    } finally {
      nowSpy.mockRestore();
    }

    expect(killEngineTree).toHaveBeenCalledTimes(1);
    expect(vi.mocked(killEngineTree).mock.calls[0]![0]).toBe(child);
    expect(wd.stdin!.end).toHaveBeenCalledTimes(1);
    // disposeChild 内部同样「server 先、看门狗后」，调换即红。
    expect(vi.mocked(killEngineTree).mock.invocationCallOrder[0]!).toBeLessThan(
      wd.stdin!.end.mock.invocationCallOrder[0]!,
    );
    expect(host.running).toBe(false);
    // 失败后不得把自己伪装成「外部实例」（那正是升级闸门被挡的复发路径）。
    expect(host.adoptedExternal).toBe(false);
  });

  it('T4b tryAdopt 拒绝自家 child（注册表里有自己的记录也不采纳）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58664, 'tok-self', process.pid));
    const host = new KapServerHost();
    const info = await host.ensure();
    // kimi web 会把自身写进 <home>/server/instances/*.json —— 指向同一个 pid。
    writeInstance(process.pid, 58665);
    fetchMock.mockClear();

    // 复测采纳路径：detectAtStartup 复用同一条 tryAdopt 逻辑（注册表说活着时做
    // healthz 双确认）；拒绝自家 child 必须发生在探活之前，不打它的 healthz。
    const det = await host.detectAtStartup();
    expect(det.running).toBe(false);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes(':58665'))).toBe(false);
    expect(host.adoptedExternal).toBe(false);
    expect(info.origin).toBe('http://127.0.0.1:58664');
    host.stop();
  });

  it('T5 外部实例进程死亡 → adoptedExternal 立即为 false（不再 ghost block）', async () => {
    const EXT_PID = 999_998;
    writeInstance(EXT_PID, 58666);
    // 「存活 → 死亡」的确定性模拟：只拦截对该 pid 的探活（signal 0）。
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => (signal === undefined ? realKill(pid) : realKill(pid, signal as NodeJS.Signals))) as typeof process.kill);
    const host = new KapServerHost();
    try {
      killSpy.mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === EXT_PID) return true; // 采纳时：还活着
        return signal === undefined ? realKill(pid) : realKill(pid, signal as NodeJS.Signals);
      }) as typeof process.kill);
      const info = await host.ensure();
      expect(info.origin).toBe('http://127.0.0.1:58666');
      expect(host.adoptedExternal).toBe(true);

      // 用户 Ctrl+C 掉了那个 kimi web：pid 不再存活 → 闸门必须放行。
      killSpy.mockImplementation((() => {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      }) as typeof process.kill);
      expect(host.adoptedExternal).toBe(false);
    } finally {
      killSpy.mockRestore();
      host.stop();
    }
  });

  it('T6 拿不到 token（启动失败）→ server + 看门狗成对清理', async () => {
    state.spawn.mockImplementation(() => fakeChild(58667, '', 5150, { autoReady: false }));
    const host = new KapServerHost();
    const starting = host.ensure();
    await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledTimes(1));
    const child = state.spawn.mock.results[0]!.value as FakeChild;
    const wd = await nextWatchdog();
    vi.mocked(killEngineTree).mockClear();

    // 就绪行**没有** token 段，home 里也没有 server.token → 拿不到 bearer。
    child.stdout.emit('data', 'Kimi server: http://127.0.0.1:58667/#token=\n');

    await expect(starting).rejects.toThrow(/token/);
    expect(killEngineTree).toHaveBeenCalledTimes(1);
    expect(wd.stdin!.end).toHaveBeenCalledTimes(1);
    expect(host.running).toBe(false);
  });

  it('T6b 就绪前提前退出 → 成对清理（killTree + 看门狗 EOF）', async () => {
    state.spawn.mockImplementation(() => fakeChild(58668, 'tok-early', 5150, { autoReady: false }));
    const host = new KapServerHost();
    const starting = host.ensure();
    await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledTimes(1));
    const child = state.spawn.mock.results[0]!.value as FakeChild;
    const wd = await nextWatchdog();
    vi.mocked(killEngineTree).mockClear();

    child.emit('exit', 1);

    await expect(starting).rejects.toThrow(/提前退出|exited early/);
    expect(killEngineTree).toHaveBeenCalledTimes(1);
    expect(wd.stdin!.end).toHaveBeenCalledTimes(1);
    expect(host.running).toBe(false);
  });

  it('T7 stop() 取消在途启动：迟到 ready/health 不得复活 info', async () => {
    state.spawn.mockImplementation(() => fakeChild(58669, 'tok-cancel', 5150, { autoReady: false }));
    const host = new KapServerHost();
    const starting = host.ensure();
    await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledTimes(1));
    host.stop();
    const child = state.spawn.mock.results[0]!.value as FakeChild;
    child.stdout.emit('data', 'Kimi server: http://127.0.0.1:58669/#token=tok-cancel\n');
    await expect(starting).rejects.toThrow(/start cancelled/);
    expect(host.running).toBe(false);
  });

  it('stop() 后立即 ensure 使用新代次而不是复用旧 starting', async () => {
    state.spawn
      .mockImplementationOnce(() => fakeChild(58671, 'tok-old', 5150, { autoReady: false }))
      .mockImplementationOnce(() => fakeChild(58672, 'tok-new'));
    const host = new KapServerHost();
    const first = host.ensure();
    await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledTimes(1));
    host.stop();
    const second = host.ensure();
    const oldChild = state.spawn.mock.results[0]!.value as FakeChild;
    oldChild.emit('exit', 1);

    await expect(first).rejects.toThrow();
    await expect(second).resolves.toMatchObject({ origin: 'http://127.0.0.1:58672' });
    expect(state.spawn).toHaveBeenCalledTimes(2);
  });

  it('并发 confirmAlive 失败只 reset 一代，两个 ensure 共享新启动', async () => {
    const home = process.env.KIMI_CODE_HOME!;
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'tok-ext-concurrent');
    writeFileSync(
      join(home, 'server', 'instances', 'probe-concurrent.json'),
      JSON.stringify({ server_id: 'probe-concurrent', pid: process.pid, host: '127.0.0.1', port: 58673 }),
    );
    const host = new KapServerHost();
    await host.ensure();
    expect(state.spawn).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async (url: string) => {
      const text = String(url);
      if (text.includes(':58673') && text.endsWith('/healthz')) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    state.spawn.mockImplementation(() => fakeChild(58674, 'tok-restart'));

    const [a, b] = await Promise.all([host.ensure(), host.ensure()]);
    expect(a.origin).toBe('http://127.0.0.1:58674');
    expect(b.origin).toBe('http://127.0.0.1:58674');
    expect(state.spawn).toHaveBeenCalledTimes(1);
  });

  it('stop() 后 confirmAlive 回调不得重新拉起 server', async () => {
    state.spawn.mockImplementation(() => fakeChild(58675, 'tok-stop-confirm'));
    const host = new KapServerHost();
    await host.ensure();
    expect(state.spawn).toHaveBeenCalledTimes(1);

    const pending = host.ensure();
    host.stop();
    await expect(pending).rejects.toThrow('start cancelled');
    expect(state.spawn).toHaveBeenCalledTimes(1);
  });

  it('T8 看门狗在 server 存活期间意外退出 → 记录退出信息并按退避重建，stop() 取消待重拉计时器', async () => {
    state.spawn.mockImplementation(() => fakeChild(58670, 'tok-wd-respawn', 5151));
    const host = new KapServerHost();
    await host.ensure();
    const wd1 = await nextWatchdog();
    expect(wdState.spawn).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      wd1.emit('exit', 1, null);
      expect(
        logState.warn.mock.calls.some(
          (c) =>
            c[0] === 'host.kap' &&
            String(c[1]).includes('parent watchdog exited') &&
            (c[2] as { willRetry?: boolean } | undefined)?.willRetry === true,
        ),
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(2);

      const wd2 = wdState.created.at(-1)!;
      wd2.emit('exit', 1, null);
      host.stop();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      host.stop();
    }
  });

  it('T8b 看门狗退避上限耗尽后停止重拉（willRetry:false），健康运行 ≥30s 后计数归零', async () => {
    isolation.isolate.mockClear();
    state.spawn.mockImplementation(() => fakeChild(58671, 'tok-wd-cap', 5152));
    const host = new KapServerHost();
    await host.ensure();
    expect(isolation.isolate).toHaveBeenCalledWith({
      pid: 5152,
      kind: 'engine-host',
      tag: 'kimi',
    });
    const wd1 = await nextWatchdog();

    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(31_000);
      wd1.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(2);

      wdState.created.at(-1)!.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(3);

      wdState.created.at(-1)!.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(4);

      wdState.created.at(-1)!.emit('exit', 1, null);
      expect(
        logState.warn.mock.calls.some(
          (c) =>
            c[0] === 'host.kap' &&
            String(c[1]).includes('parent watchdog exited') &&
            (c[2] as { willRetry?: boolean } | undefined)?.willRetry === false,
        ),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
      host.stop();
    }
  });

  it('并发启动探测与只读目录采纳同一实例，不互相覆盖且只在目录变化时通知', async () => {
    const home = process.env.KIMI_CODE_HOME!;
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'tok-concurrent');
    writeFileSync(join(home, 'server', 'instances', 'probe.json'), JSON.stringify({
      server_id: 'probe', pid: process.pid, host: '127.0.0.1', port: 58690,
    }));
    const health = Promise.withResolvers<void>();
    const models = Promise.withResolvers<void>();
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/api/v1/healthz')) {
        return health.promise.then(() => ({ ok: true, status: 200, json: async () => ({}) }));
      }
      if (url.endsWith('/api/v1/models')) {
        return models.promise.then(() => ({
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: { items: [{ provider: 'kimi', model: 'kimi/k3' }] } }),
        }));
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) });
    });
    const host = new KapServerHost();
    let notifications = 0;
    host.onCatalogChanged(() => { notifications += 1; });
    const adopting = host.detectAtStartup();
    const fetching = host.fetchModelCatalog(false, true, false);
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter((call) => String(call[0]).endsWith('/api/v1/healthz'))).toHaveLength(1));
    health.resolve();
    await vi.waitFor(() => expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/api/v1/models'))).toBe(true));
    models.resolve();
    await expect(fetching).resolves.toEqual([{ model: 'kimi/k3', provider: 'kimi' }]);
    await adopting;
    expect(host.adoptedExternal).toBe(true);
    expect(notifications).toBe(2);
    await host.fetchModelCatalog(false, true, false);
    expect(notifications).toBe(2);
    host.stop();
  });
});


describe('KapServerHost read-only lifecycle', () => {
  it('drops a stale external reference and rediscovers the restarted instance', async () => {
    const home = process.env.KIMI_CODE_HOME!;
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    const instance = (port: number) => writeFileSync(
      join(home, 'server', 'instances', 'probe.json'),
      JSON.stringify({ server_id: 'probe', pid: process.pid, host: '127.0.0.1', port }),
    );
    writeFileSync(join(home, 'server.token'), 'old-token');
    instance(58691);
    let oldAlive = true;
    fetchMock.mockImplementation(async (url: string) => {
      const old = url.includes('58691');
      if (url.endsWith('/api/v1/healthz')) return { ok: old ? oldAlive : true, status: old && !oldAlive ? 503 : 200, json: async () => ({}) };
      if (url.endsWith('/api/v1/models')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { items: [{ provider: 'kimi', model: old ? 'old-model' : 'new-model' }] } }) };
      }
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
    });
    const host = new KapServerHost();
    await host.ensure();
    expect((await host.fetchModelCatalog(false, true, false))[0]?.model).toBe('old-model');

    oldAlive = false;
    writeFileSync(join(home, 'server.token'), 'new-token');
    instance(58692);
    expect((await host.fetchModelCatalog(true, true, false))[0]?.model).toBe('new-model');
    host.stop();
  });

  it('coalesces startup with an in-flight read-only adoption instead of spawning twice', async () => {
    const home = process.env.KIMI_CODE_HOME!;
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'external-token');
    writeFileSync(join(home, 'server', 'instances', 'external.json'), JSON.stringify({
      server_id: 'external', pid: process.pid, host: '127.0.0.1', port: 58695,
    }));
    const health = Promise.withResolvers<void>();
    let healthCalls = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/api/v1/healthz')) {
        healthCalls += 1;
        return health.promise.then(() => ({ ok: true, status: 200 }));
      }
      if (url.endsWith('/api/v1/models')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ code: 0, data: { items: [{ provider: 'kimi', model: 'kimi/k3' }] } }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) });
    });
    const host = new KapServerHost();
    const fetching = host.fetchModelCatalog(false, true, false);
    await vi.waitFor(() => expect(healthCalls).toBe(1));
    const starting = host.ensure();
    health.resolve();
    await expect(fetching).resolves.toEqual([{ provider: 'kimi', model: 'kimi/k3' }]);
    await expect(starting).resolves.toMatchObject({ origin: 'http://127.0.0.1:58695' });
    expect(healthCalls).toBe(1);
    expect(state.spawn).not.toHaveBeenCalled();
    host.stop();
  });

  it('does not return an obsolete starting server after stop while a read is waiting', async () => {
    state.spawn.mockImplementation(() => fakeChild(58696, 'owned-token', 5150, { autoReady: false }));
    const config = Promise.withResolvers<void>();
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (url.endsWith('/api/v1/config') && init?.method !== 'POST') {
        return config.promise.then(() => ({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) }));
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) });
    });
    const host = new KapServerHost();
    const starting = host.ensure();
    await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledTimes(1));
    const child = state.spawn.mock.results[0]!.value as FakeChild;
    child.stdout.emit('data', 'Kimi server: http://127.0.0.1:58696/#token=owned-token\n');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/api/v1/config'))).toBe(true));
    const reading = host.fetchModelCatalog(false, true, false);
    host.stop();
    config.resolve();
    await expect(starting).rejects.toThrow();
    await expect(reading).rejects.toThrow('unavailable');
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/api/v1/models'))).toBe(false);
  });

  it('does not adopt another external instance while an owned child is starting', async () => {
    state.spawn.mockImplementation(() => fakeChild(58693, 'owned-token', 5150, { autoReady: false }));
    const host = new KapServerHost();
    const starting = host.ensure();
    await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledTimes(1));
    const home = process.env.KIMI_CODE_HOME!;
    mkdirSync(join(home, 'server', 'instances'), { recursive: true });
    writeFileSync(join(home, 'server.token'), 'external-token');
    writeFileSync(join(home, 'server', 'instances', 'external.json'), JSON.stringify({
      server_id: 'external', pid: process.pid, host: '127.0.0.1', port: 58694,
    }));
    const detecting = host.detectAtStartup();
    const child = state.spawn.mock.results[0]!.value as FakeChild;
    child.stdout.emit('data', 'Kimi server: http://127.0.0.1:58693/#token=owned-token\n');
    await starting;
    expect((await detecting).running).toBe(false);
    expect(host.adoptedExternal).toBe(false);
    host.stop();
    expect(killEngineTree).toHaveBeenCalledWith(child, { group: false });
  });
});
