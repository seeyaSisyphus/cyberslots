/**
 * TailscaleRelayService 单元测试 —— 覆盖全部状态分流与生命周期边界：
 *  - 未启用 / 未安装 / 未运行 / NeedsLogin / MagicDNS 未开启 / 权限不足 / Serve 未批准；
 *  - 正常拉起：status --json → 本地回环 relay(127.0.0.1:9191) → tailscale serve --bg --https=9191；
 *  - 流式激活链接：Serve 未开启时先实时吐出 actionUrl，网页批准后自动转 running；
 *  - hostSecret 轮换自动重启本地中继；
 *  - 运行期意外退出 EADDRINUSE 触发端口回收 + 重连恢复；
 *  - 停用与 dispose 精准 `--https=9191 off` 回收且绝不触发过时 async 结果。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  secretAvailable: true,
  decryptThrows: false,
  decryptedSecret: 'secret-value-1',
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app' },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./secretStore', () => ({
  isSecretStorageAvailable: () => h.secretAvailable,
  decryptSecret: () => {
    if (h.decryptThrows) throw new Error('decrypt boom');
    return h.decryptedSecret;
  },
}));

import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import {
  TAILSCALE_RELAY_PORT,
  TailscaleRelayService,
  extractTailscaleActionUrl,
  parseTailscaleStatusJson,
  platformTailscaleCandidates,
  type TailscaleCliRunner,
  type TailscaleCommandResult,
  type TailscaleRelayRuntime,
  type TailscaleServeRunHandle,
} from './tailscaleRelay';

function makeStore(remote: Partial<RemoteSettings> = {}): SettingsStore & { _set: (r: Partial<RemoteSettings>) => void } {
  let cur: { remote: RemoteSettings } = {
    remote: {
      enabled: true,
      relayUrl: '',
      hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
      hostSecretEncrypted: 'enc-1',
      devices: [],
      deviceTrustHours: 168,
      tailscaleRelayEnabled: true,
      ...remote,
    },
  };
  return {
    get: () => cur,
    set: (patch: { remote?: RemoteSettings }) => {
      cur = { ...cur, ...patch };
      return cur;
    },
    _set: (next: Partial<RemoteSettings>) => {
      cur = { remote: { ...cur.remote, ...next } };
    },
  } as unknown as SettingsStore & { _set: (r: Partial<RemoteSettings>) => void };
}

function makeFakeHarness() {
  let statusRes: TailscaleCommandResult = {
    code: 0,
    stdout: JSON.stringify({
      BackendState: 'Running',
      Self: { DNSName: 'my-pc.tail1234.ts.net.' },
      CertDomains: ['my-pc.tail1234.ts.net'],
    }),
    stderr: '',
  };
  let bin: string | null = '/usr/bin/tailscale';
  let listenOk = true;
  let relayRunning = false;
  let lastSpawnOpts: Parameters<TailscaleRelayRuntime['spawnRelay']>[0] | undefined;
  let serveImpl: (
    onActionUrl: (url: string) => void,
  ) => TailscaleServeRunHandle = () => ({
    promise: Promise.resolve({ code: 0, stdout: 'Success.\n', stderr: '' }),
    cancel: vi.fn(),
  });

  const stopServeCalls: Array<{ bin: string; port: number; fireAndForget: boolean }> = [];
  const startServeCalls: Array<{ bin: string; port: number; targetUrl: string }> = [];
  const spawnCalls: Array<{ port: number; secret: string; isRestart?: boolean }> = [];
  const stopRelaySpy = vi.fn(() => {
    relayRunning = false;
  });
  const reclaimSpy = vi.fn(async () => 'killed');

  const cli: TailscaleCliRunner = {
    findBinary: () => bin,
    runStatus: vi.fn(async () => statusRes),
    startServe: vi.fn((b, port, targetUrl, onActionUrl) => {
      startServeCalls.push({ bin: b, port, targetUrl });
      return serveImpl(onActionUrl);
    }),
    stopServe: vi.fn(async (b, port, fireAndForget) => {
      stopServeCalls.push({ bin: b, port, fireAndForget });
    }),
  };

  const runtime: TailscaleRelayRuntime = {
    spawnRelay: vi.fn((opts) => {
      relayRunning = true;
      lastSpawnOpts = {
        ...opts,
        onExit: (info) => {
          relayRunning = false;
          opts.onExit(info);
        },
      };
      spawnCalls.push({ port: opts.port, secret: opts.secret, isRestart: opts.isRestart });
      opts.onSpawned();
    }),
    stopRelay: stopRelaySpy,
    isRelayRunning: () => relayRunning,
    waitListening: vi.fn(async () => listenOk),
    reclaimPort: reclaimSpy,
  };

  return {
    cli,
    runtime,
    setBin: (v: string | null) => {
      bin = v;
    },
    setStatusRes: (v: TailscaleCommandResult) => {
      statusRes = v;
    },
    setListenOk: (v: boolean) => {
      listenOk = v;
    },
    setServeImpl: (fn: typeof serveImpl) => {
      serveImpl = fn;
    },
    getLastSpawnOpts: () => lastSpawnOpts,
    stopServeCalls,
    startServeCalls,
    spawnCalls,
    stopRelaySpy,
    reclaimSpy,
  };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.secretAvailable = true;
  h.decryptThrows = false;
  h.decryptedSecret = 'secret-value-1';
});

describe('TailscaleRelayService 纯辅助函数', () => {
  it('parseTailscaleStatusJson 剥除尾点并过滤无效 DNSName', () => {
    expect(
      parseTailscaleStatusJson(
        JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: 'host.tailnet.ts.net.' },
          CertDomains: ['host.tailnet.ts.net.'],
        }),
      ),
    ).toEqual({
      backendState: 'Running',
      dnsName: 'host.tailnet.ts.net',
      certDomains: ['host.tailnet.ts.net'],
    });
    expect(parseTailscaleStatusJson('not-json')).toBeUndefined();
    expect(parseTailscaleStatusJson(JSON.stringify({ BackendState: 'Running', Self: { DNSName: '' } }))?.dnsName).toBeUndefined();
    for (const dnsName of ['host.ts.net@evil.example', 'host.ts.net/path', 'host.ts.net:9191', '-bad.ts.net']) {
      expect(parseTailscaleStatusJson(JSON.stringify({ BackendState: 'Running', Self: { DNSName: dnsName } }))?.dnsName).toBeUndefined();
    }
  });

  it('extractTailscaleActionUrl 提取控制台授权 URL 并剥除尾部标点', () => {
    expect(extractTailscaleActionUrl('To enable, visit https://login.tailscale.com/f/serve?node=abc123.')).toBe(
      'https://login.tailscale.com/f/serve?node=abc123',
    );
    expect(extractTailscaleActionUrl('see https://example.com/other')).toBeUndefined();
  });

  it('platformTailscaleCandidates 覆盖 win32 / darwin / linux 默认安装路径', () => {
    expect(platformTailscaleCandidates('win32', { ProgramFiles: 'D:\\PF' })).toContain('D:\\PF\\Tailscale\\tailscale.exe');
    expect(platformTailscaleCandidates('darwin', {})).toContain('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
    expect(platformTailscaleCandidates('linux', {})).toContain('/usr/bin/tailscale');
  });
});

describe('TailscaleRelayService 状态机与生命周期', () => {
  it('未开启开关时完全惰性：不调 CLI、不启进程、activeUrl 为 null', () => {
    const store = makeStore({ tailscaleRelayEnabled: false });
    const harness = makeFakeHarness();
    const onStateChange = vi.fn();
    const svc = new TailscaleRelayService({ settings: store, onStateChange, cli: harness.cli, runtime: harness.runtime });

    svc.sync();

    expect(harness.cli.runStatus).not.toHaveBeenCalled();
    expect(harness.spawnCalls).toEqual([]);
    expect(svc.activeUrl()).toBeNull();
    expect(svc.phoneUrls()).toEqual([]);
    expect(svc.view()).toMatchObject({ enabled: false, running: false, state: 'disabled', url: null, pwaUrl: null });
    svc.dispose();
  });

  it('正常启动：检查状态 → 拉起 127.0.0.1:9191 → tailscale serve --bg --https=9191 → 暴露双端地址', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    const onStateChange = vi.fn();
    const svc = new TailscaleRelayService({ settings: store, onStateChange, cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    await flushAsync();

    expect(harness.spawnCalls).toEqual([{ port: TAILSCALE_RELAY_PORT, secret: 'secret-value-1', isRestart: false }]);
    expect(harness.startServeCalls).toEqual([
      { bin: '/usr/bin/tailscale', port: TAILSCALE_RELAY_PORT, targetUrl: `http://127.0.0.1:${TAILSCALE_RELAY_PORT}` },
    ]);
    expect(svc.activeUrl()).toBe(`ws://127.0.0.1:${TAILSCALE_RELAY_PORT}`);
    expect(svc.phoneUrls()).toEqual([`wss://my-pc.tail1234.ts.net:${TAILSCALE_RELAY_PORT}`]);
    expect(svc.pwaUrl()).toBe(`https://my-pc.tail1234.ts.net:${TAILSCALE_RELAY_PORT}`);
    expect(svc.view()).toEqual({
      enabled: true,
      running: true,
      state: 'running',
      url: `wss://my-pc.tail1234.ts.net:${TAILSCALE_RELAY_PORT}`,
      pwaUrl: `https://my-pc.tail1234.ts.net:${TAILSCALE_RELAY_PORT}`,
      dnsName: 'my-pc.tail1234.ts.net',
    });

    // 关闭开关：停本地进程并精确回收 --https=9191 off
    store._set({ tailscaleRelayEnabled: false });
    svc.sync();
    await flushAsync();
    expect(harness.stopRelaySpy).toHaveBeenCalled();
    expect(harness.stopServeCalls).toEqual([{ bin: '/usr/bin/tailscale', port: TAILSCALE_RELAY_PORT, fireAndForget: false }]);
    expect(svc.activeUrl()).toBeNull();
    svc.dispose();
  });

  it('未安装 Tailscale 或 ENOENT → not_installed，不拉起本地中继', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    harness.setBin(null);
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    await flushAsync();
    expect(svc.view().state).toBe('not_installed');
    expect(harness.spawnCalls).toEqual([]);

    harness.setBin('/usr/bin/tailscale');
    harness.setStatusRes({ code: null, stdout: '', stderr: 'spawn ENOENT', errorCode: 'ENOENT' });
    svc.sync();
    await flushAsync();
    expect(svc.view().state).toBe('not_installed');
    expect(harness.spawnCalls).toEqual([]);
    svc.dispose();
  });

  it('NeedsLogin / Stopped / MagicDNS 未开 → 精确分类并停在未运行态', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });

    harness.setStatusRes({ code: 0, stdout: JSON.stringify({ BackendState: 'NeedsLogin', Self: null }), stderr: '' });
    svc.sync();
    await flushAsync();
    expect(svc.view().state).toBe('not_running');
    expect(harness.spawnCalls).toEqual([]);

    harness.setStatusRes({
      code: 0,
      stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: '' }, CertDomains: [] }),
      stderr: '',
    });
    svc.sync();
    await flushAsync();
    expect(svc.view().state).toBe('magicdns_disabled');
    expect(svc.view().actionUrl).toBe('https://login.tailscale.com/admin/dns');
    expect(harness.spawnCalls).toEqual([]);
    svc.dispose();
  });

  it('Serve 未开通：流式透出激活链接 → 网页授权完成后自动切为 running', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    let resolveServe!: (res: TailscaleCommandResult) => void;
    harness.setServeImpl((onActionUrl) => {
      queueMicrotask(() => onActionUrl('https://login.tailscale.com/f/serve?node=xyz'));
      return {
        promise: new Promise<TailscaleCommandResult>((resolve) => {
          resolveServe = resolve;
        }),
        cancel: vi.fn(),
      };
    });
    const onStateChange = vi.fn();
    const svc = new TailscaleRelayService({ settings: store, onStateChange, cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    await flushAsync();

    expect(svc.view().state).toBe('serve_disabled');
    expect(svc.view().awaitingApproval).toBe(true);
    expect(svc.view().actionUrl).toBe('https://login.tailscale.com/f/serve?node=xyz');
    expect(svc.activeUrl()).toBeNull();

    resolveServe({ code: 0, stdout: 'Success.\n', stderr: '' });
    await flushAsync();

    expect(svc.view().state).toBe('running');
    expect(svc.activeUrl()).toBe(`ws://127.0.0.1:${TAILSCALE_RELAY_PORT}`);
    svc.dispose();
    expect(harness.stopServeCalls).toEqual([{ bin: '/usr/bin/tailscale', port: TAILSCALE_RELAY_PORT, fireAndForget: true }]);
  });

  it('Serve 失败时回收本地 9191 监听端口；Linux 权限拒绝给出 --operator 指引', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    harness.setServeImpl(() => ({
      promise: Promise.resolve({ code: 1, stdout: '', stderr: 'Access denied: serve config denied (use --operator)' }),
      cancel: vi.fn(),
    }));
    const svc = new TailscaleRelayService({
      settings: store,
      onStateChange: vi.fn(),
      cli: harness.cli,
      runtime: harness.runtime,
      platform: 'linux',
    });

    svc.sync();
    await flushAsync();

    expect(harness.stopRelaySpy).toHaveBeenCalled();
    expect(svc.view().state).toBe('permission_denied');
    expect(svc.view().error).toContain('sudo tailscale set --operator=$USER');
    expect(svc.activeUrl()).toBeNull();
    svc.dispose();
  });

  it('hostSecret 轮换触发本地中继用新密钥重启', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    await flushAsync();
    expect(harness.spawnCalls).toHaveLength(1);

    // 密钥未变：幂等不重启
    svc.sync();
    await flushAsync();
    expect(harness.spawnCalls).toHaveLength(1);

    // 密钥轮换：重启本地中继带新密钥
    h.decryptedSecret = 'secret-value-2';
    svc.sync();
    await flushAsync();
    expect(harness.spawnCalls).toHaveLength(2);
    expect(harness.spawnCalls[1]!.secret).toBe('secret-value-2');
    svc.dispose();
  });

  it('运行期本地中继 EADDRINUSE 退出：清 activeUrl 并触发端口回收，重连后恢复', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    await flushAsync();
    expect(svc.activeUrl()).toBe(`ws://127.0.0.1:${TAILSCALE_RELAY_PORT}`);

    const opts = harness.getLastSpawnOpts()!;
    expect(opts.shouldRestart()).toBe(true);
    opts.onExit({ code: 1, signal: null, detail: 'Error: listen EADDRINUSE', stderrTail: 'Error: listen EADDRINUSE', delayMs: 3000, exhausted: false });
    expect(svc.activeUrl()).toBeNull();
    expect(harness.reclaimSpy).toHaveBeenCalledWith(TAILSCALE_RELAY_PORT);

    opts.onRestartTick();
    await flushAsync();
    expect(harness.spawnCalls[1]?.isRestart).toBe(true);
    expect(svc.activeUrl()).toBe(`ws://127.0.0.1:${TAILSCALE_RELAY_PORT}`);
    svc.dispose();
  });

  it('异步探测在途时停用：过期结果绝不拉起本地中继', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    let resolveStatus!: (res: TailscaleCommandResult) => void;
    (harness.cli.runStatus as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<TailscaleCommandResult>((resolve) => {
        resolveStatus = resolve;
      }),
    );
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    store._set({ tailscaleRelayEnabled: false });
    svc.sync();

    resolveStatus({
      code: 0,
      stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-pc.tail1234.ts.net.' }, CertDomains: ['my-pc.tail1234.ts.net'] }),
      stderr: '',
    });
    await flushAsync();

    expect(harness.spawnCalls).toEqual([]);
    expect(svc.view().state).toBe('disabled');
    svc.dispose();
  });

  it('CLI 异步拒绝进入 error 状态，不产生未处理 rejection，也不误启本地中继', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    (harness.cli.runStatus as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('status boom'));
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    await flushAsync();

    expect(svc.view().state).toBe('error');
    expect(svc.view().error).toContain('status boom');
    expect(harness.spawnCalls).toEqual([]);
    svc.dispose();
  });

  it('TCP 探活成功但本机 relay 已退出时不得误配 Serve 或进入 running', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    harness.runtime.waitListening = vi.fn(async () => {
      harness.getLastSpawnOpts()!.onExit({ code: 1, signal: null, detail: 'Error: listen EADDRINUSE', stderrTail: 'Error: listen EADDRINUSE', exhausted: false });
      return true;
    });
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    await flushAsync();

    expect(svc.view().state).toBe('error');
    expect(svc.view().running).toBe(false);
    expect(harness.startServeCalls).toEqual([]);
    svc.dispose();
  });

  it('serve off 失败保留下次对账回收责任，重试成功后才清除', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    (harness.cli.stopServe as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('off failed'));
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });
    svc.sync();
    await flushAsync();

    store._set({ tailscaleRelayEnabled: false });
    svc.sync();
    await flushAsync();
    expect(harness.cli.stopServe).toHaveBeenCalledTimes(1);

    svc.sync();
    await flushAsync();
    expect(harness.cli.stopServe).toHaveBeenCalledTimes(2);
    svc.dispose();
  });

  it('重启探活续体在 child 已退出时不得复活 localUrl', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });
    svc.sync();
    await flushAsync();

    const first = harness.getLastSpawnOpts()!;
    first.onExit({ code: 1, signal: null, detail: 'Error: exited', stderrTail: 'Error: exited', delayMs: 3000, exhausted: false });
    harness.runtime.waitListening = vi.fn(async () => {
      harness.getLastSpawnOpts()!.onExit({ code: 1, signal: null, detail: 'Error: exited again', stderrTail: 'Error: exited again', exhausted: false });
      return true;
    });
    first.onRestartTick();
    await flushAsync();
    expect(svc.activeUrl()).toBeNull();
    svc.dispose();
  });

  it('快速停用再启用会等待旧 serve off 完成后再配置新映射', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });
    svc.sync();
    await flushAsync();
    expect(svc.view().running).toBe(true);

    let finishOff!: () => void;
    (harness.cli.stopServe as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        finishOff = resolve;
      }),
    );
    store._set({ tailscaleRelayEnabled: false });
    svc.sync();
    await flushAsync();

    store._set({ tailscaleRelayEnabled: true });
    svc.sync();
    await flushAsync();
    expect(harness.startServeCalls).toHaveLength(1);

    finishOff();
    await flushAsync();
    expect(harness.startServeCalls).toHaveLength(2);
    expect(svc.view().running).toBe(true);
    svc.dispose();
  });

  it('serve_disabled 等待网页授权期间普通 sync() 不打断在途进程，仅 sync({ force: true }) 才重试', async () => {
    const store = makeStore();
    const harness = makeFakeHarness();
    const cancelSpy = vi.fn();
    let resolveServe!: (res: TailscaleCommandResult) => void;
    harness.setServeImpl((onActionUrl) => {
      queueMicrotask(() => onActionUrl('https://login.tailscale.com/f/serve?node=keep'));
      return {
        promise: new Promise<TailscaleCommandResult>((resolve) => {
          resolveServe = resolve;
        }),
        cancel: cancelSpy,
      };
    });
    const svc = new TailscaleRelayService({ settings: store, onStateChange: vi.fn(), cli: harness.cli, runtime: harness.runtime });

    svc.sync();
    await flushAsync();
    expect(svc.view().awaitingApproval).toBe(true);

    svc.sync();
    await flushAsync();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(harness.startServeCalls).toHaveLength(1);

    svc.sync({ force: true });
    await flushAsync();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(harness.startServeCalls).toHaveLength(2);

    resolveServe({ code: 0, stdout: 'Success.\n', stderr: '' });
    await flushAsync();
    expect(svc.view().running).toBe(true);
    svc.dispose();
  });
});
