import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { DshCommandsPlugins, type DshCommandsPluginsHost } from './dshCommandsPlugins';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const tempDirs: string[] = [];

function createHarness() {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'dsh-cmd-plugins-test',
    engine: 'dsh',
    emit: (e) => events.push(e),
  });
  const cmdListeners = new Set<() => void>();
  const pluginListeners = new Set<(reason: string) => void>();
  let disposed = false;
  let sessionId = 'ses-1';
  let compactCalls = 0;

  const host: DshCommandsPluginsHost = {
    conn: () => ({ origin: 'http://127.0.0.1:9999', cookie: 'dsh-auth=test' }),
    isDisposed: () => disposed,
    getSessionId: () => sessionId,
    emitFrame: (f) => kernel.applyIntent(f),
    onCommandsChanged: (cb) => {
      cmdListeners.add(cb);
      return () => cmdListeners.delete(cb);
    },
    onPluginsChanged: (cb) => {
      pluginListeners.add(cb);
      return () => pluginListeners.delete(cb);
    },
    runCompact: async () => {
      compactCalls++;
    },
    controlTimeoutMs: 5_000,
  };

  return {
    mod: new DshCommandsPlugins(host),
    events,
    triggerCommandsChanged: () => {
      for (const cb of cmdListeners) cb();
    },
    triggerPluginsChanged: (reason = 'edit') => {
      for (const cb of pluginListeners) cb(reason);
    },
    setDisposed: (v: boolean) => {
      disposed = v;
    },
    setSessionId: (id: string) => {
      sessionId = id;
    },
    getCompactCalls: () => compactCalls,
    listenerCounts: () => ({ cmds: cmdListeners.size, plugins: pluginListeners.size }),
  };
}

function rpcOk(value: unknown) {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: 'r1', result: { ok: true, value } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('DshCommandsPlugins', () => {
  it('refreshCommands 按 epoch 丢弃迟到响应，仅由最新一次拉取或 dispose 兑现 commandsReady', async () => {
    let resolveFirst!: (res: Response) => void;
    let callNum = 0;
    vi.stubGlobal('fetch', vi.fn(() => {
      callNum++;
      if (callNum === 1) {
        return new Promise<Response>((r) => {
          resolveFirst = r;
        });
      }
      return Promise.resolve(rpcOk([{ name: 'fresh', description: 'new dir' }]));
    }));

    const h = createHarness();
    let ready = false;
    void h.mod.commandsReady.then(() => {
      ready = true;
    });

    const p1 = h.mod.refreshCommands();
    const p2 = h.mod.refreshCommands();
    await p2;
    expect(ready).toBe(true);
    expect(h.events.filter((e) => e.type === 'commands.update')).toHaveLength(1);

    resolveFirst(rpcOk([{ name: 'stale', description: 'old' }]));
    await p1;
    const cmds = h.events.filter((e) => e.type === 'commands.update').map((e) => e.commands.map((c) => c.name));
    expect(cmds).toEqual([['fresh']]);

    // dispose 也立即兑现尚未就绪的 commandsReady 并退订全部监听器
    const h2 = createHarness();
    let ready2 = false;
    void h2.mod.commandsReady.then(() => {
      ready2 = true;
    });
    h2.mod.dispose();
    await Promise.resolve();
    expect(ready2).toBe(true);
  });

  it('checkPluginHealth 签名去重 + 首次有效变更提示在无新失败时补发', async () => {
    let bundles: Array<{ name: string; enabled: boolean; error?: { code: string } }> = [
      { name: 'bad-plug', enabled: true, error: { code: 'not-bundle' } },
      { name: 'unused', enabled: false, error: { code: 'not-bundle' } },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/api/pluginManager/listBundles')) return rpcOk(bundles);
      return rpcOk([]);
    }));

    const h = createHarness();
    await h.mod.startSignals();
    // 仅 bad-plug（enabled:true）触发首次故障公告
    const notices1 = h.events.filter((e) => e.type === 'system.notice');
    expect(notices1).toHaveLength(1);
    expect(notices1[0]?.text).toContain('bad-plug');

    // 触发变更信号，失败集合未变 -> checkPluginHealth 返回 false -> noticePluginsChanged 补出一次性提示
    h.triggerPluginsChanged();
    await vi.waitFor(() => expect(h.events.filter((e) => e.type === 'system.notice')).toHaveLength(2));
    expect(h.events.filter((e) => e.type === 'system.notice')[1]?.text).toContain('插件配置已变更');

    // 再触发一次：失败签名未变且 pluginsChangeNoticed 已为 true -> 不刷屏
    h.triggerPluginsChanged();
    await Promise.resolve();
    expect(h.events.filter((e) => e.type === 'system.notice')).toHaveLength(2);

    // 新失败插件出现 -> 立即再次公告
    bundles = [{ name: 'other-plug', enabled: true, error: { code: 'load-error' } }];
    h.triggerPluginsChanged();
    await vi.waitFor(() => expect(h.events.filter((e) => e.type === 'system.notice')).toHaveLength(3));

    h.mod.dispose();
    expect(h.listenerCounts()).toEqual({ cmds: 0, plugins: 0 });
  });

  it('command 分流无参 /compact、拦截未声明附件的图片、放行非图片文本追加并投递成功回执', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-cmd-test-'));
    tempDirs.push(dir);
    const pngPath = join(dir, 'img.png');
    const pdfPath = join(dir, 'doc.pdf');
    writeFileSync(pngPath, PNG_1X1);
    writeFileSync(pdfPath, '%PDF-1.4');

    const executedPayloads: Array<{ command: string; attachmentsCount: number }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/commands/list')) {
        return rpcOk([
          { name: 'noimg', description: 'no img', input: { attachments: false } },
          { name: 'withimg', description: 'with img', input: { attachments: true } },
        ]);
      }
      if (url.endsWith('/api/commands/execute')) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const args = body?.payload?.args;
        executedPayloads.push({
          command: args?.line ?? '',
          attachmentsCount: Array.isArray(args?.submittedAttachments) ? args.submittedAttachments.length : 0,
        });
        if (args?.line === '/unknown') return rpcOk(null);
        return rpcOk({ commandId: 'c1', result: { kind: 'success', text: 'ok receipt' } });
      }
      return rpcOk({});
    }));

    const h = createHarness();
    await h.mod.refreshCommands();

    // 无参无附件 /compact 走 runCompact 压缩卡通路
    await h.mod.command('/compact', '');
    expect(h.getCompactCalls()).toBe(1);

    // noimg 带图片被本地准入闸拦截，带非图片则拼 [附件] 文本正常发出
    await expect(h.mod.command('noimg', 'hi', [pngPath])).rejects.toThrow(/does not accept attachments|不接受附件/);
    await h.mod.command('noimg', 'hi', [pdfPath]);
    expect(executedPayloads.at(-1)).toEqual({ command: `/noimg hi\n[附件] ${pdfPath}`, attachmentsCount: 0 });

    // withimg 带图片按 submittedAttachments 发送并把回执透传为 system.notice
    await h.mod.command('withimg', 'go', [pngPath]);
    expect(executedPayloads.at(-1)).toEqual({ command: '/withimg go', attachmentsCount: 1 });
    expect(h.events.filter((e) => e.type === 'system.notice').map((e) => e.text)).toContain('ok receipt');

    // 未注册命令返回 matched:false -> 抛错
    await expect(h.mod.runSlashCommand('/unknown', '/unknown')).rejects.toThrow(/no \/unknown command registered|未注册 \/unknown/);
  });
});
