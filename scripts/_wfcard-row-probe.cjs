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
  // 标题行/徽标行按**文本锚点**定位：taskBtn 自身也带 min-w-0 flex-1，
  // 用 .min-w-0.flex-1 > div 会命中它自己的直接子 div（= 两行的外层容器，高 42px），
  // 量出来的是两行合体，纵向判据会假红（实测踩过）。故锚定标题 span 再取父级。
  const taskTitleSpan = [...taskBtn.querySelectorAll('span')].find((s) => (s.textContent || '').includes('子代理任务标题标记'));
  const taskTitleRow = taskTitleSpan ? taskTitleSpan.parentElement : null;
  const taskMetaRow = taskTitleRow ? taskTitleRow.nextElementSibling : null;
  const taskZoom = taskHead && taskHead.querySelector(':scope > button[aria-label]');

  // —— TaskCard **无徽标行**形态（fixture #task2-root）：无 agentType / 无 model / 非后台 ⇒ 卡头
  //    没有第二行。契约 381 的「同轴」必须在这种形态下也成立（对抗审核 2026-10-09 逮出：
  //    此处曾因卡头 items-center 把 20px 标题块居中到 10px 起而偏 2px，已用 self-start 修掉）。
  const task2Btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('无徽标子代理标题标记'));
  if (!task2Btn) return { error: 'task2 (no-badge TaskCard) header button not found' };
  const task2Head = task2Btn.parentElement;
  const task2TitleSpan = [...task2Btn.querySelectorAll('span')].find((s) => (s.textContent || '').includes('无徽标子代理标题标记'));
  const task2TitleRow = task2TitleSpan ? task2TitleSpan.parentElement : null;
  const task2MetaRow = task2TitleRow ? task2TitleRow.nextElementSibling : null;
  const task2Zoom = task2Head && task2Head.querySelector(':scope > button[aria-label]');

  // —— fixture 自校验（对抗审核 A-F4）：定位器全是「位置/文本锚点」，卡片结构一变就可能静默
  //    指到别的盒（几何判据随即量错对象却照样绿）。故在此硬校验「量到的就是它」，不满足直接红。
  const anchorsOk =
    (title && (title.textContent || '').includes('agent-标签标记'))
    && (metaRow && (metaRow.textContent || '').includes('MiniMax-M3'))
    && (taskTitleSpan && (taskTitleSpan.textContent || '').includes('子代理任务标题标记'))
    && (task2TitleSpan && (task2TitleSpan.textContent || '').includes('无徽标子代理标题标记'))
    && !!zoom && !!taskZoom && !!task2Zoom;
  if (!anchorsOk) return { error: 'fixture anchor self-check failed（定位器指到了别的盒）' };

  window.__probe = {
    phaseBtn, agentBtn, phaseArrow, iconSlot, title, metaRow, scroller,
    rowWrap, zoom, taskBtn, taskHead, taskTitleRow, taskMetaRow, taskZoom,
    task2Btn, task2Head, task2TitleRow, task2MetaRow, task2Zoom,
  };
  return {
    ok: true,
    hasZoom: !!zoom,
    hasTaskZoom: !!taskZoom,
    hasTaskMeta: !!taskMetaRow,
    hasTask2Zoom: !!task2Zoom,
    hasTask2Meta: !!task2MetaRow,
  };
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
  // clientLeft/clientWidth 以实际 client box 为准，排除 scrollbar-gutter；border-box 的
  // rect.right 会把预留槽算进内容坐标，导致次行绝对基线多出真实 gutter。
  const scrollerClientLeft = scrollerRect.left + P.scroller.clientLeft;
  const scrollerClientRight = scrollerClientLeft + P.scroller.clientWidth;
  const borderRight = parseFloat(cs.borderRightWidth) || 0;
  const gutterPx = +(scrollerRect.right - scrollerClientRight - borderRight).toFixed(2);
  const contentRight = scrollerClientRight - parseFloat(cs.paddingRight);
  const contentLeft = scrollerClientLeft + parseFloat(cs.paddingLeft);
  const firstRow = P.agentBtn.firstElementChild;
  const rowWrapRect = rectOf(P.rowWrap);
  const titleRowRect = rectOf(firstRow);
  const metaRowRect = rectOf(P.metaRow);
  const zoomIcon = iconBox(P.zoom);
  const zoomRect = rectOf(P.zoom);
  const titleRect = rectOf(P.title);
  // 行按钮的内容右缘 = 该行「不被 ⤢ 占用的最大可用右缘」（次行应抵达此处）。
  // ⚠ 这是**相对量**：⤢ 回到弹性子项时行按钮会一起收窄 ⇒ 该字段在两态都读 0、对契约 381
  // 零鉴别力。要用它证明「次行拿回空间」，必须换算到**不随 ⤢ 移动的绝对基线**（卡片内容盒
  // 右缘 − 按钮自身右内边距），见下方 btnPadRight 与对应断言。
  const btnContentRight = contentRightOf(P.agentBtn);
  const firstRowContentRight = contentRightOf(firstRow);
  const metaContentRight = contentRightOf(P.metaRow);
  const btnPadRight = parseFloat(getComputedStyle(P.agentBtn).paddingRight);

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
  const taskBtnPadRight = parseFloat(getComputedStyle(P.taskBtn).paddingRight);

  // TaskCard **无徽标行**形态（fixture #task2-root）：契约 381 的「同轴」必须在没有第二行
  // 时也成立 —— 无徽标行时卡头内容高由 24px 图标圈决定，标题块若被 items-center 居中就会
  // 偏 2px（对抗审核 2026-10-09 逮出的真缺陷，已用 self-start 修掉，此 fixture 钉住它）。
  const t2TitleRect = rectOf(P.task2TitleRow);
  const t2ZoomRect = rectOf(P.task2Zoom);
  const t2ZoomIcon = iconBox(P.task2Zoom);
  const t2MetaRect = rectOf(P.task2MetaRow);
  const task2 = {
    hasMetaRow: !!P.task2MetaRow,
    hasZoom: !!P.task2Zoom,
    zoomHot: box(t2ZoomRect),
    titleRow: box(t2TitleRect),
    metaRow: box(t2MetaRect),
    titleRowContentRight: contentRightOf(P.task2TitleRow),
    btnContentRight: contentRightOf(P.task2Btn),
    zoomVsTitleCenter: t2ZoomIcon && t2TitleRect
      ? +(((t2ZoomIcon.top + t2ZoomIcon.bottom) / 2) - ((t2TitleRect.top + t2TitleRect.bottom) / 2)).toFixed(2)
      : null,
    zoomIntrudesMetaRow: t2ZoomRect && t2MetaRect
      ? +(t2ZoomRect.bottom - t2MetaRect.top).toFixed(2)
      : null,
  };

  return {
    contentLeft: +contentLeft.toFixed(2),
    contentRight: +contentRight.toFixed(2),
    gutterPx,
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
    // 行按钮自身右内边距：把上面的相对量换算到「卡片内容盒右缘」这条**绝对基线**时要用
    btnPadRight,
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
      btnPadRight: taskBtnPadRight,
    },

    // —— TaskCard 无徽标行形态（fixture #task2-root）——
    task2,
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

  // —— ② 契约 381 的修复前形态：⤢ 改回纵向贯穿的弹性子项（alignSelf: stretch）——
  // 左右内边距按**该卡修复前的真实值**分别复刻：Workflow 成员行是 px-2（8px），
  // TaskCard 卡头是 px-2.5（10px）。两处各写各的，别图省事共用 8px —— 复刻不保真
  // 会让「次行缩水多少」这条自检判据读数失真（每个自检都必须真的在量修复前形态）。
  // ⚠ 本块是模板字符串：注释里**严禁出现反引号**（会提前闭合模板串，整脚本语法错误）。
  const revertZoom = (el, padX) => {
    if (!el) return;
    el.style.position = 'static';
    el.style.top = 'auto';
    el.style.right = 'auto';
    el.style.height = 'auto';
    el.style.width = 'auto';
    el.style.padding = '0 ' + padX + 'px';
    el.style.alignSelf = 'stretch';
    el.style.display = 'flex';
    el.style.alignItems = 'center';
    el.style.justifyContent = 'center';
  };
  revertZoom(P.zoom, 8);
  revertZoom(P.taskZoom, 10);
  // 首行右让位也一并撤回（修复前不存在，标题可用宽更窄）
  const firstRow = P.agentBtn.firstElementChild;
  firstRow.style.paddingRight = '0px';
  if (P.taskTitleRow) P.taskTitleRow.style.paddingRight = '0px';
  // ⤢ 上提依赖「标题块顶对齐」这一前提：修复前没有 self-start，卡头 items-center 会把
  // **无徽标行**时的 20px 标题块居中（起点 10px）⇒ 标题行中心 20px、⤢ 中心 18px（偏 −2px）。
  // 一并撤回，供 #task2-root 的「同轴」自检复现该偏差（证明那条判据真的能红）。
  if (P.task2TitleRow && P.task2TitleRow.parentElement) P.task2TitleRow.parentElement.style.alignSelf = 'auto';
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
  // ⚠ 判据一律 fail-closed（对抗审核 A-F3）：`null <= 阈值` 在 JS 里恒真（null→0），
  //   任何「≤ 容差」式断言都必须先显式判 `!== null`，否则元素缺失时静默通过。
  check(
    '② Workflow：⤢ 图标中心与标题行中心同轴（残差 ≤ 1px）',
    after.zoomVsTitleCenter !== null && Math.abs(after.zoomVsTitleCenter) <= 1,
    `zoomIcon.center=${after.zoomIcon ? (after.zoomIcon.top + after.zoomIcon.bottom) / 2 : null} titleRow.center=${(after.titleRow.top + after.titleRow.bottom) / 2} delta=${after.zoomVsTitleCenter}`,
  );
  check(
    '② Workflow：⤢ 热区不纵向侵入次行（底缘不得越过次行顶缘）',
    after.zoomIntrudesMetaRow !== null && after.zoomIntrudesMetaRow <= 0.5,
    `intrude=${after.zoomIntrudesMetaRow}px（>0 即侵占次行）`,
  );
  check(
    '② Workflow：次行贯穿到行按钮内容右缘（结构不变式 · 相对量）',
    after.metaClearance !== null && Math.abs(after.metaClearance) <= 0.5,
    `metaClearance=${after.metaClearance} firstRowClearance=${after.firstRowClearance}`,
  );
  // 绝对基线判据（对抗审核 A-F1）：上面那条用的是「相对行按钮」的量，而 ⤢ 回到弹性子项时
  // 行按钮会一起收窄 ⇒ 两态都读 0、对契约 381 零鉴别力。这条改用**不随 ⤢ 移动**的卡片内容盒
  // 右缘做基线（交付态 0px；修复前 +27px ⇒ 真能红）。
  check(
    '② Workflow：次行右缘 = 卡片内容盒右缘 − 按钮右内边距（绝对基线 · 对 381 有鉴别力）',
    Math.abs(after.contentRight - after.metaContentRight - after.btnPadRight) <= 0.5,
    `contentRight=${after.contentRight} − metaContentRight=${after.metaContentRight} − btnPadRight=${after.btnPadRight} = ${+(after.contentRight - after.metaContentRight - after.btnPadRight).toFixed(2)}px（修复前为 +27 ⇒ 转红）`,
  );
  check(
    '② Workflow：次行内容右缘比首行多出 > 15px（首行让位量，次行未被让位）',
    after.metaContentRight - after.firstRowContentRight > 15,
    `次行内容右缘=${after.metaContentRight} 首行内容右缘=${after.firstRowContentRight} 差值=${+(after.metaContentRight - after.firstRowContentRight).toFixed(2)}px`,
  );
  check(
    '② Workflow：标题右缘与 ⤢ 热区左缘严格齐平（|残差| ≤ 0.5px —— 单边比较会把「齐平」退化成「不重叠」，修复前也成立 ⇒ 零鉴别力）',
    after.titleVsZoomLeft !== null && Math.abs(after.titleVsZoomLeft) <= 0.5,
    `title.right − zoom.left = ${after.titleVsZoomLeft}px`,
  );
  check(
    '② Workflow：⤢ 命中盒在「不越次行顶缘」约束内取满（宽 ≥28 触控下限 / 高 ≥30）',
    after.zoomHot.width >= 28 && after.zoomHot.height >= 30,
    `hot=${after.zoomHot.width}×${after.zoomHot.height}（次行顶缘 30px 是硬上界）`,
  );

  // —— ② 契约 381：TaskCard 卡头 ——
  check('② TaskCard 卡头存在 ⤢ 入口', located.hasTaskZoom === true, `hasTaskZoom=${located.hasTaskZoom}`);
  check('② TaskCard 卡头存在徽标次行', located.hasTaskMeta === true, `hasTaskMeta=${located.hasTaskMeta}`);
  check(
    '② TaskCard：⤢ 图标中心与标题行中心同轴（残差 ≤ 1px）',
    after.task.zoomVsTitleCenter !== null && Math.abs(after.task.zoomVsTitleCenter) <= 1,
    `delta=${after.task.zoomVsTitleCenter}`,
  );
  check(
    '② TaskCard：⤢ 热区不纵向侵入徽标行（底缘不得越过徽标行顶缘）',
    after.task.zoomIntrudesMetaRow !== null && after.task.zoomIntrudesMetaRow <= 0.5,
    `intrude=${after.task.zoomIntrudesMetaRow}px`,
  );
  check(
    '② TaskCard：徽标行贯穿到行按钮内容右缘（结构不变式 · 相对量）',
    after.task.metaClearance !== null && Math.abs(after.task.metaClearance) <= 0.5,
    `metaClearance=${after.task.metaClearance} titleClearance=${after.task.titleClearance}`,
  );
  // 绝对基线判据（对抗审核 A-F1）：同上，改用不随 ⤢ 移动的卡头右缘做基线
  // （交付态 0px / 修复前 +29px ⇒ 真能红）。
  check(
    '② TaskCard：徽标行右缘 = 卡头右缘 − 按钮右内边距（绝对基线 · 对 381 有鉴别力）',
    Math.abs(after.task.head.right - after.task.metaContentRight - after.task.btnPadRight) <= 0.5,
    `head.right=${after.task.head.right} − metaContentRight=${after.task.metaContentRight} − btnPadRight=${after.task.btnPadRight} = ${+(after.task.head.right - after.task.metaContentRight - after.task.btnPadRight).toFixed(2)}px（修复前为 +29 ⇒ 转红）`,
  );
  check(
    '② TaskCard：徽标行内容右缘比标题行多出 > 10px（首行让位量，次行未被让位）',
    (after.task.metaContentRight ?? 0) - (after.task.titleRowContentRight ?? 0) > 10,
    `徽标行内容右缘=${after.task.metaContentRight} 标题行内容右缘=${after.task.titleRowContentRight} 差值=${+((after.task.metaContentRight ?? 0) - (after.task.titleRowContentRight ?? 0)).toFixed(2)}px`,
  );
  check(
    '② TaskCard：标题右缘与 ⤢ 热区左缘严格齐平（|残差| ≤ 0.5px）',
    after.task.titleVsZoomLeft !== null && Math.abs(after.task.titleVsZoomLeft) <= 0.5,
    `title.right − zoom.left = ${after.task.titleVsZoomLeft}px`,
  );
  check(
    '② TaskCard：⤢ 命中盒在「不越徽标行顶缘」约束内取满（宽 ≥28 触控下限 / 高 ≥32）',
    after.task.zoomHot.width >= 28 && after.task.zoomHot.height >= 32,
    `hot=${after.task.zoomHot.width}×${after.task.zoomHot.height}（徽标行顶缘 32px 是硬上界）`,
  );

  // —— ② 契约 381：TaskCard **无徽标行**形态（对抗审核 C-F2 逮出的 2px 偏差在此钉住）——
  check('② TaskCard(无徽标行)：fixture 确实没有第二行', located.hasTask2Meta === false, `hasTask2Meta=${located.hasTask2Meta}`);
  check('② TaskCard(无徽标行)：⤢ 入口存在', located.hasTask2Zoom === true, `hasTask2Zoom=${located.hasTask2Zoom}`);
  check(
    '② TaskCard(无徽标行)：⤢ 图标中心与标题行中心同轴（残差 ≤ 1px —— 卡头 items-center 曾把 20px 标题块居中到 10px 起而偏 −2px）',
    after.task2.zoomVsTitleCenter !== null && Math.abs(after.task2.zoomVsTitleCenter) <= 1,
    `titleRow=${JSON.stringify(after.task2.titleRow)} delta=${after.task2.zoomVsTitleCenter}`,
  );
  check(
    '② TaskCard(无徽标行)：⤢ 命中盒 ≥ 28×32（同卡头两行形态，下缘仍不越行底）',
    after.task2.zoomHot.width >= 28 && after.task2.zoomHot.height >= 32,
    `hot=${after.task2.zoomHot.width}×${after.task2.zoomHot.height}`,
  );
  check(
    '② TaskCard(无徽标行)：标题行右让位 = 16px（pr-4，与 ⤢ 热区宽 28px 中按钮 px-3 12px 之差一致）',
    Math.abs((after.task2.btnContentRight - after.task2.titleRowContentRight) - 16) <= 0.5,
    `btnContentRight=${after.task2.btnContentRight} − titleRowContentRight=${after.task2.titleRowContentRight} = ${+(after.task2.btnContentRight - after.task2.titleRowContentRight).toFixed(2)}px`,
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
    // ⚠ 口径纪律：这条**必须用「次行内容右缘的绝对值」**，严禁改回 `metaClearance`
    // （= 行按钮内容右缘 − 次行内容右缘）。复刻态下 ⤢ 回到弹性子项，而**行按钮与 ⤢ 是同一行
    // 弹性布局里的两个兄弟** —— 行按钮随 ⤢ 一起收窄，于是两个态下 clearance 都读 0，
    // 判据恒绿（本探针 2026-10-09 修掉的正是这个假绿缺陷）。绝对右缘才反映「次行实际能画到
    // 哪里」：修复前 326 → 修复后 353（Workflow，缩水 27px = px-2×2 + 图标 11）/
    // 328 → 361（TaskCard，缩水 33px = px-2.5×2 + 图标 13）。⚠ 这两个「修复前」数必须与
    // 上面 revertZoom 的逐卡 padX（8 / 10）自洽 —— 曾按统一 8px 写成 332/29px，是错的。
    check(
      '自检 ②：⤢ 改回弹性子项后次行可用右缘必须显著左移（绝对值判据 · Workflow）',
      after.metaContentRight - before.metaContentRight > 20,
      `after=${after.metaContentRight} before=${before.metaContentRight} 缩水=${+(after.metaContentRight - before.metaContentRight).toFixed(2)}px`,
    );
    check(
      '自检 ②：⤢ 改回弹性子项后次行可用右缘必须显著左移（绝对值判据 · TaskCard）',
      after.task.metaContentRight - before.task.metaContentRight > 20,
      `after=${after.task.metaContentRight} before=${before.task.metaContentRight} 缩水=${+(after.task.metaContentRight - before.task.metaContentRight).toFixed(2)}px`,
    );
    check(
      '自检 ②：⤢ 改回弹性子项后标题可用宽必须变小（首行让位被撤回）',
      before.task.title.width < after.task.title.width,
      `after=${after.task.title.width} before=${before.task.title.width}`,
    );
    // 交付态那条「标题右缘与 ⤢ 热区左缘严格齐平」若写成单边比较（≤0.5），复刻态读负值照样
    // 绿 ⇒ 零鉴别力。这条自检证明它**确实能红**（复刻态实测 −30px：标题右缘 304 vs 热区左缘
    // 334 —— 注意复刻态还把 chevR 插回了首行、又撤了 pr-5，故不是简单算术能推的 −8px）。
    check(
      '自检 ②：首行让位撤回后「标题与热区严格齐平」判据必须转红（复刻态实测 −30px ⇒ 证明 abs 口径可红）',
      Math.abs(before.titleVsZoomLeft) > 0.5,
      `before.titleVsZoomLeft=${before.titleVsZoomLeft}px`,
    );
    check(
      '自检 ②：绝对基线判据（次行右缘 = 内容盒右缘 − 按钮右内边距）必须转红（Workflow）',
      Math.abs(before.contentRight - before.metaContentRight - before.btnPadRight) > 0.5,
      `before: ${before.contentRight} − ${before.metaContentRight} − ${before.btnPadRight} = ${+(before.contentRight - before.metaContentRight - before.btnPadRight).toFixed(2)}px`,
    );
    check(
      '自检 ②：撤掉 self-start 后「无徽标行同轴」判据必须转红（TaskCard · 对抗审核 C-F2 的 −2px）',
      before.task2.zoomVsTitleCenter !== null && Math.abs(before.task2.zoomVsTitleCenter) > 1,
      `before.task2.zoomVsTitleCenter=${before.task2.zoomVsTitleCenter}px`,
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
