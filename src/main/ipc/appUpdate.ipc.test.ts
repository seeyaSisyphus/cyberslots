/**
 * appUpdate.ipc 的 Electron 边界单测：`net.request` 302 回退。
 * 重点钉住「从 redirect 事件参数取地址」，而不是 Electron 已声明不可靠的
 * `net.fetch` Response.url；同时覆盖无正式版、网络错误与超时中止。
 */
import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';
import { APP_UPDATE_REQUEST_TIMEOUT_MS, AppUpdateService } from '../app/appUpdate';
import { registerAppUpdateIpc, resolveLatestTagWithNetRequest, type AppUpdateNetRequestFactory } from './appUpdate.ipc';

const captured = vi.hoisted(() => ({
  appEvents: new Map<string, (...args: unknown[]) => unknown>(),
  ipcHandlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  app: {
    on: (event: string, listener: (...args: unknown[]) => unknown) => captured.appEvents.set(event, listener),
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp',
    getVersion: () => '1.0.2',
    isPackaged: true,
    runningUnderARM64Translation: false,
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => captured.ipcHandlers.set(channel, fn),
    on: vi.fn(),
  },
  net: {},
  shell: { openExternal: vi.fn() },
}));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const REPO = 'seeyaSisyphus/cyberslots';

function makeRequest(): EventEmitter & {
  abort: ReturnType<typeof vi.fn>;
  followRedirect: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
} {
  return Object.assign(new EventEmitter(), {
    abort: vi.fn(),
    followRedirect: vi.fn(),
    end: vi.fn(),
  });
}

function factoryFor(req: ReturnType<typeof makeRequest>): AppUpdateNetRequestFactory {
  return vi.fn(() => req) as unknown as AppUpdateNetRequestFactory;
}

afterEach(() => {
  captured.appEvents.get('will-quit')?.({});
  captured.appEvents.clear();
  captured.ipcHandlers.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('resolveLatestTagWithNetRequest', () => {
  it('从 redirect 事件的 redirectUrl 取 tag，并中止后续下载', async () => {
    const req = makeRequest();
    const factory = factoryFor(req);
    const pending = resolveLatestTagWithNetRequest(REPO, factory);
    expect(factory).toHaveBeenCalledWith({
      method: 'HEAD',
      url: `https://github.com/${REPO}/releases/latest`,
      redirect: 'manual',
      cache: 'no-store',
    });
    expect(req.end).toHaveBeenCalledTimes(1);

    req.emit('redirect', 302, 'HEAD', `https://github.com/${REPO}/releases/tag/v1.0.3`, {});
    await expect(pending).resolves.toBe('v1.0.3');
    expect(req.abort).toHaveBeenCalledTimes(1);
    expect(req.followRedirect).not.toHaveBeenCalled();
  });

  it('非 tag 跳转同步 follow；最终没有正式版返回 null', async () => {
    const req = makeRequest();
    const pending = resolveLatestTagWithNetRequest(REPO, factoryFor(req));
    req.emit('redirect', 302, 'HEAD', `https://github.com/${REPO}/releases`, {});
    expect(req.followRedirect).toHaveBeenCalledTimes(1);
    req.emit('response', { statusCode: 200 });
    await expect(pending).resolves.toBeNull();
    expect(req.abort).toHaveBeenCalledTimes(1);
  });

  it('网络错误原样拒绝（由 service 统一归类与静默）', async () => {
    const req = makeRequest();
    const pending = resolveLatestTagWithNetRequest(REPO, factoryFor(req));
    req.emit('error', new Error('socket closed'));
    await expect(pending).rejects.toThrow('socket closed');
  });

  it('只有 close、没有 response/error 时立即拒绝，不等满超时', async () => {
    const req = makeRequest();
    const pending = resolveLatestTagWithNetRequest(REPO, factoryFor(req));
    req.emit('close');
    await expect(pending).rejects.toThrow('closed before latest release tag resolved');
  });

  it('超时拒绝并 abort，防止挂起请求泄漏', async () => {
    vi.useFakeTimers();
    const req = makeRequest();
    const pending = resolveLatestTagWithNetRequest(REPO, factoryFor(req));
    const assertion = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(APP_UPDATE_REQUEST_TIMEOUT_MS);
    await assertion;
    expect(req.abort).toHaveBeenCalledTimes(1);
  });
});

describe('registerAppUpdateIpc 生命周期与主窗聚焦', () => {
  it('只在 will-quit dispose（before-quit 可被取消），聚焦/失焦只跟踪主渲染端', async () => {
    vi.useFakeTimers();
    const dispose = vi.spyOn(AppUpdateService.prototype, 'dispose');
    const noteFocus = vi.spyOn(AppUpdateService.prototype, 'noteFocus');
    const noteBlur = vi.spyOn(AppUpdateService.prototype, 'noteBlur');
    registerAppUpdateIpc({} as never);

    expect(captured.appEvents.has('before-quit')).toBe(false);
    expect(captured.appEvents.has('will-quit')).toBe(true);
    const getState = captured.ipcHandlers.get(IPC.appUpdateGet);
    expect(getState).toBeDefined();
    await getState!({ sender: { id: 42 } });

    const focus = captured.appEvents.get('browser-window-focus')!;
    const blur = captured.appEvents.get('browser-window-blur')!;
    focus({}, { webContents: { id: 99 }, isDestroyed: () => false });
    blur({}, { webContents: { id: 99 }, isDestroyed: () => false });
    focus({}, { webContents: { id: 42 }, isDestroyed: () => true });
    blur({}, { webContents: { id: 42 }, isDestroyed: () => true });
    expect(noteFocus).not.toHaveBeenCalled();
    expect(noteBlur).not.toHaveBeenCalled();

    focus({}, { webContents: { id: 42 }, isDestroyed: () => false });
    blur({}, { webContents: { id: 42 }, isDestroyed: () => false });
    expect(noteFocus).toHaveBeenCalledTimes(1);
    expect(noteBlur).toHaveBeenCalledTimes(1);

    captured.appEvents.get('will-quit')!({});
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
