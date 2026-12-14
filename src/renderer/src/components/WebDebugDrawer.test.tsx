// @vitest-environment jsdom
/**
 * WebDebugDrawer 网络列表契约：
 *
 * 「接口名」显示（去 host）：
 *   1. 同源请求行只显示接口名（path + query），不再每行重复 `scheme://host:port`（对齐 Chrome
 *      Network 列表 Name 列的心智：同页绝大多数请求同源，host 是纯噪音）；
 *   2. 跨域请求补一段 host 前缀（防两个域名下的同名接口在列表里混淆）；
 *   3. 根路径回落 host（对齐 Chrome 对文档请求的命名）；
 *   4. 非 http(s)（about: / data: / blob:）与解析失败原样显示，不误剥；ws/wss 同样进列表、
 *      同样去 host（其 `URL.origin` 恒为 'null'，跨域只能比 host）；
 *   5. 页面 origin 未知（还没推状态、或 opaque origin 的 about:blank / file: 页）按同源处理。
 * 完整 URL 不丢：悬停 Tip 恒为 `e.url`、详情顶栏与发 agent 的报告照旧用全量（本文件只锁列表行）。
 *
 * 「同 id 增量更新」落地（主进程对一条请求会多次推同一个 id：responseReceived 补状态码 /
 * 响应头、loadingFinished 补 postData / 响应体、WS 每帧追加进 body、SSE 每事件同理）：
 *   6. 同 id 更新必须**覆盖**已渲染的行 —— WebSocket 的状态码 / 握手头 / 全部帧只走这条路
 *      进场，按 id 去重丢弃会让 WS 行永远停在 `WS …` 空明细；
 *   7. 覆盖时保持原插入位置，行不因更新跳动（行按起始时间排序）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import type { WebConsoleEntry, WebDebugSnapshot, WebNetworkEntry } from '@shared/webBrowser';
import { translate } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { resetAllRightPanelMemoryForTest } from '../store/rightPanelMemoryStore';
import { resetUiPreferenceStoreForTest } from '../store/uiPreferenceStore';
import { useToastStore } from '../store/toastStore';
import { useWebSendGateStore } from '../store/webSendGateStore';
import WebDebugDrawer from './WebDebugDrawer';

const SID = 's-dbg';
const PAGE_URL = 'http://localhost:4511/ui/chat/0491bcf1-385b-48d7-ad1-4e07aaecb7c';

const net = (over: Partial<WebNetworkEntry>): WebNetworkEntry => ({
  id: 'n1',
  method: 'GET',
  url: PAGE_URL,
  type: 'xhr',
  status: 200,
  reqHeaders: {},
  ts: 0,
  ...over,
});

const roots: Root[] = [];
let restoreDefaultWidth: (() => void) | null = null;
const mockSnapshot = vi.fn(async (): Promise<WebDebugSnapshot> => ({ console: [], network: [] }));
const mockWatch = vi.fn(async () => undefined);
const mockClear = vi.fn(async () => undefined);
const mockLocalStorage = vi.fn(async (): Promise<{ entries: [string, string][] }> => ({ entries: [] }));
/** 抽屉订阅的增量事件回调（主进程 webDebugEvent 的落点）。 */
let emitEvent: ((e: { sessionId: string; console: WebConsoleEntry[]; network: WebNetworkEntry[]; reset?: boolean }) => void) | null = null;

/** 网络 tab 按钮（文案含失败角标，用包含匹配）。 */
function networkTab(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(translate('dbgNetwork')));
}

/** 点某一行（打开 F12 风格详情）。 */
async function clickRow(pathFragment: string): Promise<void> {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(pathFragment));
  await act(async () => {
    btn?.click();
  });
}

/** 切详情内的 tab（请求头 / 载荷 / 响应 / 流）。 */
async function clickDetailTab(label: string): Promise<void> {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
  await act(async () => {
    btn?.click();
  });
}

/** 挂载抽屉到 Console tab（传入初始 console 条目），用于级别胶囊与条数断言。 */
async function mountConsole(entries: WebConsoleEntry[]): Promise<{ host: HTMLElement; text: string }> {
  mockSnapshot.mockResolvedValue({ console: entries, network: [] });
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh', browser: {} } as unknown as AppSettings,
      webViews: { [SID]: { url: PAGE_URL, ownership: 'local', activeTabId: 't1' } } as never,
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<WebDebugDrawer sessionId={SID} />);
  });
  return { host, text: host.textContent ?? '' };
}

/** 挂载抽屉 → 快照换源 → 切到网络 tab；返回宿主与当时的列表文本。 */
async function mountNetwork(
  entries: WebNetworkEntry[],
  pageUrl: string | null = PAGE_URL,
): Promise<{ host: HTMLElement; text: string }> {
  mockSnapshot.mockResolvedValue({ console: [], network: entries });
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh', browser: {} } as unknown as AppSettings,
      webViews: pageUrl === null ? {} : ({ [SID]: { url: pageUrl, ownership: 'local', activeTabId: 't1' } } as never),
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<WebDebugDrawer sessionId={SID} />);
  });
  await act(async () => {
    networkTab()?.click();
  });
  return { host, text: host.textContent ?? '' };
}

/** 推一条增量事件（主进程 300ms 节流 flush 的等价物）。 */
async function emitNetwork(entries: WebNetworkEntry[]): Promise<void> {
  await act(async () => {
    emitEvent?.({ sessionId: SID, console: [], network: entries });
  });
}

beforeEach(() => {
  emitEvent = null;
  // 默认按宽抽屉（800px）挂载；test/setup-dom.ts 已全局注入 ResizeObserver，
  // 若不桩 clientWidth 则 jsdom 恒为 0 会把所有用例判进窄态分支。
  restoreDefaultWidth = stubClientWidth(800);
  // 落 UI 偏好中心及纯内存工作区状态：用例之间必须清零，否则跨用例共享 SID 时互相污染
  resetAllRightPanelMemoryForTest();
  resetUiPreferenceStoreForTest();
  mockSnapshot.mockClear();
  mockWatch.mockClear();
  mockClear.mockClear();
  mockLocalStorage.mockClear();
  mockLocalStorage.mockResolvedValue({ entries: [] });
  window.cyberslots = {
    ...window.cyberslots,
    webDebugSnapshot: mockSnapshot,
    webDebugWatch: mockWatch,
    webDebugClear: mockClear,
    webLocalStorage: mockLocalStorage,
    onWebDebugEvent: (cb: unknown) => {
      emitEvent = cb as typeof emitEvent;
      return () => undefined;
    },
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  restoreDefaultWidth?.();
  restoreDefaultWidth = null;
  document.body.innerHTML = '';
  useChatStore.setState({ webViews: {} });
  resetAllRightPanelMemoryForTest();
});

describe('WebDebugDrawer 控制台内联级别胶囊筛选（去 Select）', () => {
  const logs: WebConsoleEntry[] = [
    { id: 1, level: 'error', text: 'Uncaught boom', ts: 1 },
    { id: 2, level: 'warn', text: 'Deprecated API', ts: 2 },
    { id: 3, level: 'log', text: 'Hello world', ts: 3 },
    { id: 4, level: 'info', text: 'Info line', ts: 4 },
    { id: 5, level: 'debug', text: 'Debug trace', ts: 5 },
  ];

  it('第二行平铺 全部/错误/警告/日志 胶囊并附带全量条数，不再使用 <Select>', async () => {
    const { host } = await mountConsole(logs);
    expect(host.querySelector('button[role="combobox"]')).toBeNull();
    expect(bucketChip(translate('dbgLevelAll'))?.textContent).toBe(`${translate('dbgLevelAll')}5`);
    expect(bucketChip(translate('dbgLevelError'))?.textContent).toBe(`${translate('dbgLevelError')}1`);
    expect(bucketChip(translate('dbgLevelWarn'))?.textContent).toBe(`${translate('dbgLevelWarn')}1`);
    expect(bucketChip(translate('dbgLevelLog'))?.textContent).toBe(`${translate('dbgLevelLog')}3`);
    expect(bucketChip(translate('dbgLevelError'))?.querySelector('span')?.className).toContain('text-err');
    expect(bucketChip(translate('dbgLevelWarn'))?.querySelector('span')?.className).toContain('text-warn');

    // 切换级别筛选后仅过滤列表，胶囊自身的全量计数保持不变（避免误读）。
    await clickChip(translate('dbgLevelError'));
    expect(bucketChip(translate('dbgLevelError'))?.getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).toContain('Uncaught boom');
    expect(host.textContent).not.toContain('Deprecated API');
    expect(host.textContent).not.toContain('Hello world');
    expect(bucketChip(translate('dbgLevelLog'))?.textContent).toBe(`${translate('dbgLevelLog')}3`);

    // 「日志」档合并 log/info/debug
    await clickChip(translate('dbgLevelLog'));
    expect(host.textContent).toContain('Hello world');
    expect(host.textContent).toContain('Info line');
    expect(host.textContent).toContain('Debug trace');
    expect(host.textContent).not.toContain('Uncaught boom');

    await clickChip(translate('dbgLevelAll'));
    expect(host.textContent).toContain('Uncaught boom');
    expect(host.textContent).toContain('Hello world');
  });
});

describe('WebDebugDrawer 网络行接口名', () => {
  it('同源请求只留 path + query，不再重复 host', async () => {
    const path = '/aiApiPrefix/api/v1/sessions/0491bcf1-385b-48d7-ad1-4e07aaecb7c/messages?page=1&size=50';
    const { text } = await mountNetwork([net({ url: `http://localhost:4511${path}` })]);
    expect(text).toContain(path);
    expect(text).not.toContain('http://localhost:4511');
  });

  it('跨域请求补 host 前缀（两个域名的同名接口不混淆）', async () => {
    const { text } = await mountNetwork([
      net({ id: 'n1', url: 'https://cdn.example.com/lib/chunk.js' }),
      net({ id: 'n2', url: 'http://localhost:4511/lib/chunk.js' }),
    ]);
    expect(text).toContain('cdn.example.com');
    expect(text).toContain('/lib/chunk.js');
    // 同源那条不带前缀：文本里只出现一次 host（跨域那条的）
    expect(text.match(/cdn\.example\.com/g)).toHaveLength(1);
    expect(text).not.toContain('http://localhost:4511');
  });

  it('根路径回落 host（对齐 Chrome 文档请求命名）', async () => {
    const { text } = await mountNetwork([net({ url: 'http://localhost:4511/', type: 'document' })]);
    expect(text).toContain('localhost:4511');
    expect(text).not.toContain('http://');
  });

  it('非 http(s) 请求（about:/data:/blob:）原样显示，不误剥', async () => {
    const { text } = await mountNetwork([
      net({ id: 'n1', url: 'about:blank', type: 'document' }),
      net({ id: 'n2', url: 'blob:http://localhost:4511/9f0a-1b' }),
    ]);
    expect(text).toContain('about:blank');
    expect(text).toContain('blob:http://localhost:4511/9f0a-1b');
  });

  it('页面 origin 未知（刚打开还没推状态）按同源处理，不整列挂前缀', async () => {
    const { text } = await mountNetwork([net({ url: 'https://cdn.example.com/lib/chunk.js' })], null);
    expect(text).toContain('/lib/chunk.js');
    expect(text).not.toContain('cdn.example.com');
  });

  it('opaque origin 页面（about:blank / file:）同样按同源处理', async () => {
    const { text } = await mountNetwork([net({ url: 'https://cdn.example.com/lib/chunk.js' })], 'about:blank');
    expect(text).toContain('/lib/chunk.js');
    expect(text).not.toContain('cdn.example.com');
  });

  it('WebSocket 行同样去 host；跨 host 的 ws 挂前缀（ws 的 URL.origin 恒为 null）', async () => {
    const { text } = await mountNetwork([
      net({ id: 'n1', url: 'ws://localhost:4511/ws/chat', type: 'websocket' }),
      net({ id: 'n2', url: 'wss://push.example.com/feed', type: 'websocket' }),
    ]);
    expect(text).toContain('/ws/chat');
    expect(text).not.toContain('ws://localhost:4511');
    expect(text).toContain('push.example.com');
    expect(text).toContain('/feed');
  });
});

describe('WebDebugDrawer 网络同 id 增量更新', () => {
  it('WebSocket：握手状态码与帧实时落到行与明细（不是只有快照那一刻的样子）', async () => {
    const ws = (over: Partial<WebNetworkEntry>): WebNetworkEntry =>
      net({ id: 'ws-1', method: 'WS', url: 'ws://localhost:4511/ws/chat', type: 'WebSocket', status: undefined, ...over });
    const { host } = await mountNetwork([ws({})]);
    expect(host.textContent).toContain('/ws/chat');

    // 主进程后续推同一个 id：握手响应（状态 101 + 响应头）+ 收到的帧
    await emitNetwork([
      ws({
        status: 101,
        reqHeaders: { upgrade: 'websocket', 'sec-websocket-key': 'k' },
        resHeaders: { upgrade: 'websocket', connection: 'Upgrade' },
        body: '[received] Text 5 B\nhello\n',
      }),
    ]);

    expect(host.textContent).toContain('101');

    // 详情：WS 默认落在「流」tab，帧文本可见；切「请求头」能看握手头
    await clickRow('/ws/chat');
    expect(host.textContent).toContain('hello');
    await clickDetailTab(translate('dbgHeaders'));
    expect(host.textContent).toContain('upgrade');
  });

  it('HTTP：响应到达后的状态码与响应体覆盖原行（loadingFinished 补 body 同路）', async () => {
    const { host } = await mountNetwork([net({ id: 'x1', url: 'http://localhost:4511/api/v1/orders', status: undefined })]);
    await emitNetwork([
      net({ id: 'x1', url: 'http://localhost:4511/api/v1/orders', status: 500, body: '{"code":1,"msg":"boom"}' }),
    ]);
    expect(host.textContent).toContain('500');

    await clickRow('/api/v1/orders');
    await clickDetailTab(translate('dbgResponse'));
    expect(host.textContent).toContain('boom');
  });

  it('覆盖保持原插入位置：更新老条目不把它挪到队尾（行按起始时间排序）', async () => {
    const { host } = await mountNetwork([
      net({ id: 'n1', url: 'http://localhost:4511/first' }),
      net({ id: 'n2', url: 'http://localhost:4511/second' }),
    ]);
    await emitNetwork([net({ id: 'n1', url: 'http://localhost:4511/first', status: 500 })]);
    const text = host.textContent ?? '';
    expect(text).toContain('500');
    expect(text.indexOf('/first')).toBeLessThan(text.indexOf('/second'));
  });

  it('封顶提升到 1000：150 并发不再被裁到 100 条；覆盖中间条目仍保留原位置', async () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      net({ id: `e${i + 1}`, url: `http://localhost:4511/item-${String(i + 1).padStart(3, '0')}` }),
    );
    const { host } = await mountNetwork(many);
    expect(host.textContent).toContain('/item-001');
    expect(host.textContent).toContain('/item-150');

    // 覆盖中间一条（状态码补进来）+ 顶入第 151 条：都远未触顶，最旧的一条必须还在
    await emitNetwork([
      net({ id: 'e50', url: 'http://localhost:4511/item-050', status: 500 }),
      net({ id: 'e151', url: 'http://localhost:4511/item-151' }),
    ]);
    const text = host.textContent ?? '';
    expect(text).toContain('/item-001'); // 旧口径 100 条封顶时这里早就没了
    expect(text).toContain('/item-151');
    expect(text).toContain('500');
    expect(text.indexOf('/item-050')).toBeLessThan(text.indexOf('/item-051')); // 覆盖不挪位
  });

});

describe('WebDebugDrawer 发送前提示词弹窗布局防溢出', () => {
  it('打开提示词弹窗时：外层具备 p-2 与 max-h-full 保护，标题与底栏 shrink-0，内容区弹性内滚防截断', async () => {
    const { host } = await mountNetwork([net({ id: 'n1', url: 'http://localhost:4511/api/data' })]);
    // 点击右侧发送按钮触发 composeOpen（有条目时文案包含 dbgSendAll 或 dbgSendSelected）
    const sendBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(translate('dbgSendAll', { n: 1 })) ||
      b.textContent?.includes(translate('dbgSendSelected', { n: 1 })) ||
      b.querySelector('svg.lucide-send') !== null
    );
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn?.click();
    });

    // 1. 验证遮罩具有 p-2 间距保护（遮罩真源 = `.modal-backdrop`，ui-guard U8 禁裸 bg-black/*）
    const overlay = host.querySelector('.modal-backdrop');
    expect(overlay).not.toBeNull();
    expect(overlay?.className).toContain('p-2');

    // 2. 验证卡片具有 max-h-full 与 overflow-hidden，严防超出抽屉上下边缘
    const modal = overlay?.querySelector('.bg-bg');
    expect(modal).not.toBeNull();
    expect(modal?.className).toContain('max-h-full');
    expect(modal?.className).toContain('overflow-hidden');

    // 3. 验证标题具有 shrink-0
    const title = Array.from(modal?.querySelectorAll('div') ?? []).find((d) =>
      d.textContent === translate('dbgPromptTitle')
    );
    expect(title?.className).toContain('shrink-0');

    // 4. 验证 textarea 所在的内容区为 min-h-0 flex-1 overflow-y-auto 弹性内滚容器
    const textarea = modal?.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.className).toContain('shrink-0');
    expect(textarea?.className).toContain('min-h-[48px]');
    const contentContainer = textarea?.parentElement;
    expect(contentContainer?.className).toContain('min-h-0');
    expect(contentContainer?.className).toContain('flex-1');
    expect(contentContainer?.className).toContain('overflow-y-auto');

    // 5. 验证底栏操作区具有 shrink-0，发送与取消按钮稳居视口内
    const actionRow = modal?.querySelector('.justify-end');
    expect(actionRow?.className).toContain('shrink-0');
    const promptSendBtn = Array.from(actionRow?.querySelectorAll('button') ?? []).find((b) =>
      b.textContent === translate('dbgPromptSend')
    );
    expect(promptSendBtn).toBeDefined();
  });
});

/** 类型 chip（标签 + 条数两段文本；用前缀匹配 + 药丸类名定位，避开 tab 胶囊）。 */
function bucketChip(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find(
    (b) => b.className.includes('rounded-full') && (b.textContent ?? '').startsWith(label),
  );
}
async function clickChip(label: string): Promise<void> {
  await act(async () => {
    bucketChip(label)?.click();
  });
}
/** 「更多」按钮（仅窄屏网络 tab 出现）：头部行里唯一带 aria-expanded 的按钮。 */
function moreButton(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.hasAttribute('aria-expanded'));
}
/** 按文案找自绘复选框按钮（role="checkbox"：保留日志 / 全选 / 仅失败 / 隐藏 CORS 预检）。 */
function checkboxByLabel(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')].find((b) => b.textContent?.includes(label));
}
/** 「更多」按钮上是否亮着「有过滤生效」的黄点。 */
function dotOnMoreButton(): boolean {
  return !!moreButton()?.querySelector('span.bg-warn');
}
/** 注入窄态宽度（<460px）与 ResizeObserver：模拟右栏缩窄时的布局切换。 */
async function withNarrowDrawer(fn: () => Promise<void>): Promise<void> {
  const restoreWidth = stubClientWidth(380);
  const orig = (window as unknown as { ResizeObserver?: unknown }).ResizeObserver;
  (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    constructor(private readonly cb: () => void) {}
    observe(): void { this.cb(); }
    disconnect(): void { /* noop */ }
  };
  try {
    await fn();
  } finally {
    (window as unknown as { ResizeObserver?: unknown }).ResizeObserver = orig;
    restoreWidth();
  }
}

/**
 * 抽屉根内**正常流**里的直接子元素（= 真正占列表高度的行）。
 * 浮层 / 覆盖层（absolute）不计入 —— 「更多」菜单必须一个都不占，
 * 否则抽屉总高固定、等于从列表可视区里挖掉若干行。
 */
function inFlowRows(host: HTMLElement): Element[] {
  const root = host.querySelector('div.relative.flex.shrink-0.flex-col');
  if (!root) return [];
  return Array.from(root.children).filter((c) => !c.className.includes('absolute'));
}

/** 等「更多」菜单播完离场动画（pop-out 160ms 后才卸载）。 */
async function waitMenuGone(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 300));
  });
}

/**
 * 把抽屉宽度钉到宽态：jsdom 无布局引擎，clientWidth 恒 0，会让 NARROW_ROW_PX 分支
 * 恒判为窄态（真实窗口默认 800px）。返回还原函数。
 */
function stubClientWidth(width: number): () => void {
  const proto = window.HTMLElement.prototype;
  const orig = Object.getOwnPropertyDescriptor(proto, 'clientWidth');
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => width });
  return () => {
    if (orig) Object.defineProperty(proto, 'clientWidth', orig);
    else delete (proto as unknown as { clientWidth?: number }).clientWidth;
  };
}

describe('WebDebugDrawer 头部两行布局（方案 B）', () => {
  it('第一行：控制台/网络/存储/清空/筛选/发送；第二行：级别胶囊与保留日志/全选；存储 tab 含刷新且隐藏保留日志', async () => {
    window.cyberslots = { ...window.cyberslots, webLocalStorage: vi.fn(async () => ({ entries: [] })) } as typeof window.cyberslots;
    const { host } = await mountConsole([]);
    const button = (label: string): HTMLButtonElement | undefined =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(label));
    const search = host.querySelector<HTMLInputElement>(`input[placeholder="${translate('dbgSearch')}"]`);
    const levelAll = bucketChip(translate('dbgLevelAll'));
    const levelLog = bucketChip(translate('dbgLevelLog'));
    const clear = button(translate('dbgClear'));
    const preserve = checkboxByLabel(translate('dbgPreserve'));
    const selectAll = checkboxByLabel(translate('dbgSelectAll'));
    const send = host.querySelector<HTMLButtonElement>('button.bg-accent');
    expect({ search: !!search, clear: !!clear, levelAll: !!levelAll, levelLog: !!levelLog, preserve: !!preserve, selectAll: !!selectAll, send: !!send }).toEqual({
      search: true, clear: true, levelAll: true, levelLog: true, preserve: true, selectAll: true, send: true,
    });
    expect(host.querySelector('button[role="combobox"]')).toBeNull();

    const follows = (a: Node, b: Node): boolean =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    // 第一行：tabs → 清空（图标在文字左）→ 筛选框 → 发送（稳居右上角）。
    const row1 = search!.parentElement!.parentElement;
    expect(follows(button(translate('dbgStorage'))!, clear!)).toBe(true);
    expect(follows(clear!, search!)).toBe(true);
    expect(follows(search!, send!)).toBe(true);
    expect(send!.parentElement).toBe(row1);
    expect(clear!.firstElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(clear!.lastElementChild?.textContent).toBe(translate('dbgClear'));

    // 第二行：级别胶囊在左，保留日志/全选在右（复选框均在文字左）。
    expect(follows(send!, levelAll!)).toBe(true);
    expect(follows(levelLog!, preserve!)).toBe(true);
    expect(follows(preserve!, selectAll!)).toBe(true);
    expect(preserve!.parentElement?.parentElement).not.toBe(row1);
    expect(selectAll!.parentElement).toBe(preserve!.parentElement);
    expect(preserve!.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    expect(preserve!.lastElementChild?.textContent).toBe(translate('dbgPreserve'));
    expect(selectAll!.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    expect(selectAll!.lastElementChild?.textContent).toBe(translate('dbgSelectAll'));

    // 勾选态走 aria-checked（自绘 checkbox，不用原生 input）。
    expect(preserve!.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      preserve!.click();
    });
    expect(preserve!.getAttribute('aria-checked')).toBe('true');

    // 切到存储 tab：显示「刷新」图文按钮，隐藏「保留日志」，保留「全选」。
    await act(async () => {
      button(translate('dbgStorage'))?.click();
    });
    expect(button(translate('dbgRefresh'))?.textContent).toContain(translate('dbgRefresh'));
    expect(checkboxByLabel(translate('dbgPreserve'))).toBeUndefined();
    expect(checkboxByLabel(translate('dbgSelectAll'))).toBeDefined();
  });
});

describe('WebDebugDrawer 网络类型筛选（Chrome 同款 chip 行）', () => {
  const entries = (): WebNetworkEntry[] => [
    net({ id: 'n1', url: 'http://localhost:4511/api/orders', type: 'XHR' }),
    net({ id: 'n2', url: 'http://localhost:4511/assets/app.js', type: 'Script' }),
    net({ id: 'n3', url: 'http://localhost:4511/assets/logo.png', type: 'Image' }),
    net({ id: 'n4', url: 'ws://localhost:4511/ws/chat', type: 'WebSocket' }),
    net({ id: 'n5', url: 'http://localhost:4511/site.webmanifest', type: 'Manifest' }), // 冷门类型 → 其他
  ];

  it('chip 显示各类型条数（含 0）；计数不受筛选影响', async () => {
    const { host } = await mountNetwork(entries());
    expect(bucketChip(translate('dbgTypeImg'))?.textContent).toBe(`${translate('dbgTypeImg')}1`);
    expect(bucketChip(translate('dbgTypeFont'))?.textContent).toBe(`${translate('dbgTypeFont')}0`);
    expect(bucketChip(translate('dbgTypeOther'))?.textContent).toBe(`${translate('dbgTypeOther')}1`); // Manifest 归其他
    await clickChip(translate('dbgTypeImg'));
    expect(host.textContent).toContain('/assets/logo.png');
    expect(host.textContent).not.toContain('/api/orders');
    // 筛掉之后其他类型计数仍是全量数字（否则一筛就全 0，读不出列表构成）
    expect(bucketChip(translate('dbgTypeXhr'))?.textContent).toBe(`${translate('dbgTypeXhr')}1`);
  });

  it('多选 = 同维度 OR；「全部」清空回到不筛', async () => {
    const { host } = await mountNetwork(entries());
    await clickChip(translate('dbgTypeImg'));
    await clickChip(translate('dbgTypeJs'));
    expect(host.textContent).toContain('/assets/logo.png');
    expect(host.textContent).toContain('/assets/app.js');
    expect(host.textContent).not.toContain('/api/orders');
    expect(host.textContent).not.toContain('/ws/chat');
    await clickChip(translate('dbgTypeAll'));
    expect(host.textContent).toContain('/api/orders');
    expect(host.textContent).toContain('/ws/chat');
  });

  it('选择落 localStorage 记忆，下次挂载恢复', async () => {
    localStorage.setItem('cs.webDebugTypes', JSON.stringify(['img']));
    const { host } = await mountNetwork(entries());
    expect(host.textContent).toContain('/assets/logo.png');
    expect(host.textContent).not.toContain('/api/orders');
    expect(localStorage.getItem('cs.webDebugTypes')).toBe(JSON.stringify(['img'])); // 挂载不被清空
  });

  it('宽抽屉网络第二行直接平铺 仅失败 / 隐藏 CORS 预检（左）与 保留日志 / 全选（右），一点即生效', async () => {
    const { host } = await mountNetwork([...entries(), net({ id: 'nf', url: 'http://localhost:4511/api/boom', type: 'XHR', status: 500 })]);
    expect(moreButton()).toBeUndefined();
    expect(host.textContent).toContain(translate('dbgOnlyFailed'));
    expect(host.textContent).toContain(translate('dbgHidePreflight'));
    expect(host.textContent).toContain(translate('dbgPreserve'));
    expect(host.textContent).toContain(translate('dbgSelectAll'));

    const onlyFailedBtn = checkboxByLabel(translate('dbgOnlyFailed'));
    const preserveBtn = checkboxByLabel(translate('dbgPreserve'));
    expect(onlyFailedBtn?.getAttribute('aria-checked')).toBe('false');
    expect((onlyFailedBtn!.compareDocumentPosition(preserveBtn!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);

    await act(async () => {
      onlyFailedBtn?.click();
    });
    expect(onlyFailedBtn?.getAttribute('aria-checked')).toBe('true');
    expect(host.textContent).toContain('/api/boom');
    expect(host.textContent).not.toContain('/assets/logo.png');
  });

  it('窄行（<460px）：发送缩成数字+图标，网络开关收进左锚定「更多」菜单（含黄点与左缘对齐）', async () => {
    await withNarrowDrawer(async () => {
      const { host } = await mountNetwork(entries());
      const send = [...host.querySelectorAll('button')].find((b) => b.className.includes('bg-accent') && b.querySelector('svg'));
      expect(send?.textContent?.trim()).toMatch(/^\d+$/); // 只剩条数，不再有「发送全部（5）」
      expect(host.textContent).not.toContain(translate('dbgOnlyFailed'));
      expect(moreButton()).toBeDefined();

      // 菜单展开：锚定触发按钮左缘（不使用 right-2 贴右侧弹出），使用自绘 checkbox
      const root = host.querySelector<HTMLDivElement>('div.relative.flex.shrink-0.flex-col');
      const more = moreButton();
      if (root && more) {
        root.getBoundingClientRect = () => ({ left: 100, top: 200, right: 480, bottom: 460, width: 380, height: 260, x: 100, y: 200, toJSON: () => ({}) });
        more.getBoundingClientRect = () => ({ left: 112, top: 244, right: 132, bottom: 264, width: 20, height: 20, x: 112, y: 244, toJSON: () => ({}) });
      }
      await act(async () => {
        more?.click();
      });
      const menu = [...host.querySelectorAll<HTMLDivElement>('div')].find((d) => d.className.includes('absolute') && d.className.includes('z-30'));
      expect(menu).toBeDefined();
      expect(menu?.className).not.toContain('right-2');
      expect(menu?.style.left).toBe('12px');
      expect(menu?.style.top).toBe('68px');
      expect(menu?.querySelectorAll('input[type="checkbox"]').length).toBe(0);

      await act(async () => {
        checkboxByLabel(translate('dbgOnlyFailed'))?.click();
      });
      expect(dotOnMoreButton()).toBe(true);
      // 切到控制台 tab：仅失败不作用于 console 列表，不展示「更多」黄点
      const consoleTab = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === translate('dbgConsole'));
      await act(async () => {
        consoleTab?.click();
      });
      expect(dotOnMoreButton()).toBe(false);
    });
  });

  it('清空类型选择同时清掉 localStorage 记忆（「全部」与取消最后一个 chip 两条路径）', async () => {
    await mountNetwork(entries());
    await clickChip(translate('dbgTypeImg'));
    expect(localStorage.getItem('cs.webDebugTypes')).toBe(JSON.stringify(['img']));
    await clickChip(translate('dbgTypeAll'));
    expect(localStorage.getItem('cs.webDebugTypes')).toBeNull();
    await clickChip(translate('dbgTypeImg'));
    await clickChip(translate('dbgTypeImg')); // 取消最后一个 → 同样回落「不筛」
    expect(localStorage.getItem('cs.webDebugTypes')).toBeNull();
  });

  it('记忆脏数据不影响挂载（非法 JSON / 非数组 → 按不筛处理）', async () => {
    for (const bad of ['not json at all', '{"a":1}', '"img"']) {
      localStorage.setItem('cs.webDebugTypes', bad);
      const { host } = await mountNetwork(entries());
      expect(host.textContent).toContain('/api/orders'); // 全量展示
      await act(async () => {
        host.remove(); // 逐条拆掉，避免 document 级查询命中上一轮挂载
      });
    }
  });

  it('记忆里认识的桶照常生效，未知桶忽略', async () => {
    localStorage.setItem('cs.webDebugTypes', JSON.stringify(['nope', 'img']));
    const { host } = await mountNetwork(entries());
    expect(host.textContent).toContain('/assets/logo.png');
    expect(host.textContent).not.toContain('/api/orders');
  });

  it('窄行（<460px）Esc 关闭「更多」菜单；弹窗开着时不抢 Esc', async () => {
    await withNarrowDrawer(async () => {
      const { host } = await mountNetwork(entries());
      await act(async () => {
        moreButton()?.click();
      });
      expect(host.textContent).toContain(translate('dbgHidePreflight'));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      await waitMenuGone(); // 菜单走 pop-out 离场动画，播完才卸载
      expect(host.textContent).not.toContain(translate('dbgHidePreflight'));

      // 弹窗（发送提示词）开着时 Esc 不该关掉底下那层菜单
      await act(async () => {
        moreButton()?.click();
      });
      const send = [...host.querySelectorAll('button')].find((b) => b.className.includes('bg-accent') && b.querySelector('svg'));
      await act(async () => {
        send?.click();
      });
      expect(host.textContent).toContain(translate('dbgPromptTitle'));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      expect(host.textContent).toContain(translate('dbgHidePreflight')); // 菜单仍在
    });
  });

  it('窄行（<460px）「更多」菜单不占任何列表高度（浮层而非布局行）', async () => {
    await withNarrowDrawer(async () => {
      const { host } = await mountNetwork(entries());
      const before = inFlowRows(host);
      const listBefore = before.at(-1); // 内容区（抽屉内唯一滚动容器）是最后一个正常流子元素
      expect(listBefore?.className).toContain('overflow-y-auto');

      await act(async () => {
        moreButton()?.click();
      });
      // 菜单开着：菜单项可见，但正常流子元素数量与顺序完全不变（列表高度零损失）
      expect(host.textContent).toContain(translate('dbgHidePreflight'));
      const during = inFlowRows(host);
      expect(during).toHaveLength(before.length);
      expect(during.at(-1)).toBe(listBefore);
      // 菜单本体必须是 absolute（覆盖在列表之上，不参与布局）
      const menu = [...host.querySelectorAll('div')].find((d) => d.className.includes('absolute') && d.className.includes('z-30'));
      expect(menu).toBeDefined();
      expect(menu?.className).toContain('absolute');
    });
  });

  it('窄行（<460px）点抽屉空白处关闭菜单（菜单留在抽屉矩形内，不伸进网页区）', async () => {
    await withNarrowDrawer(async () => {
      const { host } = await mountNetwork(entries());
      await act(async () => {
        moreButton()?.click();
      });
      const backdrop = [...host.querySelectorAll('div')].find((d) => d.className.includes('absolute') && d.className.includes('inset-0') && d.className.includes('z-20'));
      expect(backdrop).toBeDefined();
      await act(async () => {
        backdrop?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await waitMenuGone();
      expect(host.textContent).not.toContain(translate('dbgHidePreflight'));
    });
  });

  it('窄行（<460px）黄点覆盖菜单内全部生效过滤（仅失败 / 隐藏预检），非网络 tab 熄灭', async () => {
    await withNarrowDrawer(async () => {
      const { host } = await mountNetwork([
        ...entries(),
        net({ id: 'nf', url: 'http://localhost:4511/api/boom', type: 'XHR', status: 500 }),
        net({ id: 'p1', method: 'OPTIONS', url: 'https://api.other.test/cors', type: 'Preflight', status: 204 }),
      ]);
      await act(async () => {
        moreButton()?.click();
      });
      await act(async () => {
        checkboxByLabel(translate('dbgHidePreflight'))?.click();
      });
      expect(dotOnMoreButton()).toBe(true); // 仅隐藏预检也亮（旧实现只看 仅失败）
      const consoleTab = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === translate('dbgConsole'));
      await act(async () => {
        consoleTab?.click();
      });
      expect(dotOnMoreButton()).toBe(false);
    });
  });
});

describe('WebDebugDrawer 类型列 / 预检 / 导航分隔 / 正文丢弃', () => {
  const pre = net({ id: 'p1', method: 'OPTIONS', url: 'https://api.other.test/cors', type: 'Preflight', status: 204 });
  const post = net({ id: 'b1', method: 'POST', url: 'https://api.other.test/cors', type: 'Fetch', status: 200 });
  const sameOpt = net({ id: 's1', method: 'OPTIONS', url: 'http://localhost:4511/opt-same', type: 'XHR', status: 200 });
  const workerReq = net({ id: 'w1', url: 'http://localhost:4511/api/w', type: 'Fetch', status: 200, targetKind: 'worker' });

  it('type 列：预检标 preflight、同源 OPTIONS 归 xhr、子 target 附归属后缀', async () => {
    const { host } = await mountNetwork([pre, post, sameOpt, workerReq]);
    const cells = [...host.querySelectorAll('span')].map((s) => s.textContent ?? '');
    expect(cells).toContain('preflight');
    expect(cells).toContain('xhr·worker');
    // 只有跨域那条 OPTIONS 标 preflight；同源 OPTIONS 与本体都归 xhr（两行）
    expect(cells.filter((c) => c === 'preflight')).toHaveLength(1);
    expect(cells.filter((c) => c === 'xhr')).toHaveLength(2);
  });

  it('「隐藏 CORS 预检」只藏预检那一跳（本体与同源 OPTIONS 不动）', async () => {
    const { host } = await mountNetwork([pre, post, sameOpt]);
    expect((host.textContent?.match(/OPTIONS/g) ?? [])).toHaveLength(2);
    await act(async () => {
      checkboxByLabel(translate('dbgHidePreflight'))?.click();
    });
    expect((host.textContent?.match(/OPTIONS/g) ?? [])).toHaveLength(1); // 只剩同源那条
    expect(host.textContent).toContain('/opt-same');
  });

  it('1000 条封顶：第 1001 条顶掉最旧（渲染端与主进程 NET_LOG_CAP 同口径）', async () => {
    const many = Array.from({ length: 1001 }, (_, i) =>
      net({ id: `e${i + 1}`, url: `http://localhost:4511/item-${String(i + 1).padStart(4, '0')}` }),
    );
    const { host } = await mountNetwork(many);
    const text = host.textContent ?? '';
    expect(text).not.toContain('/item-0001'); // 最旧被顶出
    expect(text).toContain('/item-0002');
    expect(text).toContain('/item-1001');
  });

  it('导航分隔：带 navStart 的条目上方渲染分隔标记', async () => {
    const { host } = await mountNetwork([
      net({ id: 'n1', url: 'http://localhost:4511/first' }),
      net({ id: 'n2', url: 'http://localhost:4511/second', navStart: true }),
    ]);
    expect(host.textContent).toContain(translate('dbgNavDivider'));
  });

  it('partial 行不是笼统「无数据」：列清可用 / 缺失 / 影响范围', async () => {
    const { host } = await mountNetwork([
      net({ id: 'p1', method: '?', url: 'https://cdn.other.test/frame.js', type: 'Script', status: 200, partial: true, targetKind: 'iframe' }),
    ]);
    await clickRow('/frame.js');
    const text = host.textContent ?? '';
    expect(text).toContain(translate('dbgReqHeadersMissing'));
    expect(text).toContain(translate('dbgPartialAvailable')); // 还剩下什么能用
    expect(text).toContain(translate('dbgPartialMissing'));   // 到底缺了什么
    expect(text).toContain(translate('dbgPartialScope'));     // 影响面边界
    // 请求头区块里不应再出现笼统的「（无数据）」（响应头区块没有头时仍会显示，故按区块断言）
    const reqHeaderBlock = [...host.querySelectorAll('div')].find((d) => d.textContent === translate('dbgReqHeaders'));
    const titleRow = reqHeaderBlock?.nextElementSibling;
    expect(titleRow?.textContent).not.toContain(translate('dbgNoData'));
    expect(titleRow?.textContent).toContain(translate('dbgReqHeadersMissing'));
  });

  it('正文被缓冲预算丢弃时明写原因（不显示成「没有响应体」）', async () => {
    const { host } = await mountNetwork([net({ id: 'n1', url: 'http://localhost:4511/api/x', status: 200, bodyTruncated: true })]);
    await clickRow('/api/x');
    await clickDetailTab(translate('dbgResponse'));
    expect(host.textContent).toContain(translate('dbgBodyDropped'));
  });
});

describe('WebDebugDrawer 发送与等待队列接入（含 Network 调试数据）', () => {
  const origSendPromptTo = useChatStore.getState().sendPromptTo;
  const origEnqueueTo = useChatStore.getState().enqueueTo;

  const makeMeta = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
    id: SID,
    engine: 'omp',
    title: 'Debug Chat',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...overrides,
  });

  afterEach(() => {
    useChatStore.setState({
      sessions: [],
      sending: {},
      dispatching: {},
      undoing: {},
      queues: {},
      sendPromptTo: origSendPromptTo,
      enqueueTo: origEnqueueTo,
    });
    useToastStore.setState({ active: null });
    useWebSendGateStore.setState({ pending: null });
  });

  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  const openAndConfirmCompose = async (): Promise<void> => {
    const sendBtn = [...document.querySelectorAll('button')].find((b) =>
      b.querySelector('svg.lucide-send') !== null,
    );
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn!.click();
    });
    const confirmBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === translate('dbgPromptSend'),
    );
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn!.click();
      await flushMicrotasks();
    });
  };

  it('会话进行中/等待/在途/回退/队列非空时发送 Network 数据 → 自动入队携带 webDebugCard 并弹提示，不裸发 sendPromptTo', async () => {
    const busyPatches = [
      { sessions: [makeMeta({ status: 'running' })] },
      { sessions: [makeMeta({ status: 'awaiting' })] },
      { sessions: [makeMeta({ status: 'idle' })], sending: { [SID]: true } },
      { sessions: [makeMeta({ status: 'idle' })], dispatching: { [SID]: true } },
      { sessions: [makeMeta({ status: 'idle' })], undoing: { [SID]: true } },
      { sessions: [makeMeta({ status: 'idle' })], queues: { [SID]: [{ id: 'q0', text: 'earlier' }] } },
    ];

    for (const patch of busyPatches) {
      for (const r of roots.splice(0)) await act(async () => r.unmount());
      document.body.innerHTML = '';
      useToastStore.setState({ active: null });
      const sendPromptTo = vi.fn(async (..._args: unknown[]) => undefined);
      const enqueueTo = vi.fn(async (..._args: unknown[]) => true);

      await mountNetwork([
        net({ id: 'n1', url: 'http://localhost:4511/api/monitor/1', status: 200 }),
        net({ id: 'n2', url: 'http://localhost:4511/api/monitor/2', status: 500 }),
      ]);
      await act(async () => {
        useChatStore.setState({
          sending: {},
          dispatching: {},
          undoing: {},
          queues: {},
          ...patch,
          sendPromptTo: sendPromptTo as never,
          enqueueTo: enqueueTo as never,
        });
      });

      await openAndConfirmCompose();

      expect(sendPromptTo).not.toHaveBeenCalled();
      expect(enqueueTo).toHaveBeenCalledTimes(1);
      const [sid, body, , , extra] = enqueueTo.mock.calls[0]!;
      expect(sid).toBe(SID);
      expect(String(body)).toContain('/api/monitor/1');
      expect(extra).toMatchObject({
        webDebugCard: {
          kind: 'network',
          n: 2,
          url: PAGE_URL,
        },
      });
      expect(useToastStore.getState().active?.message).toBe(translate('queueAddedToast'));
      // 提示词弹窗已收起
      expect(document.body.textContent).not.toContain(translate('dbgPromptTitle'));
    }
  });

  it('会话空闲且队空时发送 Network 数据 → 直发 sendPromptTo 并携带 webDebugCard', async () => {
    const sendPromptTo = vi.fn(async (..._args: unknown[]) => undefined);
    const enqueueTo = vi.fn(async (..._args: unknown[]) => true);
    await mountNetwork([net({ id: 'n1', url: 'http://localhost:4511/api/ok', status: 200 })]);
    await act(async () => {
      useChatStore.setState({
        sessions: [makeMeta({ status: 'idle' })],
        sending: {},
        dispatching: {},
        undoing: {},
        queues: {},
        sendPromptTo: sendPromptTo as never,
        enqueueTo: enqueueTo as never,
      });
    });

    await openAndConfirmCompose();

    expect(enqueueTo).not.toHaveBeenCalled();
    expect(sendPromptTo).toHaveBeenCalledTimes(1);
    expect(sendPromptTo.mock.calls[0]![5]).toMatchObject({ kind: 'network', n: 1, url: PAGE_URL });
  });

  it('Console / Storage / Mixed（跨 tab 勾选）均携带对应 webDebugCard.kind 入队/发送', async () => {
    // 1) Console（空闲直发）
    {
      const sendPromptTo = vi.fn(async (..._args: unknown[]) => undefined);
      const enqueueTo = vi.fn(async (..._args: unknown[]) => true);
      await mountConsole([
        { id: 1, level: 'error', text: 'TypeError: boom', ts: 1 },
        { id: 2, level: 'log', text: 'trace info', ts: 2 },
      ]);
      await act(async () => {
        useChatStore.setState({
          sessions: [makeMeta({ status: 'idle' })],
          sendPromptTo: sendPromptTo as never,
          enqueueTo: enqueueTo as never,
        });
      });
      await openAndConfirmCompose();
      expect(enqueueTo).not.toHaveBeenCalled();
      expect(sendPromptTo).toHaveBeenCalledTimes(1);
      expect(sendPromptTo.mock.calls[0]![5]).toMatchObject({
        kind: 'console',
        n: 2,
        url: PAGE_URL,
      });
    }

    // 2) Storage（忙态入队）
    for (const r of roots.splice(0)) await act(async () => r.unmount());
    document.body.innerHTML = '';
    resetAllRightPanelMemoryForTest();
    {
      const sendPromptTo = vi.fn(async (..._args: unknown[]) => undefined);
      const enqueueTo = vi.fn(async (..._args: unknown[]) => true);
      mockLocalStorage.mockResolvedValue({ entries: [['theme', '"dark"'], ['locale', 'zh']] });
      await mountConsole([]);
      const storageTab = [...document.querySelectorAll('button')].find((b) =>
        b.textContent?.includes(translate('dbgStorage')),
      );
      expect(storageTab).toBeTruthy();
      await act(async () => {
        storageTab!.click();
        await flushMicrotasks();
      });
      await act(async () => {
        useChatStore.setState({
          sessions: [makeMeta({ status: 'running' })],
          sendPromptTo: sendPromptTo as never,
          enqueueTo: enqueueTo as never,
        });
      });
      await openAndConfirmCompose();
      expect(sendPromptTo).not.toHaveBeenCalled();
      expect(enqueueTo).toHaveBeenCalledTimes(1);
      expect(enqueueTo.mock.calls[0]![4]).toMatchObject({
        webDebugCard: {
          kind: 'storage',
          n: 2,
          url: PAGE_URL,
          summary: ['theme', 'locale'],
        },
      });
    }

    // 3) Mixed（跨 tab 勾选 Console + Network，忙态入队）
    for (const r of roots.splice(0)) await act(async () => r.unmount());
    document.body.innerHTML = '';
    resetAllRightPanelMemoryForTest();
    {
      const sendPromptTo = vi.fn(async (..._args: unknown[]) => undefined);
      const enqueueTo = vi.fn(async (..._args: unknown[]) => true);
      mockSnapshot.mockResolvedValue({
        console: [{ id: 11, level: 'error', text: 'Mixed boom', ts: 1 }],
        network: [net({ id: 'n9', url: 'http://localhost:4511/api/mix', status: 500 })],
      });
      await act(async () => {
        useChatStore.setState({
          settings: { language: 'zh', browser: {} } as unknown as AppSettings,
          webViews: { [SID]: { url: PAGE_URL, ownership: 'local', activeTabId: 't1' } } as never,
          sessions: [makeMeta({ status: 'running' })],
          sendPromptTo: sendPromptTo as never,
          enqueueTo: enqueueTo as never,
        });
      });
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);
      await act(async () => {
        root.render(<WebDebugDrawer sessionId={SID} />);
        await flushMicrotasks();
      });
      // 勾选 Console 第一行
      const cBox = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(cBox).toBeTruthy();
      await act(async () => {
        cBox!.click();
      });
      // 切到 Network 并勾选第一行
      await act(async () => {
        networkTab()?.click();
      });
      const nBox = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(nBox).toBeTruthy();
      await act(async () => {
        nBox!.click();
      });

      await openAndConfirmCompose();
      expect(sendPromptTo).not.toHaveBeenCalled();
      expect(enqueueTo).toHaveBeenCalledTimes(1);
      expect(String(enqueueTo.mock.calls[0]![1])).toContain('## Console');
      expect(String(enqueueTo.mock.calls[0]![1])).toContain('## Network');
      expect(enqueueTo.mock.calls[0]![4]).toMatchObject({
        webDebugCard: {
          kind: 'mixed',
          n: 2,
          url: PAGE_URL,
        },
      });
    }
  });

  it('入队返回 false 或直发抛错时保持弹窗与勾选不清空', async () => {
    // 1) 忙态 enqueueTo 返回 false
    {
      const sendPromptTo = vi.fn(async (..._args: unknown[]) => undefined);
      const enqueueTo = vi.fn(async (..._args: unknown[]) => false);
      const { host } = await mountNetwork([net({ id: 'n1', url: 'http://localhost:4511/api/fail', status: 500 })]);
      await act(async () => {
        useChatStore.setState({
          sessions: [makeMeta({ status: 'running' })],
          sendPromptTo: sendPromptTo as never,
          enqueueTo: enqueueTo as never,
        });
      });
      const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(box).toBeTruthy();
      await act(async () => {
        box!.click();
      });
      expect(box!.checked).toBe(true);

      await openAndConfirmCompose();

      expect(enqueueTo).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain(translate('dbgPromptTitle'));
      expect(box!.checked).toBe(true);
    }

    // 2) 空闲 sendPromptTo 抛错
    for (const r of roots.splice(0)) await act(async () => r.unmount());
    document.body.innerHTML = '';
    resetAllRightPanelMemoryForTest();
    {
      const sendPromptTo = vi.fn(async (..._args: unknown[]) => {
        throw new Error('ipc crashed');
      });
      const enqueueTo = vi.fn(async (..._args: unknown[]) => true);
      const { host } = await mountNetwork([net({ id: 'n1', url: 'http://localhost:4511/api/err', status: 500 })]);
      await act(async () => {
        useChatStore.setState({
          sessions: [makeMeta({ status: 'idle' })],
          sendPromptTo: sendPromptTo as never,
          enqueueTo: enqueueTo as never,
        });
      });
      const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(box).toBeTruthy();
      await act(async () => {
        box!.click();
      });
      await openAndConfirmCompose();

      expect(sendPromptTo).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain(translate('dbgPromptTitle'));
      expect(box!.checked).toBe(true);
      expect(useToastStore.getState().active?.kind).toBe('error');
    }
  });

  it('发送重入锁与取消代次（P3-12）：过闸期间禁用确认、拦截 Ctrl+Enter 重入，且取消后迟到确认不误发/不清勾选', async () => {
    const sendPromptTo = vi.fn(async (..._args: unknown[]) => undefined);
    const enqueueTo = vi.fn(async (..._args: unknown[]) => true);
    const { host } = await mountNetwork([net({ id: 'n1', url: 'http://localhost:4511/api/gate', status: 500 })]);
    await act(async () => {
      useChatStore.setState({
        settings: { language: 'zh', browser: { envAnnotateConfirm: true } } as unknown as AppSettings,
        webViews: { [SID]: { url: 'https://staging.example.com/app', ownership: 'staging', activeTabId: 't1' } } as never,
        sessions: [makeMeta({ status: 'idle' })],
        sendPromptTo: sendPromptTo as never,
        enqueueTo: enqueueTo as never,
      });
    });

    const box = host.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(box).toBeTruthy();
    await act(async () => {
      box!.click();
    });

    // 打开弹窗并点击发送 → 挂起在 webSendGateStore.pending
    const sendBtn = [...document.querySelectorAll('button')].find((b) =>
      b.querySelector('svg.lucide-send') !== null,
    );
    await act(async () => {
      sendBtn!.click();
    });
    const confirmBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === translate('dbgPromptSend'),
    ) as HTMLButtonElement | undefined;
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn!.click();
    });
    const firstPending = useWebSendGateStore.getState().pending;
    expect(firstPending).toBeTruthy();
    expect(confirmBtn!.disabled).toBe(true);

    // 连续重入：再次点击确认 + 在 textarea 上按 Ctrl+Enter 均不得再次触发 gateWebSend 或发送
    const textarea = host.querySelector('textarea');
    expect(textarea).toBeTruthy();
    await act(async () => {
      confirmBtn!.click();
      textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    });
    expect(useWebSendGateStore.getState().pending).toBe(firstPending);
    expect(sendPromptTo).not.toHaveBeenCalled();

    // 在途点击取消 → 弹窗收起、代次递增；即使之后旧闸门兑现为 true 也不得误发或清空勾选
    const cancelBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === translate('cancel'),
    );
    expect(cancelBtn).toBeTruthy();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(document.body.textContent).not.toContain(translate('dbgPromptTitle'));

    await act(async () => {
      useWebSendGateStore.getState().answer(true);
      await flushMicrotasks();
    });
    expect(sendPromptTo).not.toHaveBeenCalled();
    expect(enqueueTo).not.toHaveBeenCalled();
    expect(box!.checked).toBe(true);

    // 取消后可重新打开并正常发送（仅触发一次）
    await act(async () => {
      sendBtn!.click();
    });
    const confirmBtn2 = [...document.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === translate('dbgPromptSend'),
    ) as HTMLButtonElement | undefined;
    expect(confirmBtn2?.disabled).toBe(false);
    await act(async () => {
      confirmBtn2!.click();
    });
    await act(async () => {
      useWebSendGateStore.getState().answer(true);
      await flushMicrotasks();
    });
    expect(sendPromptTo).toHaveBeenCalledTimes(1);
    expect(box!.checked).toBe(false);
  });

  it('已归档会话阻止发送 Network 数据并弹 error Toast，不清空弹窗', async () => {
    const sendPromptTo = vi.fn(async () => undefined);
    const enqueueTo = vi.fn(async () => true);
    await mountNetwork([net({ id: 'n1', url: 'http://localhost:4511/api/ok', status: 200 })]);
    await act(async () => {
      useChatStore.setState({
        sessions: [makeMeta({ archived: true })],
        sendPromptTo: sendPromptTo as never,
        enqueueTo: enqueueTo as never,
      });
    });

    await openAndConfirmCompose();

    expect(sendPromptTo).not.toHaveBeenCalled();
    expect(enqueueTo).not.toHaveBeenCalled();
    expect(useToastStore.getState().active?.kind).toBe('error');
    expect(document.body.textContent).toContain(translate('dbgPromptTitle'));
  });

  it('工具栏已移除独立 DOM 拾取按钮（能力合并进页面批注）', async () => {
    await mountNetwork([net({ id: 'n1', url: 'http://localhost:4511/api/ok', status: 200 })]);
    expect(document.querySelector('button svg.lucide-crosshair')).toBeNull();
  });
});
