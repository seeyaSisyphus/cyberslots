#!/usr/bin/env node
/**
 * 真实 Electron WebContentsView 像素归属回归探针（契约 605）：
 * 创建纯红宿主 BrowserWindow 与纯绿目标 WebContentsView（sandbox:true / contextIsolation:true / nodeIntegration:false），
 * 在 0×0 挂载、负坐标挂载、375×812 移动视口与 clip、滚动偏移页面、宿主最小化、可见 400×300、
 * Page.startScreencast（配合 invalidate compositor nudge）与摘除视图下，直接解码捕获图像中心像素，校验目标页像素真实性。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IS_ELECTRON_CHILD = process.argv.includes('--electron-child');

if (!IS_ELECTRON_CHILD) {
  const electronBin = join(
    ROOT,
    'node_modules',
    'electron',
    'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron',
  );
  const userDataDir = mkdtempSync(join(tmpdir(), 'cs-wcv-verify-'));
  try {
    const args = [
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      `--user-data-dir=${userDataDir}`,
      fileURLToPath(import.meta.url),
      '--electron-child',
    ];
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const res = spawnSync(electronBin, args, {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 45_000,
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.error) throw res.error;
    process.exit(res.status ?? 1);
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

const { app, BrowserWindow, WebContentsView, nativeImage } = await import('electron');
app.on('window-all-closed', (e) => e.preventDefault());

function colorPageUrl(hex) {
  const html = `<!doctype html><html style="background:${hex};margin:0;width:100%;height:100%"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="background:${hex};margin:0;width:100%;height:100%"></body></html>`;
  return `data:text/html,${encodeURIComponent(html)}`;
}

function scrolledPageUrl() {
  const html =
    '<html style="margin:0"><body style="margin:0">' +
    '<div style="height:1000px;background:#00ff00"></div>' +
    '<div style="height:1400px;background:#0000ff"></div>' +
    '</body></html>';
  return `data:text/html,${encodeURIComponent(html)}`;
}

function decodeCenterPixel(base64) {
  const img = nativeImage.createFromBuffer(Buffer.from(base64, 'base64'));
  const size = img.getSize();
  if (size.width <= 0 || size.height <= 0) {
    throw new Error(`empty decoded image (${size.width}x${size.height})`);
  }
  const bmp = img.toBitmap();
  const cx = Math.floor(size.width / 2);
  const cy = Math.floor(size.height / 2);
  const off = (cy * size.width + cx) * 4;
  return {
    width: size.width,
    height: size.height,
    bgra: [bmp[off], bmp[off + 1], bmp[off + 2], bmp[off + 3]],
  };
}

function matchesBgra(actual, expected, tolerance = 12) {
  return (
    Math.abs(actual[0] - expected[0]) <= tolerance &&
    Math.abs(actual[1] - expected[1]) <= tolerance &&
    Math.abs(actual[2] - expected[2]) <= tolerance &&
    Math.abs(actual[3] - expected[3]) <= tolerance
  );
}

const GREEN = [0, 255, 0, 255];
const BLUE = [255, 0, 0, 255];
const YELLOW = [0, 255, 255, 255];
const RED = [0, 0, 255, 255];

async function captureWithNudge(view, params, timeoutMs = 4_000) {
  let settled = false;
  let timer;
  const nudge = params.fromSurface !== false
    ? setTimeout(() => {
        if (!settled && !view.webContents.isDestroyed()) {
          try {
            view.webContents.invalidate();
          } catch {
            /* ignore */
          }
        }
      }, 20)
    : undefined;
  try {
    return await Promise.race([
      view.webContents.debugger.sendCommand('Page.captureScreenshot', params),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`CAPTURE_TIMEOUT after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    settled = true;
    if (nudge !== undefined) clearTimeout(nudge);
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function applyEmulation(view, width, height, mobile) {
  view.webContents.enableDeviceEmulation({
    screenPosition: mobile ? 'mobile' : 'desktop',
    screenSize: { width, height },
    viewSize: { width, height },
    deviceScaleFactor: 1,
    viewPosition: { x: 0, y: 0 },
    scale: 1,
  });
  await view.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile,
    screenWidth: width,
    screenHeight: height,
  });
}

async function runProbe() {
  const win = new BrowserWindow({
    width: 800,
    height: 600,
    show: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  await win.loadURL(colorPageUrl('#ff0000'));
  await new Promise((r) => setTimeout(r, 150));

  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  view.webContents.setBackgroundThrottling(false);
  await view.webContents.loadURL(colorPageUrl('#00ff00'));
  view.webContents.debugger.attach('1.3');

  const results = {};
  const failures = [];

  const capture = async (name, params, expectSize, expectBgra = GREEN) => {
    try {
      const res = await captureWithNudge(view, params, 4_000);
      const px = decodeCenterPixel(res.data);
      results[name] = px;
      if (expectSize && (px.width !== expectSize.width || px.height !== expectSize.height)) {
        failures.push(`${name}: expected size ${expectSize.width}x${expectSize.height}, got ${px.width}x${px.height}`);
      }
      if (!matchesBgra(px.bgra, expectBgra, 12)) {
        failures.push(`${name}: expected target BGRA ~${JSON.stringify(expectBgra)}, got ${JSON.stringify(px.bgra)}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results[name] = { error: message };
      failures.push(`${name}: ${message}`);
    }
  };

  // 1. 0,0,0x0 mounted + 1440x900
  await applyEmulation(view, 1440, 900, false);
  await new Promise((r) => setTimeout(r, 150));
  await capture('mounted_0x0_1440x900_fromSurface_true', { format: 'png', fromSurface: true }, { width: 1440, height: 900 });
  try {
    const falseRes = await captureWithNudge(view, { format: 'png', fromSurface: false }, 2_000);
    const px = decodeCenterPixel(falseRes.data);
    results.mounted_0x0_fromSurface_false_observation = {
      ...px,
      matchesHostRed: matchesBgra(px.bgra, RED, 12),
      matchesTargetGreen: matchesBgra(px.bgra, GREEN, 12),
    };
  } catch (err) {
    results.mounted_0x0_fromSurface_false_observation = {
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // 2. -10000,-10000,0x0 mounted + 1440x900
  view.setBounds({ x: -10000, y: -10000, width: 0, height: 0 });
  await new Promise((r) => setTimeout(r, 150));
  await capture('mounted_neg10000_1440x900_fromSurface_true', { format: 'png', fromSurface: true }, { width: 1440, height: 900 });

  // 3. 0,0,0x0 mounted + mobile 375x812 + beyond + clip
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  await applyEmulation(view, 375, 812, true);
  await new Promise((r) => setTimeout(r, 150));
  await capture('mounted_0x0_mobile_375x812_fromSurface_true', { format: 'png', fromSurface: true }, { width: 375, height: 812 });
  await capture(
    'mounted_0x0_mobile_375x812_beyond_fromSurface_true',
    { format: 'png', fromSurface: true, captureBeyondViewport: true },
    { width: 375, height: 812 },
  );
  await capture(
    'mounted_0x0_mobile_375x812_clip_fromSurface_true',
    { format: 'png', fromSurface: true, clip: { x: 10, y: 10, width: 200, height: 150, scale: 1 } },
    { width: 200, height: 150 },
  );

  // 4. Scrolled page at y=1200 on 0x0 mounted view -> must capture scrolled BLUE viewport
  await view.webContents.loadURL(scrolledPageUrl());
  await applyEmulation(view, 800, 600, false);
  await view.webContents.executeJavaScript('window.scrollTo(0, 1200);');
  await new Promise((r) => setTimeout(r, 150));
  await capture(
    'mounted_0x0_scrolled_y1200_fromSurface_true',
    { format: 'png', fromSurface: true },
    { width: 800, height: 600 },
    BLUE,
  );

  // 5. Minimized host window + 0x0 mounted view -> still captures GREEN target page
  await view.webContents.loadURL(colorPageUrl('#00ff00'));
  await applyEmulation(view, 1440, 900, false);
  win.minimize();
  await new Promise((r) => setTimeout(r, 250));
  await capture(
    'minimized_host_0x0_1440x900_fromSurface_true',
    { format: 'png', fromSurface: true },
    { width: 1440, height: 900 },
    GREEN,
  );
  win.restore();
  await new Promise((r) => setTimeout(r, 200));

  // 6. Visible 400x300
  view.webContents.disableDeviceEmulation();
  await view.webContents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
  view.setBounds({ x: 50, y: 50, width: 400, height: 300 });
  await new Promise((r) => setTimeout(r, 200));
  await capture('visible_400x300_fromSurface_true', { format: 'png', fromSurface: true }, { width: 400, height: 300 });

  // 7. Screencast on 0x0 mounted view: green initial -> host blue no contamination -> target yellow frame
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  await applyEmulation(view, 800, 600, false);
  await new Promise((r) => setTimeout(r, 150));

  const castFrames = [];
  const onDbgMsg = (_ev, method, params) => {
    if (method === 'Page.screencastFrame' && params?.data) {
      castFrames.push(decodeCenterPixel(params.data));
      if (params.sessionId !== undefined) {
        void view.webContents.debugger.sendCommand('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined);
      }
    }
  };
  view.webContents.debugger.on('message', onDbgMsg);
  await view.webContents.debugger.sendCommand('Page.startScreencast', {
    format: 'jpeg',
    quality: 80,
    maxWidth: 800,
    maxHeight: 600,
    everyNthFrame: 1,
  });
  try { view.webContents.invalidate(); } catch { /* ignore */ }
  const deadline1 = Date.now() + 3_000;
  while (castFrames.length === 0 && Date.now() < deadline1) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const initialCount = castFrames.length;
  await win.webContents.executeJavaScript('document.documentElement.style.background="#0000ff";document.body.style.background="#0000ff";');
  await new Promise((r) => setTimeout(r, 350));
  const afterHostCount = castFrames.length;
  await view.webContents.executeJavaScript('document.documentElement.style.background="#ffff00";document.body.style.background="#ffff00";');
  try { view.webContents.invalidate(); } catch { /* ignore */ }
  const deadline2 = Date.now() + 3_000;
  while (castFrames.length <= afterHostCount && Date.now() < deadline2) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await view.webContents.debugger.sendCommand('Page.stopScreencast').catch(() => undefined);
  view.webContents.debugger.off('message', onDbgMsg);

  results.screencast = {
    initialCount,
    afterHostCount,
    finalCount: castFrames.length,
    firstFrame: castFrames[0] ?? null,
    lastFrame: castFrames.at(-1) ?? null,
  };
  if (!castFrames[0] || !matchesBgra(castFrames[0].bgra, GREEN, 15)) {
    failures.push(`screencast first frame not green: ${JSON.stringify(castFrames[0])}`);
  }
  if (afterHostCount > initialCount) {
    for (let i = initialCount; i < afterHostCount; i++) {
      if (!matchesBgra(castFrames[i].bgra, GREEN, 15)) {
        failures.push(`screencast contaminated after host repaint: ${JSON.stringify(castFrames[i])}`);
      }
    }
  }
  const lastCast = castFrames.at(-1);
  if (!lastCast || !matchesBgra(lastCast.bgra, YELLOW, 15)) {
    failures.push(`screencast target yellow repaint not captured: ${JSON.stringify(lastCast)}`);
  }

  // 8. Detached view (removeChildView) must fail/timeout
  win.contentView.removeChildView(view);
  await new Promise((r) => setTimeout(r, 150));
  let detachedTimedOutOrFailed = false;
  try {
    const detRes = await captureWithNudge(view, { format: 'png', fromSurface: true }, 1_500);
    results.detached_fromSurface_true = detRes?.data ? decodeCenterPixel(detRes.data) : detRes;
  } catch (err) {
    detachedTimedOutOrFailed = true;
    results.detached_fromSurface_true = { error: err instanceof Error ? err.message : String(err) };
  }
  if (!detachedTimedOutOrFailed) {
    failures.push(`detached_fromSurface_true unexpectedly succeeded: ${JSON.stringify(results.detached_fromSurface_true)}`);
  }

  try {
    win.destroy();
  } catch {
    /* ignore */
  }
  console.log(JSON.stringify({ platform: process.platform, electron: process.versions.electron, chrome: process.versions.chrome, results, failures }, null, 2));
  app.exit(failures.length > 0 ? 1 : 0);
}

app.whenReady().then(runProbe).catch((err) => {
  console.error(err);
  app.exit(1);
});
