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

const state = vi.hoisted(() => ({
  spawn: vi.fn<(...args: [string, string[], { env: Record<string, string> }]) => FakeChild>(),
  fetchWithTimeout: vi.fn(),
  /** CLI 解析结果（用例可变；默认裸 opencode）。 */
  cliSpec: { command: 'opencode', args: ['serve'] } as { command: string; args: string[]; shell?: boolean; installType?: string },
  /** CLI 版本（用例可变；默认 2.0.20 = 软门直接 decided，既有用例零干扰）。 */
  version: '2.0.20' as string | undefined,
  /** 主进程日志面（断言敏感串不落盘；host 无 compatAudit，日志即审计面）。 */
  logs: [] as unknown[][],
}));
/**
 * 看门狗独立 mock（R-14）：真看门狗会自己 spawn 一个进程并占用 `child_process`
 * 调用面 —— 不隔离会让本文件所有 spawn 序号/次数断言假红。
 */
const wdState = vi.hoisted(() => ({
  spawn: vi.fn<(serverPid: number, ownerPid?: number, opts?: { serverIdentity?: string }) => unknown>(),
  created: [] as FakeWatchdog[],
}));
/** 身份原语隔离（W5-A2-01）：避免 Windows 上 `execFile` 被桩后 identity 永挂。 */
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
vi.mock('../killTree', () => ({ killEngineTree: vi.fn() }));
// v2 起 host 还消费 `rejectNonV2` 与 `probeOpencodeVersion`（版本门）——**夹具必须补全**，
// 否则漏接线在测试里永远不报错（「stub 不覆盖新字段」那类假绿）。
vi.mock('./resolveOpencode', () => ({
  resolveOpencodeCli: () => state.cliSpec,
  probeOpencodeVersion: () => state.version,
  rejectNonV2: () => undefined,
  resolveOpencodeConfigPath: () => ({ configPath: '', configExists: false }),
}));
// B 案（§2.2.4）要求 `/api/config` 的 body 不落日志；日志必须可捕获才能钉住。
vi.mock('../../log/logger', () => ({
  log: {
    debug: (...args: unknown[]) => state.logs.push(args),
    info: (...args: unknown[]) => state.logs.push(args),
    warn: (...args: unknown[]) => state.logs.push(args),
    error: (...args: unknown[]) => state.logs.push(args),
  },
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
  wd.pid = 9101;
  wd.stdin = { end: vi.fn() };
  wd.kill = vi.fn();
  return wd;
}

function fakeChild(
  port: number,
  pid = 4242,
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
  if (opts.autoReady !== false) {
    setTimeout(() => child.stdout.emit('data', `opencode server listening on http://127.0.0.1:${port}\n`), 0);
  }
  return child;
}

/** 等看门狗真正挂上（身份读取是异步的），返回最近一只。 */
async function nextWatchdog(): Promise<FakeWatchdog> {
  await vi.waitFor(() => expect(wdState.created.length).toBeGreaterThan(0), { timeout: 5000 });
  return wdState.created[wdState.created.length - 1]!;
}

function spawnEnvOf(call: number): Record<string, string> {
  const args = state.spawn.mock.calls[call]!;
  return args[2].env;
}

// 每个用例前装默认桩：健康检查 / 目录都回空 JSON 的 200（用例可覆写模拟目录响应）。
// 放在 beforeEach（而非模块顶层）—— afterEach 的 clearAllMocks 会清掉实现。
const ORIGINAL_PARENT_CONTENT = process.env.OPENCODE_CONFIG_CONTENT;
beforeEach(() => {
  delete process.env.OPENCODE_CONFIG_CONTENT;
  state.logs.length = 0;
  state.fetchWithTimeout.mockImplementation(async () => ({
    ok: true,
    status: 200,
    text: async () => '{}',
    json: async () => ({}),
  }));
  wdState.created.length = 0;
  wdState.spawn.mockImplementation(() => {
    const wd = makeWatchdog();
    wdState.created.push(wd);
    return wd;
  });
});

afterEach(() => {
  vi.clearAllMocks();
  state.version = '2.0.20';
  state.logs.length = 0;
  if (ORIGINAL_PARENT_CONTENT === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
  else process.env.OPENCODE_CONFIG_CONTENT = ORIGINAL_PARENT_CONTENT;
});

describe('OpencodeServerHost 共享 server 配置语义', () => {
  it('spawn 用 provider 当前值；provider 变空后下次 spawn 只余 feature-scoped experimental，不再注入旧 agents', async () => {
    // B 案启用（2.2.2）：空角色表后仍允许 `experimental`（todo），但**绝不**再带 agents。
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41234 + state.spawn.mock.calls.length));
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      // 用户未设置 experimental.todo → B 判定 unset：合并 + 至多一次重启。
      if (String(url).includes('/api/config')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([{ type: 'document', path: '/proj/opencode.json', info: {} }]),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost();
    let cfg: { content: string; key: string } | undefined = {
      content: '{"agents":{"cs-a":{"model":"p/m"}}}',
      key: 'k1',
    };
    host.setSubagentConfigProvider(() => cfg);

    await host.ensure(undefined, '/proj');
    // 首启不带本端 experimental；判定 unset 后合并并重启恰好一次。
    expect(state.spawn).toHaveBeenCalledTimes(2);
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBe('{"agents":{"cs-a":{"model":"p/m"}}}');
    expect(JSON.parse(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT!)).toEqual({
      agents: { 'cs-a': { model: 'p/m' } },
      experimental: { todo: true },
    });

    // 换代 + 配置清空（改回跟随主模型）
    cfg = undefined;
    host.stop();
    await host.ensure(undefined, '/proj');

    expect(state.spawn).toHaveBeenCalledTimes(4);
    // 首启（角色已清、todo 尚未判定）：env 不写该键。
    expect(spawnEnvOf(2).OPENCODE_CONFIG_CONTENT).toBeUndefined();
    // **精确比对**：旧 agents 彻底消失；允许（且仅允许）feature-scoped experimental。
    expect(spawnEnvOf(3).OPENCODE_CONFIG_CONTENT).toBe('{"experimental":{"todo":true}}');
  });

  it('provider 变更后换代即用新配置（旧快照不参战）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41235 + state.spawn.mock.calls.length));
    const host = new OpencodeServerHost();
    let cfg: { content: string; key: string } | undefined = { content: '{"model":"OLD"}', key: 'k-old' };
    host.setSubagentConfigProvider(() => cfg);

    await host.ensure({ content: '{"model":"STALE"}', key: 'k-stale' });
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBe('{"model":"OLD"}');

    cfg = { content: '{"model":"NEW"}', key: 'k-new' };
    host.stop();
    await host.ensure();
    expect(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT).toBe('{"model":"NEW"}');
  });

  it('没注册 provider 时仍接受显式参数（单测/独立用法）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41236));
    const host = new OpencodeServerHost();

    await host.ensure({ content: '{"model":"EXPLICIT"}', key: 'k' });

    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBe('{"model":"EXPLICIT"}');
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
 * B 案（§2.2.2）：先起服务 → 只读 `/api/config` 的 experimental → 判定 →
 * 仅在 unset 时合并 + 至多一次重启。`/api/config` 含 API key，body 不许落日志。
 *
 * 4 组判定：false 尊重（spawn 1）/ true 不注入（spawn 1）/ unset 合并并重启一次
 * （spawn 2）/ 读取失败保持未决（spawn 1，下次冷启动重试）。
 */
describe('OpencodeServerHost todo 配置注入（B 案）', () => {
  const DOC = (info: unknown, path = '/proj/opencode.json') => ({ type: 'document', path, info });
  const configCalls = (): number =>
    state.fetchWithTimeout.mock.calls.filter((call) => String(call[0]).includes('/api/config')).length;

  /** 按 URL 分派：`/api/config` 由用例给定，其余（健康检查）回空 200。 */
  function stubConfig(config: { ok?: boolean; status?: number; body?: string }) {
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/config')) {
        return {
          ok: config.ok ?? true,
          status: config.status ?? (config.ok === false ? 500 : 200),
          text: async () => config.body ?? '[]',
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
  }

  const logText = (): string => JSON.stringify(state.logs);
  const warning = (msg: string): Record<string, unknown> | undefined =>
    state.logs
      .filter((args) => args[0] === 'host.opencode' && args[1] === msg)
      .map((args) => (args[2] ?? {}) as Record<string, unknown>)[0];

  it('★ 显式 todo:false → 尊重：spawn 1 次、不注入、不重启', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41300 + state.spawn.mock.calls.length));
    stubConfig({
      body: JSON.stringify([DOC({ experimental: { todo: false, background_compaction: true } })]),
    });
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: 'parent/m' });
    const host = new OpencodeServerHost();

    await host.ensure(undefined, '/proj');

    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(configCalls()).toBe(1);
    // 父值原样（合并后重序列化）；不得把 false 覆盖成 true。
    const env = JSON.parse(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT!);
    expect(env).toEqual({ model: 'parent/m' });
    expect(env.experimental).toBeUndefined();
  });

  it('★ 显式 todo:true → 已可用：spawn 1 次、不重复注入、不重启', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41301 + state.spawn.mock.calls.length));
    stubConfig({ body: JSON.stringify([DOC({ experimental: { todo: true, media_blob: true } })]) });
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: 'parent/m' });
    const host = new OpencodeServerHost();

    await host.ensure(undefined, '/proj');

    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(configCalls()).toBe(1);
    // 用户/managed 已开：本端不写 experimental（父 env 的键保持原样）。
    expect(JSON.parse(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT!)).toEqual({ model: 'parent/m' });
  });

  it('★ unset → 合并 effective + todo:true，stop + 重 spawn 恰好一次；父 env/agents 合并保留', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41302 + state.spawn.mock.calls.length));
    stubConfig({
      body: JSON.stringify([
        // 更早的显式 false 必须被后一条 document 覆盖（last-wins）。
        DOC({ experimental: { todo: false } }, '/proj/a.json'),
        DOC({ experimental: { background_compaction: true } }),
      ]),
    });
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      model: 'parent/m',
      agents: { keep: { model: 'keep/m' } },
    });
    const host = new OpencodeServerHost();
    host.setSubagentConfigProvider(() => ({
      content: '{"agents":{"cs-reviewer":{"model":"p/m"}}}',
      key: 'k',
    }));

    await host.ensure(undefined, '/proj');

    expect(state.spawn).toHaveBeenCalledTimes(2);
    // 至多一次读取/重启（递归入口不再读）。
    expect(configCalls()).toBe(1);
    // 首启：父 env + 本端角色合并，但**不带**本端 experimental。
    const first = JSON.parse(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT!);
    expect(first.experimental).toBeUndefined();
    expect(first.agents).toEqual({ keep: { model: 'keep/m' }, 'cs-reviewer': { model: 'p/m' } });
    // 重启后：effective 其它键保留 + todo:true；agents 逐角色合并不丢父角色。
    const second = JSON.parse(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT!);
    expect(second.model).toBe('parent/m');
    expect(second.agents).toEqual({ keep: { model: 'keep/m' }, 'cs-reviewer': { model: 'p/m' } });
    expect(second.experimental).toEqual({ background_compaction: true, todo: true });
    // 读取必须带首个显式会话目录（项目级 opencode.json 的 effective）。
    const cfgCall = state.fetchWithTimeout.mock.calls.find((call) =>
      String(call[0]).includes('/api/config'),
    )!;
    const init = cfgCall[1] as { headers: Record<string, string> };
    expect(init.headers['x-opencode-directory']).toBe(encodeURIComponent('/proj'));
    // 启动序列时序证据：第一个 spawn → 读 /api/config → 第二个 spawn（重启）。
    const cfgIndex = state.fetchWithTimeout.mock.calls.findIndex((call) =>
      String(call[0]).includes('/api/config'),
    );
    const cfgOrder = state.fetchWithTimeout.mock.invocationCallOrder[cfgIndex]!;
    expect(state.spawn.mock.invocationCallOrder[0]).toBeLessThan(cfgOrder);
    expect(cfgOrder).toBeLessThan(state.spawn.mock.invocationCallOrder[1]!);
  });

  it.each([
    ['HTTP 500', { ok: false, status: 500, body: '{"apiKey":"SUPER_SECRET"}' }, 'http'],
    ['HTML 假成功', { ok: true, status: 200, body: '<!doctype html><html><body>SUPER_SECRET</body></html>' }, 'html'],
    ['JSON 解析失败', { ok: true, status: 200, body: 'not-json SUPER_SECRET' }, 'parse'],
  ])(
    '★ /api/config %s → 不重启、保持未决（下次冷启动重试），只记摘要不记 body',
    async (_label, config, reason) => {
      state.version = '2.2.2';
      state.spawn.mockImplementation(() => fakeChild(41310 + state.spawn.mock.calls.length));
      stubConfig(config as { ok?: boolean; status?: number; body?: string });
      const host = new OpencodeServerHost();

      await host.ensure(undefined, '/proj');

      expect(state.spawn).toHaveBeenCalledTimes(1);
      expect(configCalls()).toBe(1);
      expect(warning('todo config read failed — todo left undecided')?.reason).toBe(reason);
      // 敏感串绝不进日志（host 无 compatAudit；日志即唯一审计面）。
      expect(logText()).not.toContain('SUPER_SECRET');

      // todoDecided 保持 false：下一次冷启动必须重新读取（而不是永久跳过）。
      host.stop();
      await host.ensure(undefined, '/proj');
      expect(state.spawn).toHaveBeenCalledTimes(2);
      expect(configCalls()).toBe(2);
    },
  );

  it('★ /api/config 响应含 SUPER_SECRET → 只投影 {type,path,experimental}，不进日志/env', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41320 + state.spawn.mock.calls.length));
    stubConfig({
      body: JSON.stringify([
        {
          type: 'document',
          path: '/proj/opencode.json',
          // 真实响应里这些兄弟键带明文凭据；投影必须丢掉它们。
          apiKey: 'SUPER_SECRET',
          info: {
            apiKey: 'SUPER_SECRET',
            headers: { Authorization: 'Bearer SUPER_SECRET' },
            experimental: { todo: true },
          },
        },
      ]),
    });
    const host = new OpencodeServerHost();

    await host.ensure(undefined, '/proj');

    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(logText()).not.toContain('SUPER_SECRET');
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT ?? '').not.toContain('SUPER_SECRET');
    expect(JSON.stringify(host)).not.toContain('SUPER_SECRET');
  });

  it('★ 2.0.x 软门：直接 decided —— 不读 /api/config、不重启、不注入', async () => {
    state.version = '2.0.20';
    state.spawn.mockImplementation(() => fakeChild(41330 + state.spawn.mock.calls.length));
    // 端点即使会回 unset 也不该被读取。
    stubConfig({ body: JSON.stringify([DOC({})]) });
    const host = new OpencodeServerHost();

    await host.ensure(undefined, '/proj');

    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(configCalls()).toBe(0);
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  it('★ 空角色 + todo 启用 → env 含 experimental、不含 agents（§2.2.6 合同修订锚点）', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41340 + state.spawn.mock.calls.length));
    stubConfig({ body: JSON.stringify([DOC({})]) });
    const host = new OpencodeServerHost();
    host.setSubagentConfigProvider(() => undefined);

    await host.ensure(undefined, '/proj');

    expect(state.spawn).toHaveBeenCalledTimes(2);
    // 首启零注入；重启后只叠加 feature-scoped experimental。
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT).toBe('{"experimental":{"todo":true}}');
    expect(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT).not.toContain('agents');
  });

  it('★ 父 env content 顶层键保留（合并而非覆盖）', async () => {
    // 2.0.x 走软门：只验证 spawn 时的父 env 合并，不受 B 的重启干扰。
    state.version = '2.0.20';
    state.spawn.mockImplementation(() => fakeChild(41350 + state.spawn.mock.calls.length));
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      model: 'parent/m',
      experimental: { media_blob: true },
    });
    const host = new OpencodeServerHost();
    host.setSubagentConfigProvider(() => ({
      content: '{"agents":{"cs-a":{"model":"p/m"}}}',
      key: 'k',
    }));

    await host.ensure(undefined, '/proj');

    expect(JSON.parse(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT!)).toEqual({
      model: 'parent/m',
      experimental: { media_blob: true },
      agents: { 'cs-a': { model: 'p/m' } },
    });
  });

  it('★ 父 env content 非法 JSON → 保留父值、不注入、不重启', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41360 + state.spawn.mock.calls.length));
    process.env.OPENCODE_CONFIG_CONTENT = 'not-json{';
    stubConfig({ body: JSON.stringify([DOC({})]) });
    const host = new OpencodeServerHost();
    host.setSubagentConfigProvider(() => ({
      content: '{"agents":{"cs-a":{"model":"p/m"}}}',
      key: 'k',
    }));

    await host.ensure(undefined, '/proj');

    // 绝不拿本端 content 覆盖未知父值；也无法注入 → 不重启。
    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBe('not-json{');
    expect(configCalls()).toBe(1);
    expect(logText()).toContain('parent OPENCODE_CONFIG_CONTENT is not a JSON object');
  });

  // ---------------------------------------------------------------- 目录感知判定
  //
  // 红队（W5 视角4）实测出的真实失效路径：渲染层预载目录时走的是**无目录**
  // `ensure()`（chatStore 启动预取 → OpencodeHost.getCatalog），此时 server cwd 是
  // userData —— 它的 effective 里**没有项目级** `opencode.json`。拿它判定会把项目级
  // 显式 `todo:false` 判成 unset，注入的 content 文档又排在 project 文档之后，
  // 于是「尊重用户关闭」被静默变成「覆盖成开启」。
  //
  // 修法：无目录 → 不判定（defer）；首个带目录的 ensure（真实会话）才读回并至多
  // 重启一次。下面两条锚点分别钉住 defer 与「运行中补判定」。
  it('★ 无目录 ensure（预载）→ 不读 /api/config、不注入、不重启', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41370 + state.spawn.mock.calls.length));
    stubConfig({ body: JSON.stringify([DOC({})]) });
    const host = new OpencodeServerHost();

    await host.ensure();

    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(configCalls()).toBe(0);
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(logText()).toContain('todo bootstrap deferred');
  });

  it('★ 运行中补判定：无目录先起 → 带目录 ensure 读到显式 false 则尊重（不重启）', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41380 + state.spawn.mock.calls.length));
    stubConfig({ body: JSON.stringify([DOC({ experimental: { todo: false } })]) });
    const host = new OpencodeServerHost();

    const first = await host.ensure();
    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(configCalls()).toBe(0);

    const second = await host.ensure(undefined, '/proj');
    expect(second).toBe(first);
    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(configCalls()).toBe(1);
    // 用户显式关闭：既不注入也不重启，env 保持不写该键。
    expect(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(logText()).toContain('todo disabled by user config');
  });

  it('★ 补判定读失败 → 每代只试一次（不把 8s 预算摊到每次 ensure）', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41374 + state.spawn.mock.calls.length));
    stubConfig({ ok: false, status: 500 });
    const host = new OpencodeServerHost();

    await host.ensure();
    await host.ensure(undefined, '/proj');
    await host.ensure(undefined, '/proj');
    await host.ensure(undefined, '/proj');

    expect(configCalls()).toBe(1);
    expect(state.spawn).toHaveBeenCalledTimes(1);
    expect(logText()).toContain('todo config read failed');
  });

  it('★ 运行中补判定：无目录先起 → 带目录 ensure 判 unset 则注入并恰好重启一次', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41390 + state.spawn.mock.calls.length));
    stubConfig({ body: JSON.stringify([DOC({ experimental: { background_compaction: true } })]) });
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: 'parent/m' });
    const host = new OpencodeServerHost();

    const first = await host.ensure();
    const second = await host.ensure(undefined, '/proj');

    expect(second).not.toBe(first);
    expect(state.spawn).toHaveBeenCalledTimes(2);
    // 用户其它 experimental 键保留，只叠加 todo。
    expect(JSON.parse(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT!)).toEqual({
      model: 'parent/m',
      experimental: { background_compaction: true, todo: true },
    });
    // 再调一次不重复判定/重启。
    await host.ensure(undefined, '/proj');
    expect(state.spawn).toHaveBeenCalledTimes(2);
    expect(configCalls()).toBe(1);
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
      settings: { apiKey: 'sk-SECRET-KEY', baseURL: 'https://user:SECRET-PASS@example.invalid/v1/SECRET-PATH?key=SECRET-QUERY' },
      headers: { Authorization: 'Bearer SECRET-TOKEN' },
    };
    stubEndpoints({ modelSeq: [[sensitive], [sensitive]], pluginSeq: [PLUGINS_ON, PLUGINS_ON] });
    const host = new OpencodeServerHost(...FAST);

    const cat = await host.getCatalog();

    expect(cat.models.map((m) => m.slug)).toEqual(['p/m1']);
    // 白名单提取脱敏后的 origin，严禁携带路径/凭据或透传 settings/headers。
    expect(cat.models[0]?.baseUrl).toBe('https://example.invalid');
    // 整个返回体都不许出现密钥原文（防未来某天有人把条目 spread 进来）。
    expect(JSON.stringify(cat)).not.toContain('SECRET');
    expect(cat.models[0]).not.toHaveProperty('settings');
    expect(cat.models[0]).not.toHaveProperty('headers');
  });

  it('C1 回归：/api/model/default 填充 defaultModel 与 defaults，且剥离 settings/headers 密钥', async () => {
    state.spawn.mockImplementation(() => fakeChild(41262));
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      }
      if (u.includes('/api/model/default')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: {
                id: 'deepseek-flash',
                modelID: 'deepseek-flash',
                providerID: 'deepseek',
                settings: { apiKey: 'sk-SECRET-DEFAULT-KEY' },
                headers: { Authorization: 'Bearer SECRET-DEFAULT-TOKEN' },
              },
            }),
        };
      }
      if (u.includes('/api/model')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: [model('step-5', 'openrouter'), model('deepseek-flash', 'deepseek')],
            }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost(...FAST);
    const cat = await host.getCatalog();
    expect(cat.settled).toBe(true);
    expect(cat.defaultModel).toBe('deepseek/deepseek-flash');
    expect(cat.defaults).toEqual({ deepseek: 'deepseek-flash' });
    expect(JSON.stringify(cat)).not.toContain('SECRET');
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

/**
 * 父死看门狗（孤儿自愈切片 S2）：应用硬死后由独立进程收掉 `opencode serve`；
 * 看门狗自身任何失败都必须 fail-open（引擎不能因为「保护装不上」而不可用）。
 */
describe('OpencodeServerHost 父死看门狗', () => {
  it('T1 spawn 后为自有 serve 起看门狗（首参 = server pid）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41290, 777_777));
    const host = new OpencodeServerHost();
    await host.ensure();
    await nextWatchdog();

    expect(wdState.spawn).toHaveBeenCalledTimes(1);
    const [serverPid, ownerPid, opts] = wdState.spawn.mock.calls[0]!;
    expect(serverPid).toBe(777_777);
    expect(ownerPid).toBe(process.pid);
    expect(opts).toEqual({ serverIdentity: 'linux:12345' });
    expect(idState.identity).toHaveBeenCalledWith(777_777);
    host.stop();
  });

  it('身份读不到时仍起看门狗（不传 serverIdentity）', async () => {
    idState.identity.mockResolvedValueOnce(undefined);
    state.spawn.mockImplementation(() => fakeChild(41295, 4242));
    const host = new OpencodeServerHost();
    await host.ensure();
    await nextWatchdog();

    const [, , opts] = wdState.spawn.mock.calls.at(-1)!;
    expect(opts).toBeUndefined();
    host.stop();
  });

  it('T2 看门狗 spawn 报错 → serve 照常运行（fail-open，不杀）', async () => {
    state.spawn.mockImplementation(() => fakeChild(41291));
    const host = new OpencodeServerHost();
    await host.ensure();
    const wd = await nextWatchdog();
    vi.mocked(killEngineTree).mockClear();

    wd.emit('error', new Error('spawn ENOENT'));

    expect(host.running).toBe(true);
    expect(killEngineTree).not.toHaveBeenCalled();
    expect(
      state.logs.some(
        (args) => args[0] === 'host.opencode' && String(args[1]).includes('parent watchdog unavailable'),
      ),
    ).toBe(true);
    host.stop();
  });

  it('T3 stop()：先停 serve 再让看门狗 EOF 收尾；绝不主动杀看门狗', async () => {
    state.spawn.mockImplementation(() => fakeChild(41292));
    const host = new OpencodeServerHost();
    await host.ensure();
    const wd = await nextWatchdog();
    vi.mocked(killEngineTree).mockClear();

    host.stop();

    expect(killEngineTree).toHaveBeenCalledTimes(1);
    expect(wd.stdin!.end).toHaveBeenCalledTimes(1);
    const killOrder = vi.mocked(killEngineTree).mock.invocationCallOrder[0]!;
    const endOrder = wd.stdin!.end.mock.invocationCallOrder[0]!;
    expect(killOrder).toBeLessThan(endOrder);
    expect(wd.kill).not.toHaveBeenCalled();
  });

  it('T4 waitHealthy 失败 → serve + 看门狗成对清理，running 不再谎报', async () => {
    state.spawn.mockImplementation(() => fakeChild(41293, 4242, { autoReady: false }));
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/info')) throw new Error('connect ECONNREFUSED');
      return { ok: true, status: 200, text: async () => '{}' };
    });
    const host = new OpencodeServerHost();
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
      child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:41293\n');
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
  });

  it('T5 就绪行失败 → serve + 看门狗成对清理', async () => {
    state.spawn.mockImplementation(() => fakeChild(41294, 4242, { autoReady: false }));
    const host = new OpencodeServerHost();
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

  it('T6 stop() 取消在途启动：迟到 ready/health 不得复活 server 或 baseUrl', async () => {
    state.spawn.mockImplementation(() => fakeChild(41295, 4242, { autoReady: false }));
    const host = new OpencodeServerHost();
    const starting = host.ensure();
    await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledTimes(1));
    host.stop();
    const child = state.spawn.mock.results[0]!.value as FakeChild;
    child.stdout.emit('data', 'opencode server listening on http://127.0.0.1:41295\n');
    await expect(starting).rejects.toThrow(/start cancelled/);
    expect(host.running).toBe(false);
    expect(host.url).toBe('');
  });

  it('T7 看门狗在 serve 存活期间意外退出 → 记录退出信息并按退避重建，stop() 取消待重拉计时器', async () => {
    state.spawn.mockImplementation(() => fakeChild(41296, 4242));
    const host = new OpencodeServerHost();
    await host.ensure();
    const wd1 = await nextWatchdog();
    expect(wdState.spawn).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      wd1.emit('exit', 1, 'SIGKILL');
      expect(
        state.logs.some(
          (args) =>
            args[0] === 'host.opencode' &&
            String(args[1]).includes('parent watchdog exited') &&
            (args[2] as { code?: number; signal?: string; willRetry?: boolean } | undefined)?.willRetry === true,
        ),
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(2);

      // 二次退出后在退避窗口内 stop()，不得再重建第 3 个看门狗。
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

  it('T7b 看门狗退避上限耗尽后停止重拉（willRetry:false），健康运行 ≥30s 后计数归零', async () => {
    state.spawn.mockImplementation(() => fakeChild(41297, 4243));
    const host = new OpencodeServerHost();
    await host.ensure();
    const wd1 = await nextWatchdog();

    vi.useFakeTimers();
    try {
      // 健康运行 31s 后意外退出 → 重置为 attempt 1，按 1s 重拉。
      await vi.advanceTimersByTimeAsync(31_000);
      wd1.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(2);

      // 连续秒退走完 3s、10s 两档，第 4 次退出后耗尽上限（willRetry: false）。
      wdState.created.at(-1)!.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(3);

      wdState.created.at(-1)!.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(4);

      wdState.created.at(-1)!.emit('exit', 1, null);
      expect(
        state.logs.some(
          (args) =>
            args[0] === 'host.opencode' &&
            String(args[1]).includes('parent watchdog exited') &&
            (args[2] as { willRetry?: boolean } | undefined)?.willRetry === false,
        ),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wdState.spawn).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
      host.stop();
    }
  });
});

describe('OpencodeServerHost OAuth 兼容（定价 / 项目目录路由 / 集成 / onReady）', () => {
  const FAST = [600, 0] as const;
  const PLUGINS_ON = [{ id: 'opencode.config.provider' }];

  it('仅保留内置 opencode provider 的 0/0 免费定价，本地 ollama/自定义 provider 0/0 仍归一为 undefined', async () => {
    state.spawn.mockImplementation(() => fakeChild(41410));
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      if (u.includes('/api/model')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: [
                { id: 'free-zen', modelID: 'free-zen', providerID: 'opencode', cost: [{ input: 0, output: 0 }] },
                { id: 'qwen', modelID: 'qwen', providerID: 'ollama', cost: [{ input: 0, output: 0 }] },
              ],
            }),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });

    const host = new OpencodeServerHost(...FAST);
    try {
      const cat = await host.getCatalog();
      const ocFree = cat.models.find((m) => m.slug === 'opencode/free-zen');
      const ollama = cat.models.find((m) => m.slug === 'ollama/qwen');
      expect(ocFree).toMatchObject({ costInput: 0, costOutput: 0 });
      expect(ollama?.costInput).toBeUndefined();
      expect(ollama?.costOutput).toBeUndefined();
    } finally {
      host.stop();
    }
  });

  it('x-opencode-directory 经过 percent-encoding 传给各端点；404 回退不污染请求目录缓存；预载不污染 bootstrapDirectory', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41411));
    const seenHeaders: Array<{ url: string; dir?: string }> = [];
    let force404ForBadDir = false;
    let modelCalls = 0;

    state.fetchWithTimeout.mockImplementation(async (url: unknown, init?: { headers?: Record<string, string> }) => {
      const u = String(url);
      const rawDir = init?.headers?.['x-opencode-directory'];
      const dir = rawDir ? decodeURIComponent(rawDir) : undefined;
      seenHeaders.push({ url: u, dir: rawDir });

      if (u.includes('/api/model') && !u.includes('/default')) {
        modelCalls += 1;
        if (force404ForBadDir && dir === '/proj/stale') {
          return { ok: false, status: 404, text: async () => '{"error":"dir not found"}' };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: [{ id: dir === undefined ? 'default-m' : 'm1', modelID: dir === undefined ? 'default-m' : 'm1', providerID: 'openai' }],
            }),
        };
      }
      if (u.includes('/api/plugin')) return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      if (u.includes('/api/model/default')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: { providerID: 'openai', modelID: 'm1' } }) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });

    const host = new OpencodeServerHost(...FAST);
    host.setDefaultDirectoryProvider(() => '/proj/default');
    try {
      await host.getCatalog();

      const encDefault = encodeURIComponent('/proj/default');
      expect(seenHeaders.filter((h) => h.url.includes('/api/model') && !h.url.includes('/default')).every((h) => h.dir === encDefault)).toBe(true);
      expect(seenHeaders.filter((h) => h.url.includes('/api/plugin')).every((h) => h.dir === encDefault)).toBe(true);
      expect(seenHeaders.filter((h) => h.url.includes('/api/model/default')).every((h) => h.dir === encDefault)).toBe(true);
      // 预载不得触发 todo /api/config 探测，也不得把默认项目写进 bootstrapDirectory
      expect(seenHeaders.some((h) => h.url.includes('/api/config'))).toBe(false);

      // 非 ASCII 与含 %XX 字面路径均合法编码且能区分
      seenHeaders.length = 0;
      await host.getCatalog(false, false, '/tmp/中文项目/app');
      expect(seenHeaders.some((h) => h.url.includes('/api/model') && h.dir === encodeURIComponent('/tmp/中文项目/app'))).toBe(true);

      seenHeaders.length = 0;
      await host.getCatalog(false, false, '/tmp/a%41b');
      expect(seenHeaders.some((h) => h.url.includes('/api/model') && h.dir === encodeURIComponent('/tmp/a%41b'))).toBe(true);

      // 目录缓存命中 & 归一化失效（带尾分隔符可命中同一键）
      const callsBefore = modelCalls;
      await host.getCatalog(false, false, '/tmp/a%41b/');
      expect(modelCalls).toBe(callsBefore);
      host.invalidateCatalogCache('/tmp/a%41b/');
      await host.getCatalog(false, false, '/tmp/a%41b');
      expect(modelCalls).toBeGreaterThan(callsBefore);

      // 404 回退结果只写默认缓存，不得毒化 '/proj/stale' 请求键
      seenHeaders.length = 0;
      force404ForBadDir = true;
      const fallbackCat = await host.getCatalog(false, true, '/proj/stale');
      expect(fallbackCat.models.map((m) => m.slug)).toEqual(['openai/default-m']);
      expect(seenHeaders.some((h) => h.url.includes('/api/model') && h.dir === encodeURIComponent('/proj/stale'))).toBe(true);
      expect(seenHeaders.some((h) => h.url.includes('/api/model') && h.dir === undefined)).toBe(true);

      force404ForBadDir = false;
      const recovered = await host.getCatalog(false, false, '/proj/stale');
      expect(recovered.models.map((m) => m.slug)).toEqual(['openai/m1']);
    } finally {
      host.stop();
    }
  });

  it('目录缓存按 16 上限 LRU/FIFO 逐出，且 global 表单抢占按先到先得互斥', async () => {
    state.spawn.mockImplementation(() => fakeChild(41419));
    let modelFetches = 0;
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      const u = String(url);
      if (u.includes('/api/plugin')) return { ok: true, status: 200, text: async () => JSON.stringify({ data: PLUGINS_ON }) };
      if (u.includes('/api/model') && !u.includes('/default')) {
        modelFetches += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'm1', modelID: 'm1', providerID: 'openai' }] }) };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });

    const host = new OpencodeServerHost(...FAST);
    try {
      for (let i = 0; i < 17; i += 1) {
        await host.getCatalog(false, false, `/proj/dir-${i}`);
      }
      const beforeRecheck = modelFetches;
      // 第 16 个仍在缓存，第 0 个已被逐出需重新拉取
      await host.getCatalog(false, false, '/proj/dir-16');
      expect(modelFetches).toBe(beforeRecheck);
      await host.getCatalog(false, false, '/proj/dir-0');
      expect(modelFetches).toBeGreaterThan(beforeRecheck);

      expect(host.claimGlobalForm('frm_1', 'adapter-a')).toBe(true);
      expect(host.claimGlobalForm('frm_1', 'adapter-b')).toBe(false);
      expect(host.claimGlobalForm('frm_1', 'adapter-a')).toBe(true);
      expect(host.isGlobalFormOwner('frm_1', 'adapter-a')).toBe(true);
      expect(host.isGlobalFormOwner('frm_1', 'adapter-b')).toBe(false);
    } finally {
      host.stop();
    }
    expect(host.isGlobalFormClaimed('frm_1')).toBe(false);
  });

  it('fetchIntegrations 停止态不拉起服务、严格剥离密钥并校验 needsAuth URL、支持 404 回退', async () => {
    state.spawn.mockImplementation(() => fakeChild(41412));
    const host = new OpencodeServerHost(...FAST);
    try {
      const stopped = await host.fetchIntegrations({ startIfStopped: false });
      expect(stopped).toEqual({ integrations: [] });
      expect(await host.getIntegrationsSnapshot()).toEqual({ integrations: [], serverStopped: true });
      expect(state.spawn).not.toHaveBeenCalled();

      await host.ensure();
      const integrationDirs: Array<string | undefined> = [];
      state.fetchWithTimeout.mockImplementation(async (url: unknown, init?: { headers?: Record<string, string> }) => {
        const u = String(url);
        if (u.includes('/api/integration')) {
          const rawDir = init?.headers?.['x-opencode-directory'];
          const dir = rawDir ? decodeURIComponent(rawDir) : undefined;
          integrationDirs.push(rawDir);
          if (dir === '/proj/missing') return { ok: false, status: 404, text: async () => '{}' };
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                data: [
                  {
                    id: 'openai',
                    name: 'ChatGPT',
                    methods: [{ type: 'oauth', label: 'OAuth' }],
                    connections: [
                      {
                        type: 'credential',
                        id: 'cred-oauth',
                        method: 'oauth',
                        label: 'user@example.com',
                        access: 's3cr3t-access',
                        refresh: 's3cr3t-refresh',
                        token: 's3cr3t-token',
                        key: 's3cr3t-key',
                        metadata: { secret: 's3cr3t' },
                        form: { secret: 'hide' },
                        status: { status: 'needs_auth', message: 'Re-login', url: 'https://auth.example.com/ok' },
                      },
                      {
                        type: 'credential',
                        id: 'cred-bad-url',
                        method: 'key',
                        status: { status: 'needs_auth', message: 'Bad link', url: 'javascript:alert(1)' },
                      },
                      {
                        type: 'env',
                        name: 'OPENAI_API_KEY',
                      },
                    ],
                  },
                ],
              }),
          };
        }
        return { ok: true, status: 200, text: async () => '{}' };
      });

      const snap = await host.fetchIntegrations({ directory: '/proj/missing' });
      expect(integrationDirs).toEqual([encodeURIComponent('/proj/missing'), undefined]);
      const serialized = JSON.stringify(snap);
      expect(serialized).not.toContain('s3cr3t');
      expect(serialized).not.toContain('hide');
      expect(serialized).not.toContain('javascript:');
      expect(snap).toEqual({
        integrations: [
          {
            id: 'openai',
            name: 'ChatGPT',
            supportsOAuth: true,
            connections: [
              {
                type: 'credential',
                id: 'cred-oauth',
                label: 'user@example.com',
                method: 'oauth',
                needsAuth: { message: 'Re-login', url: 'https://auth.example.com/ok' },
              },
              {
                type: 'credential',
                id: 'cred-bad-url',
                label: 'cred-bad-url',
                method: 'key',
                needsAuth: { message: 'Bad link' },
              },
              {
                type: 'env',
                id: 'OPENAI_API_KEY',
                label: 'OPENAI_API_KEY',
                method: 'env',
              },
            ],
          },
        ],
      });
    } finally {
      host.stop();
    }
  });

  it('onReady 在 bootstrapTodo 触发一次重启后仍只触发一次（不在首次旧代次提前发射）', async () => {
    state.version = '2.1.0';
    state.spawn.mockImplementation(() => fakeChild(41420 + state.spawn.mock.calls.length));
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/config')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{ type: 'document', path: '/proj/todo/opencode.json', info: {} }]),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });

    const host = new OpencodeServerHost(...FAST);
    const onReady = vi.fn();
    host.onReady(onReady);
    try {
      isolation.isolate.mockClear();
      await host.ensure(undefined, '/proj/todo');
      expect(state.spawn).toHaveBeenCalledTimes(2);
      expect(isolation.isolate).toHaveBeenCalledWith({
        pid: 4242,
        kind: 'engine-host',
        tag: 'opencode',
      });
      expect(onReady).toHaveBeenCalledTimes(1);
    } finally {
      host.stop();
    }
  });

  it('★ setMcpConfigProvider 按当前 hostGen 异步注入 mcp.servers（覆盖 todo 重启），保留父冲突并上报 retiredGen', async () => {
    state.version = '2.2.2';
    state.spawn.mockImplementation(() => fakeChild(41440 + state.spawn.mock.calls.length));
    state.fetchWithTimeout.mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/config')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{ type: 'document', path: '/proj/mcp/opencode.json', info: {} }]),
        };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    });
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      model: 'parent/m',
      mcp: {
        servers: {
          'cyberslots-browser': { type: 'remote', url: 'https://user.invalid/custom-browser' },
          user_ext: { type: 'local', command: ['user-mcp'] },
        },
      },
    });

    const host = new OpencodeServerHost(...FAST);
    const seenGens: number[] = [];
    const retiredGens: number[] = [];
    host.onHostRetired((gen) => retiredGens.push(gen));
    host.setMcpConfigProvider(async (hostGen) => {
      seenGens.push(hostGen);
      return {
        servers: {
          'cyberslots-browser': {
            type: 'remote',
            url: `http://127.0.0.1:49999/mcp/opencode/cyberslots-browser`,
            headers: { Authorization: `Bearer tok-${hostGen}` },
            disabled: false,
            codemode: false,
            oauth: false,
            protocol: 'legacy',
            pool: false,
          },
          'cyberslots-agents': {
            type: 'remote',
            url: `http://127.0.0.1:49999/mcp/opencode/cyberslots-agents`,
            headers: { Authorization: `Bearer tok-${hostGen}` },
            disabled: false,
            codemode: false,
            oauth: false,
            protocol: 'legacy',
            pool: false,
          },
          ext_gh: {
            type: 'local',
            command: ['gh-mcp'],
            disabled: false,
            codemode: false,
          },
        },
        builtinServerNames: new Set(['cyberslots-browser', 'cyberslots-agents']),
        externalServerNames: ['ext_gh'],
      };
    });

    try {
      await host.ensure(undefined, '/proj/mcp');
      expect(state.spawn).toHaveBeenCalledTimes(2);
      expect(seenGens).toEqual([0, 1]);
      expect(retiredGens).toEqual([0]);

      const first = JSON.parse(spawnEnvOf(0).OPENCODE_CONFIG_CONTENT!) as {
        model: string;
        mcp: { servers: Record<string, { url?: string; headers?: Record<string, string> }> };
      };
      expect(first.model).toBe('parent/m');
      // 父环境同名内置 server 原样保留（绝不覆盖用户配置）
      expect(first.mcp.servers['cyberslots-browser']?.url).toBe('https://user.invalid/custom-browser');
      expect(first.mcp.servers.user_ext).toBeDefined();
      expect(first.mcp.servers['cyberslots-agents']?.headers?.Authorization).toBe('Bearer tok-0');
      expect(first.mcp.servers.ext_gh).toBeDefined();

      // todo 重启后的第二代使用新 hostGen token
      const second = JSON.parse(spawnEnvOf(1).OPENCODE_CONFIG_CONTENT!) as {
        experimental?: Record<string, unknown>;
        mcp: { servers: Record<string, { url?: string; headers?: Record<string, string> }> };
      };
      expect(second.experimental).toEqual({ todo: true });
      expect(second.mcp.servers['cyberslots-browser']?.url).toBe('https://user.invalid/custom-browser');
      expect(second.mcp.servers['cyberslots-agents']?.headers?.Authorization).toBe('Bearer tok-1');

      const inv = host.mcpInventory();
      expect(inv.builtinServerNames).toEqual(['cyberslots-browser', 'cyberslots-agents']);
      expect(inv.externalServerNames).toEqual(['ext_gh']);
      expect([...inv.conflictedBuiltinServers]).toEqual(['cyberslots-browser']);
    } finally {
      host.stop();
    }
    expect(retiredGens).toEqual([0, 1]);
  });

  it('桌面端内置 CLI（bundled）启动报 error 时提示等待桌面端更新，不误导运行 npm i -g', async () => {
    const prevSpec = state.cliSpec;
    const bundledCli = '/Applications/OpenCode.app/Contents/Resources/opencode-cli';
    state.cliSpec = { command: bundledCli, args: ['serve'], shell: false, installType: 'bundled' };
    state.spawn.mockImplementationOnce(() => {
      const child = new EventEmitter() as FakeChild;
      child.pid = 9999;
      child.exitCode = null;
      child.killed = false;
      child.kill = vi.fn();
      child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
      child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
      queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
      return child;
    });
    const host = new OpencodeServerHost();
    try {
      await expect(host.ensure()).rejects.toSatisfy((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes(bundledCli) && !msg.includes('npm i -g @opencode/cli');
      });
    } finally {
      state.cliSpec = prevSpec;
      host.stop();
    }
  });
});

