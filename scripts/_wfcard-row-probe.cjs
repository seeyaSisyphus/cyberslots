/**
 * 手机端卡片「放大按钮上提标题行」像素实测（Electron 离屏渲染，dpr=1，358px 正文列复刻）。
 *
 * 判据分两组：
 *  ① 契约 375（用户 2026-10-07 裁决，沿用）—— 子代理行左缘零缩进：
 *     图标槽与阶段行箭头槽同列（残差 0.0px）、行尾不挂展开箭头。
 *  ② 契约 381（用户 2026-10-08 截图裁决）—— **放大按钮提到标题那行水平对齐，不占用第二行空间**：
 *     a. ⤢ 图标纵向中心与标题行中心同轴（残差 ≤ 1px）；
 *     b. ⤢ 热区底缘不得越过标题行底缘（即不再纵向贯穿到次行）；
 *     c. 次行（元数据 / 徽标行）右缘必须贯穿到行容器右缘 —— 比首行多出的那截正是省下的空间；
 *     d. 标题右缘不得越过 ⤢ 热区左缘（标题绝不钻到图标底下）。
 *
 * 为什么必须实测：jsdom 无排版引擎，`getBoundingClientRect` 恒为零 —— 这条判据只能在
 * Electron 离屏里按像素量（AGENTS.md 契约 9/10 同法）。
 *
 * 用法：
 *   node node_modules/electron/cli.js scripts/_wfcard-row-probe.cjs
 *   node node_modules/electron/cli.js scripts/_wfcard-row-probe.cjs --revert   # 可失败性自检
 *
 * `--revert` 在**活 DOM** 上复刻修复前标记（列表容器加回导轨缩进、行按钮加回 `px-2`、
 * 行尾插回 chevR、⤢ 改回 `alignSelf: stretch` 的弹性子项），用内联样式而非类名 ——
 * 不依赖 Tailwind 是否仍生成该工具类，判据必须转红。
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

/**
 * 定位探针关心的盒。
 * Workflow 卡：阶段箭头槽 / 子代理图标槽 / 子代理行按钮 / 首行 / 次行 / ⤢ 热区。
 * TaskCard：卡头按钮 / 标题行 / 徽标行 / ⤢ 热区。
 */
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
  // ⤢ 幽灵入口：与行按钮平级（行容器的直接子 button，带 aria-label）。
  const rowWrap = agentBtn.parentElement;
  const zoom = rowWrap && rowWrap.querySelector(':scope > button[aria-label]');

  // TaskCard：卡头按钮含标题文本（**注意它没有 aria-expanded** —— 整卡点击即展开，
  // 故须在全部 button 里按文本定位）；其父容器（flex items-stretch）里平级的 [role=button] 即 ⤢。
  const taskBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('子代理任务标题标记'));
  if (!taskBtn) return { error: 'task card header button not found' };
  const taskHead = taskBtn.parentElement;
  // 标题行/徽标行按**文本锚点**定位：`taskBtn` 自身也带 `min-w-0 flex-1`，
  // 用 `.min-w-0.flex-1 > div` 会命中它自己的直接子 div（= 两行的外层容器，高 42px），
  // 量出来的是两行合体，纵向判据会假红（实测踩过）。故锚定标题 span 再取父级。
  const taskTitleSpan = [...taskBtn.querySelectorAll('span')].find((s) => (s.textContent || '').includes('子代理任务标题标记'));
  const taskTitleRow = taskTitleSpan ? taskTitleSpan.parentElement : null;
  const taskMetaRow = taskTitleRow ? taskTitleRow.nextElementSibling : null;
  const taskZoom = taskHead && taskHead.querySelector(':scope > [role="button"]');

  window.__probe = {
    phaseBtn, agentBtn, phaseArrow, iconSlot, title, metaRow, scroller,
    rowWrap, zoom, taskBtn, taskHead, taskTitleRow, taskMetaRow, taskZoom,
  };
  return { ok: true, hasZoom: !!zoom, hasTaskZoom: !!taskZoom, hasTaskMeta: !!taskMetaRow };
})()`;

/** 量取几何：左缘残差、首行/次行右缘、⤢ 与标题行的纵向中心残差、标题可用宽度。 */
const MEASURE = `(() => {
 try {
  const P = window.__probe;
  /** 盒：接受 Element 或已取到的 DOMRect（两者都要用，统一入口防重复取 rect）。 */
  const box = (el) => {
    if (!el) return null;
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : el;
    return { left: +r.left.toFixed(2), right: +r.right.toFixed(2), top: +r.top.toFixed(2), bottom: +r.bottom.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2) };
  };
  /** 元素内首个 svg 的盒（⤢ 图标墨迹，而非热区）。 */
  const iconBox = (el) => (el ? box(el.querySelector('svg')) : null);
  const rectOf = (el) => (el ? el.getBoundingClientRect() : null);
  /** 内容右缘（border box 右缘 − 自身右内边距）—— 「让位」体现在内边距上，量 border box 看不出差别。 */
  const contentRightOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return +(r.right - parseFloat(getComputedStyle(el).paddingRight)).toFixed(2);
  };
  const scrollerRect = rectOf(P.scroller);
  const cs = getComputedStyle(P.scroller);
  const contentRight = scrollerRect.right - parseFloat(cs.paddingRight);
  const contentLeft = scrollerRect.left + parseFloat(cs.paddingLeft);
  const firstRow = P.agentBtn.firstElementChild;
  const rowWrapRect = rectOf(P.rowWrap);
  const titleRowRect = rectOf(firstRow);
  const metaRowRect = rectOf(P.metaRow);
  const zoomIcon = iconBox(P.zoom);
  const zoomRect = rectOf(P.zoom);
  const titleRect = rectOf(P.title);
  // 行按钮的内容右缘 = 该行「不被 ⤢ 占用的最大可用右缘」（次行应抵达此处）。
  const btnContentRight = contentRightOf(P.agentBtn);
  const firstRowContentRight = contentRightOf(firstRow);
  const metaContentRight = contentRightOf(P.metaRow);

  // TaskCard 量取
  const taskHeadRect = rectOf(P.taskHead);
  const taskTitleRect = rectOf(P.taskTitleRow);
  const taskMetaRect = rectOf(P.taskMetaRow);
  const taskZoomIcon = iconBox(P.taskZoom);
  const taskZoomRect = rectOf(P.taskZoom);
  const taskTitle = P.taskTitleRow ? P.taskTitleRow.querySelector('span') : null;
  const taskTitleRectEl = rectOf(taskTitle);
  const taskBtnContentRight = contentRightOf(P.taskBtn);
  const taskTitleContentRight = contentRightOf(P.taskTitleRow);
  const taskMetaContentRight = contentRightOf(P.taskMetaRow);

  return {
    contentLeft: +contentLeft.toFixed(2),
    contentRight: +contentRight.toFixed(2),
    phaseArrow: box(P.phaseArrow),
    iconSlot: box(P.iconSlot),
    title: box(P.title),
    titleScrollW: P.title.scrollWidth,
    titleClientW: P.title.clientWidth,
    titleTruncated: P.title.scrollWidth > P.title.clientWidth,
    rowWrap: box(P.rowWrap),
    titleRow: box(titleRowRect),
    metaRow: box(metaRowRect),
    zoomHot: box(zoomRect),
    zoomIcon,
    btnContentRight,
    firstRowContentRight,
    metaContentRight,
    // 首行让位（内容右缘到行按钮内容右缘的距离）—— 应 = ⤢ 热区宽
    firstRowClearance: +(btnContentRight - firstRowContentRight).toFixed(2),
    // 次行让位 —— 应 = 0（次行贯穿到最大可用右缘）
    metaClearance: metaContentRight === null ? null : +(btnContentRight - metaContentRight).toFixed(2),
    // ⤢ 图标中心与标题行中心的纵向残差
    zoomVsTitleCenter: zoomIcon && titleRowRect
      ? +(((zoomIcon.top + zoomIcon.bottom) / 2) - ((titleRowRect.top + titleRowRect.bottom) / 2)).toFixed(2)
      : null,
    // ⤢ 热区底缘 − 次行顶缘：> 0 表示纵向侵入次行（修复前形态）
    zoomIntrudesMetaRow: zoomRect && metaRowRect
      ? +(zoomRect.bottom - metaRowRect.top).toFixed(2)
      : null,
    // 标题内容右缘 − ⤢ 热区左缘：> 0 表示标题钻到图标底下
    titleVsZoomLeft: titleRect && zoomRect
      ? +(titleRect.right - zoomRect.left).toFixed(2)
      : null,
    chevronsInAgentRow: firstRow.querySelectorAll('svg[data-ic="chevR"], svg[data-ic="chevD"], path[d="m9 6 6 6-6 6"], path[d="m6 9 6 6 6-6"]').length,
    rightGap: +(contentRight - box(firstRow.lastElementChild).right).toFixed(2),

    // —— TaskCard ——
    task: {
      head: box(taskHeadRect),
      btn: box(P.taskBtn),
      titleRow: box(taskTitleRect),
      metaRow: box(taskMetaRect),
      zoomHot: box(taskZoomRect),
      zoomIcon: taskZoomIcon,
      title: box(taskTitleRectEl),
      titleTruncated: taskTitle ? taskTitle.scrollWidth > taskTitle.clientWidth : null,
      btnContentRight: taskBtnContentRight,
      titleRowContentRight: taskTitleContentRight,
      metaContentRight: taskMetaContentRight,
      titleClearance: taskTitleContentRight === null ? null : +(taskBtnContentRight - taskTitleContentRight).toFixed(2),
      metaClearance: taskMetaContentRight === null ? null : +(taskBtnContentRight - taskMetaContentRight).toFixed(2),
      zoomVsTitleCenter: taskZoomIcon && taskTitleRect
        ? +(((taskZoomIcon.top + taskZoomIcon.bottom) / 2) - ((taskTitleRect.top + taskTitleRect.bottom) / 2)).toFixed(2)
        : null,
      zoomIntrudesMetaRow: taskZoomRect && taskMetaRect
        ? +(taskZoomRect.bottom - taskMetaRect.top).toFixed(2)
        : null,
      titleVsZoomLeft: taskTitleRectEl && taskZoomRect
        ? +(taskTitleRectEl.right - taskZoomRect.left).toFixed(2)
        : null,
    },
  };
 } catch (e) { return { __throw: String((e && e.stack) || e) }; }
})()`;

/** 可失败性自检：在活 DOM 上复刻修复前标记（内联样式，不依赖 Tailwind 生成该工具类）。 */
const REVERT_DOM = `(() => {
  const P = window.__probe;
  // —— ① 契约 375 的修复前形态：导轨缩进 + 行内 px-2 + 行尾 chevR ——
  P.agentBtn.style.paddingLeft = '8px';
  const group = P.agentBtn.closest('.group');
  const listWrap = group && group.parentElement;
  if (!listWrap) return { error: 'list wrapper not found' };
  listWrap.style.marginLeft = '6px';
  listWrap.style.borderLeft = '2px solid var(--line)';
  listWrap.style.paddingLeft = '12px';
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
  P.agentBtn.firstElementChild.appendChild(chev);

  // —— ② 契约 381 的修复前形态：⤢ 改回纵向贯穿的弹性子项（alignSelf: stretch + px-2）——
  const revertZoom = (el) => {
    if (!el) return;
    el.style.position = 'static';
    el.style.top = 'auto';
    el.style.right = 'auto';
    el.style.height = 'auto';
    el.style.width = 'auto';
    el.style.padding = '0 8px';
    el.style.alignSelf = 'stretch';
    el.style.display = 'flex';
    el.style.alignItems = 'center';
    el.style.justifyContent = 'center';
  };
  revertZoom(P.zoom);
  revertZoom(P.taskZoom);
  // 首行右让位也一并撤回（修复前不存在，标题可用宽更窄）
  const firstRow = P.agentBtn.firstElementChild;
  firstRow.style.paddingRight = '0px';
  if (P.taskTitleRow) P.taskTitleRow.style.paddingRight = '0px';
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

  const win = new BrowserWindow({ width: 720, height: 1100, show: false, webPreferences: { offscreen: true } });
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
  if (after.__throw) {
    check('MEASURE 脚本执行成功', false, after.__throw);
    app.exit(1);
    return;
  }
  const shotAfter = path.join(WORK, 'after.png');
  fs.writeFileSync(shotAfter, (await win.webContents.capturePage()).toPNG());

  console.log('\n=== 交付态 ===');
  console.log('  Workflow: ' + JSON.stringify(after));
  console.log('  TaskCard: ' + JSON.stringify(after.task));

  // —— ① 契约 375：左缘零缩进 + 行尾无箭头 ——
  const deltaAfter = +(after.iconSlot.left - after.phaseArrow.left).toFixed(2);
  check(
    '① 子代理图标槽左缘与阶段行箭头槽同列（残差 0.0px）',
    Math.abs(deltaAfter) <= 0.5,
    `iconSlot.left=${after.iconSlot.left} phaseArrow.left=${after.phaseArrow.left} delta=${deltaAfter}`,
  );
  check('① 子代理行首行不得挂展开箭头', after.chevronsInAgentRow === 0, `chevrons=${after.chevronsInAgentRow}`);
  check(
    '① 图标槽左缘与内容区左缘同列（缩进彻底归零）',
    Math.abs(after.iconSlot.left - after.contentLeft) <= 0.5,
    `iconSlot.left=${after.iconSlot.left} contentLeft=${after.contentLeft}`,
  );

  // —— ② 契约 381：⤢ 上提标题行（Workflow 子代理行） ——
  check('② Workflow 行存在 ⤢ 幽灵入口', located.hasZoom === true, `hasZoom=${located.hasZoom}`);
  check(
    '② Workflow：⤢ 图标中心与标题行中心同轴（残差 ≤ 1px）',
    Math.abs(after.zoomVsTitleCenter) <= 1,
    `zoomIcon.center=${after.zoomIcon ? (after.zoomIcon.top + after.zoomIcon.bottom) / 2 : null} titleRow.center=${(after.titleRow.top + after.titleRow.bottom) / 2} delta=${after.zoomVsTitleCenter}`,
  );
  check(
    '② Workflow：⤢ 热区不纵向侵入次行（底缘不得越过次行顶缘）',
    after.zoomIntrudesMetaRow <= 0.5,
    `intrude=${after.zoomIntrudesMetaRow}px（>0 即侵占次行）`,
  );
  check(
    '② Workflow：次行贯穿到最大可用右缘（让位 = 0，首行让位不落到次行）',
    after.metaClearance !== null && Math.abs(after.metaClearance) <= 0.5,
    `metaClearance=${after.metaClearance} firstRowClearance=${after.firstRowClearance}`,
  );
  check(
    '② Workflow：次行内容右缘比首行多出 > 15px（= ⤢ 让位量，次行真正拿到空间）',
    after.metaContentRight - after.firstRowContentRight > 15,
    `次行内容右缘=${after.metaContentRight} 首行内容右缘=${after.firstRowContentRight} 净省=${+(after.metaContentRight - after.firstRowContentRight).toFixed(2)}px`,
  );
  check(
    '② Workflow：标题右缘不得越过 ⤢ 热区左缘（标题不钻图标底）',
    after.titleVsZoomLeft <= 0.5,
    `title.right − zoom.left = ${after.titleVsZoomLeft}px`,
  );
  check(
    '② Workflow：⤢ 热区 ≥ 28px 触控下限（契约 296/346）',
    after.zoomHot.width >= 28 && after.zoomHot.height >= 28,
    `hot=${after.zoomHot.width}×${after.zoomHot.height}`,
  );

  // —— ② 契约 381：TaskCard 卡头 ——
  check('② TaskCard 卡头存在 ⤢ 入口', located.hasTaskZoom === true, `hasTaskZoom=${located.hasTaskZoom}`);
  check('② TaskCard 卡头存在徽标次行', located.hasTaskMeta === true, `hasTaskMeta=${located.hasTaskMeta}`);
  check(
    '② TaskCard：⤢ 图标中心与标题行中心同轴（残差 ≤ 1px）',
    Math.abs(after.task.zoomVsTitleCenter) <= 1,
    `delta=${after.task.zoomVsTitleCenter}`,
  );
  check(
    '② TaskCard：⤢ 热区不纵向侵入徽标行（底缘不得越过徽标行顶缘）',
    after.task.zoomIntrudesMetaRow <= 0.5,
    `intrude=${after.task.zoomIntrudesMetaRow}px`,
  );
  check(
    '② TaskCard：徽标行贯穿到最大可用右缘（让位 = 0）',
    after.task.metaClearance !== null && Math.abs(after.task.metaClearance) <= 0.5,
    `metaClearance=${after.task.metaClearance} titleClearance=${after.task.titleClearance}`,
  );
  check(
    '② TaskCard：标题右缘不得越过 ⤢ 热区左缘',
    after.task.titleVsZoomLeft <= 0.5,
    `title.right − zoom.left = ${after.task.titleVsZoomLeft}px`,
  );

  console.log(
    `  见：Workflow 标题可用宽 ${after.title.width}px（截断=${after.titleTruncated}）· 次行净省 ${+(after.metaContentRight - after.firstRowContentRight).toFixed(2)}px`
      + ` / TaskCard 标题可用宽 ${after.task.title ? after.task.title.width : null}px（截断=${after.task.titleTruncated}）· 次行净省 ${+((after.task.metaContentRight ?? 0) - (after.task.titleRowContentRight ?? 0)).toFixed(2)}px`,
  );

  let before = null;
  if (REVERT) {
    const reverted = await win.webContents.executeJavaScript(REVERT_DOM);
    check('自检模式：修复前标记已在活 DOM 上复刻', reverted.ok === true, JSON.stringify(reverted));
    await new Promise((r) => setTimeout(r, 300));
    before = await win.webContents.executeJavaScript(MEASURE);
    const shotBefore = path.join(WORK, 'before.png');
    fs.writeFileSync(shotBefore, (await win.webContents.capturePage()).toPNG());
    console.log('\n=== 修复前标记（导轨缩进 + 行内 px-2 + 行尾 chevR + ⤢ 纵向贯穿）===');
    console.log('  Workflow: ' + JSON.stringify(before));
    console.log('  TaskCard: ' + JSON.stringify(before.task));
    const deltaBefore = +(before.iconSlot.left - before.phaseArrow.left).toFixed(2);
    check('自检 ①：缩进复刻后左缘判据必须转红（残差 28px）', Math.abs(deltaBefore) > 0.5, `delta=${deltaBefore}`);
    check('自检 ①：箭头复刻后「无行尾箭头」判据必须转红', before.chevronsInAgentRow > 0, `chevrons=${before.chevronsInAgentRow}`);
    check(
      '自检 ①：箭头 + 缩进确实吃掉标题宽度（复刻后标题可用宽必须变小）',
      before.title.width < after.title.width,
      `after=${after.title.width} before=${before.title.width} 省下=${+(after.title.width - before.title.width).toFixed(2)}px`,
    );
    check(
      '自检 ②：⤢ 改回弹性子项后「不侵入次行」判据必须转红（Workflow）',
      before.zoomIntrudesMetaRow > 0.5,
      `intrude=${before.zoomIntrudesMetaRow}px`,
    );
    check(
      '自检 ②：⤢ 改回弹性子项后「不侵入次行」判据必须转红（TaskCard）',
      before.task.zoomIntrudesMetaRow > 0.5,
      `intrude=${before.task.zoomIntrudesMetaRow}px`,
    );
    check(
      '自检 ②：⤢ 纵向贯穿确实吃掉次行宽度（复刻后次行让位必须变大）',
      before.metaClearance > (after.metaClearance ?? 0) + 20,
      `after=${after.metaClearance} before=${before.metaClearance} 省下=${+(before.metaClearance - (after.metaClearance ?? 0)).toFixed(2)}px`,
    );
    check(
      '自检 ②：⤢ 改回弹性子项后标题可用宽必须变小（首行让位被撤回）',
      before.task.title.width < after.task.title.width,
      `after=${after.task.title.width} before=${before.task.title.width}`,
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
