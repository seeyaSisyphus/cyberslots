/**
 * 内置浏览器 DevTools 关闭回写（工具条按钮高亮真源）。
 *
 * 回归背景（用户实测）：DevTools 从**它自己的窗口**关闭（停靠面板 ✕ / 独立窗口
 * 点标题栏 ✕）时，那条路径不经过 `toggleDevtools`，主进程若只靠 manual mark 维护
 * `tab.devtoolsOpen`，状态会永远停在「开着」——面板按钮持续高亮，再点一下还会走
 * open 分支。故 `wireWebContents` 必须旁听 Electron 的 `devtools-closed`，并以真实
 * `isDevToolsOpened()` 兜底「换停靠模式 = close→open 连发」的滞后事件。
 *
 * electron 模块只为满足 WebBrowserService 顶层 import（本用例不 new 任何 Electron
 * 对象）；被测的是 `wireWebContents` 里真实注册到 webContents 上的监听器。
 * 真机探针（Electron 44.5.1 / Linux）已确认：detached 窗口收到真实
 * WM_DELETE_WINDOW 后 `devtools-closed` 必发且 `isDevToolsOpened()` 立即为 false。
 */

import { describe, expect, it, vi } from 'vitest';

// 只给模块加载所需的命名导出（本用例不在模块级调用它们）。
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getName: () => 'cyberslots', getVersion: () => '0.0.0', isPackaged: false, userAgentFallback: 'Mozilla/5.0', on: () => undefined },
  nativeTheme: { shouldUseDarkColors: false },
  BrowserWindow: class {},
  WebContentsView: class {},
  dialog: {},
  shell: {},
  ipcMain: { handle: () => undefined },
  clipboard: {},
  Menu: { buildFromTemplate: () => ({ popup: () => undefined }) },
  net: {},
  screen: {},
  session: { fromPartition: () => ({}) },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { WebBrowserService } from './WebBrowserService';

interface FakeTab { id: string; devtoolsOpen: boolean }
interface FakeGroup { sessionId: string }

/** 只搭 wireWebContents 注册期真正碰到的宿主面（wc.on / setWindowOpenHandler）。 */
function wire(opts: {
  devtoolsOpen: boolean;
  liveOpen?: boolean;
}): {
  tab: FakeTab;
  handlers: Map<string, (...args: unknown[]) => void>;
  push: ReturnType<typeof vi.fn>;
  wcDestroyed: { value: boolean };
} {
  const svc = new WebBrowserService({ get: () => ({ browser: {} }) } as never);
  const push = vi.fn();
  (svc as unknown as { pushState: (g: FakeGroup) => void }).pushState = push;

  let liveOpen = opts.liveOpen ?? false;
  const wcDestroyed = { value: false };
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const wc = {
    on: (event: string, listener: (...args: unknown[]) => void): void => { handlers.set(event, listener); },
    setWindowOpenHandler: (): void => undefined,
    isDestroyed: (): boolean => wcDestroyed.value,
    isDevToolsOpened: (): boolean => liveOpen,
  };
  const tab: FakeTab = { id: 'tab-1', devtoolsOpen: opts.devtoolsOpen };
  const g: FakeGroup = { sessionId: 'session-1' };
  const proto = WebBrowserService.prototype as unknown as {
    wireWebContents: (group: FakeGroup, tab: FakeTab, view: { webContents: unknown }) => void;
  };
  proto.wireWebContents.call(svc, g, tab, { webContents: wc });
  return { tab, handlers, push, wcDestroyed };
}

describe('wireWebContents · DevTools 关闭回写', () => {
  it('注册了 devtools-closed 监听（缺它 = 用户从 DevTools 窗口关掉后无回写口）', () => {
    const { handlers } = wire({ devtoolsOpen: false });
    expect(handlers.has('devtools-closed')).toBe(true);
  });

  it('从 DevTools 自己窗口关闭：devtoolsOpen 落回 false 并推送状态（按钮高亮随之熄灭）', () => {
    const h = wire({ devtoolsOpen: true });
    h.handlers.get('devtools-closed')?.();
    expect(h.tab.devtoolsOpen).toBe(false);
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it('换停靠模式 close→open 连发：closed 滞后到达时按 isDevToolsOpened() 判活，不得误标关闭', () => {
    const h = wire({ devtoolsOpen: true, liveOpen: true });
    h.handlers.get('devtools-closed')?.();
    expect(h.tab.devtoolsOpen).toBe(true);
    expect(h.push).not.toHaveBeenCalled();
  });

  it('已标记关闭时重复 closed 事件不重复推送（幂等）', () => {
    const h = wire({ devtoolsOpen: false });
    h.handlers.get('devtools-closed')?.();
    expect(h.push).not.toHaveBeenCalled();
  });

  it('webContents 已销毁时 closed 事件直接跳过（不在死对象上求值）', () => {
    const h = wire({ devtoolsOpen: true });
    h.wcDestroyed.value = true;
    h.handlers.get('devtools-closed')?.();
    expect(h.tab.devtoolsOpen).toBe(true);
    expect(h.push).not.toHaveBeenCalled();
  });
});
