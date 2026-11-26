// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';

const baseBitmap = Buffer.from([
  10, 10, 10, 255, 10, 10, 10, 255,
  10, 10, 10, 255, 10, 10, 10, 255,
]);
const curBitmap = Buffer.from([
  10, 10, 10, 255, 10, 10, 250, 255,
  10, 10, 10, 255, 10, 10, 10, 255,
]);

function mockImage(bitmap: Buffer, url: string, size = { width: 2, height: 2 }) {
  return {
    isEmpty: () => false,
    getSize: () => size,
    crop: () => mockImage(bitmap, url, { width: 2, height: 2 }),
    resize: () => mockImage(bitmap, url, { width: 2, height: 2 }),
    toBitmap: () => bitmap,
    toPNG: () => Buffer.from(`png:${url}`),
    toDataURL: () => url,
  };
}

vi.mock('electron', () => ({
  nativeImage: {
    createFromDataURL: (url: string) => mockImage(url.includes('BASE') ? baseBitmap : curBitmap, url),
    createFromBuffer: () => mockImage(curBitmap, 'data:image/png;base64,CUR', { width: 800, height: 600 }),
    createFromBitmap: (buf: Buffer) => ({
      toDataURL: () => `data:image/png;base64,DIFF_${buf.length}`,
    }),
  },
}));

vi.mock('../fs/fsService', () => ({ saveTempAttachment: vi.fn() }));
vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { WebAnnotationRecorder } = await import('./webAnnotationRecorder');

describe('WebAnnotationRecorder.recapture 像素比对', () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    for (const dir of dirsToClean.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  it('带 baselineDataUrl 时按共享 YIQ 引擎计算像素差异并返回 diffDataUrl', async () => {
    const dbg = {
      isAttached: () => true,
      sendCommand: vi.fn(async (method: string) => {
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('CUR').toString('base64') };
        }
        return {};
      }),
    };
    const tab = {
      id: 't1',
      owner: 'user',
      sessionId: 's1',
      dead: false,
      ownership: 'local',
      url: 'http://localhost:3000',
      title: 'App',
      annotating: false,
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
      dbg,
      view: {
        getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        webContents: {
          debugger: dbg,
          executeJavaScript: vi.fn(async () => ({ x: 10, y: 10, width: 2, height: 2 })),
        },
      },
    };
    const group = { sessionId: 's1', root: '/tmp', activeTabId: 't1' };
    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', group as never]]),
      activeTab: () => tab as never,
      annotateSupported: () => true,
      lang: () => 'zh',
      theme: () => 'dark',
      cfg: () => ({}) as never,
      ensureDebugger: async () => dbg as never,
      ensureCapture: async () => undefined,
      focusMainWindow: () => undefined,
      pushState: () => undefined,
      send: () => undefined,
    });

    const res = await recorder.recapture('s1', {
      sessionId: 's1',
      box: { x: 10, y: 10, width: 2, height: 2 },
      baselineDataUrl: 'data:image/png;base64,BASE',
    });

    if (res.attachmentPath) dirsToClean.push(dirname(res.attachmentPath));
    expect(res.ok).toBe(true);
    expect(res.diffStatus).toBe('different');
    expect(res.diffPixels).toBe(1);
    expect(res.totalPixels).toBe(4);
    expect(res.diffRatio).toBe(0.25);
    expect(res.diffDataUrl).toBe('data:image/png;base64,DIFF_16');
  });

  it('Shadow DOM / iframe 定位：recapture 启用离屏 scrollIntoView，annotateProbe 保持无副作用', async () => {
    const evals: string[] = [];
    const dbg = {
      isAttached: () => true,
      sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'Runtime.evaluate') {
          evals.push(String(params.expression ?? ''));
          return { result: { value: { x: 10, y: 10, width: 40, height: 20 } } };
        }
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('CUR').toString('base64') };
        }
        return {};
      }),
    };
    const tab = {
      id: 't1',
      owner: 'user',
      sessionId: 's1',
      dead: false,
      ownership: 'local',
      url: 'http://localhost:3000',
      title: 'App',
      mainFrameId: 'f1',
      isoContextId: 7,
      layerContexts: new Map([['f1', 7]]),
      dbg,
      view: {
        getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        webContents: { debugger: dbg },
      },
    };
    const group = { sessionId: 's1', root: '/tmp', activeTabId: 't1' };
    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', group as never]]),
      activeTab: () => tab as never,
      annotateSupported: () => true,
      lang: () => 'zh',
      theme: () => 'dark',
      cfg: () => ({}) as never,
      ensureDebugger: async () => dbg as never,
      ensureCapture: async () => undefined,
      focusMainWindow: () => undefined,
      pushState: () => undefined,
      send: () => undefined,
    });

    const probed = await recorder.annotateProbe('s1', '.inner-btn', undefined, ['custom-card']);
    expect(probed).toBe(true);
    expect(evals[0]).not.toContain('scrollIntoView');

    evals.length = 0;
    const res = await recorder.recapture('s1', {
      sessionId: 's1',
      selector: '.inner-btn',
      shadowPath: ['custom-card'],
      box: { x: 10, y: 10, width: 40, height: 20 },
    });
    if (res.attachmentPath) dirsToClean.push(dirname(res.attachmentPath));
    expect(res.ok).toBe(true);
    expect(evals[0]).toContain('scrollIntoView');
  });
});
