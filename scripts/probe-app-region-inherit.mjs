/**
 * Chromium 152 `-webkit-app-region` 继承性回归探针（Electron 44 升级引入）。
 *
 * 背景：Chromium 152（Electron 44 搭载）把 `window-drag` / `-webkit-app-region`
 * 改为**可继承属性**（third_party/blink css_properties.json5: window-drag { inherited: true }）。
 * 本程序主窗标题条用 `.drag { -webkit-app-region: drag }`；其下**内联渲染**的
 * `position: fixed` 浮层（未 portal 到 body）会继承 drag，命中测试区域便从
 * 「40px 标题条」膨胀为「整个窗口」——正文区被当成拖拽区，指针事件被拖窗口吃掉
 * （Electron 文档：draggable areas ignore all pointer events）。
 *
 * 本探针用与真实组件同构的 DOM（header.drag > div.relative > button + fixed overlay
 * + fixed panel）在**无边框窗口**（与主窗 titleBarStyle:'hidden' 同构，否则
 * Electron 会以「有原生边框」为由忽略拖拽区）中测量：
 *   ① 各元素的 `-webkit-app-region` 计算值（看是否继承）；
 *   ② ELECTRON_DEBUG_DRAGGABLE_REGIONS=1 下 Electron 报告的真实命中矩形。
 *
 * 用法：node scripts/probe-app-region-inherit.mjs
 * 退出码：0 = 探针跑通（结论见输出）；1 = 探针自身失败。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = join(ROOT, '.dev', 'tmp', 'app-region-probe');
mkdirSync(TMP, { recursive: true });

const HTML = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html,body { margin:0; padding:0; height:100%; background:#fff; }
  /* 与 src/renderer/src/styles/index.css 完全一致的三条规则 */
  .drag { -webkit-app-region: drag; }
  .drag button, .drag input, .drag select, .no-drag { -webkit-app-region: no-drag; }
  body > :not(#root) { -webkit-app-region: no-drag; }
  header.drag { height:40px; display:flex; align-items:center; justify-content:flex-end;
                background:#eee; }
  .panel { position:fixed; top:44px; right:8px; width:320px; height:200px;
           background:#fff; border:1px solid #999; }
  .overlay { position:fixed; inset:0; }
  #root { height:100%; }
  .body { height:400px; background:#f7f7f7; }
</style></head>
<body>
<div id="root">
  <header class="drag" id="header">
    <div class="relative">
      <button id="bell">bell</button>
      <!-- A/B 两套浮层：broken = 当前仓库修复前的形态；fixed = 修复后（带 no-drag） -->
      <div id="overlay-broken" class="overlay" style="display:none"></div>
      <div id="panel-broken" class="panel" style="display:none">broken</div>
      <div id="overlay-fixed" class="no-drag overlay">fixed</div>
      <div id="panel-fixed" class="no-drag panel">fixed</div>
    </div>
  </header>
  <div class="body" id="body">body area — should NOT be draggable</div>
</div>
<script>
  window.addEventListener('DOMContentLoaded', () => {
    const read = (id) => {
      const el = document.getElementById(id);
      return el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : '<missing>';
    };
    const report = {
      chrome: process.versions.chrome,
      electron: process.versions.electron,
      cssSupportsWindowDrag: (typeof CSS !== 'undefined' && CSS.supports)
        ? CSS.supports('window-drag', 'move') : null,
      broken: { overlay: read('overlay-broken'), panel: read('panel-broken') },
      fixed:  { overlay: read('overlay-fixed'),  panel: read('panel-fixed')  },
      header: read('header'), body: read('body'), bell: read('bell'),
    };
    console.log('PROBE_RESULT ' + JSON.stringify(report));
    // 让 Electron 先按「无 no-drag」形态算一次命中区，再切到修复形态算第二次。
    setTimeout(() => {
      document.getElementById('overlay-broken').style.display = 'block';
      document.getElementById('panel-broken').style.display = 'block';
      document.getElementById('overlay-fixed').style.display = 'none';
      document.getElementById('panel-fixed').style.display = 'none';
      console.log('PHASE_BROKEN');
    }, 1200);
    setTimeout(() => {
      document.getElementById('overlay-broken').style.display = 'none';
      document.getElementById('panel-broken').style.display = 'none';
      document.getElementById('overlay-fixed').style.display = 'block';
      document.getElementById('panel-fixed').style.display = 'block';
      console.log('PHASE_FIXED');
    }, 3000);
  });
</script>
</body></html>`;

const page = join(TMP, 'app-region.html');
writeFileSync(page, HTML, 'utf8');

const main = join(TMP, 'main.cjs');
writeFileSync(
  main,
  `const { app, BrowserWindow } = require('electron');
const { join } = require('node:path');
app.commandLine.appendSwitch('enable-logging');
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 900, height: 600,
    // 与主窗同构：无边框自绘标题条（有原生边框时 Electron 会忽略拖拽区）
    frame: false,
    show: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  win.loadFile(join(__dirname, 'app-region.html'));
});
app.on('window-all-closed', () => app.quit());
`,
  'utf8',
);

const electronBin = join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const stderrChunks = [];
const child = spawn(electronBin, [main], {
  cwd: ROOT,
  env: {
    ...process.env,
    ELECTRON_ENABLE_LOGGING: '1',
    ELECTRON_DEBUG_DRAGGABLE_REGIONS: '1',
    CS_USER_DATA_DIR: join(TMP, 'userdata'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let out = '';
child.stdout.on('data', (d) => {
  out += d.toString();
});
child.stderr.on('data', (d) => {
  const s = d.toString();
  out += s;
  stderrChunks.push(s);
});

setTimeout(() => {
  try {
    child.kill();
  } catch {
    /* already gone */
  }
  const m = /PROBE_RESULT (\{.*\})/.exec(out);
  if (!m) {
    console.error('[probe] 未取到探针结果；输出尾部：');
    console.error(out.split(/\r?\n/).slice(-25).join('\n'));
    process.exit(1);
  }
  const r = JSON.parse(m[1]);
  console.log(`[probe] Electron ${r.electron} / Chromium ${r.chrome}`);
  console.log(`[probe] CSS.supports('window-drag','move') = ${r.cssSupportsWindowDrag}`);
  console.log(`[probe] 标题条 .drag 自身     = ${r.header}`);
  console.log(`[probe] 正文区（应 none）     = ${r.body}`);
  console.log(`[probe] 按钮（.drag button）  = ${r.bell}`);
  console.log(`[probe] 修复前浮层 overlay    = ${r.broken.overlay}`);
  console.log(`[probe] 修复前浮层 panel      = ${r.broken.panel}`);
  console.log(`[probe] 修复后浮层 overlay    = ${r.fixed.overlay}`);
  console.log(`[probe] 修复后浮层 panel      = ${r.fixed.panel}`);

  // 按 PHASE_BROKEN / PHASE_FIXED 把 Electron 报的命中矩形分段。
  const lines = stderrChunks.join('').split(/\r?\n/);
  const rects = [];
  let phase = 'initial';
  for (const l of lines) {
    if (/PHASE_BROKEN/.test(l)) phase = 'broken';
    else if (/PHASE_FIXED/.test(l)) phase = 'fixed';
    const m2 = /hit-test region computed in [\d.]+ us: (\d+) rect\(s\), bounds ([^;]*)/.exec(l);
    if (m2) rects.push({ phase, count: m2[1], bounds: m2[2].trim() });
  }
  if (rects.length) {
    console.log('[probe] Electron 报告的拖拽命中区（按阶段）：');
    for (const x of rects) console.log(`   [${x.phase}] ${x.count} rect(s), bounds ${x.bounds}`);
  }

  const inherited = r.broken.overlay === 'drag' && r.broken.panel === 'drag';
  const fixedOk = r.fixed.overlay === 'no-drag' && r.fixed.panel === 'no-drag';
  console.log(
    inherited && fixedOk
      ? '[probe] 结论：回归成立（修复前浮层继承 drag）且 no-drag 修复有效'
      : inherited
        ? '[probe] 结论：回归成立，但 no-drag 未生效（需复查）'
        : '[probe] 结论：未观察到继承（无回归）',
  );
  setTimeout(() => process.exit(0), 300);
}, 6000);
