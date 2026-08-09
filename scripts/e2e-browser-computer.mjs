/**
 * e2e-browser-computer.mjs — browser use / computer use 端到端冒烟（Electron main 环境）。
 *
 * 运行：npx electron scripts/e2e-browser-computer.mjs
 *
 * 驱动方式（最薄路径）：
 *   脚本自身即 Electron 主进程入口，app ready 后用 esbuild 把
 *   src/main/browser/BrowserService.ts 与 src/main/computer/ComputerService.ts
 *   现场打包（packages external + @shared 别名）再 dynamic import —— 与
 *   scripts/e2e-agy-accounts.ts 的「esbuild + electron」模式同源，但一步到位。
 *
 * 覆盖（全程只读，绝不在真实屏幕执行 click/type/hotkey/launch）：
 *   Browser 侧：
 *     B0  kill switch：browserUse=false 时 execute 直接拒绝
 *     B1  ensure() 启动受管 Chrome（独立 profile）→ status running
 *     B2  HTTP 出口：endpoint.json 落盘 + GET /health 200
 *     B3  HTTP 出口：无 Bearer token → 401（鉴权 fail-closed）
 *     B4  navigate 白名单内（本地 127.0.0.1 测试页）→ read 级放行
 *     B5  navigate 白名单外 + 无审批上下文 → 拒绝且不跳转（fail-closed）
 *     B6  snapshot：AX 树文本含 uid= 与页面标记
 *     B7  find：命中标记的上下文行；无匹配时给非 error 提示
 *     B8  take_screenshot：JPEG data 非空
 *     B9  list_pages：含受管页
 *     B10 write(click) 无会话上下文 → 拒绝且审计 ok:false（不静默执行）
 *     B11 审批通道：隐藏窗口 attach → click 触发 permission.request
 *         （requestId 前缀 browser:）→ answerPermission reject → 拒绝
 *   Computer 侧：
 *     C0  kill switch：computerUse=false 时 execute 直接拒绝
 *     C1  ensure()：csc 编译/复用 sidecar.exe → status running
 *     C2  HTTP 出口：endpoint.json + /health + 401
 *     C3  tree：UIA 控件树管道行 id|window|control|name|x,y,w,h|metadata
 *     C4  screenshot：desktopCapturer JPEG 非空
 *     C5  write(click) 无会话上下文 → 拒绝且审计 ok:false
 *     C6  锁屏拒绝：lockResolver=true 时 write 直接 deny（含「锁屏」文案）
 *     C7  审批通道：requestId 前缀 computer: → answerPermission(false) → 拒绝
 *
 * 环境隔离：userData 指向 .dev/workdir/e2e-browser-computer/userdata（独立
 * profile、独立 sidecar 编译目录），不读写真实应用 userData；受管 Chrome 只
 * 打开脚本自建的 loopback 测试页；退出码非零表示有 FAIL。
 */

// Electron builtin 走 createRequire：ESM 命名导入 'electron' 会触发
// cjs-module-lexer 静态分析崩溃（cjsPreparseModuleExports undefined.exports），
// require('electron') 在 Electron 运行时直接返回 builtin，绕开该问题。
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { app, BrowserWindow } = createRequire(import.meta.url)('electron');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS_DIR = join(ROOT, 'scripts');
const WORKDIR = join(ROOT, '.dev', 'workdir', 'e2e-browser-computer');
const USERDATA = join(WORKDIR, 'userdata');
const BUNDLE_DIR = join(WORKDIR, 'bundle');
const REPORT_PATH = join(WORKDIR, 'report.json');
const OVERALL_TIMEOUT_MS = 300_000; // 含首次 csc 编译

mkdirSync(USERDATA, { recursive: true });

// ------------------------------------------------------------- 报告骨架
const results = [];
let passed = 0;
let failed = 0;
let skipped = 0;
function check(name, ok, detail = '') {
  results.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
  if (ok) {
    passed++;
    console.log(`[PASS] ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed++;
    console.log(`[FAIL] ${name}${detail ? ' — ' + detail : ''}`);
  }
}
function skip(name, why) {
  results.push({ name, status: 'SKIP', detail: why });
  skipped++;
  console.log(`[SKIP] ${name} — ${why}`);
}
const text = (r) => (r?.content?.[0]?.type === 'text' ? r.content[0].text : '');
const isErr = (r) => r?.isError === true;

// -------------------------------------------- 环境隔离（ready 前必须完成）
app.setPath('userData', USERDATA);

// ComputerHost.sourceDir() 以 app.getAppPath()/resources/computer-sidecar 找
// 侧车源码；单文件入口下 appPath = scripts/，补一个 junction 指向仓库 resources。
const RES_LINK = join(SCRIPTS_DIR, 'resources');
let resLinkCreated = false;
if (!existsSync(RES_LINK)) {
  symlinkSync(join(ROOT, 'resources'), RES_LINK, 'junction');
  resLinkCreated = true;
  console.log(`[setup] junction scripts/resources → resources（ComputerHost 源码定位）`);
}

process.on('unhandledRejection', (e) => {
  console.error('[e2e] unhandledRejection:', e);
  finish(1);
});

let finished = false;
// 模块级资源引用：任何退出路径都先停服务/杀子进程，避免僵尸 Chrome/sidecar。
const resources = { browser: undefined, computer: undefined, http: undefined, win: undefined };
async function finish(code, extra = {}) {
  if (finished) return;
  finished = true;
  console.log(`\n========== 清理 ==========`);
  try {
    await resources.browser?.stop().catch(() => undefined);
    await resources.computer?.stop().catch(() => undefined);
    if (resources.http) await new Promise((r) => resources.http.close(() => r()));
    resources.win?.destroy();
  } catch {
    /* 清理尽力而为 */
  }
  console.log(`\n========== 摘要 ==========`);
  console.log(`PASS=${passed} FAIL=${failed} SKIP=${skipped}`);
  const bugs = results.filter((r) => r.name.includes('源码bug') && r.status === 'PASS');
  if (bugs.length) {
    console.log(`\n========== 已知源码缺陷（复现确认，未改 src/） ==========`);
    for (const b of bugs) console.log(`  - ${b.name}\n    ${b.detail}`);
  }
  try {
    mkdirSync(WORKDIR, { recursive: true });
    writeFileSync(
      REPORT_PATH,
      JSON.stringify({ at: new Date().toISOString(), passed, failed, skipped, results, ...extra }, null, 2),
      'utf8',
    );
    console.log(`报告 → ${REPORT_PATH}`);
  } catch (e) {
    console.error('[e2e] 报告落盘失败:', e);
  }
  if (resLinkCreated) {
    try {
      rmSync(RES_LINK, { force: true });
    } catch {
      /* 忽略 */
    }
  }
  app.exit(code);
}

// ---------------------------------------------------------------- 主流程
async function main() {
  await app.whenReady();
  console.log(`[setup] appPath=${app.getAppPath()} userData=${app.getPath('userData')}`);

  // ---- 现场打包两个服务（packages external；仅 @shared 走别名内联）。
  // 'electron' 用 shim 转 createRequire：esbuild ESM 产物若保留
  // `import { app } from 'electron'` 命名导入，会同主入口一样触发
  // cjs-module-lexer 崩溃。
  const esbuild = await import('esbuild');
  mkdirSync(BUNDLE_DIR, { recursive: true });
  const electronShim = join(BUNDLE_DIR, 'electron-shim.mjs');
  writeFileSync(
    electronShim,
    `import { createRequire } from 'node:module';\n` +
      `const electron = createRequire(import.meta.url)('electron');\n` +
      `export const { app, BrowserWindow, desktopCapturer, screen, ipcMain, powerMonitor, shell, net } = electron;\n` +
      `export default electron;\n`,
    'utf8',
  );
  await esbuild.build({
    entryPoints: {
      BrowserService: join(ROOT, 'src/main/browser/BrowserService.ts'),
      ComputerService: join(ROOT, 'src/main/computer/ComputerService.ts'),
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    alias: { '@shared': join(ROOT, 'src/shared'), electron: electronShim },
    outdir: BUNDLE_DIR,
    outExtension: { '.js': '.mjs' },
    logLevel: 'silent',
  });
  const { BrowserService } = await import(pathToFileURL(join(BUNDLE_DIR, 'BrowserService.mjs')).href);
  const { ComputerService } = await import(pathToFileURL(join(BUNDLE_DIR, 'ComputerService.mjs')).href);
  console.log('[setup] 服务类打包并加载完成');

  // ---- settings 桩：只实现服务用到的 .get()；开关位可翻转
  const flags = { browserUse: false, computerUse: false };
  const settingsStub = {
    get: () => ({
      browserUse: flags.browserUse,
      computerUse: flags.computerUse,
      browserNavWhitelist: ['127.0.0.1', 'localhost'],
      claudeMcpConfig: '',
    }),
  };
  const browser = new BrowserService(settingsStub);
  const computer = new ComputerService(settingsStub);
  resources.browser = browser;
  resources.computer = computer;

  // ---- 隐藏窗口：审批通道的 WebContents 目标（只捕获 send，不投递），
  // 同时保证 desktopCapturer 在有窗口进程里可用。
  const win = new BrowserWindow({ show: false, width: 200, height: 200 });
  resources.win = win;
  const captured = [];
  win.webContents.send = (channel, payload) => captured.push({ channel, payload });
  // 注意：先不 attach —— B5/B10/C5 需要「无审批上下文」场景。

  // ---- 本地测试页（navigate 白名单内目标，离线可读）
  const BEACON = 'CYBERSLOTS_E2E_BEACON_青龙';
  const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><title>e2e 冒烟测试页</title></head>
<body><h1>${BEACON}</h1><p>browser use 冒烟专用页面</p>
<button id="the-button">冒烟按钮</button><input id="the-input" aria-label="冒烟输入框" /></body></html>`;
  const http = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(pageHtml);
  });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  resources.http = http;
  const localPort = http.address().port;
  const localUrl = `http://127.0.0.1:${localPort}/e2e`;
  console.log(`[setup] 本地测试页 ${localUrl}`);

  const endpointChecks = async (tag, mcpDirName) => {
    const epFile = join(USERDATA, mcpDirName, 'endpoint.json');
    if (!existsSync(epFile)) {
      check(`${tag} endpoint.json 落盘`, false, epFile);
      return 0;
    }
    const { port } = JSON.parse(readFileSync(epFile, 'utf8'));
    check(`${tag} endpoint.json 落盘`, port > 0, `port=${port}`);
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    const healthJson = await health.json();
    check(`${tag} GET /health`, health.status === 200 && healthJson.ok === true, `status=${health.status}`);
    const unauth = await fetch(`http://127.0.0.1:${port}/call`, { method: 'POST', body: '{}' });
    check(`${tag} /call 无 Bearer → 401`, unauth.status === 401, `status=${unauth.status}`);
    return port;
  };

  // ================================================================ Browser
  console.log('\n========== Browser 侧 ==========');

  // B0 kill switch
  const b0 = await browser.execute('', 'snapshot', {});
  check('B0 browserUse=false 时 execute 拒绝', isErr(b0) && text(b0).includes('未开启'), text(b0).slice(0, 60));

  flags.browserUse = true;

  // B1 ensure（src 互递归 bug 已修复：materializeMcpScript 直接 join(mcpDir())，
  // 不再经 mcpScriptPath 回路）——此处正向断言一次到位。
  const bState = await browser.ensure();
  check('B1 ensure() → status running', bState.status === 'running', `status=${bState.status}${bState.error ? ' err=' + bState.error : ''}`);

  // B2/B3 HTTP 出口
  await endpointChecks('B2/B3 browser', 'browser-mcp');

  if (bState.status === 'running') {
    // B4 白名单内导航（read 级放行，不触发审批）
    const nav = await browser.execute('e2e', 'navigate_page', { url: localUrl });
    const st4 = browser.getState();
    check(
      'B4 navigate 白名单内放行',
      !isErr(nav) && (st4.pageUrl ?? '').includes('127.0.0.1'),
      text(nav).slice(0, 80),
    );

    // B5 白名单外导航 fail-closed（此刻未 attach 审批目标 → 无上下文直接拒绝）
    const navOut = await browser.execute('e2e', 'navigate_page', { url: 'http://example.com/' });
    const st5 = browser.getState();
    check(
      'B5 navigate 白名单外 fail-closed',
      isErr(navOut) && text(navOut).includes('拒绝') && (st5.pageUrl ?? '').includes('127.0.0.1'),
      `${text(navOut).slice(0, 60)}；pageUrl 未变=${(st5.pageUrl ?? '').includes('127.0.0.1')}`,
    );

    // B6 snapshot（全文落盘为证据文件）
    const snap = await browser.execute('e2e', 'snapshot', {});
    const snapText = text(snap);
    const snapFile = join(WORKDIR, 'snapshot-evidence.txt');
    writeFileSync(snapFile, snapText, 'utf8');
    check(
      'B6a snapshot AX 树渲染（角色/名称/标记）',
      !isErr(snap) && snapText.includes('RootWebArea') && snapText.includes(BEACON) && snapText.includes('button'),
      `len=${snapText.length}；全文 → ${snapFile}`,
    );
    // B6b uid 回指可用性（src bug 已修复：collectDomInfo 根节点缺 frameId 时
    // 回落主帧 loaderId）——正向断言快照含 uid=。
    check(
      'B6b snapshot uid 分配（uid= 存在于快照文本）',
      snapText.includes('uid='),
      snapText.includes('uid=') ? 'uid= 已出现' : '快照全文无 uid=（回归！）',
    );

    // B7 find 命中 + 未命中
    const found = await browser.execute('e2e', 'find', { query: BEACON });
    check('B7 find 命中标记上下文行', !isErr(found) && text(found).includes(BEACON), text(found).split('\n')[0]?.slice(0, 100));
    const miss = await browser.execute('e2e', 'find', { query: 'NO_SUCH_STRING_zzz' });
    check('B7b find 未命中给非 error 提示', !isErr(miss) && text(miss).includes('无匹配'), text(miss).slice(0, 60));

    // B8 screenshot
    const shot = await browser.execute('e2e', 'take_screenshot', {});
    const img = shot?.content?.[0];
    check(
      'B8 take_screenshot JPEG 非空',
      !isErr(shot) && img?.type === 'image' && img.data.length > 1000,
      `bytes(b64)=${img?.data?.length ?? 0}`,
    );

    // B9 list_pages
    const pages = await browser.execute('e2e', 'list_pages', {});
    check('B9 list_pages 含受管页', !isErr(pages) && text(pages).includes('127.0.0.1'), text(pages).slice(0, 120).replace(/\n/g, ' '));

    // B10 write 无会话上下文 → 拒绝且审计 ok:false
    const before = browser.getState().actions.length;
    const clickNoCtx = await browser.execute('', 'click', { selector: '#the-button' });
    const acts = browser.getState().actions;
    const lastAct = acts[0];
    check(
      'B10 click 无上下文 fail-closed',
      isErr(clickNoCtx) && text(clickNoCtx).includes('拒绝') && acts.length === before + 1 && lastAct?.ok === false,
      `${text(clickNoCtx).slice(0, 60)}；审计 ok=${lastAct?.ok}`,
    );

    // B11 审批通道：隐藏窗口 attach（send 只捕获不投递）→ reject
    browser.attach(win.webContents);

    const clickP = browser.execute('e2e-sess', 'click', { selector: '#the-button' });
    await new Promise((r) => setTimeout(r, 800)); // 等审批请求外发
    const reqEnv = captured.find((c) => c.payload?.event?.type === 'permission.request');
    const reqId = reqEnv?.payload?.event?.requestId ?? '';
    check(
      'B11 click 触发 permission.request（browser: 前缀）',
      reqId.startsWith('browser:') && reqEnv.payload.event.origin === 'browser',
      `requestId=${reqId.slice(0, 20)}…`,
    );
    browser.answerPermission(reqId, 'reject');
    const clickRes = await clickP;
    check('B11b 审批拒绝后 click 未执行', isErr(clickRes) && text(clickRes).includes('拒绝'), text(clickRes).slice(0, 60));

    // B12 手关受管 Chrome（模拟用户点窗口 X 关掉整个浏览器）→ exit 钩子状态
    // 同步 + 下一次工具调用自动重拉（线上事故场景回归）。只杀 e2e 隔离 profile
    // 的 chrome 进程（命令行含 e2e 目录特征），不碰其他 Chrome。
    try {
      execFileSync('powershell', ['-NoProfile', '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*e2e-browser-computer*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
      ], { stdio: 'pipe' });
    } catch { /* best effort */ }
    await new Promise((r) => setTimeout(r, 1500)); // 等 exit 钩子投递
    const stGone = browser.getState();
    check('B12 手关 Chrome 后状态同步 off（exit 钩子）', stGone.status === 'off', `status=${stGone.status}`);
    const relaunch = await browser.execute('e2e', 'list_pages', {});
    check('B12b 下一次调用自动重拉 Chrome 并执行成功', !isErr(relaunch), text(relaunch).split('\n')[0]?.slice(0, 60) ?? '');
  } else {
    for (const n of ['B2~B11 依赖 running，跳过']) skip(n, bState.error ?? 'ensure 失败');
  }

  // ================================================================ Computer
  console.log('\n========== Computer 侧 ==========');

  const c0 = await computer.execute('', 'screenshot', {});
  check('C0 computerUse=false 时 execute 拒绝', isErr(c0) && text(c0).includes('未开启'), text(c0).slice(0, 60));

  flags.computerUse = true;

  const cState = await computer.ensure();
  check('C1 ensure() → status running', cState.status === 'running', `status=${cState.status}${cState.error ? ' err=' + cState.error : ''}`);
  const sidecarExe = join(USERDATA, 'computer-sidecar', 'sidecar.exe');
  check('C1b sidecar.exe 已编译到隔离 userData', existsSync(sidecarExe), sidecarExe);

  await endpointChecks('C2 computer', 'computer-mcp');

  if (cState.status === 'running') {
    // C3 tree
    const tree = await computer.execute('e2e', 'tree', {});
    const treeText = text(tree);
    const pipeLine = treeText.split('\n').find((l) => /^\d+\|[^|]*\|[^|]+\|/.test(l));
    check(
      'C3 tree 管道行格式 id|window|control|…',
      !isErr(tree) && !!pipeLine,
      pipeLine ? `样例: ${pipeLine.slice(0, 110)}` : `len=${treeText.length} 无前匹配行`,
    );

    // C4 screenshot（desktopCapturer）。环境豁免：本冒烟运行在 RDP 会话，
    // 屏幕抓取被系统级拒绝（desktopCapturer 缩略图恒空 + GDI CopyFromScreen
    // 同样「句柄无效」）—— 此形态下服务优雅报错即视为环境受限 SKIP，
    // 其余报错形态仍按 FAIL。
    const cShot = await computer.execute('e2e', 'screenshot', {});
    const cImg = cShot?.content?.[0];
    if (isErr(cShot) && text(cShot).includes('截图源')) {
      skip('C4 screenshot JPEG 非空', `环境受限（RDP 会话屏幕抓取被系统拒绝）：${text(cShot).slice(0, 40)}`);
    } else {
      check(
        'C4 screenshot JPEG 非空',
        !isErr(cShot) && cImg?.type === 'image' && cImg.data.length > 1000,
        `bytes(b64)=${cImg?.data?.length ?? 0}`,
      );
    }

    // C5 write 无上下文 → 拒绝
    const clickNoCtx = await computer.execute('', 'click', { x: 0, y: 0 });
    const cActs = computer.getState().actions;
    check(
      'C5 click 无上下文 fail-closed',
      isErr(clickNoCtx) && text(clickNoCtx).includes('拒绝') && cActs[0]?.ok === false,
      `${text(clickNoCtx).slice(0, 60)}；审计 ok=${cActs[0]?.ok}`,
    );

    // C6 锁屏拒绝
    computer.setLockResolver(() => true);
    const locked = await computer.execute('e2e-sess', 'click', { x: 0, y: 0 });
    computer.setLockResolver(() => false);
    check('C6 锁屏下 write 直接拒绝', isErr(locked) && text(locked).includes('锁屏'), text(locked).slice(0, 80));
    check('C6b 锁屏状态反映在 getState().locked 之后已复位', computer.getState().locked === false, '');

    // C7 审批通道：前缀 computer: → answerPermission(false) 拒绝
    computer.attach(win.webContents);
    const cCapturedRef = captured.length;
    const clickP = computer.execute('e2e-sess', 'click', { x: 0, y: 0 });
    await new Promise((r) => setTimeout(r, 800));
    const reqEnv = captured.slice(cCapturedRef).find((c) => c.payload?.event?.type === 'permission.request');
    const reqId = reqEnv?.payload?.event?.requestId ?? '';
    check(
      'C7 click 触发 permission.request（computer: 前缀）',
      reqId.startsWith('computer:') && reqEnv.payload.event.origin === 'computer',
      `requestId=${reqId.slice(0, 22)}…`,
    );
    const routed = computer.answerPermission(reqId, false);
    const clickRes = await clickP;
    check(
      'C7b 审批拒绝路由生效且 click 未执行',
      routed === true && isErr(clickRes) && text(clickRes).includes('拒绝'),
      `routed=${routed} ${text(clickRes).slice(0, 50)}`,
    );
  } else {
    skip('C2~C7 依赖 running', cState.error ?? 'ensure 失败');
  }

  // ================================================================ 收尾
  // 真正的停服务/杀子进程在 finish() 里统一做（任何退出路径都覆盖）；
  // 这里只在停之前记录最终状态断言。
  await browser.stop();
  await computer.stop();
  check('cleanup 双服务 stop() 幂等', browser.getState().status === 'off' && computer.getState().status === 'off', '');

  await finish(failed > 0 ? 1 : 0);
}

const guard = setTimeout(() => {
  console.error(`[e2e] 整体超时 ${OVERALL_TIMEOUT_MS}ms`);
  finish(1);
}, OVERALL_TIMEOUT_MS);
guard.unref?.();

main().catch((e) => {
  console.error('[e2e] main 异常:', e);
  finish(1);
});
