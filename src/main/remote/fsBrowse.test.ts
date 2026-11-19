/**
 * fs.browse 远程 RPC 单测 — 验证经过 WorkspaceCatalogAppService + 统一 `src/main/fs/browse`
 * 的根目录枚举、排序、起点配置与错误码映射（-32602）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RemoteFsListing } from '@shared/remote';
import type { AppSettings, FolderPickerStart } from '@shared/types';
import { RpcHandler, type RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'cs-rpc-fsbrowse-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeRpc(folderPickerStart: FolderPickerStart = 'home'): RpcHandler {
  return new RpcHandler({
    settings: {
      get: () => ({ language: 'zh', folderPickerStart, workspaces: [], remote: { enabled: false } }) as unknown as AppSettings,
    } as never,
    sessions: { list: () => [] } as never,
    notifications: {} as never,
    cron: {} as never,
    registry: {} as never,
    tracker: {} as never,
    service: { push: vi.fn() } as never,
    webPush: {} as never,
  });
}

describe('fs.browse (via WorkspaceCatalogAppService)', () => {
  it('返回排序后的子目录并跳过文件；根层返回空 path', async () => {
    mkdirSync(path.join(dir, 'bravo'));
    mkdirSync(path.join(dir, 'Alpha'));
    writeFileSync(path.join(dir, 'file.txt'), 'x');

    const rpc = makeRpc('home');
    const out = (await rpc.handle('fs.browse', { path: dir }, ctx)) as RemoteFsListing;
    expect(out.dirs.map((d) => d.name)).toEqual(['Alpha', 'bravo']);
    expect(out.parent).toBe(path.dirname(dir));

    const roots = (await rpc.handle('fs.browse', { path: '' }, ctx)) as RemoteFsListing;
    expect(roots.path).toBe('');
    expect(roots.parent).toBeUndefined();
  });

  it('省略 path 时遵循 folderPickerStart（home / roots）；不存在目录映射为 -32602', async () => {
    const homeOut = (await makeRpc('home').handle('fs.browse', {}, ctx)) as RemoteFsListing;
    expect(homeOut.path).toBe(path.normalize(homedir()));

    const rootsOut = (await makeRpc('roots').handle('fs.browse', {}, ctx)) as RemoteFsListing;
    expect(rootsOut.path).toBe('');

    await expect(makeRpc('home').handle('fs.browse', { path: path.join(dir, 'missing') }, ctx)).rejects.toMatchObject({
      code: -32602,
      message: 'dir_not_found',
    });
    await expect(makeRpc('home').handle('fs.browse', { path: `${dir}\0bad` }, ctx)).rejects.toMatchObject({
      code: -32602,
    });
  });
});
