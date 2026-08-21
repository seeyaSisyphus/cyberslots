/**
 * probe-fp-fold-sticky.cjs — FilePreview 编辑态双 bug 修复的运行时验证探针：
 * Electron 离屏挂载【真实 FilePreview 组件】（stub window.cyberslots IPC），
 * 依次验证：
 *   A. Bug1 折叠箭头点击：合成 mousedown 到行号列 .cm-foldMarker → foldedRanges
 *      出现对应 fold；再点一次 → 展开复原。（旧行为：点击无任何反应。）
 *   B. Bug2 sticky 兜底：滚到深处出 sticky 父链 → 逐小步滚回顶部（每步 ≤ 60px，
 *      落在 CM viewport margin 内不触发 viewportChanged）→ sticky 条必须消失
 *      （DOM 中无 [data-sticky-bar]）。（旧行为：sticky 条冻结不消失。）
 *
 * 运行：node_modules/.bin/electron scripts/probe-fp-fold-sticky.cjs
 */
const path = require('path');
const { app, BrowserWindow } = require('electron');

const ROOT = path.join(__dirname, '..');

/** 造一个深嵌套 JSON 文档：顶层 { → 多层缩进块，保证 sticky 链与可折叠行充足。 */
function makeDoc() {
  const lines = ['{'];
  for (let i = 1; i <= 120; i++) {
    const ind = '  '.repeat(1 + (i % 5));
    lines.push(`${ind}"k${i}": {`);
    lines.push(`${ind}  "v": ${i}`);
    lines.push(`${ind}},`);
  }
  lines.push('}');
  return lines.join('\n');
}

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 900,
    height: 600,
    show: false,
    webPreferences: { offscreen: true },
  });
  try {
    win.webContents.on('console-message', (_e, _lvl, msg) => {
      if (msg && !/DevTools|AUTOSIZE/.test(msg)) console.log('[renderer]', msg.slice(0, 500));
    });
    await win.loadFile(path.join(__dirname, '_fp-probe.html'));
    const setup = await win.webContents.executeJavaScript(`(${setupFn.toString()})(${JSON.stringify(makeDoc())})`);
    console.log('[setup]', setup);

    const results = [];
    const check = (name, cond) => {
      console.log(`${cond ? '  ✓' : '  ✗ FAIL'} ${name}`);
      results.push({ name, cond });
    };
    // 先等文件真正读回（fsRead resolve 会 setMode 覆盖），再点编辑。
    await sleep(500);
    await win.webContents.executeJavaScript(`(() => {
      const pencil = document.querySelector('button[data-action="edit"]');
      if (!pencil) throw new Error('edit button not found');
      pencil.click();
      return true;
    })()`);
    await sleep(700); // 等 CodeMirror 挂载 + 语言加载

    // —— A. Bug1：折叠箭头点击 ——
    // 找第 2 行（顶层 "k1": { 行，可折叠）的 foldMarker，取其中心坐标合成 mousedown。
    const foldA = await win.webContents.executeJavaScript(`(() => {
      const marks = document.querySelectorAll('.cm-lineNumbers .cm-foldMarker:not(.cm-fold-folded)');
      if (!marks.length) return { error: 'no foldMarker' };
      const m = marks[0];
      const r = m.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, count: marks.length };
    })()`);
    console.log('[foldA] first unfoldable marker:', foldA);
    check('A1 gutter 存在可折叠箭头', !foldA.error);

    // 合成 mousedown：handler 绑在 gutter 容器（cm-gutter）上，marker 作 target
    // 冒泡到容器，closest('.cm-foldMarker') 命中。
    await sleep(400);
    const foldRes = await win.webContents.executeJavaScript(`(() => {
      const m = document.querySelectorAll('.cm-lineNumbers .cm-foldMarker:not(.cm-fold-folded)')[0];
      if (!m) return { error: 'no unfoldable marker' };
      const r = m.getBoundingClientRect();
      // handler 绑在 gutter 容器（cm-gutter）上：target 必须是 marker（closest 才命中），
      // 事件需 bubbles 让它冒到容器。
      m.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
      return true;
    })()`);
    await sleep(400);
    const foldedInfo = await win.webContents.executeJavaScript(`(() => {
      const folded = document.querySelectorAll('.cm-lineNumbers .cm-foldMarker.cm-fold-folded').length;
      const placeholder = document.querySelectorAll('.cm-foldPlaceholder').length;
      return { folded, placeholder };
    })()`);
    console.log('[folded]', foldedInfo);
    check('A2 点击箭头 → 折叠生效（placeholder 出现）', foldedInfo.placeholder > 0 && foldedInfo.folded > 0);
    const unfoldRes = await win.webContents.executeJavaScript(`(() => {
      const m = document.querySelectorAll('.cm-lineNumbers .cm-foldMarker.cm-fold-folded')[0];
      if (!m) return { error: 'no folded marker' };
      const r = m.getBoundingClientRect();
      m.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
      return true;
    })()`);
    await sleep(400);
    const unfoldInfo = await win.webContents.executeJavaScript(`(() => ({
      folded: document.querySelectorAll('.cm-lineNumbers .cm-foldMarker.cm-fold-folded').length,
      placeholder: document.querySelectorAll('.cm-foldPlaceholder').length,
    }))()`);
    console.log('[unfold result]', unfoldRes, unfoldInfo);
    check('A3 再点折叠行 → 展开（placeholder 消失）', unfoldInfo.placeholder === 0 && unfoldInfo.folded === 0);

    // —— B. Bug2：sticky 兜底 ——
    // 先展开全部（展开后确保没有折叠状态干扰），滚到深处 → sticky 条出现；
    // 再每步 40px 小步滚回 0（全程在 CM viewport margin 内 → 旧实现不重算）。
    const deepScroll = await win.webContents.executeJavaScript(`(() => {
      const scroller = document.querySelector('.cm-scroller');
      if (!scroller) return { error: 'no scroller' };
      scroller.scrollTop = 2000;
      return { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight };
    })()`);
    await sleep(500);
    const stickyDeep = await win.webContents.executeJavaScript(`(() => ({
      barCount: document.querySelectorAll('[data-sticky-bar]').length,
    }))()`);
    console.log('[deep scroll]', deepScroll, stickyDeep);
    check('B1 滚到深处 → sticky 父链条出现', stickyDeep.barCount > 0);

    // 小步滚回顶：每步 40px。
    await win.webContents.executeJavaScript(`(async () => {
      const scroller = document.querySelector('.cm-scroller');
      while (scroller.scrollTop > 0) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop - 40);
        // 逐帧派发，让 scroll 事件与 React state 更新跑完。
        await new Promise((r) => requestAnimationFrame(r));
      }
      return scroller.scrollTop;
    })()`);
    await sleep(600);
    const stickyTop = await win.webContents.executeJavaScript(`(() => ({
      barCount: document.querySelectorAll('[data-sticky-bar]').length,
      scrollTop: document.querySelector('.cm-scroller').scrollTop,
    }))()`);
    console.log('[back to top]', stickyTop);
    check('B2 小步滚回顶部 → sticky 条消失', stickyTop.barCount === 0 && stickyTop.scrollTop === 0);

    // —— 汇总 ——
    const fails = results.filter((r) => !r.cond);
    console.log(fails.length === 0 ? '\nALL PASS' : `\n${fails.length} FAILURES: ${fails.map((f) => f.name).join('; ')}`);
    app.exit(fails.length === 0 ? 0 : 1);
  } catch (err) {
    console.error('PROBE ERROR:', err && err.message ? err.message : err);
    app.exit(2);
  }
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 注入到探针页面的初始化：stub window.cyberslots + 挂载真实 FilePreview。
 *  依赖 _fp-probe.html 里已 <script> 引入 esbuild 打好的 bundle（IIFE 全局 __FP__）。 */
function setupFn(docText) {
  window.__probeCalls = { logWrite: 0, fsRead: 0 };
  window.cyberslots = {
    fsRead: (p) => {
      window.__probeCalls.fsRead++;
      return Promise.resolve({ path: p, text: docText, truncated: false, ext: 'json' });
    },
    gitBaseContent: () => Promise.resolve({ base: null, status: '' }),
    logWrite: () => {
      window.__probeCalls.logWrite++;
    },
    attachmentDataUrl: () => Promise.resolve(null),
    fsWrite: () => Promise.resolve(true),
    openIn: () => Promise.resolve(true),
  };
  const root = document.getElementById('root');
  const el = window.__FP__.createElement(window.__FP__.FilePreview, {
    path: '/probe/x.json',
    root: '/probe',
    sessionId: 'probe-session',
    onClose: () => {},
  });
  window.__FP__.render(el, root);
  return { mounted: true, lines: docText.split('\n').length };
}
