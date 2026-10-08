/**
 * 手机端 WorkflowCard「子代理行左缘」像素实测（Electron 离屏渲染，dpr=1，358px 正文列复刻）。
 *
 * 判据（用户 2026-10-07 裁决）：
 *   ① 子代理行首的 14px 状态图标槽（loading 图标所在槽）左缘，必须与**阶段行箭头槽**左缘
 *      同列 —— 残差 0.0px。此前「导轨 `ml-[6px]` + `border-l-2` + `pl-3`」再加行内 `px-2`
 *      共 28px 缩进，手机窄屏下把标题与元数据挤到右侧放不下。
 *   ② 子代理行尾不得再挂展开箭头（整行点击即展开），首行右缘因此再省 14px。
 *
 * 为什么必须实测：jsdom 无排版引擎，`getBoundingClientRect` 恒为零 —— 这条判据只能在
 * Electron 离屏里按像素量（AGENTS.md 契约 9/10 同法）。
 *
 * 用法：
 *   node node_modules/electron/cli.js scripts/_wfcard-row-probe.cjs
 *   node node_modules/electron/cli.js scripts/_wfcard-row-probe.cjs --revert   # 可失败性自检
 *
 * `--revert` 在**活 DOM** 上复刻修复前标记（列表容器加回导轨缩进、行按钮加回 `px-2`、
 * 行尾插回 chevR），用内联样式而非类名 —— 不依赖 Tailwind 是否仍生成该工具类，判据必须转红。
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { app, BrowserWindow } = require('electron');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.setPath('userData', path.join(app.getPath('temp'), 'cs-wfcard-row-probe'));

const ROOT = path.join(__dirname, '..');
const NODE = process.env.CS_PROBE_NODE || 'node';
const REVERT = process.argv.slice(2).includes('--revert');
/** 生成的 CSS/bundle/截图落 `.dev/`（仓库内唯一 gitignore 的脚本工作目录）。 */
const WORK = path.join(ROOT, '.dev', 'wfcard-row-probe');
let failures = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

/** 真实构建 CSS（mobile tailwind 配置 + 真实源）—— 与组件源码同一份口径。 */
function buildCss() {
  const out = path.join(WORK, 'index.css');
  execFileSync(
    NODE,
    [
      path.join(ROOT, 'node_modules', 'tailwindcss', 'lib', 'cli.js'),
      '-c', path.join(ROOT, 'mobile', 'tailwind.config.ts'),
      '-i', path.join(ROOT, 'mobile', 'src', 'styles', 'index.css'),
      '-o', out,
    ],
    { cwd: path.join(ROOT, 'mobile'), stdio: 'inherit' },
  );
  return out;
}

function buildBundle() {
  const out = path.join(WORK, 'probe.bundle.js');
  const esbuild = require(path.join(ROOT, 'node_modules', 'esbuild'));
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, '_wfcard-row-probe-entry.tsx')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    jsx: 'automatic',
    loader: { '.tsx': 'tsx', '.json': 'json' },
    define: { 'process.env.NODE_ENV': '"production"' },
    // 单一 React 副本：mobile/node_modules 也装了一份 react，mobile/src/** 的 import
    // 'react' 会解析到它；探针统一指到 mobile 副本（与组件真实运行路径一致）。
    alias: {
      '@shared': path.join(ROOT, 'src', 'shared'),
      react: path.join(ROOT, 'mobile', 'node_modules', 'react'),
      'react-dom': path.join(ROOT, 'mobile', 'node_modules', 'react-dom'),
    },
    outfile: out,
  });
  return out;
}

/** 定位探针关心的四个盒：阶段箭头槽 / 子代理图标槽 / 子代理行按钮 / 标题与元数据行。 */
const LOCATE = `(() => {
  const btns = [...document.querySelectorAll('button[aria-expanded]')];
  const phaseBtn = btns.find((b) => (b.textContent || '').includes('Scope 阶段'));
  const agentBtn = btns.find((b) => (b.textContent || '').includes('agent-标签标记'));
  if (!phaseBtn || !agentBtn) return { error: 'phase/agent button not found', n: btns.length };
  const phaseArrow = phaseBtn.children[0];
  const firstRow = agentBtn.firstElementChild;
  const iconSlot = firstRow && firstRow.firstElementChild;
  const title = firstRow && firstRow.children[1];
  const metaRow = agentBtn.children[1] || null;
  // 内容区滚动容器：卡内唯一 max-h-[380px] 的滚动盒。
  const scroller = [...document.querySelectorAll('div')].find((d) => (d.className || '').toString().includes('max-h-[380px]'));
  window.__probe = { phaseBtn, agentBtn, phaseArrow, iconSlot, title, metaRow, scroller };
  return { ok: true };
})()`;

/** 量取几何：左缘残差、首行右缘余量、标题可用宽度与是否被截断、元数据行是否溢出。 */
const MEASURE = `(() => {
  const { phaseBtn, agentBtn, phaseArrow, iconSlot, title, metaRow, scroller } = window.__probe;
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: +r.left.toFixed(2), right: +r.right.toFixed(2), width: +r.width.toFixed(2) }; };
  const scrollerRect = scroller.getBoundingClientRect();
  const cs = getComputedStyle(scroller);
  const contentRight = scrollerRect.right - parseFloat(cs.paddingRight);
  const contentLeft = scrollerRect.left + parseFloat(cs.paddingLeft);
  const firstRow = agentBtn.firstElementChild;
  const rowRect = firstRow.getBoundingClientRect();
  const lastChild = firstRow.lastElementChild;
  return {
    contentLeft: +contentLeft.toFixed(2),
    contentRight: +contentRight.toFixed(2),
    phaseArrow: box(phaseArrow),
    phaseBtn: box(phaseBtn),
    iconSlot: box(iconSlot),
    title: box(title),
    titleScrollW: title.scrollWidth,
    titleClientW: title.clientWidth,
    titleTruncated: title.scrollWidth > title.clientWidth,
    agentBtn: box(agentBtn),
    firstRowRight: +rowRect.right.toFixed(2),
    lastChildRight: +box(lastChild).right.toFixed(2),
    metaRow: metaRow ? box(metaRow) : null,
    metaOverflow: metaRow ? metaRow.scrollWidth - metaRow.clientWidth : null,
    chevronsInAgentRow: firstRow.querySelectorAll('svg[data-ic="chevR"], svg[data-ic="chevD"], path[d="m9 6 6 6-6 6"], path[d="m6 9 6 6 6-6"]').length,
    // 首行右缘到内容右缘的余量（箭头/内边距省下的空间直接体现在这里）
    rightGap: +(contentRight - box(lastChild).right).toFixed(2),
  };
})()`;

/** 可失败性自检：在活 DOM 上复刻修复前标记（内联样式，不依赖 Tailwind 生成该工具类）。 */
const REVERT_DOM = `(() => {
  const { agentBtn, title } = window.__probe;
  const firstRow = agentBtn.firstElementChild;
  // ① 行内左内边距 px-2（8px）
  agentBtn.style.paddingLeft = '8px';
  // ② 列表容器导轨缩进：ml-[6px] + border-l-2 + pl-3(12px) = 20px。
  //    取 group（agent 行容器）的直接父级 —— 阶段分组与列表容器都叫 space-y-1，
  //    用 closest 语义含糊，直接父级是无歧义的定位。
  const group = agentBtn.closest('.group');
  const listWrap = group && group.parentElement;
  if (!listWrap) return { error: 'list wrapper not found' };
  listWrap.style.marginLeft = '6px';
  listWrap.style.borderLeft = '2px solid var(--line)';
  listWrap.style.paddingLeft = '12px';
  // ③ 行尾展开箭头：chevR 10px + ml-1 4px
  const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chev.setAttribute('width', '10');
  chev.setAttribute('height', '10');
  chev.setAttribute('viewBox', '0 0 24 24');
  chev.setAttribute('fill', 'none');
  chev.setAttribute('stroke', 'currentColor');
  chev.setAttribute('data-ic', 'chevR');
  chev.style.marginLeft = '4px';
  chev.style.flexShrink = '0';
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', 'm9 6 6 6-6 6');
  chev.appendChild(p);
  firstRow.appendChild(chev);
  void title;
  return { ok: true };
})()`;

app.whenReady().then(async () => {
  fs.mkdirSync(WORK, { recursive: true });
  buildCss();
  buildBundle();

  const html = fs
    .readFileSync(path.join(__dirname, '_wfcard-row-probe.html'), 'utf8')
    .replace('__LATEST_CSS__', 'file:///' + path.join(WORK, 'index.css').replace(/\\/g, '/'))
    .replace('_wfcard-row-probe.bundle.js', 'probe.bundle.js');
  const page = path.join(WORK, 'index.html');
  fs.writeFileSync(page, html);

  const win = new BrowserWindow({ width: 720, height: 900, show: false, webPreferences: { offscreen: true } });
  const pageErrors = [];
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) pageErrors.push(String(message).slice(0, 300));
  });
  await win.loadFile(page);
  await win.webContents.executeJavaScript(`(() => {
    window.__probeErrors = [];
    window.addEventListener('error', (e) => window.__probeErrors.push('error: ' + (e.error && e.error.stack || e.message)));
    return 1;
  })()`);
  await win.webContents.executeJavaScript('document.fonts.ready.then(() => 1)');
  await new Promise((r) => setTimeout(r, 400));

  const located = await win.webContents.executeJavaScript(LOCATE);
  if (located.error) {
    check('探针定位到阶段行与子代理行', false, JSON.stringify(located));
    app.exit(1);
    return;
  }

  const after = await win.webContents.executeJavaScript(MEASURE);
  const shotAfter = path.join(WORK, 'after.png');
  fs.writeFileSync(shotAfter, (await win.webContents.capturePage()).toPNG());

  console.log('\n=== 交付态（零缩进 + 无行尾箭头）===');
  console.log('  ' + JSON.stringify(after));

  const deltaAfter = +(after.iconSlot.left - after.phaseArrow.left).toFixed(2);
  check(
    '子代理图标槽左缘与阶段行箭头槽同列（残差 0.0px）',
    Math.abs(deltaAfter) <= 0.5,
    `iconSlot.left=${after.iconSlot.left} phaseArrow.left=${after.phaseArrow.left} delta=${deltaAfter}`,
  );
  check(
    '子代理行首行不得挂展开箭头',
    after.chevronsInAgentRow === 0,
    `chevrons=${after.chevronsInAgentRow}`,
  );
  check(
    '图标槽左缘与内容区左缘同列（缩进彻底归零）',
    Math.abs(after.iconSlot.left - after.contentLeft) <= 0.5,
    `iconSlot.left=${after.iconSlot.left} contentLeft=${after.contentLeft}`,
  );
  console.log(
    `  见：标题可用宽 ${after.title.width}px（截断=${after.titleTruncated}）· 首行右缘余量 ${after.rightGap}px · 元数据行溢出 ${after.metaOverflow}px`,
  );

  let before = null;
  if (REVERT) {
    const reverted = await win.webContents.executeJavaScript(REVERT_DOM);
    check('自检模式：修复前标记已在活 DOM 上复刻', reverted.ok === true, JSON.stringify(reverted));
    await new Promise((r) => setTimeout(r, 300));
    before = await win.webContents.executeJavaScript(MEASURE);
    const shotBefore = path.join(WORK, 'before.png');
    fs.writeFileSync(shotBefore, (await win.webContents.capturePage()).toPNG());
    console.log('\n=== 修复前标记（导轨缩进 + 行内 px-2 + 行尾 chevR）===');
    console.log('  ' + JSON.stringify(before));
    const deltaBefore = +(before.iconSlot.left - before.phaseArrow.left).toFixed(2);
    check(
      '自检：缩进复刻后左缘判据必须转红（残差 28px）',
      Math.abs(deltaBefore) > 0.5,
      `delta=${deltaBefore}`,
    );
    check('自检：箭头复刻后「无行尾箭头」判据必须转红', before.chevronsInAgentRow > 0, `chevrons=${before.chevronsInAgentRow}`);
    check(
      '自检：箭头 + 缩进确实吃掉标题宽度（复刻后标题可用宽必须变小）',
      before.title.width < after.title.width,
      `after=${after.title.width} before=${before.title.width} 省下=${+(after.title.width - before.title.width).toFixed(2)}px`,
    );
  }

  const errs = await win.webContents.executeJavaScript('window.__probeErrors');
  const realErrs = [...errs, ...pageErrors].filter(
    (m) => !/Electron Security Warning|Content Security|unsafe-eval|electronjs\.org/.test(m),
  );
  check('渲染层无未捕获异常', realErrs.length === 0, JSON.stringify(realErrs));

  console.log(`\nscreenshots: ${shotAfter}${before ? ` / ${path.join(WORK, 'before.png')}` : ''}`);
  console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILED'}`);
  app.exit(failures === 0 ? 0 : 1);
}).catch((e) => {
  console.error(e);
  app.exit(1);
});
