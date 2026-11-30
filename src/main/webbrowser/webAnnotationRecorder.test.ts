/**
 * @vitest-environment node
 *
 * WebAnnotationRecorder 单测：
 * 1. 本地裁剪计算（computeLocalCropRect）与无 captureBeyondViewport / clip 截图路径（去闪动）；
 * 2. 主进程批注清单 SSOT：collect 累加与真实序号闪标、exit 不丢清单、增删改清、切 tab/导航同步与快捷翻转。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname } from 'node:path';
import { rmSync } from 'node:fs';

const dirsToClean: string[] = [];
const mockCropCalls: Array<{ x: number; y: number; width: number; height: number }> = [];
const mockResizeCalls: Array<{ width: number; height: number; quality?: string }> = [];
let mockSurfaceSize = { width: 800, height: 600 };

function makeMockImg(size: { width: number; height: number }) {
  return {
    isEmpty: () => false,
    getSize: () => size,
    crop: (rect: { x: number; y: number; width: number; height: number }) => {
      mockCropCalls.push(rect);
      return makeMockImg({ width: rect.width, height: rect.height });
    },
    resize: (opts: { width: number; height: number; quality?: string }) => {
      mockResizeCalls.push(opts);
      return makeMockImg({ width: opts.width, height: opts.height });
    },
    toPNG: () => Buffer.from('PNG'),
    toDataURL: () => 'data:image/png;base64,CROP',
  };
}

vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => makeMockImg(mockSurfaceSize),
    createFromDataURL: () => makeMockImg({ width: 2, height: 2 }),
    createFromBitmap: () => ({ toDataURL: () => 'data:image/png;base64,DIFF' }),
  },
}));

vi.mock('../fs/fsService', () => ({ saveTempAttachment: vi.fn(() => '/tmp/pasted.png') }));
vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { IPC } = await import('../../shared/ipc');
const { computeLocalCropRect, WebAnnotationRecorder } = await import('./webAnnotationRecorder');

beforeEach(() => {
  mockCropCalls.length = 0;
  mockResizeCalls.length = 0;
  mockSurfaceSize = { width: 800, height: 600 };
});

afterEach(() => {
  for (const d of dirsToClean.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

describe('computeLocalCropRect（本地视口截图裁剪几何）', () => {
  it('1x 缩放直接映射并钳位边界', () => {
    expect(computeLocalCropRect({
      box: { x: 100, y: 50, width: 80, height: 40 },
      pad: 16,
      bounds: { width: 800, height: 600 },
      imageSize: { width: 800, height: 600 },
      zoomFactor: 1,
    })).toEqual({
      crop: { x: 84, y: 34, width: 112, height: 72 },
      targetSize: { width: 112, height: 72 },
    });
  });

  it('2x HiDPI + page zoom：按 zoom 转 DIP 再按 surface/bounds 换算像素，targetSize 为 DIP 尺寸', () => {
    const out = computeLocalCropRect({
      box: { x: 80, y: 80, width: 40, height: 20 },
      pad: 0,
      bounds: { width: 500, height: 400 },
      imageSize: { width: 1000, height: 800 },
      zoomFactor: 1.25,
    });
    expect(out).toEqual({
      crop: { x: 200, y: 200, width: 100, height: 50 },
      targetSize: { width: 50, height: 25 },
    });
    // dpr=2 (crop=100, target=100 dip? wait: dip=100 at 2x scale means targetSize.width=100 and crop=200!)
    const hiDpi = computeLocalCropRect({
      box: { x: 50, y: 50, width: 100, height: 40 },
      pad: 0,
      bounds: { width: 400, height: 300 },
      imageSize: { width: 800, height: 600 },
      zoomFactor: 1,
    });
    expect(hiDpi).toEqual({
      crop: { x: 100, y: 100, width: 200, height: 80 },
      targetSize: { width: 100, height: 40 },
    });
  });

  it('部分超出视口钳位、完全超出视口返回 null', () => {
    expect(computeLocalCropRect({
      box: { x: -10, y: -5, width: 30, height: 20 },
      pad: 0,
      bounds: { width: 400, height: 300 },
      imageSize: { width: 400, height: 300 },
    })).toEqual({
      crop: { x: 0, y: 0, width: 20, height: 15 },
      targetSize: { width: 20, height: 15 },
    });
    expect(computeLocalCropRect({
      box: { x: 450, y: 100, width: 40, height: 40 },
      pad: 0,
      bounds: { width: 400, height: 300 },
      imageSize: { width: 400, height: 300 },
    })).toBeNull();
  });
});

function createHarness(opts: { annotateSupported?: boolean; zoom?: number; effectiveViewport?: { width: number; height: number } } = {}) {
  const evalExprs: string[] = [];
  const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const focusMainWindow = vi.fn();
  const pushState = vi.fn();

  const dbg = {
    isAttached: () => true,
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      cdpCalls.push({ method, params });
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('SCREENSHOT').toString('base64') };
      }
      if (method === 'Runtime.evaluate') {
        evalExprs.push(String(params.expression ?? ''));
        if (String(params.expression ?? '').includes('toggleList')) return { result: { value: true } };
        return { result: { value: true } };
      }
      return {};
    }),
  };

  const tab = {
    id: 't1',
    owner: 'user' as const,
    sessionId: 's1',
    dead: false,
    frozen: false,
    keepAlive: true,
    ownership: 'local' as const,
    url: 'http://localhost:5173',
    title: 'App',
    annotating: true,
    recording: false,
    recordPaused: false,
    recordSteps: [],
    recordStartedAt: 0,
    recordPausedAt: 0,
    recordPausedMs: 0,
    recordDrainUntil: 0,
    recordSignals: [],
    recordCropDirs: new Set<string>(),
    agentInputUntil: 0,
    consoleErrors: [],
    netErrors: [],
    consoleLog: [],
    consoleSeq: 0,
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    isoContextId: 42,
    mainFrameId: 'frame-1',
    dbg,
    view: {
      getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      webContents: {
        debugger: dbg,
        isDestroyed: () => false,
        getZoomFactor: () => opts.zoom ?? 1,
      },
    },
  };

  const group = { sessionId: 's1', root: '/tmp', activeTabId: 't1', annotations: [] as unknown[] };
  const recorder = new WebAnnotationRecorder({
    groups: new Map([['s1', group as never]]),
    activeTab: () => tab as never,
    annotateSupported: () => opts.annotateSupported ?? true,
    lang: () => 'zh',
    theme: () => 'dark',
    cfg: () => ({ annotateDefaultAction: 'send' }) as never,
    ensureDebugger: async () => dbg as never,
    ensureCapture: async () => undefined,
    ...(opts.effectiveViewport ? { effectiveViewportSize: () => opts.effectiveViewport! } : {}),
    focusMainWindow,
    pushState,
    send: (channel, payload) => {
      sent.push({ channel, payload });
    },
  });

  return { recorder, group, tab, evalExprs, cdpCalls, sent, focusMainWindow, pushState };
}

describe('WebAnnotationRecorder 批注 SSOT 与无闪烁截图', () => {
  it('collect 累加清单、使用纯视口 fromSurface 截图、回显真实序号徽标，且按 Esc(exit) 不丢清单', async () => {
    mockSurfaceSize = { width: 1600, height: 1200 }; // 2x Retina
    const h = createHarness();
    const makeSubmit = (instruction: string) => JSON.stringify({
      type: 'submit',
      action: 'collect',
      instruction,
      includeConsoleErrors: false,
      includeDomInfo: true,
      info: {
        selector: '#btn',
        box: { x: 100, y: 100, width: 80, height: 40 },
        viewport: { width: 800, height: 600, dpr: 2 },
        scroll: { x: 0, y: 0 },
      },
      frameHash: 'h1',
      enableHash: 'h1',
    });

    await h.recorder.onLayerMessage(h.group as never, h.tab as never, makeSubmit('第1条'));
    await h.recorder.onLayerMessage(h.group as never, h.tab as never, makeSubmit('第2条'));

    // 清理临时裁剪目录
    for (const a of h.recorder.annotationsSnapshot('s1')) {
      if (a.attachmentPath) dirsToClean.push(dirname(a.attachmentPath));
    }

    // 截图不得传 captureBeyondViewport / clip，必须保持 fromSurface: true 并走本地裁剪 + 缩放
    const shots = h.cdpCalls.filter((c) => c.method === 'Page.captureScreenshot');
    expect(shots).toHaveLength(2);
    expect(shots[0]!.params).toEqual({ format: 'png', fromSurface: true });
    expect(mockCropCalls[0]).toEqual({ x: 168, y: 168, width: 224, height: 144 });
    expect(mockResizeCalls[0]).toMatchObject({ width: 112, height: 72 });

    // 主进程 SSOT 持有 2 条；flashBadge 分别闪 1 和 2；collect 不再补发 IPC.webAnnotation（防与清空竞态复活）
    expect(h.recorder.annotationsSnapshot('s1')).toHaveLength(2);
    expect(h.evalExprs.some((e) => e.includes('flashBadge(1,'))).toBe(true);
    expect(h.evalExprs.some((e) => e.includes('flashBadge(2,'))).toBe(true);
    expect(h.evalExprs.some((e) => e.includes('restoreOverlay'))).toBe(true);
    expect(h.evalExprs.filter((e) => e.includes('window.__cyberAnnotate.setList'))).toHaveLength(2);
    expect(h.sent.filter((m) => m.channel === IPC.webAnnotationsSync)).toHaveLength(2);
    expect(h.sent.filter((m) => m.channel === IPC.webAnnotation)).toHaveLength(0);

    // 按 Esc 退出批注：tab.annotating = false，但 SSOT 清单丝毫不丢
    await h.recorder.onLayerMessage(h.group as never, h.tab as never, JSON.stringify({ type: 'exit' }));
    expect(h.tab.annotating).toBe(false);
    expect(h.recorder.annotationsSnapshot('s1')).toHaveLength(2);

    // 更新拒绝纯空白；有效更新 / 按 ids 精确清除（保留未指定项）/ 删除 / 全清同步三通道
    const [a1, a2] = h.recorder.annotationsSnapshot('s1');
    h.recorder.annotationUpdate('s1', a1!.id, '   ');
    expect(h.recorder.annotationsSnapshot('s1')[0]!.instruction).toBe('第1条');
    h.recorder.annotationUpdate('s1', a1!.id, ' 改第1条 ');
    expect(h.recorder.annotationsSnapshot('s1')[0]!.instruction).toBe('改第1条');
    h.recorder.annotationClear('s1', [a1!.id]);
    expect(h.recorder.annotationsSnapshot('s1').map((a) => a.id)).toEqual([a2!.id]);
    h.recorder.annotationClear('s1');
    expect(h.recorder.annotationsSnapshot('s1')).toEqual([]);

    // 主题同步通知已挂载 Shadow DOM
    h.recorder.syncThemeToAll('light');
    await new Promise((r) => setTimeout(r, 0));
    expect(h.evalExprs.some((e) => e.includes('setTheme("light")'))).toBe(true);
  });

  it('固定视口预设下使用 effectiveViewportSize 计算裁剪比例，避免按宿主面板大尺寸偏移', async () => {
    // 宿主面板 800x600，但模拟手机视口 390x600 @2x → 截图 surface 为 780x1200
    mockSurfaceSize = { width: 780, height: 1200 };
    const h = createHarness({ effectiveViewport: { width: 390, height: 600 } });
    await h.recorder.onLayerMessage(h.group as never, h.tab as never, JSON.stringify({
      type: 'submit',
      action: 'send',
      instruction: '手机按钮',
      includeConsoleErrors: false,
      includeDomInfo: true,
      info: {
        selector: '#m-btn',
        box: { x: 100, y: 100, width: 50, height: 20 },
        region: true,
        viewport: { width: 390, height: 600, dpr: 2 },
        scroll: { x: 0, y: 0 },
      },
      frameHash: 'h1',
      enableHash: 'h1',
    }));
    const sendEvt = h.sent.find((m) => m.channel === IPC.webAnnotation)?.payload as { annotation?: { attachmentPath?: string } } | undefined;
    if (sendEvt?.annotation?.attachmentPath) dirsToClean.push(dirname(sendEvt.annotation.attachmentPath));
    // 780 / 390 = 2x，故 x=100*2=200, w=50*2=100（若错按宿主 800 计算会偏移成 98/49）
    expect(mockCropCalls[0]).toEqual({ x: 200, y: 200, width: 100, height: 40 });
  });

  it('annotateListToggle：注入支持时切换页内列表；不支持时聚焦主窗并发 annotate-list 快捷信号', async () => {
    const supported = createHarness({ annotateSupported: true });
    await supported.recorder.annotateListToggle('s1');
    expect(supported.evalExprs.some((e) => e.includes('toggleList()'))).toBe(true);
    expect(supported.focusMainWindow).not.toHaveBeenCalled();

    const fallback = createHarness({ annotateSupported: false });
    await fallback.recorder.annotateListToggle('s1');
    expect(fallback.focusMainWindow).toHaveBeenCalledTimes(1);
    expect(fallback.sent).toContainEqual({
      channel: IPC.webShortcut,
      payload: { sessionId: 's1', key: 'annotate-list' },
    });
  });

  it('onLayerMessage submit：工程环境保留并安全截断 html，外部站点一律剥离 html', async () => {
    const localH = createHarness();
    const oversized = 'x'.repeat(99999) + '\uD83D\uDE00tail';
    await localH.recorder.onLayerMessage(localH.group as never, localH.tab as never, JSON.stringify({
      type: 'submit',
      action: 'send',
      instruction: '带 HTML',
      includeDomInfo: true,
      html: oversized,
      info: { selector: '#card', box: { x: 0, y: 0, width: 20, height: 20 } },
    }));
    const localEvt = localH.sent.find((m) => m.channel === IPC.webAnnotation)?.payload as {
      annotation?: { html?: string; htmlTruncated?: boolean; attachmentPath?: string };
    } | undefined;
    if (localEvt?.annotation?.attachmentPath) dirsToClean.push(dirname(localEvt.annotation.attachmentPath));
    expect(localEvt?.annotation?.htmlTruncated).toBe(true);
    expect(localEvt?.annotation?.html?.length).toBe(99999);

    const extH = createHarness();
    (extH.tab as { ownership: string }).ownership = 'external';
    await extH.recorder.onLayerMessage(extH.group as never, extH.tab as never, JSON.stringify({
      type: 'submit',
      action: 'send',
      instruction: '外站框选',
      includeDomInfo: true,
      html: '<div id="secret">token</div>',
      info: { selector: '#secret', box: { x: 0, y: 0, width: 20, height: 20 } },
    }));
    const extEvt = extH.sent.find((m) => m.channel === IPC.webAnnotation)?.payload as {
      annotation?: { html?: string; attachmentPath?: string };
    } | undefined;
    if (extEvt?.annotation?.attachmentPath) dirsToClean.push(dirname(extEvt.annotation.attachmentPath));
    expect(extEvt?.annotation?.html).toBeUndefined();
  });
});
