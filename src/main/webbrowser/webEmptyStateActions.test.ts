/**
 * 内置浏览器无地址空态操作主进程测试：
 *   1. 未输入地址（无组）时调用 toggleDevtools()：就地创建空白组并打开 DevTools，再次调用关闭；
 *   2. 未输入地址（无组）时调用 popToggle()：就地创建空白组并弹出独立窗口；
 *   3. 未输入地址（无组）时调用 setViewport()：记住预选视口档位并在 off 状态回推、建组后沿用。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc';

const { fakeWins, FakeWindow, FakeView } = vi.hoisted(() => {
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
      const wrap: Listener = (...args) => { this.off(event, wrap); fn(...args); };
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
    devtoolsOpen = false;
    devtoolsCalls: Array<{ mode?: string }> = [];
    currentUrl = '';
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
      sendCommand: async () => ({}),
      on: () => undefined,
    };
    session = { clearCache: async () => undefined };
    isDestroyed(): boolean { return this.destroyed; }
    getZoomFactor(): number { return 1; }
    getURL(): string { return this.currentUrl; }
    getTitle(): string { return ''; }
    isFocused(): boolean { return false; }
    focus = vi.fn();
    setWindowOpenHandler(): void {}
    setBackgroundThrottling(): void {}
    isDevToolsOpened(): boolean { return this.devtoolsOpen; }
    openDevTools(opts?: { mode?: string }): void {
      this.devtoolsOpen = true;
      this.devtoolsCalls.push(opts ?? {});
    }
    closeDevTools(): void { this.devtoolsOpen = false; }
    enableDeviceEmulation = vi.fn();
    disableDeviceEmulation = vi.fn();
    send = vi.fn();
    loadURL = vi.fn(async (url: string) => { this.currentUrl = url; });
    loadFile = vi.fn(async () => undefined);
    close = vi.fn(() => { this.destroyed = true; });
  }

  const wins: HoistedWindow[] = [];
  class HoistedWindow extends MiniEmitter {
    readonly webContents = new HoistedWebContents();
    readonly contentView = {
      children: [] as unknown[],
      addChildView: vi.fn((v: unknown) => { this.contentView.children.push(v); }),
      removeChildView: vi.fn((v: unknown) => {
        this.contentView.children = this.contentView.children.filter((x) => x !== v);
      }),
    };
    destroyed = false;
    alwaysOnTop = false;
    titleText = '';
    bounds = { x: 100, y: 100, width: 1120, height: 800 };
    constructor(opts?: { title?: string }) {
      super();
      this.titleText = opts?.title ?? '';
      wins.push(this);
    }
    isDestroyed(): boolean { return this.destroyed; }
    isVisible(): boolean { return true; }
    isMinimized(): boolean { return false; }
    isMaximized(): boolean { return false; }
    isFullScreen(): boolean { return false; }
    isFocused(): boolean { return true; }
    isAlwaysOnTop(): boolean { return this.alwaysOnTop; }
    setAlwaysOnTop(v: boolean): void { this.alwaysOnTop = v; }
    getTitle(): string { return this.titleText; }
    setTitle(t: string): void { this.titleText = t; }
    setIcon(): void {}
    setBackgroundColor(): void {}
    setTitleBarOverlay(): void {}
    getBounds(): Electron.Rectangle { return { ...this.bounds }; }
    getContentBounds(): Electron.Rectangle { return { x: 0, y: 0, width: this.bounds.width, height: this.bounds.height }; }
    getNormalBounds(): Electron.Rectangle { return { ...this.bounds }; }
    loadURL = vi.fn(async () => undefined);
    loadFile = vi.fn(async () => undefined);
    show(): void {}
    maximize(): void {}
    moveTop(): void {}
    focus(): void {}
    destroy(): void { this.destroyed = true; this.webContents.destroyed = true; this.emit('closed'); }
  }

  class HoistedView {
    readonly webContents = new HoistedWebContents();
    currentBounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };
    setBackgroundColor(): void {}
    setBounds(rect: Electron.Rectangle): void { this.currentBounds = { ...rect }; }
    getBounds(): Electron.Rectangle { return { ...this.currentBounds }; }
  }

  return { fakeWins: wins, FakeWindow: HoistedWindow, FakeView: HoistedView };
});

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/tmp', getName: () => 'cyberslots', getVersion: () => '0.0.0', isPackaged: false, userAgentFallback: 'Mozilla/5.0', on: () => undefined },
  nativeTheme: { shouldUseDarkColors: false },
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  dialog: {},
  shell: {},
  ipcMain: { handle: () => undefined, on: () => undefined },
  clipboard: {},
  Menu: { buildFromTemplate: () => ({ popup: () => undefined }) },
  net: {},
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  },
  session: {
    fromPartition: () => ({
      getUserAgent: () => 'Mozilla/5.0',
      setUserAgent: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setDevicePermissionHandler: () => undefined,
      on: () => undefined,
      webRequest: { onCompleted: () => undefined, onErrorOccurred: () => undefined },
    }),
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { WebBrowserService } from './WebBrowserService';

function createService(): { service: WebBrowserService; mainWin: InstanceType<typeof FakeWindow> } {
  const settings = {
    get: () => ({
      language: 'zh',
      themeMode: 'dark',
      zoomFactor: 1,
      browser: {
        viewportDefault: 'adaptive',
        tabLimit: 8,
        viewLruLimit: 3,
        partitionScope: 'project',
        passwordManager: false,
        devtoolsMode: 'bottom',
        permissions: {},
        restoreTabs: false,
      },
    }),
    set: vi.fn(),
    onChanged: () => () => undefined,
  };
  const service = new WebBrowserService(settings as never, null);
  const mainWin = new FakeWindow();
  service.attach(mainWin as unknown as Electron.BrowserWindow);
  return { service, mainWin };
}

describe('WebBrowserService 无地址空态操作', () => {
  beforeEach(() => {
    fakeWins.length = 0;
  });

  it('无组时 toggleDevtools 自动建空白组并打开 DevTools，再点关闭', () => {
    const { service } = createService();
    service.toggleDevtools('s1', '/tmp/proj');
    const st = service.getState('s1');
    expect(st.status).toBe('ready');
    expect(st.url).toBe('');
    expect(st.devtoolsOpen).toBe(true);

    service.toggleDevtools('s1', '/tmp/proj');
    expect(service.getState('s1').devtoolsOpen).toBe(false);
  });

  it('无组时 popToggle 自动建空白组并弹出独立窗口', () => {
    const { service } = createService();
    service.popToggle('s1', '测试会话', '/tmp/proj');
    const st = service.getState('s1');
    expect(st.status).toBe('ready');
    expect(st.popped).toBe(true);
    expect(fakeWins).toHaveLength(2); // 主窗 + 弹出窗
  });

  it('无组时 setViewport 暂存档位并回推 off 状态，后续导航建组后继承该档位', () => {
    const { service, mainWin } = createService();
    service.setViewport('s1', 'iphone14');
    expect(service.getState('s1')).toMatchObject({ status: 'off', viewportPreset: 'iphone14' });
    expect(mainWin.webContents.send).toHaveBeenCalledWith(
      IPC.webEvent,
      expect.objectContaining({ sessionId: 's1', status: 'off', viewportPreset: 'iphone14' }),
    );

    service.navigate('s1', 'http://localhost:5173', '/tmp/proj');
    expect(service.getState('s1').viewportPreset).toBe('iphone14');
  });
});
