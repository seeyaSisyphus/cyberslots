/**
 * piCatalogProbe 定向回归 —— 无活会话时的只读模型目录探针。
 *
 * 全部走假通道（零 spawn / 零凭据），钉住四件事：
 *  ① 版本门：低于 1.6.0 直接跳过，不 spawn（新下限含可行动升级文案）；
 *  ② 启动参数：no-session/no-extensions/no-mcp/no-tools/no-approve 与临时 cwd；
 *  ③ 成功：`get_available_models` 归一进进程级 `piCatalog` 缓存；
 *  ④ 失败：短 TTL 冷却 + `force` 绕过，避免设置页每次重开都白起进程。
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FakePiChannel, PI_TEST_MODELS } from '../src/main/engine/pi/fixtures/fakeChannel';
import type { PiChannel, PiTransportOptions } from '../src/main/engine/pi/PiTransport';
import type { PiResponseFrame } from '../src/main/engine/pi/piProtocol';
import { clearPiCatalog, getPiCatalog, rememberPiCatalog, setPiCatalogAuthority } from '../src/main/engine/pi/piCatalog';
import { clearSystemNodeCache } from '../src/main/engine/systemNode';
import { piCliIdentity, piModelViews } from '../src/main/engine/pi/resolvePi';
import { PI_CATALOG_PROBE_ARGS, piCatalogSnapshotFromProbe, resetPiCatalogProbe, warmPiCatalog } from '../src/main/engine/pi/piCatalogProbe';

let cwd = '';
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'cs-pi-catalog-test-'));
  clearSystemNodeCache();
  clearPiCatalog();
  resetPiCatalogProbe();
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  clearSystemNodeCache();
  clearPiCatalog();
  resetPiCatalogProbe();
});

const okVersion = async (): Promise<string> => '1.6.0';

describe('warmPiCatalog', () => {
  it('★ 1.6.0 + 假通道：拉目录 → 归一进 piCatalog 缓存，探针参数无副作用', async () => {
    const channel = new FakePiChannel();
    let spawnArgs: string[] = [];
    const result = await warmPiCatalog({
      cwd,
      probeVersion: okVersion,
      resolveSpawn: (args) => {
        spawnArgs = args;
        return { command: 'fake-pi', args: [] };
      },
      createChannel: (opts) => channel.attach(opts),
    });
    expect(result.ok).toBe(true);
    expect(result.models).toBe(PI_TEST_MODELS.length);
    expect(channel.types()).toEqual(['get_available_models']);
    expect(channel.exited).toBe(true);
    // 无副作用边界：不落会话、不加载扩展/技能/模板/项目上下文/MCP/工具。
    expect(spawnArgs).toEqual([...PI_CATALOG_PROBE_ARGS]);
    expect(spawnArgs).toContain('--no-session');
    expect(spawnArgs).toContain('--no-extensions');
    expect(spawnArgs).toContain('--no-mcp');
    expect(spawnArgs).toContain('--no-tools');
    expect(spawnArgs).not.toContain('--session');
    expect(spawnArgs).not.toContain('--session-dir');
    const cached = getPiCatalog();
    expect(cached?.models.map((m) => m.slug)).toEqual([
      'anthropic/claude-sonnet-4',
      'anthropic/claude-haiku-4',
      'local/text-only',
    ]);
    expect(cached?.models[0]?.contextWindow).toBe(200_000);
  });

  it('★ 版本低于 1.6.0：跳过且不 spawn（版本门在解析/启动之前）', async () => {
    let spawned = false;
    const result = await warmPiCatalog({
      cwd,
      probeVersion: async () => '1.5.2',
      resolveSpawn: () => {
        spawned = true;
        return { command: 'fake-pi', args: [] };
      },
      createChannel: () => new FakePiChannel(),
    });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe('version');
    expect(spawned).toBe(false);
    // 文案必须**可行动**（含升级命令），与适配器版本门同一句话：设置页只显示 error，
    // 光说「older than 1.6.0」用户不知道下一步做什么。
    expect(result.error).toMatch(/npm i -g/);
    expect(result.error).toContain('1.6.0');
    expect(getPiCatalog()).toBeUndefined();
  });

  it('★ 失败后短 TTL 冷却；force 绕过冷却重新探测', async () => {
    let calls = 0;
    const failChannel = (): FakePiChannel => {
      calls += 1;
      const ch = new FakePiChannel(() => ({ success: false, error: 'no credentials' }));
      return ch;
    };
    const opts = {
      cwd,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o: PiTransportOptions) => failChannel().attach(o),
    };
    const first = await warmPiCatalog(opts);
    expect(first.ok).toBe(false);
    expect(first.error).toContain('no credentials');
    const second = await warmPiCatalog(opts);
    expect(second.skipped).toBe('cooldown');
    expect(calls).toBe(1);
    const forced = await warmPiCatalog({ ...opts, force: true });
    expect(forced.ok).toBe(false);
    expect(calls).toBe(2);
  });

  it('★ 空目录不写缓存（未配置凭据 ≠ 没有模型）', async () => {
    const channel = new FakePiChannel(() => ({ success: true, data: { models: [] } }));
    const result = await warmPiCatalog({
      cwd,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o) => channel.attach(o),
    });
    expect(result.ok).toBe(false);
    expect(getPiCatalog()).toBeUndefined();
  });

  it('★ 总 deadline 覆盖初始 Node 版本探测：600ms 慢 Node + timeout 60ms 必须按时失败且不发 RPC', async () => {
    const slowNode = join(cwd, 'slow-node.sh');
    writeFileSync(slowNode, '#!/bin/sh\nsleep 0.6\necho v22.19.0\n', 'utf8');
    chmodSync(slowNode, 0o755);
    const piJs = join(cwd, 'pi.js');
    writeFileSync(piJs, '// fake pi entry; identity resolution must fail before spawn\n', 'utf8');
    const oldNode = process.env.PI_NODE;
    process.env.PI_NODE = slowNode;
    let spawned = false;
    let versionProbed = false;
    try {
      const started = Date.now();
      const result = await warmPiCatalog({
        cwd,
        explicitPath: piJs,
        timeoutMs: 60,
        probeVersion: async () => {
          versionProbed = true;
          return '1.6.0';
        },
        resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
        createChannel: () => {
          spawned = true;
          return new FakePiChannel();
        },
      });
      expect(Date.now() - started).toBeLessThan(500);
      expect(result.ok).toBe(false);
      expect(result.skipped).toBe('timeout');
      expect(result.error).toContain('identity timed out');
      expect(spawned).toBe(false);
      expect(versionProbed).toBe(false);
    } finally {
      if (oldNode === undefined) delete process.env.PI_NODE;
      else process.env.PI_NODE = oldNode;
    }
  });

  it('★ 总 deadline 覆盖版本门：版本探测 hanging 时也在上界内返回（不 spawn）', async () => {
    let spawned = false;
    const started = Date.now();
    const result = await warmPiCatalog({
      cwd,
      timeoutMs: 500,
      probeVersion: () => new Promise<never>(() => undefined),
      resolveSpawn: () => {
        spawned = true;
        return { command: 'fake-pi', args: [] };
      },
      createChannel: () => new FakePiChannel(),
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe('timeout');
    expect(result.error).toContain('version timed out');
    expect(spawned).toBe(false);
  });

  it('★ 总 deadline 覆盖 RPC：请求 hanging 时返回 timeout 并调用 dispose', async () => {
    let disposed = false;
    let requestTimeout: number | undefined;
    const channel: PiChannel = {
      write: () => undefined,
      request: (_cmd, opts) => {
        requestTimeout = opts?.timeoutMs ?? undefined;
        return new Promise<never>(() => undefined);
      },
      dispose: () => {
        disposed = true;
        return Promise.resolve();
      },
      exited: false,
      stderrTail: '',
      pid: 1,
    };
    const started = Date.now();
    const result = await warmPiCatalog({
      cwd,
      timeoutMs: 500,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: () => channel,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe('timeout');
    expect(result.error).toContain('request timed out');
    expect(disposed).toBe(true);
    // 剩余 deadline 传给 transport → 它的 request timer 会 reject 并删除 pending。
    expect(requestTimeout).toBeGreaterThan(0);
    expect(requestTimeout).toBeLessThanOrEqual(500);
  });

  it('★ 总 deadline 覆盖 dispose/kill：收尾 hanging 时也在上界内返回并标 cleanup 失败', async () => {
    const channel: PiChannel = {
      write: () => undefined,
      request: () =>
        Promise.resolve({
          type: 'response',
          command: 'get_available_models',
          success: true,
          data: { models: PI_TEST_MODELS },
        }),
      dispose: () => new Promise<never>(() => undefined),
      exited: false,
      stderrTail: '',
      pid: 1,
    };
    const started = Date.now();
    const result = await warmPiCatalog({
      cwd,
      timeoutMs: 80,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: () => channel,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    // 目录已拿到（缓存写入），但进程收尾超时 → 如实标失败，不冒认成功。
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe('timeout');
    expect(result.error).toContain('cleanup timed out');
    expect(result.models).toBe(PI_TEST_MODELS.length);
    expect(getPiCatalog()?.models.length).toBe(PI_TEST_MODELS.length);
  });

  it('★ 活会话直写缓存 A → B 非 force 必须探测（不得直接返回 A）', async () => {
    // 活会话经 rememberPiCatalog 直写（未跑过 warm），catalogPathKey 未初始化。
    rememberPiCatalog(PI_TEST_MODELS, piCliIdentity('/opt/pi-a'));
    expect(getPiCatalog(piCliIdentity('/opt/pi-b'))).toBeUndefined();
    let probes = 0;
    const channelB = new FakePiChannel(() => {
      probes += 1;
      return {
        success: true,
        data: { models: [{ id: 'faux-b', provider: 'anthropic', name: 'Faux B', reasoning: false, input: ['text'] }] },
      };
    });
    const result = await warmPiCatalog({
      cwd,
      explicitPath: '/opt/pi-b',
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o) => channelB.attach(o),
    });
    expect(probes).toBe(1);
    expect(result.ok).toBe(true);
    expect(getPiCatalog(piCliIdentity('/opt/pi-b'))?.models.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    // 身份缓存共存：A 仍可按 A 读取，但无 identity 的权威读取必须是 B（不冒充）。
    expect(getPiCatalog(piCliIdentity('/opt/pi-a'))?.models.length).toBe(PI_TEST_MODELS.length);
    expect(getPiCatalog()?.cliIdentity).toBe(piCliIdentity('/opt/pi-b'));
  });

  it('★ 活会话直写缓存 A → B force 失败必须清掉 A（getPiCatalog() 不再返回旧目录）', async () => {
    rememberPiCatalog(PI_TEST_MODELS, piCliIdentity('/opt/pi-a'));
    const channelB = new FakePiChannel(() => ({ success: false, error: 'no credentials' }));
    const result = await warmPiCatalog({
      cwd,
      explicitPath: '/opt/pi-b',
      force: true,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o) => channelB.attach(o),
    });
    expect(result.ok).toBe(false);
    expect(getPiCatalog()).toBeUndefined();
    expect(getPiCatalog(piCliIdentity('/opt/pi-b'))).toBeUndefined();
  });

  it('★ B 成功 dispose 窗口内旧活会话 A 迟到写入：B 仍在且无 identity 读 B', async () => {
    const identityA = piCliIdentity('/opt/pi-a');
    const identityB = piCliIdentity('/opt/pi-b');
    const bModel = { id: 'faux-b', provider: 'anthropic', name: 'Faux B', reasoning: false, input: ['text'] };
    const channel: PiChannel = {
      write: () => undefined,
      request: () =>
        Promise.resolve({
          type: 'response',
          command: 'get_available_models',
          success: true,
          data: { models: [bModel] },
        }),
      dispose: () => {
        // B 已成功、正在 dispose：旧 CLI 的活会话 A 迟到 refreshModels 写入。
        rememberPiCatalog(PI_TEST_MODELS, identityA);
        return Promise.resolve();
      },
      exited: false,
      stderrTail: '',
      pid: 1,
    };
    const result = await warmPiCatalog({
      cwd,
      explicitPath: '/opt/pi-b',
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: () => channel,
    });
    expect(result.ok).toBe(true);
    // 共存：A 迟到写入不挤掉 B；无 identity 的权威路径仍是 B。
    expect(getPiCatalog(identityB)?.models.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(getPiCatalog()?.cliIdentity).toBe(identityB);
    expect(getPiCatalog(identityA)?.models.length).toBe(PI_TEST_MODELS.length);
  });

  it('★ 同路径 force 取代在途探针：旧迟到结果不得覆盖新结果', async () => {
    let resolveFirst!: (frame: PiResponseFrame) => void;
    const firstFrame = new Promise<PiResponseFrame>((resolve) => {
      resolveFirst = resolve;
    });
    let firstDisposed = false;
    const firstChannel: PiChannel = {
      write: () => undefined,
      request: () => firstFrame,
      dispose: () => {
        firstDisposed = true;
        return Promise.resolve();
      },
      exited: false,
      stderrTail: '',
      pid: 1,
    };
    const secondChannel = new FakePiChannel();
    let created = 0;
    const createChannel = (opts: PiTransportOptions): PiChannel => {
      created += 1;
      return created === 1 ? firstChannel : secondChannel.attach(opts);
    };
    const common = {
      cwd,
      explicitPath: '/opt/pi-same',
      timeoutMs: 2_000,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel,
    };
    const first = warmPiCatalog(common);
    // 等第一个探针真正进入 request（版本门是微任务）。
    for (let i = 0; i < 5 && created === 0; i += 1) await Promise.resolve();
    const forced = warmPiCatalog({ ...common, force: true });
    const forcedResult = await forced;
    expect(forcedResult.ok).toBe(true);
    expect(created).toBe(2);
    const forcedModels = getPiCatalog(piCliIdentity('/opt/pi-same'))?.models.map((m) => m.slug);
    expect(forcedModels).toEqual(['anthropic/claude-sonnet-4', 'anthropic/claude-haiku-4', 'local/text-only']);

    // 旧 A 迟到成功：代际已推进，不得覆盖第二次结果。
    resolveFirst({
      type: 'response',
      command: 'get_available_models',
      success: true,
      data: { models: [{ id: 'old-a', provider: 'legacy', name: 'Old A' }] },
    });
    await first;
    expect(firstDisposed).toBe(true);
    expect(getPiCatalog(piCliIdentity('/opt/pi-same'))?.models.map((m) => m.slug)).toEqual(forcedModels);
  });

  it('★ CLI 路径变更：旧目录立即作废，探针失败时不得拿旧模型冒充新路径结果', async () => {
    // 路径 A：成功缓存目录。
    const channelA = new FakePiChannel();
    const first = await warmPiCatalog({
      cwd,
      explicitPath: '/opt/pi-a',
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o) => channelA.attach(o),
    });
    expect(first.ok).toBe(true);
    expect(getPiCatalog()?.models.length).toBe(PI_TEST_MODELS.length);

    // 路径 B：探针失败（空目录）→ 旧缓存必须先被作废，不能返回 A 的模型。
    const channelB = new FakePiChannel(() => ({ success: true, data: { models: [] } }));
    const second = await warmPiCatalog({
      cwd,
      explicitPath: '/opt/pi-b',
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o) => channelB.attach(o),
    });
    expect(second.ok).toBe(false);
    expect(getPiCatalog()).toBeUndefined();
  });
});

describe('piCatalogSnapshotFromProbe', () => {
  it('★ 空身份不建立权威（未解析不得挡住后续真实 CLI 的交接）', () => {
    setPiCatalogAuthority('');
    rememberPiCatalog(PI_TEST_MODELS, '');
    expect(getPiCatalog()).toBeUndefined();
    // 真实 CLI 仍可正常接管。
    rememberPiCatalog(PI_TEST_MODELS, piCliIdentity('/opt/pi-a'));
    expect(getPiCatalog()?.cliIdentity).toBe(piCliIdentity('/opt/pi-a'));
  });

  it('★ 身份解析失败：快照必须为空目录（不得回落旧 authority 的模型）', async () => {
    // A 的可靠目录已缓存，并成为无 identity 读取的权威。
    rememberPiCatalog(PI_TEST_MODELS, piCliIdentity('/opt/pi-a'));
    expect(getPiCatalog()?.models.length).toBe(PI_TEST_MODELS.length);
    // 快照投影必须自证身份：无 identity 时绝不回落权威目录。
    expect(piModelViews()).toEqual([]);

    // B 的初始 Node 探测慢于总预算：结果没有 cliIdentity（不是「B 的目录为空」）。
    const slowNode = join(cwd, 'slow-node.sh');
    writeFileSync(slowNode, '#!/bin/sh\nsleep 0.6\necho v22.19.0\n', 'utf8');
    chmodSync(slowNode, 0o755);
    const piJs = join(cwd, 'pi.js');
    writeFileSync(piJs, '// fake pi entry; identity resolution must fail before spawn\n', 'utf8');
    const oldNode = process.env.PI_NODE;
    process.env.PI_NODE = slowNode;
    try {
      const result = await warmPiCatalog({
        cwd,
        explicitPath: piJs,
        timeoutMs: 60,
        probeVersion: okVersion,
        resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
        createChannel: () => new FakePiChannel(),
      });
      expect(result.ok).toBe(false);
      expect(result.cliIdentity).toBeUndefined();
      const snap = piCatalogSnapshotFromProbe(result);
      expect(snap.models).toEqual([]);
      expect(snap.cliIdentity).toBeUndefined();
      expect(snap.error).toContain('identity timed out');
      // 旧 A 的目录仍在缓存里，但不得冒充本次请求路径的结果。
      expect(getPiCatalog(piCliIdentity('/opt/pi-a'))?.models.length).toBe(PI_TEST_MODELS.length);
    } finally {
      if (oldNode === undefined) delete process.env.PI_NODE;
      else process.env.PI_NODE = oldNode;
    }
  });

  it('★ 已解析同一 CLI 的旧可靠目录：失败时快照仍带目录与 error（revision 一并下发）', async () => {
    const identityB = piCliIdentity('/opt/pi-b');
    rememberPiCatalog(PI_TEST_MODELS, identityB);
    const revision = getPiCatalog(identityB)?.revision;
    expect(revision).toBeGreaterThan(0);
    const channelB = new FakePiChannel(() => ({ success: false, error: 'no credentials' }));
    const result = await warmPiCatalog({
      cwd,
      explicitPath: '/opt/pi-b',
      force: true,
      probeVersion: okVersion,
      resolveSpawn: () => ({ command: 'fake-pi', args: [] }),
      createChannel: (o) => channelB.attach(o),
    });
    expect(result.ok).toBe(false);
    const snap = piCatalogSnapshotFromProbe(result);
    expect(snap.cliIdentity).toBe(identityB);
    expect(snap.models.length).toBe(PI_TEST_MODELS.length);
    expect(snap.revision).toBe(revision);
    expect(snap.error).toContain('no credentials');
  });
});
