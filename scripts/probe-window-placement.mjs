/**
 * probe-window-placement — 两处窗口（主窗 / 内置浏览器弹出窗）顶部条带可抓的
 * 运行时回归探针。
 *
 * 背景（2026-09-17 用户报告「偶尔顶部弹到视窗外，这都没法挪动位置了」）：两窗都是
 * `titleBarStyle: 'hidden'` + 顶部自绘拖拽条（主窗 40px `.drag` / 弹出窗 36px 页签条），
 * 顶边一旦落到工作区之上就永久失联。旧判据只量「窗口与任一屏的任意交集」，交集可能
 * 落在窗口底部，与顶部手柄是否可抓毫无关系。
 *
 * 覆盖：
 *   M1 主窗保存位置 y 为负 → resolveInitialWindowBounds 拉回标题条可见
 *   M2 主窗合法位置 → 原样复用（不无谓搬动）
 *   M3 主窗完全出屏（外接屏拔掉）→ 回可见工作区
 *   M4/M5 主窗无记忆 / 尺寸过小 → 默认尺寸（不回归）
 *   P1 弹出窗保存位置 y 为负 → 真实 BrowserWindow 的 bounds.y 回到工作区内
 *   P2 弹出窗保存位置完全出屏 → 回可见工作区
 *   P3 弹出窗合法位置 → 原样复用
 *
 * 跑法：npx electron scripts/probe-window-placement.mjs
 * （会短暂弹出/销毁真实窗口；退出码非零 = 有 FAIL）
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const { app, BrowserWindow, screen } = createRequire(import.meta.url)('electron');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS_DIR = join(ROOT, 'scripts');
const WORKDIR = join(ROOT, '.dev', 'workdir', 'probe-window-placement');
const USERDATA = join(WORKDIR, 'userdata');
const BUNDLE_DIR = join(WORKDIR, 'bundle');

mkdirSync(USERDATA, { recursive: true });
app.setPath('userData', USERDATA);

// 打包产物按 import.meta.dirname 相对定位 preload/ 与 renderer/（弹出窗要加载 chrome 页）。
const RES_LINK = join(SCRIPTS_DIR, 'resources');
let resLinkCreated = false;
if (!existsSync(RES_LINK)) {
  symlinkSync(join(ROOT, 'resources'), RES_LINK, 'junction');
  resLinkCreated = true;
}
const madeLinks = [];
for (const [link, target] of [
  [join(WORKDIR, 'preload'), join(ROOT, 'out', 'preload')],
  [join(WORKDIR, 'renderer'), join(ROOT, 'out', 'renderer')],
]) {
  if (!existsSync(link)) { symlinkSync(target, link, 'junction'); madeLinks.push(link); }
}
if (!existsSync(join(ROOT, 'out', 'preload', 'webview.cjs')) || !existsSync(join(ROOT, 'out', 'renderer', 'popup.html'))) {
  console.error('缺少 out/preload/webview.cjs 或 out/renderer/popup.html —— 先 npm run build');
  process.exit(2);
}

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failed++;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let service;
let mainWin = null;
let browserStub = null;

/** 探针侧窗口发现：全量窗口里排除主窗 + 隐藏宿主，即本组弹出的 chrome 窗。 */
function popupOf(sessionId) {
  if (!sessionId || !service.getState(sessionId).popped) return null;
  const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w !== mainWin && w.isVisible());
  return all.find((w) => /CyberSlots Browser|弹出/.test(w.getTitle())) ?? all[0] ?? null;
}

/** 顶部条带（36px）在任一工作区可抓。 */
function stripOk(b, wa) {
  return b.y >= wa.y && b.y + 36 <= wa.y + wa.height && b.x + b.width >= wa.x + 100 && b.x <= wa.x + wa.width - 100;
}

async function main() {
  await app.whenReady();

  mkdirSync(BUNDLE_DIR, { recursive: true });
  await build({
    entryPoints: {
      windowState: join(ROOT, 'src/main/windowState.ts'),
      WebBrowserService: join(ROOT, 'src/main/webbrowser/WebBrowserService.ts'),
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    alias: { '@shared': join(ROOT, 'src/shared') },
    outdir: BUNDLE_DIR,
    outExtension: { '.js': '.mjs' },
    logLevel: 'silent',
  });
  const { resolveInitialWindowBounds, MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT } =
    await import(pathToFileURL(join(BUNDLE_DIR, 'windowState.mjs')).href);
  const { WebBrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'WebBrowserService.mjs')).href);

  const wa = screen.getPrimaryDisplay().workArea;

  // ---------------- 主窗（windowState） ----------------
  const m1 = resolveInitialWindowBounds({ x: 100, y: -500, width: 1200, height: 700 });
  check('M1 主窗 y=-500（旧判据放行的失联态）→ 标题条回到工作区内', m1.y >= wa.y, JSON.stringify(m1));

  const valid = { x: Math.max(wa.x, 20), y: Math.max(wa.y, 20), width: 900, height: 640 };
  const m2 = resolveInitialWindowBounds(valid);
  check('M2 主窗合法位置原样复用', m2.x === valid.x && m2.y === valid.y, JSON.stringify(m2));

  const m3 = resolveInitialWindowBounds({ x: 9000, y: 9000, width: 900, height: 640 });
  check(
    'M3 主窗完全出屏 → 回可见工作区',
    m3.x >= wa.x && m3.x + m3.width <= wa.x + wa.width && m3.y >= wa.y && m3.y + m3.height <= wa.y + wa.height,
    JSON.stringify(m3),
  );

  const m4 = resolveInitialWindowBounds(undefined);
  check('M4 主窗无记忆 → 默认尺寸', m4.width >= MIN_WINDOW_WIDTH && m4.height >= MIN_WINDOW_HEIGHT && m4.x === undefined, JSON.stringify(m4));

  const m5 = resolveInitialWindowBounds({ width: 100, height: 100, x: 0, y: 0 });
  check('M5 主窗尺寸过小 → 回默认', m5.x === undefined && m5.width >= MIN_WINDOW_WIDTH, JSON.stringify(m5));

  // ---------------- 弹出窗（WebBrowserService 真实窗口） ----------------
  browserStub = {
    urlOpenPreference: 'ask', partitionScope: 'session', ownershipRules: [], trustedCerts: [],
    tabLimit: 8, viewLruLimit: 3, viewportDefault: 'adaptive', devtoolsMode: 'detach',
    annotateDefaultAction: 'send', envAnnotateConfirm: true, ntlmWhitelist: '', passwordManager: false,
    permissions: { geolocation: 'ask', notifications: 'ask', media: 'ask', pointerLock: 'ask', fullscreen: 'allow', openExternal: 'ask' },
    popupBounds: null,
  };
  service = new WebBrowserService({
    get: () => ({ language: 'zh', themeMode: 'dark', browser: browserStub }),
    set: () => {},
  });
  mainWin = new BrowserWindow({ show: false, width: 900, height: 600 });
  service.attach(mainWin);

  const SID = 'probe-place';
  const rootDir = join(WORKDIR, 'project');
  mkdirSync(rootDir, { recursive: true });
  await service.open(SID, '', rootDir);

  const popInNow = async () => {
    if (service.getState(SID).popped) service.popToggle(SID, 'probe · place');
    await sleep(500);
  };
  const repopWith = async (bounds) => {
    browserStub.popupBounds = bounds;
    await sleep(250);
    service.popToggle(SID, 'probe · place');
    for (let i = 0; i < 40 && !service.getState(SID).popped; i++) await sleep(100);
    for (let i = 0; i < 40; i++) {
      const w = popupOf(SID);
      if (w && !w.isMinimized()) return w.getBounds();
      await sleep(100);
    }
    return null;
  };

  const p1 = await repopWith({ x: 60, y: -400, width: 1100, height: 780 });
  check('P1 弹出窗 y=-400 → 拖拽条回到工作区内', !!p1 && stripOk(p1, wa), p1 ? JSON.stringify(p1) : '未取得窗口');

  await popInNow();
  const p2 = await repopWith({ x: 5000, y: 5000, width: 900, height: 700 });
  check('P2 弹出窗完全出屏 → 回可见工作区', !!p2 && stripOk(p2, wa), p2 ? JSON.stringify(p2) : '未取得窗口');

  await popInNow();
  const p3want = { x: Math.max(wa.x, wa.x + 20), y: Math.max(wa.y, wa.y + 20), width: Math.min(880, wa.width), height: Math.min(640, wa.height) };
  const p3 = await repopWith(p3want);
  check(
    'P3 弹出窗合法位置原样复用',
    !!p3 && Math.abs(p3.x - p3want.x) <= 2 && Math.abs(p3.y - p3want.y) <= 2,
    p3 ? `want=${JSON.stringify(p3want)} got=${JSON.stringify(p3)}` : '未取得窗口',
  );
  await popInNow();
}

main()
  .catch((e) => { console.error('[probe] 失败:', e); failed++; })
  .finally(async () => {
    try { service?.dispose(); } catch { /* noop */ }
    try { mainWin?.destroy(); } catch { /* noop */ }
    for (const w of BrowserWindow.getAllWindows()) { try { w.destroy(); } catch { /* noop */ } }
    console.log(`\n========== 摘要 ==========\nFAIL=${failed} / ${results.length}`);
    for (const link of madeLinks) { try { rmSync(link, { force: true }); } catch { /* noop */ } }
    if (resLinkCreated) { try { rmSync(RES_LINK, { force: true }); } catch { /* noop */ } }
    app.exit(failed > 0 ? 1 : 0);
  });
