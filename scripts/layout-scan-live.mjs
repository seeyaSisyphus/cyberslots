#!/usr/bin/env node
/**
 * layout-scan-live — 活体 Electron 开发主窗 CDP 几何扫描器（Tier 3 自检）。
 *
 * 为什么走 CDP 直连而非普通浏览器打开 Vite URL：
 *   桌面渲染层强依赖 Electron preload 注入的 `window.cyberslots`（704 处调用），
 *   在普通 Chrome/内置浏览器打开 `localhost:7777` 会首帧同步崩溃白屏。
 *   通过 `CS_DEV_CDP_PORT=9222 npm run dev` 启用开发态 opt-in CDP 后，本脚本用仓库已有的
 *   `playwright-core` `connectOverCDP` 直连真实 Electron 主窗，零 mock 扫描当前可见界面，
 *   输出按公理分组的违规清单，并在存在违规（或 `--screenshot`）时向 `.dev/` 产出红框标注截图。
 *
 * 用法：
 *   node scripts/layout-scan-live.mjs [--port 9222] [--selector <css>] [--url <substr>] [--json] [--screenshot]
 *   node scripts/layout-scan-live.mjs --selftest
 *
 * 退出码：0 零违规 / 1 发现几何违规或陈旧豁免 / 2 CDP 不可达或用法错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildInjectableLintScript, buildOverlayHighlightScript, TOLERANCE_PX } from './lib/layoutLintCore.mjs';
import { isDirectExecution } from './module-main.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export function parseLiveScanArgs(argv = []) {
  let port = Number(process.env.CS_DEV_CDP_PORT || 9222);
  let selector = null;
  let urlFilter = null;
  let json = false;
  let screenshot = false;
  let selftest = false;
  let missingFlag = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--screenshot') screenshot = true;
    else if (a === '--selftest') selftest = true;
    else if (a === '--port') {
      if (i + 1 >= argv.length) {
        missingFlag = '--port';
        break;
      }
      port = Number(argv[++i]);
    } else if (a.startsWith('--port=')) {
      port = Number(a.slice('--port='.length));
    } else if (a === '--selector') {
      if (i + 1 >= argv.length) {
        missingFlag = '--selector';
        break;
      }
      selector = argv[++i];
    } else if (a.startsWith('--selector=')) {
      selector = a.slice('--selector='.length);
    } else if (a === '--url') {
      if (i + 1 >= argv.length) {
        missingFlag = '--url';
        break;
      }
      urlFilter = argv[++i];
    } else if (a.startsWith('--url=')) {
      urlFilter = a.slice('--url='.length);
    }
  }
  const validPort = Number.isSafeInteger(port) && port >= 1024 && port <= 65535;
  return { port: validPort && !missingFlag ? port : null, missingFlag, selector, urlFilter, json, screenshot, selftest };
}

/** 选出最可能为 CyberSlots 桌面主渲染窗口的 CDP 页面（绝不回落 devtools/内部页）。 */
export function selectTargetPage(pages, urlFilter = null) {
  const candidates = (pages || []).filter((p) => {
    const u = typeof p.url === 'function' ? p.url() : String(p.url || '');
    return (
      u &&
      !u.startsWith('devtools://') &&
      !u.startsWith('chrome-extension://') &&
      !u.startsWith('chrome://') &&
      !u.startsWith('edge://') &&
      u !== 'about:blank'
    );
  });
  if (candidates.length === 0) return null;
  const isAppPage = (u) =>
    (u.startsWith('file://') || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(u)) &&
    !u.includes('popup.html') &&
    !u.startsWith('devtools://') &&
    !u.startsWith('chrome') &&
    !u.startsWith('edge');
  if (urlFilter) {
    return (
      candidates.find((p) => {
        const u = typeof p.url === 'function' ? p.url() : String(p.url || '');
        return isAppPage(u) && u.includes(urlFilter);
      }) || null
    );
  }
  return candidates.find((p) => isAppPage(typeof p.url === 'function' ? p.url() : String(p.url || ''))) || null;
}

export function formatReportSummary(result, meta = {}) {
  const byAxiom = new Map();
  for (const v of result.violations || []) {
    const key = v.axiom || 'OTHER';
    if (!byAxiom.has(key)) byAxiom.set(key, []);
    byAxiom.get(key).push(v);
  }
  const lines = [];
  lines.push(
    `[layout-scan-live] 扫描完成：元素 ${result.stats?.elementsScanned ?? 0} / 线 ${result.stats?.linesFound ?? 0} / 容差 ${result.stats?.tolerancePx ?? TOLERANCE_PX}px`,
  );
  if (meta.url) lines.push(`  目标页：${meta.url}`);
  if (meta.screenshotPath) lines.push(`  标注截图：${meta.screenshotPath}`);
  if (result.blind) {
    lines.push(`  结果：BLIND（${result.reason ?? 'unknown'} — 未据此判定通过）`);
    return lines.join('\n');
  }
  if (result.ok) {
    lines.push('  结果：OK（0 几何违规，0 陈旧豁免）');
    return lines.join('\n');
  }
  lines.push(`  结果：FAIL（违规 ${result.violations.length} 处，陈旧豁免 ${result.staleExemptions.length} 处）`);
  for (const [axiom, items] of byAxiom.entries()) {
    lines.push(`  ── 公理 ${axiom}（${items.length} 处）──`);
    for (const v of items) {
      lines.push(`    · [${v.rule}] ${v.element}: ${v.detail}`);
    }
  }
  for (const st of result.staleExemptions || []) {
    lines.push(`    · [stale-exemption] ${st.element}: ${st.detail}`);
  }
  return lines.join('\n');
}

function runSelftest() {
  const p1 = parseLiveScanArgs(['--port', '9333', '--selector', '#root', '--url', 'index.html', '--json', '--screenshot']);
  if (p1.port !== 9333 || p1.selector !== '#root' || p1.urlFilter !== 'index.html' || !p1.json || !p1.screenshot) {
    console.error('layout-scan-live --selftest: FAIL (parseLiveScanArgs 正常参数解析异常)');
    process.exit(1);
  }
  const pBad = parseLiveScanArgs(['--port=80']);
  if (pBad.port !== null) {
    console.error('layout-scan-live --selftest: FAIL (非法端口未拒收)');
    process.exit(1);
  }
  const pTrail = parseLiveScanArgs(['--port']);
  if (pTrail.port !== null || pTrail.missingFlag !== '--port') {
    console.error('layout-scan-live --selftest: FAIL (尾部缺值参数未拒收)');
    process.exit(1);
  }
  const picked = selectTargetPage([
    { url: 'devtools://devtools/bundled/inspector.html' },
    { url: 'https://example.com/' },
    { url: 'http://localhost:7777/popup.html' },
    { url: 'http://localhost:7777/' },
  ]);
  if (!picked || picked.url !== 'http://localhost:7777/') {
    console.error('layout-scan-live --selftest: FAIL (目标页筛选未优先主渲染页)');
    process.exit(1);
  }
  if (selectTargetPage([{ url: 'devtools://devtools/bundled/inspector.html' }]) !== null) {
    console.error('layout-scan-live --selftest: FAIL (不应回落到 devtools 页面)');
    process.exit(1);
  }
  if (
    selectTargetPage([
      { url: 'devtools://devtools/bundled/inspector.html' },
      { url: 'https://example.com/' },
      { url: 'http://localhost:7777/popup.html' },
    ]) !== null
  ) {
    console.error('layout-scan-live --selftest: FAIL (非 CyberSlots 页面不得作为回退目标)');
    process.exit(1);
  }
  if (selectTargetPage([{ url: 'https://example.com/' }], 'example.com') !== null) {
    console.error('layout-scan-live --selftest: FAIL (urlFilter 不得放宽到非应用页)');
    process.exit(1);
  }
  const inj = buildInjectableLintScript();
  const ov = buildOverlayHighlightScript([
    { rule: 'topbar-axis-drift', axiom: 'A3', rect: { left: 10, top: 20, width: 50, height: 30 }, detail: 'd' },
  ]);
  new Function(inj);
  new Function(ov);
  if (!inj.includes('__CS_LAYOUT_LINT__') || !ov.includes('__cs-layout-lint-overlay')) {
    console.error('layout-scan-live --selftest: FAIL (注入或叠加层脚本构造异常)');
    process.exit(1);
  }
  const summary = formatReportSummary({
    ok: false,
    violations: [{ rule: 'topbar-axis-drift', axiom: 'A3', element: 'div', detail: '偏差 2px' }],
    staleExemptions: [],
    stats: { elementsScanned: 10, linesFound: 2, tolerancePx: 0.5 },
  });
  if (!summary.includes('公理 A3') || !summary.includes('topbar-axis-drift')) {
    console.error('layout-scan-live --selftest: FAIL (摘要分组格式异常)');
    process.exit(1);
  }
  const blindSummary = formatReportSummary({ ok: false, blind: true, reason: 'document-not-visible', violations: [], staleExemptions: [], stats: {} });
  if (!blindSummary.includes('BLIND') || blindSummary.includes('FAIL')) {
    console.error('layout-scan-live --selftest: FAIL (blind 摘要口径异常)');
    process.exit(1);
  }
  console.log('layout-scan-live --selftest: OK（参数校验 + 目标页筛选 + 注入/叠加脚本 + 公理分组摘要正常）');
}

async function runLive(args) {
  if (args.missingFlag) {
    console.error(`[layout-scan-live] 参数 ${args.missingFlag} 缺少取值。`);
    return 2;
  }
  if (args.port === null) {
    console.error('[layout-scan-live] 无效端口号（需 1024..65535）。用法：node scripts/layout-scan-live.mjs --port 9222');
    return 2;
  }
  const { chromium } = await import('playwright-core');
  const endpoint = `http://127.0.0.1:${args.port}`;
  let browser;
  try {
    browser = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
  } catch (err) {
    console.error(`[layout-scan-live] 无法连接 CDP ${endpoint}：${err?.message || err}`);
    console.error('提示：请先以 `CS_DEV_CDP_PORT=9222 npm run dev` 启动开发态桌面端主窗再执行扫描。');
    return 2;
  }
  try {
    const pages = browser.contexts().flatMap((c) => c.pages());
    const target = selectTargetPage(pages, args.urlFilter);
    if (!target) {
      const seen = pages.map((p) => p.url()).join(', ') || '(none)';
      console.error(`[layout-scan-live] CDP 已连接但未找到可用渲染页（现有页：${seen}）。`);
      return 2;
    }

    await target.evaluate(buildInjectableLintScript());
    const zoomFactor = await target
      .evaluate(async () => {
        try {
          const value = await globalThis.cyberslots?.appZoomGet?.();
          return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
        } catch {
          return null;
        }
      })
      .catch(() => null);
    if (zoomFactor === null) {
      console.error('[layout-scan-live] 无法读取 appZoomGet，拒绝在未知缩放下判定布局（fail-closed）。');
      return 2;
    }
    const result = await target.evaluate(
      ({ sel, zoom }) => {
        const root = sel ? document.querySelector(sel) : document.body;
        if (!root) return { ok: false, error: `selector not found: ${sel}`, violations: [], staleExemptions: [], stats: {} };
        return window.__CS_LAYOUT_LINT__(root, { zoomFactor: zoom });
      },
      { sel: args.selector, zoom: zoomFactor },
    );
    if (result.error) {
      console.error(`[layout-scan-live] ${result.error}`);
      return 2;
    }

    let screenshotPath = null;
    if (!result.ok || args.screenshot) {
      const outDir = path.join(ROOT, '.dev', 'layout-scan');
      fs.mkdirSync(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      screenshotPath = path.join(outDir, `scan-${stamp}.png`);
      try {
        if (result.violations.length > 0) {
          await target.evaluate(buildOverlayHighlightScript(result.violations));
        }
        await target.screenshot({ path: screenshotPath });
      } finally {
        // 截完或异常后都立即清理叠加层，不污染活体开发页面
        if (result.violations.length > 0) {
          await target
            .evaluate(() => {
              const el = document.getElementById('__cs-layout-lint-overlay');
              if (el) el.remove();
            })
            .catch(() => {});
        }
      }
    }

    if (args.json) {
      console.log(JSON.stringify({ url: target.url(), screenshotPath, ...result }, null, 2));
    } else {
      console.log(formatReportSummary(result, { url: target.url(), screenshotPath }));
    }
    return result.blind ? 3 : result.ok ? 0 : 1;
  } finally {
    await browser.close().catch(() => {});
  }
}

if (isDirectExecution(import.meta.url)) {
  const args = parseLiveScanArgs(process.argv.slice(2));
  if (args.selftest) runSelftest();
  else {
    runLive(args).then(
      (code) => process.exit(code),
      (err) => {
        console.error('[layout-scan-live] 未捕获异常：', err);
        process.exit(2);
      },
    );
  }
}
