/**
 * probe-popup-focus — 内置浏览器弹出窗「激活窗口」（WebBrowserService.popupFocus）回归探针。
 *
 * 验证真代码路径（esbuild 现场打包 WebBrowserService 后驱动，非复刻逻辑）：
 *   F1 未弹出 / 未知会话：popupFocus 静默 no-op（不抛、不建窗）
 *   F2 弹出后最小化：popupFocus 必须恢复（isMinimized → false）并可见
 *   F3 最小化恢复后窗口获得焦点（isFocused === true）
 *   F4 弹出窗被隐藏（hide）后 popupFocus 必须重新 show 并可见
 *   F5 回嵌后 popupFocus no-op（窗口已销毁）
 *
 * 落位回归（顶部条带可抓）见 scripts/probe-window-placement.mjs。
 * 跑法：npx electron scripts/probe-popup-focus.mjs
 * （会短暂弹出/最小化一个真实窗口，验证完即销毁；退出码非零 = 有 FAIL）
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { app, BrowserWindow } = createRequire(import.meta.url)('electron');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS_DIR = join(ROOT, 'scripts');
const WORKDIR = join(ROOT, '.dev', 'workdir', 'probe-popup-focus');
const USERDATA = join(WORKDIR, 'userdata');
const BUNDLE_DIR = join(WORKDIR, 'bundle');

mkdirSync(USERDATA, { recursive: true });
app.setPath('userData', USERDATA);

// appIconPath() 取 app.getAppPath()/resources/icon.png；单文件入口下 appPath = scripts/。
const RES_LINK = join(SCRIPTS_DIR, 'resources');
let resLinkCreated = false;
if (!existsSync(RES_LINK)) {
  symlinkSync(join(ROOT, 'resources'), RES_LINK, 'junction');
  resLinkCreated = true;
}
// 打包产物按 import.meta.dirname 相对定位 preload/（webview.cjs）与 renderer/（popup.html）。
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
const popupOf = (sessionId) => {
  if (!sessionId || !service.getState(sessionId).popped) return null;
  const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w !== mainWin && w.isVisible());
  return all.find((w) => /CyberSlots Browser|弹出/.test(w.getTitle())) ?? all[0] ?? null;
};
let exitCode = 0;

async function main() {
  await app.whenReady();

  const esbuild = await import('esbuild');
  mkdirSync(BUNDLE_DIR, { recursive: true });
  await esbuild.build({
    entryPoints: { WebBrowserService: join(ROOT, 'src/main/webbrowser/WebBrowserService.ts') },
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    alias: { '@shared': join(ROOT, 'src/shared') },
    outdir: BUNDLE_DIR,
    outExtension: { '.js': '.mjs' },
    logLevel: 'silent',
  });
  const { WebBrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'WebBrowserService.mjs')).href);

  // settings 桩：只喂服务读到的字段（默认值对齐 settings.ts 的 browser 段）。
  const settingsStub = {
    get: () => ({
      language: 'zh',
      themeMode: 'dark',
      browser: {
        urlOpenPreference: 'ask', partitionScope: 'session', ownershipRules: [], trustedCerts: [],
        tabLimit: 8, viewLruLimit: 3, viewportDefault: 'adaptive', devtoolsMode: 'detach',
        annotateDefaultAction: 'send', envAnnotateConfirm: true, ntlmWhitelist: '', passwordManager: false,
        permissions: { geolocation: 'ask', notifications: 'ask', media: 'ask', pointerLock: 'ask', fullscreen: 'allow', openExternal: 'ask' },
        popupBounds: null,
      },
    }),
    set: () => {},
  };
  service = new WebBrowserService(settingsStub);

  mainWin = new BrowserWindow({ show: false, width: 900, height: 600 });
  service.attach(mainWin);

  // F1：未弹出（无组）/ 未知会话 no-op
  const winsBefore = BrowserWindow.getAllWindows().length;
  let f1Threw = null;
  try {
    service.popupFocus('no-such-session');
    service.popupFocus('');
  } catch (e) { f1Threw = String(e?.message ?? e); }
  check(
    'F1 未弹出/未知会话 popupFocus 静默 no-op',
    f1Threw === null && BrowserWindow.getAllWindows().length === winsBefore,
    f1Threw ?? `窗口数 ${winsBefore} → ${BrowserWindow.getAllWindows().length}`,
  );

  // 建组 + 弹出（root 用独立临时目录，partition 隔离）
  const SID = 'probe-focus';
  const root = join(WORKDIR, 'project');
  mkdirSync(root, { recursive: true });
  await service.open(SID, '', root);
  service.popToggle(SID, 'probe · focus');
  for (let i = 0; i < 40 && !popupOf(SID); i++) await sleep(100);
  const popup = popupOf(SID);
  check('F0 弹出窗已创建（getState.popped）', !!popup && service.getState(SID).popped === true, `popup=${!!popup}`);
  if (!popup) { exitCode = 1; return; }

  await sleep(600); // 等 attachAndShow 的 did-finish-load/show

  // F2：最小化 → popupFocus 恢复
  popup.minimize();
  await sleep(500);
  const minimizedBefore = popup.isMinimized();
  service.popupFocus(SID);
  await sleep(500);
  check(
    'F2 最小化后 popupFocus 恢复（isMinimized=false）',
    minimizedBefore === true && popup.isMinimized() === false && popup.isVisible() === true,
    `before=${minimizedBefore} after=${popup.isMinimized()} visible=${popup.isVisible()}`,
  );

  // F3：恢复后拿到焦点
  await sleep(300);
  check('F3 恢复后窗口获得焦点', popup.isFocused() === true, `isFocused=${popup.isFocused()}`);

  // F4：隐藏 → popupFocus 重新 show
  popup.hide();
  await sleep(400);
  const hiddenBefore = popup.isVisible();
  service.popupFocus(SID);
  await sleep(500);
  check(
    'F4 隐藏后 popupFocus 重新显示',
    hiddenBefore === false && popup.isVisible() === true,
    `before=${hiddenBefore} after=${popup.isVisible()}`,
  );

  // 回嵌后 popupFocus 仍 no-op（window 已销毁）
  service.popToggle(SID, 'probe · focus');
  await sleep(400);
  const afterPin = service.getState(SID).popped;
  let f5Threw = null;
  try { service.popupFocus(SID); } catch (e) { f5Threw = String(e?.message ?? e); }
  check('F5 回嵌后 popupFocus no-op（不抛）', f5Threw === null && afterPin === false, f5Threw ?? `popped=${afterPin}`);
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
    app.exit(failed > 0 || exitCode !== 0 ? 1 : 0);
  });
