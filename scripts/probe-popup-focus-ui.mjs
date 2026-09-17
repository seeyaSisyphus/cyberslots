/**
 * probe-popup-focus-ui.mjs — 弹出占位态「激活窗口」按钮的行内混排像素契约探针。
 *
 * 以**真实编译产物 CSS**（out/renderer/assets/*.css，非手写测试页）离屏渲染真实
 * WebBrowserPanel（弹出态），断言三条硬契约：
 *   1. 「激活窗口」+「回嵌到面板」同排不换行、不溢出视口；
 *   2. 主按钮为实色（accent 底 + 白字），含图标；
 *   3. 图标墨迹中心 vs 文字墨迹中心纵向偏差 ≤1px（AGENTS.md 行内混排对齐规范）。
 *
 * 窗口落位（顶部条带可抓）回归见 scripts/probe-window-placement.mjs；
 * 弹出窗「激活窗口」行为回归见 scripts/probe-popup-focus.mjs。
 *
 * 用法：npm run build && node_modules/.bin/electron scripts/probe-popup-focus-ui.mjs
 * 截图与 bundle 产物落 .dev/workdir/probe-popup-focus-ui/。
 */
import { createRequire } from 'node:module';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { app, BrowserWindow } = createRequire(import.meta.url)('electron');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKDIR = join(ROOT, '.dev', 'workdir', 'probe-popup-focus-ui');

app.commandLine.appendSwitch('force-device-scale-factor', '1');

/** 按列聚类分离图标簇与文字簇（白墨；accent 底实色按钮）。 */
function inkCentroids(img, rect) {
  const { width } = img.getSize();
  const bmp = img.getBitmap(); // BGRA
  const white = (x, y) => {
    const i = (y * width + x) * 4;
    return bmp[i] > 200 && bmp[i + 1] > 190 && bmp[i + 2] > 170;
  };
  const columns = [];
  for (let x = Math.round(rect.x) + 2; x < Math.round(rect.x + rect.w) - 2; x++) {
    let n = 0;
    let sy = 0;
    for (let y = Math.round(rect.y); y < Math.round(rect.y + rect.h); y++) {
      if (white(x, y)) { n++; sy += y; }
    }
    columns.push({ x, n, sy });
  }
  const clusters = [];
  let cur = null;
  for (const c of columns) {
    if (c.n === 0) { if (cur) { clusters.push(cur); cur = null; } continue; }
    if (!cur) cur = { n: 0, sy: 0, x0: c.x, x1: c.x };
    cur.n += c.n; cur.sy += c.sy; cur.x1 = c.x;
  }
  if (cur) clusters.push(cur);
  const icon = clusters[0];
  // 文字簇 = 图标簇之后的宽簇（CJK 被空列切开，合并计权）
  const text = clusters.slice(1).filter((c) => c.x1 - c.x0 > 1);
  const textN = text.reduce((a, c) => a + c.n, 0);
  return {
    iconY: icon ? icon.sy / icon.n : null,
    textY: textN ? text.reduce((a, c) => a + c.sy, 0) / textN : null,
    clusters: clusters.length,
  };
}

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failed++;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}

/** A 段：真实 CSS + 真实组件的行内混排像素契约。 */
async function runUiProbe() {
  const SID = 'probe-web';
  const ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import WebBrowserPanel from ${JSON.stringify(join(ROOT, 'src/renderer/src/components/WebBrowserPanel.tsx'))};
import { useChatStore } from ${JSON.stringify(join(ROOT, 'src/renderer/src/store/chatStore.ts'))};

const SID = ${JSON.stringify(SID)};
const meta = {
  id: SID, engine: 'kimi', title: 'probe', cwd: 'C:\\\\proj', chatMode: 'work',
  modelId: 'default', permissionMode: 'default', planMode: false, status: 'idle',
  createdAt: 0, updatedAt: 0, pinned: false,
};
const view = {
  sessionId: SID, status: 'ready', url: 'http://127.0.0.1:5173/', title: 'dev',
  canBack: false, canForward: false, annotating: false,
  recording: { active: false, paused: false, stepCount: 0 },
  consoleErrorCount: 0, netErrorCount: 0, narrowViewport: false, viewportPreset: 'adaptive',
  visible: false, popped: true, ownership: 'local', annotateSupported: true,
  tabs: [
    { id: 'tab-1', title: 'dev server', url: 'http://127.0.0.1:5173/', frozen: false, owner: 'user', sessionId: SID },
    { id: 'tab-2', title: '文档', url: 'https://example.com/docs', frozen: false, owner: 'user', sessionId: SID },
    { id: 'tab-3', title: '监控', url: 'https://example.com/mon', frozen: false, owner: 'user', sessionId: SID },
  ],
  activeTabId: 'tab-1', tabLimit: 8, devtoolsOpen: false, devtoolsMode: 'detach',
};

const LIST_APIS = { webUrlPool: true, webChromeHistory: true, webBookmarkList: true };
const stub = new Proxy({}, {
  get: (_t, prop) => {
    if (prop === 'then') return undefined;
    return () => Promise.resolve(LIST_APIS[String(prop)] ? [] : undefined);
  },
});

export function mount(container) {
  window.cyberslots = stub;
  useChatStore.setState({
    settings: { language: 'zh', browser: { tabLimit: 8 } },
    webViews: { [SID]: view },
    rightPanels: { [SID]: { open: false, activeTab: 'web' } },
  });
  createRoot(container).render(createElement(WebBrowserPanel, { sessionId: SID, meta, width: 420 }));
}
`;
  const css = readdirSync(join(ROOT, 'out', 'renderer', 'assets')).filter((f) => f.endsWith('.css'));
  if (css.length !== 1) {
    check('A0 找到唯一编译产物 CSS', false, `实际 ${css.length} 个（先 npm run build）`);
    return;
  }
  const entryPath = join(WORKDIR, 'entry.tsx');
  writeFileSync(entryPath, ENTRY, 'utf8');
  await build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    globalName: '__WBP__',
    outfile: join(WORKDIR, 'bundle.js'),
    loader: { '.tsx': 'tsx' },
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: { '@shared': join(ROOT, 'src/shared') },
    logLevel: 'silent',
  });
  const cssUrl = `file:///${join(ROOT, 'out', 'renderer', 'assets', css[0]).replace(/\\/g, '/')}`;
  const pagePath = join(WORKDIR, 'probe.html');
  writeFileSync(
    pagePath,
    `<!doctype html><html><head><meta charset="utf-8" /><link rel="stylesheet" href="${cssUrl}" /></head>` +
      `<body><div id="root"></div><script src="./bundle.js"></script></body></html>`,
    'utf8',
  );

  const win = new BrowserWindow({ width: 460, height: 620, show: false, webPreferences: { offscreen: true } });
  await win.loadFile(pagePath);
  for (const theme of ['dark', 'light']) {
    await win.webContents.executeJavaScript(`
      document.documentElement.dataset.theme = ${JSON.stringify(theme)};
      document.documentElement.dataset.mode = ${JSON.stringify(theme)};
      document.getElementById('root').innerHTML = '';
      __WBP__.mount(document.getElementById('root'));
      'mounted';
    `);
    await new Promise((r) => setTimeout(r, 700));
    const info = await win.webContents.executeJavaScript(`(() => {
      const btns = [...document.querySelectorAll('button')];
      const pick = (label) => btns.find((b) => b.textContent.trim() === label);
      const focus = pick('激活窗口');
      const popIn = pick('回嵌到面板');
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
      const fcs = focus ? getComputedStyle(focus) : null;
      return {
        focus: r(focus), popIn: r(popIn),
        focusBg: fcs ? fcs.backgroundColor : null, focusColor: fcs ? fcs.color : null,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        iconCount: focus ? focus.querySelectorAll('svg').length : 0,
      };
    })()`);
    const tag = `[${theme}]`;
    check(`${tag} 两个按钮都渲染`, !!info.focus && !!info.popIn);
    if (!info.focus || !info.popIn) continue;
    const sameRow = Math.abs((info.focus.y + info.focus.h / 2) - (info.popIn.y + info.popIn.h / 2));
    check(`${tag} 同排（纵向中心差 <1px）`, sameRow < 1, `Δ=${sameRow.toFixed(2)}px`);
    check(`${tag} 不溢出视口、不换行`, info.overflowX === false);
    check(
      `${tag} 主按钮实色 + 白字 + 含图标`,
      /^rgb\(1?\d+, /.test(info.focusBg ?? '') && info.focusColor === 'rgb(255, 255, 255)' && info.iconCount === 1,
      `bg=${info.focusBg} color=${info.focusColor} icons=${info.iconCount}`,
    );
    const img = await win.webContents.capturePage();
    writeFileSync(join(WORKDIR, `shot-${theme}.png`), img.toPNG());
    const ink = inkCentroids(img, info.focus);
    const delta = ink.iconY !== null && ink.textY !== null ? Math.abs(ink.iconY - ink.textY) : null;
    check(`${tag} 图标/文字墨迹中心 ≤1px`, delta !== null && delta <= 1, delta === null ? '未分离出墨迹簇' : `Δ=${delta.toFixed(2)}px`);
  }
  win.destroy();
}

app.whenReady().then(async () => {
  mkdirSync(WORKDIR, { recursive: true });
  try {
    await runUiProbe();
  } catch (e) {
    console.error('[probe] 失败:', e);
    failed++;
  }
  console.log(`\n========== 摘要 ==========\nFAIL=${failed} / ${results.length}\n截图 → ${WORKDIR}`);
  app.exit(failed > 0 ? 1 : 0);
}).catch((e) => {
  console.error(e);
  app.exit(1);
});
