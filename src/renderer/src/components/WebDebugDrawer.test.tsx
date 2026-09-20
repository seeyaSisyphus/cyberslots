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

import type { AppSettings } from '@shared/types';
import type { WebConsoleEntry, WebDebugSnapshot, WebNetworkEntry } from '@shared/webBrowser';
import { translate } from '../i18n';
import { useChatStore } from '../store/chatStore';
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
const mockSnapshot = vi.fn(async (): Promise<WebDebugSnapshot> => ({ console: [], network: [] }));
const mockWatch = vi.fn(async () => undefined);
const mockClear = vi.fn(async () => undefined);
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
  localStorage.removeItem('cs.webDebugTypes'); // 类型多选记忆：用例之间必须清零
  mockSnapshot.mockClear();
  mockWatch.mockClear();
  mockClear.mockClear();
  window.cyberslots = {
    ...window.cyberslots,
    webDebugSnapshot: mockSnapshot,
    webDebugWatch: mockWatch,
    webDebugClear: mockClear,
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
  document.body.innerHTML = '';
  useChatStore.setState({ webViews: {} });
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

  it('封顶 100：第 101 条新 id 顶掉最旧，同批中间条目的覆盖仍保留在原位置', async () => {
    const many = Array.from({ length: 100 }, (_, i) =>
      net({ id: `e${i + 1}`, url: `http://localhost:4511/item-${String(i + 1).padStart(3, '0')}` }),
    );
    const { host } = await mountNetwork(many);
    expect(host.textContent).toContain('/item-001');
    expect(host.textContent).toContain('/item-100');

    // 同一次 flush 里：中间一条被覆盖（状态码补进来）+ 顶入第 101 条
    await emitNetwork([
      net({ id: 'e50', url: 'http://localhost:4511/item-050', status: 500 }),
      net({ id: 'e101', url: 'http://localhost:4511/item-101' }),
    ]);

    const text = host.textContent ?? '';
    expect(text).not.toContain('/item-001'); // 最旧被丢弃，与主进程 netLog.shift() 同口径
    expect(text).toContain('/item-100');
    expect(text).toContain('/item-101');
    expect(text).toContain('500');
    // 覆盖不挪位：被更新的中间条目仍在它原来的相邻位置之间
    expect(text.indexOf('/item-050')).toBeLessThan(text.indexOf('/item-051'));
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

    // 1. 验证遮罩具有 p-2 间距保护
    const overlay = host.querySelector('.bg-black\\/30');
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
/** 「更多」按钮：头部行里唯一带 aria-expanded 的按钮（图标按钮没有文字可匹配）。 */
function moreButton(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.hasAttribute('aria-expanded'));
}
/** 按 label 文案找勾选框（仅失败 / 保留日志）。 */
function checkboxByLabel(label: string): HTMLInputElement | undefined {
  return [...document.querySelectorAll('label')].find((l) => l.textContent?.includes(label))?.querySelector('input') ?? undefined;
}
/** 「更多」按钮上是否亮着「有过滤生效」的黄点。 */
function dotOnMoreButton(): boolean {
  return !!moreButton()?.querySelector('span.bg-warn');
}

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

  it('仅失败 / 全选收进「更多」面板：默认不占头部行，展开即生效', async () => {
    const { host } = await mountNetwork([...entries(), net({ id: 'nf', url: 'http://localhost:4511/api/boom', type: 'XHR', status: 500 })]);
    expect(host.textContent).not.toContain(translate('dbgOnlyFailed'));
    await act(async () => {
      moreButton()?.click();
    });
    expect(host.textContent).toContain(translate('dbgOnlyFailed'));
    expect(host.textContent).toContain(translate('dbgPreserve'));
    await act(async () => {
      checkboxByLabel(translate('dbgOnlyFailed'))?.click();
    });
    expect(host.textContent).toContain('/api/boom');
    expect(host.textContent).not.toContain('/assets/logo.png');
  });

  it('「更多」黄点只指示网络列表被过滤：切到 console tab 即熄灭', async () => {
    const { host } = await mountNetwork(entries());
    await act(async () => {
      moreButton()?.click();
    });
    await act(async () => {
      checkboxByLabel(translate('dbgOnlyFailed'))?.click();
    });
    expect(dotOnMoreButton()).toBe(true);
    // 切到控制台 tab：仅失败不作用于 console 列表，黄点必须熄灭（否则既误导又无处可关）
    const consoleTab = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === translate('dbgConsole'));
    await act(async () => {
      consoleTab?.click();
    });
    expect(dotOnMoreButton()).toBe(false);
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

  it('窄行（<460px）发送按钮收成图标 + 数字', async () => {
    const orig = (window as unknown as { ResizeObserver?: unknown }).ResizeObserver;
    // jsdom 无 ResizeObserver 且 clientWidth 恒为 0：注入 stub 让窄态分支可达
    (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      constructor(private readonly cb: () => void) {}
      observe(): void { this.cb(); }
      disconnect(): void { /* noop */ }
    };
    try {
      const { host } = await mountNetwork(entries());
      const send = [...host.querySelectorAll('button')].find((b) => b.className.includes('bg-accent') && b.querySelector('svg'));
      expect(send?.textContent?.trim()).toMatch(/^\d+$/); // 只剩条数，不再有「发送全部（5）」
    } finally {
      (window as unknown as { ResizeObserver?: unknown }).ResizeObserver = orig;
    }
  });

  it('Esc 关闭「更多」面板；弹窗开着时不抢 Esc', async () => {
    const { host } = await mountNetwork(entries());
    await act(async () => {
      moreButton()?.click();
    });
    expect(host.textContent).toContain(translate('dbgPreserve'));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(host.textContent).not.toContain(translate('dbgPreserve'));

    // 弹窗（发送提示词）开着时 Esc 不该关掉底下那层面板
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
    expect(host.textContent).toContain(translate('dbgPreserve')); // 面板仍在
  });
});
