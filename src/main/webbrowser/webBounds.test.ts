// @vitest-environment node
/**
 * WebBrowserService bounds & hideAll invariants:
 *   1. Late setBounds(oldSid, null) never hides the newly visible session;
 *   2. Single-visible loop clears dockRect/dockCssRect (keeping lastKnownDockCssRect) so
 *      background activateTab/mount cannot resurrect a hidden session over the active page;
 *   3. hideAll() clears dockRect/dockCssRect, skips popped groups, and keeps lastKnownDockCssRect;
 *   4. Main window dom-ready calls hideAll() to clear orphan views after renderer reload.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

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
    private static nextId = 200;
    readonly id = HoistedWebContents.nextId++;
    destroyed = false;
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
    isDevToolsOpened(): boolean { return false; }
    openDevTools(): void {}
    closeDevTools(): void {}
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
    bounds = { x: 100, y: 100, width: 1280, height: 800 };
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
import type { WebGroup } from './webBrowserTypes';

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

function getGroup(service: WebBrowserService, sessionId: string): WebGroup {
  return (service as unknown as { groups: Map<string, WebGroup> }).groups.get(sessionId)!;
}

const RECT_A = { x: 500, y: 60, width: 420, height: 700 };
const RECT_B = { x: 520, y: 60, width: 400, height: 700 };

describe('WebBrowserService setBounds & hideAll invariants', () => {
  beforeEach(() => {
    fakeWins.length = 0;
  });

  it('late setBounds(A, null) does not hide newly visible session B', () => {
    const { service } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    service.navigate('B', 'http://localhost:3002', '/tmp/b');

    service.setBounds('A', RECT_A);
    service.setBounds('B', RECT_B);
    expect(service.getState('A').visible).toBe(false);
    expect(service.getState('B').visible).toBe(true);

    service.setBounds('A', null);
    expect(service.getState('B').visible).toBe(true);
    expect(getGroup(service, 'B').dockRect).toEqual(RECT_B);
  });

  it('single-visible hide clears dockRect/dockCssRect (keeps lastKnownDockCssRect) so activateTab cannot resurrect A', () => {
    const { service } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    const firstTabId = service.getState('A').activeTabId!;
    service.tabNew('A', 'http://localhost:3003');
    service.navigate('B', 'http://localhost:3002', '/tmp/b');

    service.setBounds('A', RECT_A);
    service.setBounds('B', RECT_B);

    const gA = getGroup(service, 'A');
    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(gA.lastKnownDockCssRect).toEqual(RECT_A);

    // Switching tabs on background session A must not resurrect its view over B.
    service.activateTab('A', firstTabId);
    expect(gA.visible).toBe(false);
    const activeTabView = gA.tabs.find((t) => t.id === firstTabId)!.view as unknown as { currentBounds: Electron.Rectangle };
    expect(activeTabView.currentBounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(service.getState('B').visible).toBe(true);
  });

  it('hideAll clears docked groups (preserving lastKnownDockCssRect), bumps freezeSeq, and skips popped groups', () => {
    const { service } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    service.navigate('P', 'http://localhost:3002', '/tmp/p');

    service.setBounds('A', RECT_A);
    service.popToggle('P', 'Popup P', '/tmp/p');
    const gA = getGroup(service, 'A');
    const gP = getGroup(service, 'P');
    const prevSeqA = gA.freezeSeq ?? 0;
    const prevSeqP = gP.freezeSeq ?? 0;
    const popupView = gP.tabs[0]!.view as unknown as { currentBounds: Electron.Rectangle };
    const popupBoundsBefore = { ...popupView.currentBounds };

    service.hideAll();

    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(gA.lastKnownDockCssRect).toEqual(RECT_A);
    expect((gA.freezeSeq ?? 0)).toBeGreaterThan(prevSeqA);

    expect(gP.popped).toBe(true);
    expect(gP.freezeSeq ?? 0).toBe(prevSeqP);
    expect(popupView.currentBounds).toEqual(popupBoundsBefore);
  });

  it('main window dom-ready calls hideAll to clear orphan docked views after reload', () => {
    const { service, mainWin } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    service.setBounds('A', RECT_A);
    expect(service.getState('A').visible).toBe(true);

    mainWin.webContents.emit('dom-ready');

    const gA = getGroup(service, 'A');
    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(gA.lastKnownDockCssRect).toEqual(RECT_A);
  });
});
