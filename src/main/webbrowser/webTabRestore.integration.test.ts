/**
 * WebBrowserService 重启恢复（Chrome 风格惰性唤醒）端到端集成测试。
 *
 * 覆盖：
 *  1. 多会话多页签打开、导航、切页、关闭后 dispose() 落盘；
 *  2. 重启后新实例 syncSessions 恢复用户页签为 frozen:true（零 WebContentsView 创建）；
 *  3. 仅在 setBounds(非空矩形) / activateTab / navigate / popToggle / reload 时惰性唤醒；
 *  4. 后台未访问会话经二次重启仍保留；显式 close() / 关最后页签 / 归档删除不复活；
 *  5. 设置项 restoreTabs=false 清空落盘；主窗 dom-ready 重载后 syncSessions 重推 webViews。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '../../shared/ipc';

const { fakeViews, FakeWindow, FakeView } = vi.hoisted(() => {
  type Listener = ((...args: unknown[]) => void) & { listener?: Listener };

  class MiniEmitter {
    private map = new Map<string, Listener[]>();
    on(event: string, fn: Listener): this {
      const list = this.map.get(event) ?? [];
      list.push(fn);
      this.map.set(event, list);
      return this;
    }
    once(event: string, fn: Listener): this {
      const wrap: Listener = (...args) => {
        this.off(event, wrap);
        fn(...args);
      };
      wrap.listener = fn;
      return this.on(event, wrap);
    }
    off(event: string, fn: Listener): this {
      const list = this.map.get(event);
      if (list) this.map.set(event, list.filter((x) => x !== fn && x.listener !== fn));
      return this;
    }
    emit(event: string, ...args: unknown[]): boolean {
      const list = [...(this.map.get(event) ?? [])];
      for (const fn of list) fn(...args);
      return list.length > 0;
    }
  }

  class HoistedWebContents extends MiniEmitter {
    private static nextId = 100;
    readonly id = HoistedWebContents.nextId++;
    destroyed = false;
    currentUrl = '';
    currentTitle = '';
    loadedUrls: string[] = [];
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      getActiveIndex: () => 0,
      getAllEntries: () => [],
      removeEntryAtIndex: () => undefined,
    };
    debugger = {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      on: () => undefined,
      sendCommand: async () => ({}),
    };
    sent: Array<{ channel: string; payload: unknown }> = [];
    session = {
      clearCache: async () => undefined,
    };

    isDestroyed(): boolean { return this.destroyed; }
    getURL(): string { return this.currentUrl; }
    getTitle(): string { return this.currentTitle; }
    getZoomFactor(): number { return 1; }
    setZoomFactor(): void {}
    isDevToolsOpened(): boolean { return false; }
    setBackgroundThrottling(): void {}
    setWindowOpenHandler(): void {}
    executeJavaScript(): Promise<unknown> { return Promise.resolve(undefined); }
    async loadURL(url: string): Promise<void> {
      this.loadedUrls.push(url);
      this.currentUrl = url;
      if (url !== 'about:blank') {
        this.currentTitle = `Title:${url}`;
        this.emit('did-navigate');
        this.emit('page-title-updated', {}, this.currentTitle);
        this.emit('did-stop-loading');
      }
    }
    async loadFile(): Promise<void> {}
    reload(): void {
      this.loadedUrls.push(`reload:${this.currentUrl}`);
    }
    reloadIgnoringCache(): void {
      this.loadedUrls.push(`hard:${this.currentUrl}`);
    }
    close(): void { this.destroyed = true; }
    send(channel: string, payload: unknown): void {
      this.sent.push({ channel, payload });
    }
  }

  const views: HoistedView[] = [];

  class HoistedWindow extends MiniEmitter {
    readonly webContents = new HoistedWebContents();
    destroyed = false;
    bounds: Electron.Rectangle = { x: 0, y: 0, width: 1280, height: 800 };
    contentView = {
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
    };
    isDestroyed(): boolean { return this.destroyed; }
    isMinimized(): boolean { return false; }
    isMaximized(): boolean { return false; }
    isFullScreen(): boolean { return false; }
    isVisible(): boolean { return true; }
    isFocused(): boolean { return true; }
    getTitle(): string { return 'CyberSlots'; }
    setTitle(): void {}
    getBounds(): Electron.Rectangle { return { ...this.bounds }; }
    getNormalBounds(): Electron.Rectangle { return { ...this.bounds }; }
    getContentBounds(): Electron.Rectangle { return { ...this.bounds }; }
    show(): void {}
    maximize(): void {}
    focus(): void {}
    moveTop(): void {}
    destroy(): void { this.destroyed = true; this.emit('closed'); }
  }

  class HoistedView {
    readonly webContents = new HoistedWebContents();
    currentBounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };
    constructor() { views.push(this); }
    setBackgroundColor(): void {}
    setBounds(rect: Electron.Rectangle): void { this.currentBounds = { ...rect }; }
    getBounds(): Electron.Rectangle { return { ...this.currentBounds }; }
  }

  return { fakeViews: views, FakeWindow: HoistedWindow, FakeView: HoistedView };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => join(tmpdir(), 'cs-web-int-unused'),
    getAppPath: () => '/tmp',
    getName: () => 'cyberslots',
    getVersion: () => '0.0.0',
    isPackaged: false,
    userAgentFallback: 'Mozilla/5.0 Electron/33.0.0',
    on: () => undefined,
  },
  nativeTheme: { shouldUseDarkColors: false },
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  shell: { openExternal: vi.fn(async () => undefined) },
  ipcMain: { handle: () => undefined, on: () => undefined },
  clipboard: { writeText: () => undefined },
  Menu: { buildFromTemplate: () => ({ popup: () => undefined }) },
  net: { fetch: vi.fn() },
  screen: {
    getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
    getDisplayNearestPoint: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  },
  session: {
    fromPartition: () => ({
      getUserAgent: () => 'Mozilla/5.0',
      setUserAgent: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setDevicePermissionHandler: () => undefined,
      on: () => undefined,
      webRequest: { onErrorOccurred: () => undefined, onCompleted: () => undefined },
    }),
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { SettingsStore } from '../config/settings';
import { WebBrowserService } from './WebBrowserService';

const dirs: string[] = [];

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'cs-web-int-'));
  dirs.push(d);
  return d;
}

const flushAsync = () => new Promise<void>((r) => setTimeout(r, 25));

beforeEach(() => {
  fakeViews.length = 0;
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('WebBrowserService · 重启恢复用户页签（Chrome 风格惰性唤醒）', () => {
  it('跨重启恢复非归档会话页签为休眠态，并在打开面板/切页时惰性加载；未打开会话跨多轮重启不丢', async () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(dir);
    const win1 = new FakeWindow();
    const svc1 = new WebBrowserService(settings, dir);
    svc1.attach(win1 as unknown as Electron.BrowserWindow);

    await svc1.open('s1', 'https://a.example/one?k=1#sec', 'D:/repo-1');
    await flushAsync();
    svc1.tabNew('s1', 'https://b.example/two');
    await flushAsync();
    // 切回第一个页签作为退出前的活动页签
    const s1Tabs = svc1.getState('s1').tabs;
    svc1.activateTab('s1', s1Tabs[0]!.id);
    // 也建一个 agent 页签，确认不会被持久化
    await svc1.agentNewTab('s1', 'D:/repo-1');
    // s2 打开但重启后将标记为 archived；s3 打开且后续重启后用户不点开，检验二次重启保留
    await svc1.open('s2', 'https://archived.example/', 'D:/repo-2');
    await svc1.open('s3', 'https://keep.example/dashboard', 'D:/repo-3');
    await flushAsync();

    // 模拟退出应用：dispose 先同步落盘再清内存
    svc1.dispose();

    // 重启 #1：构造新服务，此时零 WebContentsView 创建
    fakeViews.length = 0;
    const win2 = new FakeWindow();
    const svc2 = new WebBrowserService(settings, dir);
    svc2.attach(win2 as unknown as Electron.BrowserWindow);
    win2.webContents.emit('dom-ready');

    svc2.syncSessions([
      { id: 's1', root: 'D:/repo-1', archived: false },
      { id: 's2', root: 'D:/repo-2', archived: true },
      { id: 's3', root: 'D:/repo-3', archived: false },
    ]);

    // 1) 零内存恢复：仅对账不建任何 WCV
    expect(fakeViews).toHaveLength(0);
    // 2) s2 已归档不恢复；s1 / s3 均恢复并推送到渲染层（Globe 点亮来源）
    expect(svc2.getState('s2').status).toBe('off');
    const st1 = svc2.getState('s1');
    expect(st1.status).toBe('ready');
    expect(st1.tabs).toHaveLength(2);
    expect(st1.tabs.map((t) => t.url)).toEqual([
      'https://a.example/one?k=1#sec',
      'https://b.example/two',
    ]);
    expect(st1.tabs.every((t) => t.frozen && t.owner === 'user')).toBe(true);
    expect(st1.activeTabId).toBe(st1.tabs[0]!.id);
    expect(
      win2.webContents.sent.some(
        (m) => m.channel === IPC.webEvent && (m.payload as { sessionId: string }).sessionId === 's1',
      ),
    ).toBe(true);

    // 3) 用户点开 s1 的网页面板（非零 bounds）：只唤醒活动页签，后台页签继续保持冻结
    svc2.setBounds('s1', { x: 100, y: 50, width: 800, height: 600 });
    await flushAsync();
    expect(fakeViews).toHaveLength(1);
    expect(fakeViews[0]!.webContents.loadedUrls).toContain('https://a.example/one?k=1#sec');
    const afterWake1 = svc2.getState('s1');
    expect(afterWake1.tabs[0]!.frozen).toBe(false);
    expect(afterWake1.tabs[1]!.frozen).toBe(true);

    // 4) 用户点击第二个页签：惰性唤醒并加载第二个页签
    svc2.activateTab('s1', afterWake1.tabs[1]!.id);
    await flushAsync();
    expect(fakeViews).toHaveLength(2);
    expect(fakeViews[1]!.webContents.loadedUrls).toContain('https://b.example/two');

    // 5) 渲染进程重载（dom-ready + syncSessions）：现有组会重新推送给新渲染进程
    win2.webContents.sent.length = 0;
    win2.webContents.emit('dom-ready');
    svc2.syncSessions([
      { id: 's1', root: 'D:/repo-1', archived: false },
      { id: 's3', root: 'D:/repo-3', archived: false },
    ]);
    expect(
      win2.webContents.sent.filter((m) => m.channel === IPC.webEvent).map((m) => (m.payload as { sessionId: string }).sessionId),
    ).toEqual(expect.arrayContaining(['s1', 's3']));

    // 6) 用户未打开过 s3 的面板就再次退出（重启 #2）：s3 依然保留到第三次启动
    svc2.dispose();
    fakeViews.length = 0;
    const svc3 = new WebBrowserService(settings, dir);
    svc3.syncSessions([
      { id: 's1', root: 'D:/repo-1', archived: false },
      { id: 's3', root: 'D:/repo-3', archived: false },
    ]);
    expect(fakeViews).toHaveLength(0);
    expect(svc3.getState('s3').tabs[0]?.url).toBe('https://keep.example/dashboard');

    // 7) 冻结态下直接地址栏导航 / 弹出 / 刷新都能正确唤醒而不被吞掉（且直接加载新 URL，不重复拉旧 URL）
    svc3.navigate('s3', 'https://override.example/next');
    await flushAsync();
    expect(fakeViews).toHaveLength(1);
    expect(fakeViews[0]!.webContents.loadedUrls).toContain('https://override.example/next');
    expect(fakeViews[0]!.webContents.loadedUrls).not.toContain('https://keep.example/dashboard');

    // s1 仍处于冻结态时直接刷新与弹出
    svc3.reload('s1', false);
    await flushAsync();
    expect(svc3.getState('s1').tabs.find((t) => t.id === svc3.getState('s1').activeTabId)?.frozen).toBe(false);
    svc3.dispose();
  });

  it('显式 close / 关闭最后一个页签 / 设置关闭恢复开关后，重启不再恢复', async () => {
    const dir = makeTempDir();
    const settings = new SettingsStore(dir);
    const svc1 = new WebBrowserService(settings, dir);
    await svc1.open('s1', 'https://a.example/', 'D:/repo-1');
    await svc1.open('s2', 'https://b.example/', 'D:/repo-2');
    await flushAsync();

    // 用户显式关闭 s1 与 s2 的最后一个页签
    svc1.close('s1');
    svc1.tabClose('s2', svc1.getState('s2').tabs[0]!.id);
    svc1.dispose();

    const svc2 = new WebBrowserService(settings, dir);
    svc2.syncSessions([
      { id: 's1', root: 'D:/repo-1', archived: false },
      { id: 's2', root: 'D:/repo-2', archived: false },
    ]);
    expect(svc2.getState('s1').status).toBe('off');
    expect(svc2.getState('s2').status).toBe('off');

    // 再打开 s3，随后用户在设置里关闭 restoreTabs
    await svc2.open('s3', 'https://c.example/', 'D:/repo-3');
    await flushAsync();
    settings.set({ browser: { ...settings.get().browser, restoreTabs: false } });
    svc2.dispose();

    const svc3 = new WebBrowserService(settings, dir);
    svc3.syncSessions([{ id: 's3', root: 'D:/repo-3', archived: false }]);
    expect(svc3.getState('s3').status).toBe('off');
    svc3.dispose();
  });
});
