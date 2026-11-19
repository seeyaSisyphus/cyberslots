/**
 * WebBrowserService 弹出独立窗唤回前台回归测试。
 *
 * 覆盖：
 *   1. 弹出后被最小化（或隐藏/压在主窗后面）时，点击对话链接调用 open() 必须
 *      导航目标 URL 并把弹出窗 show/restore/moveTop/focus 唤回最前端；
 *   2. 传入空 URL（如网页通知跳转）时，已弹出最小化的窗口同样必须唤回最前端；
 *   3. 窗口未最小化（如仅被主窗遮挡）时，不得误调 restore()（防止误还原最大化态），
 *      但仍须 moveTop + focus；
 *   4. 从主窗面板地址栏调用 navigate() 时，若弹出窗处于最小化/隐藏/失焦态，同步唤回前台；
 *      若弹出窗本身已聚焦且可见，不重复打扰；
 *   5. 弹出窗注册了 `restore` 监听，从最小化恢复时重算并重设页面 WebContentsView bounds；
 *   6. 极端异常兜底：若 `g.popped` 为 true 但 popup 已被销毁，open() 必须回嵌自愈并聚焦主窗。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fakeWins, fakeViews, fakeDisplays, FakeWindow, FakeView } = vi.hoisted(() => {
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
    zoomFactor = 1;
    currentUrl = '';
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
      sendCommand: async () => ({}),
      on: () => undefined,
    };
    session = {
      clearCache: async () => undefined,
    };

    isDestroyed(): boolean { return this.destroyed; }
    getZoomFactor(): number { return this.zoomFactor; }
    getURL(): string { return this.currentUrl; }
    getTitle(): string { return ''; }
    setWindowOpenHandler(): void {}
    setBackgroundThrottling(): void {}
    isDevToolsOpened(): boolean { return false; }
    enableDeviceEmulation = vi.fn();
    disableDeviceEmulation = vi.fn();
    send = vi.fn();
    loadURL = vi.fn(async (url: string) => {
      this.currentUrl = url;
      this.loadedUrls.push(url);
    });
    loadFile = vi.fn(async () => undefined);
  }

  const wins: HoistedWindow[] = [];
  const views: HoistedView[] = [];
  const displays = [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];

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
    visible: boolean;
    hidden: boolean;
    minimized = false;
    asyncRestore = false;
    focused = false;
    alwaysOnTop = false;
    titleText = '';
    calls: string[] = [];
    bounds = { x: 100, y: 100, width: 1120, height: 800 };

    constructor(opts?: { show?: boolean; title?: string; width?: number; height?: number; x?: number; y?: number }) {
      super();
      this.visible = opts?.show !== false;
      this.hidden = !this.visible;
      this.titleText = opts?.title ?? '';
      if (opts?.width && opts?.height) {
        this.bounds = {
          x: opts.x ?? 100,
          y: opts.y ?? 100,
          width: opts.width,
          height: opts.height,
        };
      }
      wins.push(this);
    }

    isDestroyed(): boolean { return this.destroyed; }
    isVisible(): boolean { return this.visible; }
    isMinimized(): boolean { return this.minimized; }
    isMaximized(): boolean { return false; }
    isFocused(): boolean { return this.focused; }
    isAlwaysOnTop(): boolean { return this.alwaysOnTop; }
    setAlwaysOnTop(v: boolean): void { this.alwaysOnTop = v; }
    getTitle(): string { return this.titleText; }
    setTitle(t: string): void { this.titleText = t; }
    setIcon(): void {}
    setBackgroundColor(): void {}
    setTitleBarOverlay(): void {}
    getContentBounds(): Electron.Rectangle { return { x: 0, y: 0, width: this.bounds.width, height: this.bounds.height }; }
    getNormalBounds(): Electron.Rectangle { return { ...this.bounds }; }
    loadURL = vi.fn(async (url: string) => { await this.webContents.loadURL(url); });
    loadFile = vi.fn(async () => undefined);

    show(): void {
      this.calls.push('show');
      this.hidden = false;
      this.visible = true;
      this.focused = true;
    }
    hide(): void {
      this.calls.push('hide');
      this.hidden = true;
      this.visible = false;
      this.focused = false;
    }
    minimize(): void {
      this.calls.push('minimize');
      this.minimized = true;
      this.focused = false;
    }
    restore(): void {
      this.calls.push('restore');
      if (this.asyncRestore) return;
      this.minimized = false;
      if (!this.hidden) this.visible = true;
      this.emit('restore');
    }
    completeAsyncRestore(): void {
      this.minimized = false;
      if (!this.hidden) this.visible = true;
      this.emit('restore');
    }
    moveTop(): void {
      this.calls.push('moveTop');
    }
    focus(): void {
      this.calls.push('focus');
      this.focused = true;
    }
    destroy(): void {
      this.calls.push('destroy');
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.emit('closed');
    }
  }

  class HoistedView {
    readonly webContents = new HoistedWebContents();
    boundsHistory: Electron.Rectangle[] = [];
    currentBounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };

    constructor() {
      views.push(this);
    }

    setBackgroundColor(): void {}
    setBounds(rect: Electron.Rectangle): void {
      this.currentBounds = { ...rect };
      this.boundsHistory.push({ ...rect });
    }
    getBounds(): Electron.Rectangle { return { ...this.currentBounds }; }
  }

  return {
    fakeWins: wins,
    fakeViews: views,
    fakeDisplays: displays,
    FakeWindow: HoistedWindow,
    FakeView: HoistedView,
  };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp',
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
    getPrimaryDisplay: () => fakeDisplays[0],
    getAllDisplays: () => fakeDisplays,
    getDisplayNearestPoint: () => fakeDisplays[0],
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

import { WebBrowserService } from './WebBrowserService';

type TestWin = InstanceType<typeof FakeWindow>;
type TestView = InstanceType<typeof FakeView>;

function createService(): { service: WebBrowserService; mainWin: TestWin } {
  const settings = {
    get: () => ({
      language: 'zh',
      themeMode: 'light',
      browser: {
        urlOpenPreference: 'internal',
        partitionScope: 'session',
        ownershipRules: [],
        trustedCerts: [],
        tabLimit: 8,
        viewLruLimit: 3,
        viewportDefault: 'adaptive',
        devtoolsMode: 'detach',
        annotateDefaultAction: 'send',
        envAnnotateConfirm: true,
        ntlmWhitelist: '',
        passwordManager: false,
        permissions: {
          geolocation: 'ask',
          notifications: 'ask',
          media: 'ask',
          pointerLock: 'ask',
          fullscreen: 'allow',
          openExternal: 'ask',
        },
        popupBounds: null,
      },
    }),
    set: vi.fn(),
  };
  const service = new WebBrowserService(settings as never);
  const mainWin = new FakeWindow({ show: true });
  service.attach(mainWin as unknown as Electron.BrowserWindow);
  return { service, mainWin };
}

async function openAndPopOut(service: WebBrowserService, sessionId = 's1'): Promise<{ popup: TestWin; view: TestView }> {
  await service.open(sessionId, 'https://example.com/', '/proj');
  service.popToggle(sessionId, '我的会话');
  const popup = fakeWins.at(-1)!;
  // 模拟 popup.html 加载完毕后 attachAndShow
  popup.webContents.emit('did-finish-load');
  popup.calls = [];
  const view = fakeViews.at(-1)!;
  view.boundsHistory = [];
  return { popup, view };
}

describe('WebBrowserService · 弹出窗最小化/遮挡后打开链接唤回最前端', () => {
  beforeEach(() => {
    fakeWins.length = 0;
    fakeViews.length = 0;
  });

  it('弹出并最小化后，点击对话链接调用 open()：恢复最小化、置顶并聚焦', async () => {
    const { service, mainWin } = createService();
    const { popup, view } = await openAndPopOut(service);

    // 切回主窗后最小化弹出窗
    popup.minimize();
    mainWin.focus();
    popup.calls = [];

    await service.open('s1', 'https://example.org/docs', '/proj');
    await new Promise((r) => setTimeout(r, 0));

    expect(popup.isMinimized()).toBe(false);
    expect(popup.isVisible()).toBe(true);
    expect(popup.isFocused()).toBe(true);
    expect(popup.calls).toEqual(['restore', 'moveTop', 'focus']);
    expect(view.webContents.loadURL).toHaveBeenCalledWith('https://example.org/docs');
    // restore 事件同步重排了 WebContentsView bounds
    expect(view.boundsHistory.length).toBeGreaterThanOrEqual(1);
    expect(view.currentBounds.width).toBeGreaterThan(0);
    expect(view.currentBounds.height).toBeGreaterThan(0);
  });

  it('弹出并最小化且隐藏时，空 URL open()（如通知激活）也先恢复再显示并唤到最前端', async () => {
    const { service } = createService();
    const { popup } = await openAndPopOut(service);

    popup.hide();
    popup.minimize();
    popup.calls = [];

    await service.open('s1', '', '/proj');

    expect(popup.isVisible()).toBe(true);
    expect(popup.isMinimized()).toBe(false);
    expect(popup.isFocused()).toBe(true);
    expect(popup.calls).toEqual(['restore', 'show', 'moveTop', 'focus']);
  });

  it('异步 WM restore（真实 X11/Win32 行为）：restore 事件到达后补一拍置顶聚焦且不残留监听', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    popup.asyncRestore = true;
    popup.minimize();
    mainWin.focus();
    popup.calls = [];

    await service.open('s1', 'https://example.org/async', '/proj');
    expect(popup.calls).toEqual(['restore', 'moveTop', 'focus']);

    popup.calls = [];
    popup.completeAsyncRestore();
    expect(popup.calls).toEqual(['moveTop', 'focus']);

    // 后续再次手动恢复不应再触发上一次留下的一次性监听
    popup.calls = [];
    popup.emit('restore');
    expect(popup.calls).toEqual([]);
  });

  it('弹出但未最小化（仅被主窗遮挡）时，open() 只置顶聚焦而不误调 restore()', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    popup.focused = false;
    mainWin.focus();
    popup.calls = [];

    await service.open('s1', 'https://example.org/page', '/proj');

    expect(popup.calls).toEqual(['moveTop', 'focus']);
    expect(popup.calls).not.toContain('restore');
  });

  it('主窗面板地址栏调用 navigate() 时：弹出窗最小化/失焦会唤回前台，已聚焦时不重复触发', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    // 场景 A：已在弹出窗里聚焦输入 → 不无谓调 moveTop/focus
    popup.focused = true;
    popup.calls = [];
    service.navigate('s1', 'https://example.com/a', '/proj');
    expect(popup.calls).toEqual([]);

    // 场景 B：切回主窗并最小化弹出窗，在面板地址栏输入 → 唤回弹出窗
    popup.minimize();
    mainWin.focus();
    popup.calls = [];
    service.navigate('s1', 'https://example.com/b', '/proj');
    expect(popup.isMinimized()).toBe(false);
    expect(popup.calls).toEqual(['restore', 'moveTop', 'focus']);
  });

  it('popupFocus()：最小化时恢复置顶聚焦，弹出窗意外失效时回嵌自愈', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    popup.minimize();
    mainWin.focus();
    popup.calls = [];

    service.popupFocus('s1');
    expect(popup.calls).toEqual(['restore', 'moveTop', 'focus']);

    popup.destroyed = true;
    mainWin.calls = [];
    service.popupFocus('s1');
    expect(service.getState('s1').popped).toBe(false);
    expect(mainWin.calls).toContain('focus');
  });

  it('focusSession()：主窗最小化时点击弹出窗会话胶囊同样唤回并置顶主窗', async () => {
    const { service, mainWin } = createService();
    await openAndPopOut(service);

    mainWin.minimize();
    mainWin.calls = [];

    service.focusSession('s1');

    expect(mainWin.isMinimized()).toBe(false);
    expect(mainWin.calls).toEqual(['restore', 'moveTop', 'focus']);
  });

  it('异常自愈：g.popped 为 true 但 popup 已销毁时，open() 自动回嵌并推送 popped=false', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    // 模拟未走 close 事件的意外销毁
    popup.destroyed = true;
    mainWin.calls = [];

    await service.open('s1', 'https://example.com/fallback', '/proj');

    expect(service.getState('s1').popped).toBe(false);
    expect(mainWin.calls).toContain('focus');
  });
});
