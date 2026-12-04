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
import { IPC } from '../../shared/ipc';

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
    focused = false;
    isFocused(): boolean { return this.focused; }
    focus = vi.fn(() => { this.focused = true; });
    windowOpenHandler: ((details: { url: string; features: string; disposition: string; postBody?: unknown }) => Electron.WindowOpenHandlerResponse) | null = null;
    setWindowOpenHandler(fn: (details: { url: string; features: string; disposition: string; postBody?: unknown }) => Electron.WindowOpenHandlerResponse): void {
      this.windowOpenHandler = fn;
    }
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
    close = vi.fn(() => { this.destroyed = true; });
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
    maximized = false;
    fullScreen = false;
    asyncRestore = false;
    focused = false;
    alwaysOnTop = false;
    titleText = '';
    calls: string[] = [];
    bounds = { x: 100, y: 100, width: 1120, height: 800 };
    normalBounds = { x: 100, y: 100, width: 1120, height: 800 };
    contentBoundsOverride: Electron.Rectangle | null = null;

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
        this.normalBounds = { ...this.bounds };
      }
      wins.push(this);
    }

    isDestroyed(): boolean { return this.destroyed; }
    isVisible(): boolean { return this.visible; }
    isMinimized(): boolean { return this.minimized; }
    isMaximized(): boolean { return this.maximized; }
    isFullScreen(): boolean { return this.fullScreen; }
    isFocused(): boolean { return this.focused; }
    isAlwaysOnTop(): boolean { return this.alwaysOnTop; }
    setAlwaysOnTop(v: boolean): void { this.alwaysOnTop = v; }
    getTitle(): string { return this.titleText; }
    setTitle(t: string): void { this.titleText = t; }
    setIcon(): void {}
    setBackgroundColor(): void {}
    setTitleBarOverlay(): void {}
    getBounds(): Electron.Rectangle { return { ...this.bounds }; }
    getContentBounds(): Electron.Rectangle {
      return this.contentBoundsOverride
        ? { ...this.contentBoundsOverride }
        : { x: 0, y: 0, width: this.bounds.width, height: this.bounds.height };
    }
    getNormalBounds(): Electron.Rectangle { return { ...this.normalBounds }; }
    loadURL = vi.fn(async (url: string) => { await this.webContents.loadURL(url); });
    loadFile = vi.fn(async () => undefined);

    show(): void {
      this.calls.push('show');
      this.hidden = false;
      this.visible = true;
      this.focused = true;
    }
    showInactive(): void {
      this.calls.push('showInactive');
      this.hidden = false;
      this.visible = true;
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
      this.emit('minimize');
    }
    maximize(): void {
      this.calls.push('maximize');
      if (this.maximized) return;
      this.maximized = true;
      this.bounds = { ...fakeDisplays[0]!.workArea };
      this.emit('maximize');
      this.emit('resize');
    }
    unmaximize(): void {
      this.calls.push('unmaximize');
      if (!this.maximized) return;
      this.maximized = false;
      this.bounds = { ...this.normalBounds };
      this.emit('resize');
      this.emit('unmaximize');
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
    readonly constructorOptions: Electron.WebContentsViewConstructorOptions | undefined;
    boundsHistory: Electron.Rectangle[] = [];
    currentBounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };

    constructor(opts?: Electron.WebContentsViewConstructorOptions) {
      this.constructorOptions = opts;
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

function createService(
  popupBounds: { x: number; y: number; width: number; height: number } | null = null,
  tabLimit = 20,
): { service: WebBrowserService; mainWin: TestWin; settingsSet: ReturnType<typeof vi.fn> } {
  const settingsSet = vi.fn();
  const settings = {
    get: () => ({
      language: 'zh',
      themeMode: 'light',
      browser: {
        urlOpenPreference: 'internal',
        partitionScope: 'session',
        ownershipRules: [],
        trustedCerts: [],
        tabLimit,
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
        popupBounds,
      },
    }),
    set: settingsSet,
  };
  const service = new WebBrowserService(settings as never);
  const mainWin = new FakeWindow({ show: true });
  service.attach(mainWin as unknown as Electron.BrowserWindow);
  return { service, mainWin, settingsSet };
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
    const newView = fakeViews.at(-1)!;
    expect(newView).not.toBe(view);
    expect(newView.webContents.loadURL).toHaveBeenCalledWith('https://example.org/docs');
    expect(view.webContents.loadURL).not.toHaveBeenCalledWith('https://example.org/docs');
    expect(service.getState('s1').tabs).toHaveLength(2);
    // restore 事件同步重排了 WebContentsView bounds
    expect(newView.boundsHistory.length).toBeGreaterThanOrEqual(1);
    expect(newView.currentBounds.width).toBeGreaterThan(0);
    expect(newView.currentBounds.height).toBeGreaterThan(0);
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

  it('downloadDrawerToggle()：弹出窗点下载先唤回主窗，再转发下载抽屉请求', async () => {
    const { service, mainWin } = createService();
    await openAndPopOut(service);

    mainWin.minimize();
    mainWin.calls = [];
    mainWin.webContents.send.mockClear();

    service.downloadDrawerToggle('s1');

    expect(mainWin.isMinimized()).toBe(false);
    expect(mainWin.calls).toEqual(['restore', 'moveTop', 'focus']);
    expect(mainWin.webContents.send).toHaveBeenCalledWith(IPC.webShortcut, {
      sessionId: 's1',
      key: 'downloaddrawer',
    });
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

describe('WebBrowserService · 弹出独立窗口自动最大化与还原', () => {
  beforeEach(() => {
    fakeWins.length = 0;
    fakeViews.length = 0;
  });

  it('弹出后自动最大化并铺满工作区 chrome 以下区域；手动还原回到正常尺寸；再弹出仍自动最大化', async () => {
    const saved = { x: 120, y: 80, width: 960, height: 680 };
    const { service } = createService(saved);
    await service.open('s1', 'https://example.com/', '/proj');
    service.popToggle('s1', '我的会话');
    const popup = fakeWins.at(-1)!;
    const view = fakeViews.at(-1)!;

    popup.webContents.emit('did-finish-load');

    expect(popup.isMaximized()).toBe(true);
    expect(popup.calls).toEqual(['show', 'maximize']);
    expect(view.currentBounds).toEqual({ x: 0, y: 74, width: 1920, height: 1080 - 74 });

    // 用户点击还原按钮：窗口回到记忆正常尺寸，页面 view 同步缩回
    popup.unmaximize();
    expect(popup.isMaximized()).toBe(false);
    expect(popup.getBounds()).toEqual(saved);
    expect(view.currentBounds).toEqual({ x: 0, y: 74, width: 960, height: 680 - 74 });

    // 回嵌后再次弹出：固定每次弹出自动最大化（不继承上次还原态）
    service.popToggle('s1');
    expect(service.getState('s1').popped).toBe(false);
    service.popToggle('s1', '我的会话');
    const popup2 = fakeWins.at(-1)!;
    popup2.webContents.emit('did-finish-load');
    expect(popup2.isMaximized()).toBe(true);
    expect(popup2.calls).toEqual(['show', 'maximize']);
  });

  it('异步最大化瞬间 getContentBounds() 滞后时，延时收口仍能把页面 view 撑满最大化尺寸', async () => {
    vi.useFakeTimers();
    try {
      const { service } = createService({ x: 100, y: 100, width: 1120, height: 800 });
      await service.open('s1', 'https://example.com/', '/proj');
      service.popToggle('s1', '我的会话');
      const popup = fakeWins.at(-1)!;
      const view = fakeViews.at(-1)!;

      // 模拟 X11 WM：maximize/resize 触发瞬间 getContentBounds() 仍滞后在 1120×800
      popup.maximize = function () {
        this.calls.push('maximize');
        this.maximized = true;
        this.bounds = { ...fakeDisplays[0]!.workArea };
        this.contentBoundsOverride = { x: 0, y: 0, width: 1120, height: 800 };
        this.emit('maximize');
        this.emit('resize');
      };
      popup.webContents.emit('did-finish-load');
      expect(view.currentBounds).toEqual({ x: 0, y: 74, width: 1120, height: 800 - 74 });

      // 10ms 后 WM 更新了真实 contentBounds 且不再补发 resize
      vi.advanceTimersByTime(10);
      popup.contentBoundsOverride = null;
      vi.advanceTimersByTime(50);

      expect(view.currentBounds).toEqual({ x: 0, y: 74, width: 1920, height: 1080 - 74 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('最大化与全屏态下的 resize 不覆盖 popupBounds 正常尺寸记忆；手动还原后调整尺寸才落盘', async () => {
    vi.useFakeTimers();
    try {
      const saved = { x: 120, y: 80, width: 960, height: 680 };
      const { service, settingsSet } = createService(saved);
      await service.open('s1', 'https://example.com/', '/proj');
      service.popToggle('s1', '我的会话');
      const popup = fakeWins.at(-1)!;
      popup.webContents.emit('did-finish-load');

      // 自动最大化引发的 resize 经 600ms 防抖后不得覆盖 popupBounds
      vi.advanceTimersByTime(700);
      expect(settingsSet).not.toHaveBeenCalled();

      // 手动还原并调整正常尺寸后 600ms 才落盘新 normalBounds
      popup.unmaximize();
      popup.normalBounds = { x: 160, y: 90, width: 1000, height: 700 };
      popup.bounds = { ...popup.normalBounds };
      popup.emit('resize');
      vi.advanceTimersByTime(650);
      expect(settingsSet).toHaveBeenCalledTimes(1);
      expect(settingsSet).toHaveBeenCalledWith({
        browser: expect.objectContaining({ popupBounds: { x: 160, y: 90, width: 1000, height: 700 } }),
      });

      // 全屏态下的 resize 同样不得覆盖 popupBounds
      settingsSet.mockClear();
      popup.fullScreen = true;
      popup.emit('resize');
      vi.advanceTimersByTime(650);
      expect(settingsSet).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WebBrowserService · 对话链接开新页签与上限提示', () => {
  beforeEach(() => {
    fakeWins.length = 0;
    fakeViews.length = 0;
  });

  async function settleNav(view: TestView): Promise<void> {
    await new Promise((r) => setTimeout(r, 0));
    view.webContents.emit('did-stop-loading');
  }

  it('连续打开 3 个不同链接时依次新建并激活 3 个页签，绝不覆盖前两个页签', async () => {
    const { service } = createService();

    expect(await service.open('s1', 'https://a.example/1', '/proj')).toEqual({ ok: true });
    const v1 = fakeViews.at(-1)!;
    await settleNav(v1);

    expect(await service.open('s1', 'https://b.example/2', '/proj')).toEqual({ ok: true });
    const v2 = fakeViews.at(-1)!;
    await settleNav(v2);

    expect(await service.open('s1', 'https://c.example/3', '/proj')).toEqual({ ok: true });
    const v3 = fakeViews.at(-1)!;
    await settleNav(v3);

    const state = service.getState('s1');
    expect(state.tabs.map((t) => t.url)).toEqual([
      'https://a.example/1',
      'https://b.example/2',
      'https://c.example/3',
    ]);
    expect(state.activeTabId).toBe(state.tabs[2]!.id);
    expect(v1.webContents.loadURL).not.toHaveBeenCalledWith('https://b.example/2');
    expect(v1.webContents.loadURL).not.toHaveBeenCalledWith('https://c.example/3');
    expect(v2.webContents.loadURL).not.toHaveBeenCalledWith('https://c.example/3');
  });

  it('当前活动页签为空白用户页签时直接复用；点击已有同 URL 用户页签时直接切换激活不重复开', async () => {
    const { service } = createService();

    await service.open('s1', 'https://a.example/1', '/proj');
    await settleNav(fakeViews.at(-1)!);

    // 点「+」建空白用户页签后再点对话链接 → 原位复用该空白页签
    expect(service.tabNew('s1')).toEqual({ ok: true });
    const blankView = fakeViews.at(-1)!;
    expect(service.getState('s1').tabs).toHaveLength(2);

    await service.open('s1', 'https://b.example/2', '/proj');
    await settleNav(blankView);
    let state = service.getState('s1');
    expect(state.tabs).toHaveLength(2);
    expect(state.tabs.map((t) => t.url)).toEqual(['https://a.example/1', 'https://b.example/2']);

    // 再次点击第一个链接 → 切回 tab-1 而不开第 3 个页签
    const callsBefore = fakeViews[0]!.webContents.loadURL.mock.calls.length;
    expect(await service.open('s1', 'https://a.example/1', '/proj')).toEqual({ ok: true });
    state = service.getState('s1');
    expect(state.tabs).toHaveLength(2);
    expect(state.activeTabId).toBe(state.tabs[0]!.id);
    expect(fakeViews[0]!.webContents.loadURL.mock.calls.length).toBe(callsBefore);
  });

  it('达到页签上限时返回 tab-limit 且不覆盖既有与冻结页签；切回已开链接仍放行', async () => {
    const { service } = createService(null, 2);

    await service.open('s1', 'https://a.example/1', '/proj');
    await settleNav(fakeViews.at(-1)!);
    await service.open('s1', 'https://b.example/2', '/proj');
    await settleNav(fakeViews.at(-1)!);
    const firstTabId = service.getState('s1').tabs[0]!.id;
    service.setTabFrozen('s1', firstTabId, true);

    expect(await service.open('s1', 'https://c.example/3', '/proj')).toEqual({
      ok: false,
      reason: 'tab-limit',
      limit: 2,
    });
    expect(service.tabNew('s1')).toEqual({ ok: false, reason: 'tab-limit', limit: 2 });

    let state = service.getState('s1');
    expect(state.tabs.map((t) => t.url)).toEqual(['https://a.example/1', 'https://b.example/2']);
    expect(state.tabs[0]!.frozen).toBe(true);

    // 满上限时点击已打开的冻结页签仍能切换唤醒
    expect(await service.open('s1', 'https://a.example/1', '/proj')).toEqual({ ok: true });
    state = service.getState('s1');
    expect(state.activeTabId).toBe(firstTabId);
    expect(state.tabs[0]!.frozen).toBe(false);
  });

  it('focusOnNavigation:false + 按 openerActive 分流 popup showInactive/聚焦与 new-tab 焦点接力及客窗闭窗回收', async () => {
    const { service, mainWin } = createService();

    // 1. 用户页签 WebContentsView 默认禁 focusOnNavigation；仅当 opener 持焦时才出聚焦弹窗 & new-tab 接力焦点
    await service.open('s1', 'https://a.example/1', '/proj');
    const userView = fakeViews.at(-1)!;
    expect(userView.constructorOptions?.webPreferences?.focusOnNavigation).toBe(false);

    mainWin.focused = true;
    userView.webContents.focused = true;
    const focusedPopupRes = userView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/oauth',
      features: 'popup,width=500,height=600',
      disposition: 'new-window',
    });
    expect(focusedPopupRes).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: {
        webPreferences: { focusOnNavigation: false },
      },
    });
    expect((focusedPopupRes as { overrideBrowserWindowOptions?: { show?: boolean } }).overrideBrowserWindowOptions?.show).toBeUndefined();

    // 1b. 用户自己持焦时点 <a target="_blank"> / 同源 new-tab → 新建 tab 同步+首帧提交后接力 focus()；
    //     若等待首帧期间主窗已失焦，did-finish-load 不得跨窗补焦点
    userView.webContents.windowOpenHandler?.({
      url: 'https://a.example/tab-from-user',
      features: '',
      disposition: 'foreground-tab',
    });
    const newTabByUser = fakeViews.at(-1)!;
    expect(newTabByUser).not.toBe(userView);
    expect(newTabByUser.webContents.focus).toHaveBeenCalledTimes(1);
    newTabByUser.webContents.focused = false;
    newTabByUser.webContents.focus.mockClear();
    newTabByUser.webContents.emit('did-finish-load');
    expect(newTabByUser.webContents.focus).toHaveBeenCalledTimes(1);

    userView.webContents.focused = true;
    userView.webContents.windowOpenHandler?.({
      url: 'https://a.example/tab-main-blurred',
      features: '',
      disposition: 'foreground-tab',
    });
    const blurredBeforeCommitTab = fakeViews.at(-1)!;
    blurredBeforeCommitTab.webContents.focused = false;
    blurredBeforeCommitTab.webContents.focus.mockClear();
    mainWin.focused = false;
    blurredBeforeCommitTab.webContents.emit('did-finish-load');
    expect(blurredBeforeCommitTab.webContents.focus).not.toHaveBeenCalled();

    // 2. 用户页签失焦（例如用户在 Composer 打字，agent 自动化点击该 user 页）→ 必须 show:false 且 new-tab 不抢焦
    userView.webContents.focused = false;
    const unfocusedUserPopupRes = userView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/oauth',
      features: 'popup,width=500,height=600',
      disposition: 'new-window',
    });
    expect(unfocusedUserPopupRes).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: false,
        webPreferences: { focusOnNavigation: false },
      },
    });
    userView.webContents.windowOpenHandler?.({
      url: 'https://a.example/tab-by-agent',
      features: '',
      disposition: 'foreground-tab',
    });
    const newTabWithoutOpenerFocus = fakeViews.at(-1)!;
    expect(newTabWithoutOpenerFocus.webContents.focus).not.toHaveBeenCalled();

    // 3. did-create-window 接入 show:false 客窗 → 调 showInactive() 显窗但不抢焦；已可见客窗（show:true）绝不多调 showInactive()
    const visibleGuest = new FakeWindow({ show: true });
    userView.webContents.emit('did-create-window', visibleGuest);
    expect(visibleGuest.calls).not.toContain('showInactive');

    const guest1 = new FakeWindow({ show: false });
    userView.webContents.emit('did-create-window', guest1);
    expect(guest1.calls).toEqual(['showInactive']);
    expect(guest1.isVisible()).toBe(true);

    // 可见但失焦的 guest 客窗再开子弹窗 → 同样 show:false；聚焦态 guest 则正常聚焦
    const nestedUnfocusedRes = guest1.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/child',
      features: 'popup,width=420,height=520',
      disposition: 'new-window',
    });
    expect(nestedUnfocusedRes).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: { show: false },
    });
    guest1.focused = true;
    const nestedFocusedRes = guest1.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/child2',
      features: 'popup,width=420,height=520',
      disposition: 'new-window',
    });
    expect((nestedFocusedRes as { overrideBrowserWindowOptions?: { show?: boolean } }).overrideBrowserWindowOptions?.show).toBeUndefined();

    // 配额占用与关闭回收验证（POPUP_LIMIT = 4：visibleGuest + guest1 + 2 个 extraGuests = 4）
    const extraGuests = [new FakeWindow({ show: false }), new FakeWindow({ show: false })];
    for (const gw of extraGuests) userView.webContents.emit('did-create-window', gw);
    const blockedWhenFull = userView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/5th',
      features: 'popup,width=400,height=400',
      disposition: 'new-window',
    });
    expect(blockedWhenFull).toEqual({ action: 'deny' });
    guest1.destroy(); // closed 从 popupGuests 摘除后名额恢复
    const allowedAfterClose = userView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/reopen',
      features: 'popup,width=400,height=400',
      disposition: 'new-window',
    });
    expect(allowedAfterClose).toMatchObject({ action: 'allow' });

    // 4. 后台 agent 页签同样禁用 focusOnNavigation 且未聚焦触发 popup 强制 show: false
    await service.agentNewTab('s1', '/proj');
    const agentView = fakeViews.at(-1)!;
    expect(agentView.constructorOptions?.webPreferences?.focusOnNavigation).toBe(false);
    agentView.webContents.focused = false;
    const agentPopupRes = agentView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/oauth',
      features: 'popup,width=500,height=600',
      disposition: 'new-window',
    });
    expect(agentPopupRes).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: false,
        webPreferences: { focusOnNavigation: false },
      },
    });
  });
});
