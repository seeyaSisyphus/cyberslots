// 回归探针：headed Chrome 窗口最小化后 page.screenshot（fromSurface 默认 true）
// 必挂起超时，直连 CDP fromSurface:false 离屏捕获仍可出图 —— BrowserService.captureJpeg
// 的离屏兜底即据此设计。2026-08-13 实测：--disable-features=CalculateNativeWinOcclusion
// 对最小化场景无效（启动参数路线不采纳）。
// 跑法：node scripts/probe-screenshot-minimized.mjs（会短暂弹出并最小化一个测试 Chrome 窗口）。
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const EXE = String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function phase(label, extraArgs) {
  console.log(`\n=== ${label} ===`);
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-probe-'));
  const args = [
    `--remote-debugging-port=${port}`, '--remote-allow-origins=*', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble', '--hide-crash-restore-bubble',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    ...extraArgs, '--window-size=1280,800', 'about:blank',
  ];
  const child = spawn(EXE, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    let browser;
    for (let i = 0; i < 60; i++) {
      try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); break; } catch { await sleep(500); }
    }
    if (!browser) { console.log('connect FAILED'); return; }
    const ctx = browser.contexts()[0];
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto('data:text/html,<h1 style="font-size:80px">probe</h1>');
    // 1) 正常窗口基线
    try {
      const t0 = Date.now();
      await page.screenshot({ type: 'jpeg', quality: 60, timeout: 5000, animations: 'disabled' });
      console.log(`baseline(normal window) page.screenshot OK ${Date.now() - t0}ms`);
    } catch (e) { console.log('baseline FAILED:', String(e.message || e).split('\n')[0]); }
    // 2) 最小化窗口
    const browserSession = await browser.newBrowserCDPSession();
    const { windowId } = await browserSession.send('Browser.getWindowForTarget', { targetId: undefined }).catch(async () => {
      // 旧版需要 targetId：用 page 的 target
      const s = await ctx.newCDPSession(page);
      const info = await s.send('Target.getTargetInfo');
      return browserSession.send('Browser.getWindowForTarget', { targetId: info.targetInfo.targetId });
    });
    await browserSession.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    await sleep(1200);
    // 3) 最小化后 page.screenshot（fromSurface 默认 true）
    let hung = false;
    try {
      const t0 = Date.now();
      await page.screenshot({ type: 'jpeg', quality: 60, timeout: 5000, animations: 'disabled' });
      console.log(`minimized page.screenshot OK ${Date.now() - t0}ms`);
    } catch (e) {
      hung = true;
      console.log('minimized page.screenshot FAILED:', String(e.message || e).split('\n')[0]);
    }
    // 4) 同状态 fromSurface:false 直连 CDP
    try {
      const t0 = Date.now();
      const s = await ctx.newCDPSession(page);
      const res = await s.send('Page.captureScreenshot', { format: 'jpeg', quality: 60, fromSurface: false });
      console.log(`minimized CDP fromSurface:false OK ${Date.now() - t0}ms, bytes=${Buffer.from(res.data, 'base64').length}`);
      await s.detach();
    } catch (e) { console.log('minimized CDP fromSurface:false FAILED:', String(e.message || e).split('\n')[0]); }
    // 5) 恢复窗口
    await browserSession.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});
    console.log(`verdict: ${hung ? '复现挂起（fromSurface:true 最小化超时）' : '未复现（最小化也能截）'}`);
    await browser.close().catch(() => {});
  } finally {
    child.kill('SIGKILL');
    await sleep(1500); // 等 chrome 完全退出释放 profile 句柄
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

await phase('最小化窗口截图挂起复现 + 离屏兜底验证', []);
console.log('\ndone');
process.exit(0);
