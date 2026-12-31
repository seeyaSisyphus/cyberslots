/**
 * 真实 Chromium 回归测试：桌面 Composer「多行正文 + 文件胶囊 + 多张图片附件」
 * Ctrl+A → Ctrl+C → 跨会话 Ctrl+V 完整恢复。
 *
 * 为什么必须用真实 Chromium（不能只靠 jsdom）：
 *   1. `Selection.toString()` 在真实 Chromium 中对 `<br>`/`<div>` 产生 `\n` 且受
 *      `.oc-file-chip { user-select: none }` 影响，jsdom 的 `Selection.toString()`
 *      和 CSS 选区行为均不与 Chromium 同构；
 *   2. 真实键盘快捷键 `Control+a` / `Control+c` / `Control+v`、原生 `contentEditable`
 *      换行块（`<br>` 与 `<div>`）、`navigator.clipboard.write([ClipboardItem])`、
 *      `DataTransfer` + `DOMParser` + `pasteHtmlFragment` 必须整条链路实测。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build as esbuild } from 'esbuild';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { browserSpecs } from '../src/main/util/chromeProfiles';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 复用 `chromeProfiles.ts` 真源解析真实 Chromium / Chrome / Edge，再回退 Playwright 内置浏览器。 */
function resolveChromiumExecutable(): string {
  for (const spec of browserSpecs()) {
    if (spec.exe && existsSync(spec.exe)) return spec.exe;
  }
  const pwPath = chromium.executablePath();
  if (pwPath && existsSync(pwPath)) return pwPath;
  throw new Error('未找到可用的 Chrome / Edge / Chromium 可执行文件（可设置 CS_CHROME_PATH）');
}

/** 生成 3 个像素/字节各不相同的最小有效 1x1 PNG（base64）。 */
const PNG_BASE64_LIST = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHz9L6nkwAAAABJRU5ErkJggg==',
] as const;

const ENTRY_SOURCE = `
import { useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionMeta } from '@shared/types';
import Composer from '@/components/Composer';
import { TREE_NODE_MIME } from '@/components/workspace/FileTree';
import { useChatStore } from '@/store/chatStore';

function makeSession(id: string): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: '/ws',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
  };
}

const savedFiles = new Map<string, string>();
let saveSeq = 0;
const writeCalls: Array<{ types: string[]; html?: string }> = [];

const origWrite = Clipboard.prototype.write;
Clipboard.prototype.write = async function patchedWrite(items: ClipboardItems) {
  const types: string[] = [];
  let html: string | undefined;
  for (const item of items) {
    for (const tp of item.types) {
      types.push(tp);
      if (tp === 'text/html') {
        const blob = await item.getType(tp);
        html = await blob.text();
      }
    }
  }
  writeCalls.push({ types, html });
  return origWrite.call(this, items);
};

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

(window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
  {
    sessionChangesList: async () => [],
    slashList: async () => [],
    fsTree: async () => [],
    attachmentSaveTemp: async (bytes: Uint8Array, ext: string) => {
      const path = '/tmp/cs-copy-paste-' + (++saveSeq) + '.' + ext;
      const mime = ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
      savedFiles.set(path, 'data:' + mime + ';base64,' + bytesToBase64(new Uint8Array(bytes)));
      return path;
    },
    attachmentDataUrl: async (path: string) => savedFiles.get(path) ?? null,
    getPathForFile: () => '',
  },
  {
    get(target, prop) {
      if (prop in target) return (target as Record<PropertyKey, unknown>)[prop];
      return async () => undefined;
    },
  },
);

function Harness() {
  const activeId = useChatStore((s) => s.activeSessionId) ?? 'sess-a';
  useEffect(() => {
    (window as unknown as { __harnessReady?: boolean }).__harnessReady = true;
  }, []);
  return (
    <div style={{ width: '780px', padding: '24px' }}>
      <Composer key={activeId} sessionId={activeId} />
    </div>
  );
}

let root: Root | null = null;
const container = document.getElementById('app')!;

function resetApp(sendKey: 'enter' | 'ctrl-enter' = 'enter') {
  savedFiles.clear();
  saveSeq = 0;
  writeCalls.length = 0;
  if (root) {
    root.unmount();
    root = null;
  }
  useChatStore.setState({
    sessions: [makeSession('sess-a'), makeSession('sess-b'), makeSession('sess-c')],
    activeSessionId: 'sess-a',
    settings: {
      language: 'zh',
      browserUse: { enabled: false },
      computerUse: false,
      sendKey,
    },
    drafts: {},
    draftAttachments: {},
    draftSegments: {},
    selections: {},
    ui: {},
    goals: {},
    composerDrafts: {},
    composerAppends: {},
    pendingComposerFiles: {},
    codexCatalog: [],
    kimiModels: [],
    claudeModelLabels: {},
    ompCatalog: null,
    efforts: {},
    sending: {},
    cancelling: {},
    dispatching: {},
    undoing: {},
  } as never);
  root = createRoot(container);
  root.render(<Harness />);
}

function inputEl(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-composer-input]')!;
}

function dispatchTreeFileDrop(item: { name: string; path: string; dir?: boolean }) {
  const el = inputEl();
  const dt = new DataTransfer();
  dt.setData(TREE_NODE_MIME, JSON.stringify(item));
  el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
}

function dispatchTextPaste(text: string) {
  const el = inputEl();
  const dt = new DataTransfer();
  dt.setData('text/plain', text);
  el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
}

function dispatchPngPaste(base64List: string[]) {
  const el = inputEl();
  const dt = new DataTransfer();
  base64List.forEach((b64, idx) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], 'img-' + idx + '.png', { type: 'image/png' }));
  });
  el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
}

(window as unknown as { __testApi: unknown }).__testApi = {
  resetApp,
  switchSession(sessionId: string) {
    useChatStore.setState({ activeSessionId: sessionId });
  },
  dispatchTreeFileDrop,
  dispatchTextPaste,
  dispatchPngPaste,
  selectLine1Only() {
    const el = inputEl();
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const firstText = walk.nextNode() as Text | null;
    if (!firstText) throw new Error('missing text node');
    const range = document.createRange();
    range.setStart(firstText, 0);
    range.setEnd(firstText, firstText.length);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  },
  getWriteCalls() {
    return writeCalls.map((c) => ({ types: c.types, hasCopyMarker: !!c.html?.includes('data-cyberslots-copy') }));
  },
  getStateSnapshot(sessionId: string) {
    const el = inputEl();
    const chips = Array.from(el.querySelectorAll<HTMLElement>('[data-filepath]')).map((n) => ({
      name: n.dataset.name ?? '',
      path: n.dataset.path ?? '',
    }));
    const thumbImgs = Array.from(document.querySelectorAll<HTMLImageElement>('img[alt]')).map((img) => ({
      alt: img.alt,
      src: img.getAttribute('src') ?? '',
    }));
    const store = useChatStore.getState();
    return {
      activeSessionId: store.activeSessionId,
      innerHTML: el.innerHTML,
      innerText: el.innerText,
      textContent: el.textContent ?? '',
      draftText: store.drafts[sessionId] ?? '',
      chips,
      thumbCount: thumbImgs.length,
      thumbSrcs: thumbImgs.map((i) => i.src),
      savedDataUrls: Array.from(savedFiles.values()),
    };
  },
  unmount() {
    if (root) {
      root.unmount();
      root = null;
    }
  },
};

resetApp('enter');
`;

describe('真实 Chromium：Composer 多行正文 + 胶囊 + 图片附件 Ctrl+A/C 跨会话 Ctrl+V', () => {
  let tmpDir: string;
  let server: Server;
  let origin: string;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'cs-chromium-copy-'));
    const cssPath = join(tmpDir, 'app.css');
    execFileSync(
      process.execPath,
      [
        join(ROOT, 'node_modules', 'tailwindcss', 'lib', 'cli.js'),
        '-c',
        join(ROOT, 'tailwind.config.js'),
        '-i',
        join(ROOT, 'src', 'renderer', 'src', 'styles', 'index.css'),
        '-o',
        cssPath,
      ],
      { cwd: ROOT, stdio: 'pipe' },
    );
    const css = readFileSync(cssPath, 'utf8');

    const bundleResult = await esbuild({
      stdin: {
        contents: ENTRY_SOURCE,
        resolveDir: join(ROOT, 'src', 'renderer', 'src'),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'chrome120',
      jsx: 'automatic',
      define: {
        'process.env.NODE_ENV': '"production"',
        __APP_VERSION__: '"0.1.0"',
        __BUILD_AT__: '"2026-12-01T00:00:00Z"',
        __APP_AUTHOR__: '"test"',
        __APP_LICENSE__: '"MIT"',
        __APP_REPO_URL__: '"https://example.com"',
      },
      alias: {
        '@': join(ROOT, 'src', 'renderer', 'src'),
        '@shared': join(ROOT, 'src', 'shared'),
        '@shared-ui': join(ROOT, 'src', 'shared-ui'),
      },
    });
    const js = bundleResult.outputFiles[0]!.text;
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="app"></div><script>${js}</script></body></html>`;

    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected server address');
    origin = `http://127.0.0.1:${addr.port}`;

    const exe = resolveChromiumExecutable();
    browser = await chromium.launch({
      executablePath: exe,
      headless: true,
      args: process.platform === 'linux' ? ['--no-sandbox'] : [],
    });
    context = await browser.newContext();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    page = await context.newPage();
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean((window as unknown as { __harnessReady?: boolean }).__harnessReady), null, {
      timeout: 15_000,
    });
  }, 60_000);

  // 收尾阶段要关 Chromium 进程 + 本地 HTTP server；满载 runner 上这两步会明显超过默认 10s
  // hookTimeout（清理超时会把已通过的用例整体判失败），故与 beforeAll 一致给足 60s。
  afterAll(async () => {
    await page?.evaluate(() => (window as unknown as { __testApi?: { unmount?: () => void } }).__testApi?.unmount?.()).catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }, 60_000);

  beforeEach(async () => {
    await page.evaluate(() => (window as unknown as { __testApi: { resetApp: (k?: string) => void } }).__testApi.resetApp('enter'));
  });

  it('<br> 多行正文 + 2 个文件胶囊 + 3 张 PNG：Ctrl+A → Ctrl+C 后切到新会话 Ctrl+V 完整恢复', async () => {
    await page.locator('[data-composer-input]').click();
    await page.evaluate(() => {
      const api = (window as unknown as {
        __testApi: {
          dispatchTextPaste: (t: string) => void;
          dispatchTreeFileDrop: (it: { name: string; path: string }) => void;
          dispatchPngPaste: (b64: string[]) => void;
        };
      }).__testApi;
      api.dispatchTextPaste('第一行说明 ');
      api.dispatchTreeFileDrop({ name: 'alpha.ts', path: '/ws/src/alpha.ts' });
      api.dispatchTextPaste('\n第二行补充 ');
      api.dispatchTreeFileDrop({ name: 'beta.tsx', path: '/ws/src/beta.tsx' });
      api.dispatchTextPaste(' 结尾');
    });
    await page.evaluate((pngs) => {
      (window as unknown as { __testApi: { dispatchPngPaste: (b64: string[]) => void } }).__testApi.dispatchPngPaste(pngs);
    }, [...PNG_BASE64_LIST]);

    // 等 3 张 PNG 缩略图在会话 A 中挂载完成。
    await page.waitForFunction(() => document.querySelectorAll('img[alt]').length === 3, null, { timeout: 10_000 });
    const beforeCopy = await page.evaluate(() =>
      (window as unknown as { __testApi: { getStateSnapshot: (id: string) => unknown } }).__testApi.getStateSnapshot('sess-a'),
    ) as { innerHTML: string; chips: Array<{ name: string; path: string }>; thumbCount: number };
    expect(beforeCopy.innerHTML).toContain('<br>');
    expect(beforeCopy.chips).toEqual([
      { name: 'alpha.ts', path: '/ws/src/alpha.ts' },
      { name: 'beta.tsx', path: '/ws/src/beta.tsx' },
    ]);
    expect(beforeCopy.thumbCount).toBe(3);

    // 真实 Ctrl+A → Ctrl+C：必须触发富剪贴板写入（Clipboard.write）。
    await page.locator('[data-composer-input]').click();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    await page.waitForFunction(
      () => (window as unknown as { __testApi: { getWriteCalls: () => Array<{ hasCopyMarker: boolean }> } })
        .__testApi.getWriteCalls()
        .some((c) => c.hasCopyMarker),
      null,
      { timeout: 10_000 },
    );

    // 切到会话 B 并确认初始为空，再 Ctrl+V。
    await page.evaluate(() =>
      (window as unknown as { __testApi: { switchSession: (id: string) => void } }).__testApi.switchSession('sess-b'),
    );
    await page.waitForFunction(() => document.querySelectorAll('img[alt]').length === 0, null, { timeout: 10_000 });
    await page.locator('[data-composer-input]').click();
    await page.keyboard.press('Control+v');

    await page.waitForFunction(() => document.querySelectorAll('img[alt]').length === 3, null, { timeout: 10_000 });
    const afterPaste = await page.evaluate(() =>
      (window as unknown as {
        __testApi: {
          getStateSnapshot: (id: string) => {
            activeSessionId: string;
            innerHTML: string;
            innerText: string;
            textContent: string;
            chips: Array<{ name: string; path: string }>;
            thumbCount: number;
            savedDataUrls: string[];
          };
        };
      }).__testApi.getStateSnapshot('sess-b'),
    );

    expect(afterPaste.activeSessionId).toBe('sess-b');
    expect(afterPaste.thumbCount).toBe(3);
    expect(afterPaste.chips).toEqual([
      { name: 'alpha.ts', path: '/ws/src/alpha.ts' },
      { name: 'beta.tsx', path: '/ws/src/beta.tsx' },
    ]);
    expect(afterPaste.textContent).toContain('第一行说明');
    expect(afterPaste.textContent).toContain('第二行补充');
    expect(afterPaste.textContent).toContain('结尾');
    expect(afterPaste.innerText).toMatch(/第一行说明[\s\S]*\n[\s\S]*第二行补充/);
    // 切换走触发 flushDraft，校验草稿正文序列化仍保留换行。
    await page.evaluate(() =>
      (window as unknown as { __testApi: { switchSession: (id: string) => void } }).__testApi.switchSession('sess-c'),
    );
    const flushedB = await page.evaluate(() =>
      (window as unknown as { __testApi: { getStateSnapshot: (id: string) => { draftText: string } } })
        .__testApi.getStateSnapshot('sess-b'),
    );
    expect(flushedB.draftText).toMatch(/第一行说明[\s\S]*\n[\s\S]*第二行补充/);
    // 确认 3 张 PNG 原图内容（不止计数）都写入了新会话的临时附件。
    const restoredDataUrls = afterPaste.savedDataUrls.slice(-3);
    expect(restoredDataUrls).toHaveLength(3);
    for (const b64 of PNG_BASE64_LIST) {
      expect(restoredDataUrls).toContain(`data:image/png;base64,${b64}`);
    }
  }, 60_000);

  it('<div> 块级换行（ctrl-enter 模式按 Enter 换行）+ 2 个文件胶囊 + 3 张 PNG：跨会话 Ctrl+A/C → Ctrl+V 完整恢复', async () => {
    await page.evaluate(() =>
      (window as unknown as { __testApi: { resetApp: (k?: string) => void } }).__testApi.resetApp('ctrl-enter'),
    );
    await page.locator('[data-composer-input]').click();
    await page.keyboard.type('第一段 ');
    await page.evaluate(() =>
      (window as unknown as { __testApi: { dispatchTreeFileDrop: (it: { name: string; path: string }) => void } })
        .__testApi.dispatchTreeFileDrop({ name: 'one.ts', path: '/ws/one.ts' }),
    );
    await page.keyboard.press('Enter');
    await page.keyboard.type('第二段 ');
    await page.evaluate(() =>
      (window as unknown as { __testApi: { dispatchTreeFileDrop: (it: { name: string; path: string }) => void } })
        .__testApi.dispatchTreeFileDrop({ name: 'two.tsx', path: '/ws/two.tsx' }),
    );
    await page.evaluate((pngs) => {
      (window as unknown as { __testApi: { dispatchPngPaste: (b64: string[]) => void } }).__testApi.dispatchPngPaste(pngs);
    }, [...PNG_BASE64_LIST]);
    await page.waitForFunction(() => document.querySelectorAll('img[alt]').length === 3, null, { timeout: 10_000 });

    await page.locator('[data-composer-input]').click();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    await page.waitForFunction(
      () => (window as unknown as { __testApi: { getWriteCalls: () => Array<{ hasCopyMarker: boolean }> } })
        .__testApi.getWriteCalls()
        .some((c) => c.hasCopyMarker),
      null,
      { timeout: 10_000 },
    );

    await page.evaluate(() =>
      (window as unknown as { __testApi: { switchSession: (id: string) => void } }).__testApi.switchSession('sess-c'),
    );
    await page.waitForFunction(() => document.querySelectorAll('img[alt]').length === 0, null, { timeout: 10_000 });
    await page.locator('[data-composer-input]').click();
    await page.keyboard.press('Control+v');

    await page.waitForFunction(() => document.querySelectorAll('img[alt]').length === 3, null, { timeout: 10_000 });
    const afterPaste = await page.evaluate(() =>
      (window as unknown as {
        __testApi: {
          getStateSnapshot: (id: string) => {
            chips: Array<{ name: string; path: string }>;
            thumbCount: number;
            innerText: string;
            textContent: string;
          };
        };
      }).__testApi.getStateSnapshot('sess-c'),
    );
    expect(afterPaste.thumbCount).toBe(3);
    expect(afterPaste.chips).toEqual([
      { name: 'one.ts', path: '/ws/one.ts' },
      { name: 'two.tsx', path: '/ws/two.tsx' },
    ]);
    expect(afterPaste.textContent).toContain('第一段');
    expect(afterPaste.textContent).toContain('第二段');
    expect(afterPaste.innerText).toMatch(/第一段[\s\S]*\n[\s\S]*第二段/);
  }, 60_000);

  it('部分选择（只选第一行）Ctrl+C → 跨会话 Ctrl+V：只粘文本，不带图片（不误触发全选）', async () => {
    await page.locator('[data-composer-input]').click();
    await page.evaluate((pngs) => {
      const api = (window as unknown as {
        __testApi: {
          dispatchTextPaste: (t: string) => void;
          dispatchPngPaste: (b64: string[]) => void;
        };
      }).__testApi;
      api.dispatchTextPaste('第一行\n第二行');
      api.dispatchPngPaste(pngs);
    }, [...PNG_BASE64_LIST]);
    await page.waitForFunction(() => document.querySelectorAll('img[alt]').length === 3, null, { timeout: 10_000 });

    await page.evaluate(() =>
      (window as unknown as { __testApi: { selectLine1Only: () => void } }).__testApi.selectLine1Only(),
    );
    await page.keyboard.press('Control+c');
    await new Promise((r) => setTimeout(r, 100));

    const writes = await page.evaluate(() =>
      (window as unknown as { __testApi: { getWriteCalls: () => Array<{ hasCopyMarker: boolean }> } }).__testApi.getWriteCalls(),
    );
    expect(writes.length).toBe(0);

    await page.evaluate(() =>
      (window as unknown as { __testApi: { switchSession: (id: string) => void } }).__testApi.switchSession('sess-b'),
    );
    await page.waitForFunction(() => document.querySelectorAll('img[alt]').length === 0, null, { timeout: 10_000 });
    await page.locator('[data-composer-input]').click();
    await page.keyboard.press('Control+v');
    await new Promise((r) => setTimeout(r, 150));

    const afterPaste = await page.evaluate(() =>
      (window as unknown as {
        __testApi: {
          getStateSnapshot: (id: string) => { thumbCount: number; textContent: string };
        };
      }).__testApi.getStateSnapshot('sess-b'),
    );
    expect(afterPaste.thumbCount).toBe(0);
    expect(afterPaste.textContent).toBe('第一行');
  }, 60_000);
});
