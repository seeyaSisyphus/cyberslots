/**
 * probe-fp-fold-json.cjs — 折叠范围正确性探针（真实组件 + 真实问题文件）：
 * 用 cc-switch-model-catalog.json 的真实内容挂载 FilePreview，
 * 验证「行 3 折叠」在预览态与编辑态都覆盖整个对象（隐藏 4..闭合行-1），
 * 而不是旧 bug 的被字符串内 `}` 打穿、只折几行。
 *
 * 折叠语义（与 CM foldInside 一致）：头行保留，头行+1..闭合行-1 隐藏，闭合行保留可见。
 *
 * 运行：先 node scripts/build-fp-probe.mjs，再
 *   node node_modules/electron/cli.js scripts/probe-fp-fold-json.cjs
 */
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

// 真实问题文件；不存在则用内置等价样本（长字符串值含裸 }）。
const TARGET = 'C:/Users/user/.codex/cc-switch-model-catalog.json';
let docText;
try {
  docText = fs.readFileSync(TARGET, 'utf8');
} catch {
  const obj = { models: [{ base_instructions: 'text { { { unbalanced } inside string', nested: { a: [1, 2] } }, { b: 2 }] };
  docText = JSON.stringify(obj, null, 2);
}
console.log('[doc]', docText.split(/\r?\n/).length, 'lines');

// 第一个 model 对象的闭合行 —— 与实现无关的字符串感知括号配对推导期望值。
// depth 从 0 起，根 { → 1，"models": [ 不计深度，第一个 model 的 { → 2。
function closeOfFirstModel() {
  let depth = 0, inStr = false, esc = false, firstOpen = -1, close = -1, seen = false;
  for (let i = 0; i < docText.length; i++) {
    const c = docText[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') { depth++; if (depth === 2 && !seen) { seen = true; firstOpen = i; } }
    else if (c === '}') { depth--; if (firstOpen >= 0 && depth === 1) { close = i; break; } }
  }
  return docText.slice(0, close + 1).split(/\r?\n/).length; // 闭合行号（1-based）
}
const EXPECT_CLOSE_LINE = closeOfFirstModel();
const HIDDEN = EXPECT_CLOSE_LINE - 3 - 1; // 头行 3 保留，隐藏 4..闭合行-1
console.log('[expect]', { EXPECT_CLOSE_LINE, HIDDEN });

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1000, height: 700, show: false, webPreferences: { offscreen: true } });
  try {
    win.webContents.on('console-message', (_e, _lvl, msg) => {
      const s = String(msg);
      if (s && !/DevTools|AUTOSIZE|Security Warning|electronjs\.org/.test(s)) console.log('[renderer]', s.slice(0, 6000));
    });
    await win.loadFile(path.join(__dirname, '_fp-probe.html'));
    const setup = await win.webContents.executeJavaScript(
      `(${function setupFn(docText) {
        // CM 崩溃只经 console.error 打一行消息；包一层把 stack 也吐出来。
        const origErr = console.error.bind(console);
        console.error = (...a) => {
          for (const x of a) {
            if (x instanceof Error) origErr('STACK>>>', x.stack || x.message);
            else origErr('ERR>>>', x);
          }
        };
        window.cyberslots = {
          fsRead: (p) => Promise.resolve({ path: p, text: docText, truncated: false, ext: 'json' }),
          gitBaseContent: () => Promise.resolve({ base: null, status: 'U' }),
          logWrite: () => {},
          attachmentDataUrl: () => Promise.resolve(null),
          fsWrite: () => Promise.resolve(true),
          openIn: () => Promise.resolve(true),
        };
        window.__FP__.render(
          window.__FP__.createElement(window.__FP__.FilePreview, {
            path: '/probe/catalog.json', root: '/probe', sessionId: 'probe-session', onClose: () => {},
          }),
          document.getElementById('root'),
        );
        return { mounted: true };
      }.toString()})(${JSON.stringify(docText)})`,
    );
    console.log('[setup]', setup);
    await sleep(800); // 等文件读回 + hljs 高亮完成

    const results = [];
    const check = (name, cond) => {
      console.log(`${cond ? '  ✓' : '  ✗ FAIL'} ${name}`);
      results.push(cond);
    };
    /** 胶囊/占位按钮：文本形如「⋯ N」（不假设省略号具体码位） */
    const pillExpr = `[...document.querySelectorAll('button')].find((b) => { const t = b.textContent.trim(); return /\\d+$/.test(t) && !/^\\d+$/.test(t); })`;

    // —— 预览态 ——
    // gutter 行容器 div.group.px-2 内含 .tabular-nums 行号与可选 .pv-fold-btn；点行 3 的。
    const pvClick = await win.webContents.executeJavaScript(`(() => {
      const btns = [...document.querySelectorAll('.pv-fold-btn')].map((b) => ({
        b,
        num: b.closest('div.group')?.querySelector('.tabular-nums')?.textContent,
      }));
      const target = btns.find((r) => r.num === '3');
      if (!target) return { error: 'line-3 fold btn not found', nums: btns.slice(0, 6).map((r) => r.num) };
      target.b.click();
      return { ok: true, foldableNums: btns.slice(0, 6).map((r) => r.num) };
    })()`);
    console.log('[preview click]', pvClick);
    await sleep(300);
    const pvFolded = await win.webContents.executeJavaScript(`(() => {
      const pill = ${pillExpr};
      const nums = [...document.querySelectorAll('div.group .tabular-nums')].map((e) => e.textContent).slice(0, 8);
      return { pillText: pill ? pill.textContent.trim() : null, nums };
    })()`);
    console.log('[preview folded]', JSON.stringify(pvFolded));
    check(`P1 预览态行3折叠隐藏 ${HIDDEN} 行（胶囊 ⋯ ${HIDDEN}）`, pvFolded.pillText === `\u22ef ${HIDDEN}`);
    check('P2 预览态折叠后下一可见行是闭合行 ' + EXPECT_CLOSE_LINE, pvFolded.nums[3] === String(EXPECT_CLOSE_LINE));
    const p3 = await win.webContents.executeJavaScript(`(() => ({
      bgRows: document.querySelectorAll('.pv-fold-line-bg').length,
    }))()`);
    console.log('[p3]', JSON.stringify(p3));
    check('P3 预览态折叠块头行有整行背景（行号列+代码区）', p3.bgRows >= 2);
    // 展开复原再切模式
    const p4 = await win.webContents.executeJavaScript(`(() => ({
      addRows: document.querySelectorAll('.pv-diff-line-add, .pv-diff-gutter-add').length,
    }))()`);
    check('P4 新增文件（status=U）无整文件绿底', p4.addRows === 0);
    // —— 预览态复制兜底 ——
    // 选区从行 2 拉到闭合行（跨过正折叠着的块），派发 copy 事件，
    // 断言剪贴板拿到的是原文完整行段（含被折叠隐藏的行）。
    const pvCopy = await win.webContents.executeJavaScript(`(() => {
      const root = [...document.querySelectorAll('div')].find((d) => d.onCopy !== undefined || d.className.includes('w-max min-w-full'));
      const rows = [...document.querySelectorAll('[data-ln]')];
      const s = rows.find((e) => e.getAttribute('data-ln') === '2');
      const e2 = rows.find((e) => e.getAttribute('data-ln') === '${EXPECT_CLOSE_LINE}');
      if (!root || !s || !e2) return { error: 'anchor missing', root: !!root, s: !!s, e2: !!e2 };
      const sel = window.getSelection();
      const rng = document.createRange();
      rng.setStart(s, 0);
      rng.setEnd(e2, e2.childNodes.length);
      sel.removeAllRanges();
      sel.addRange(rng);
      const dt = new DataTransfer();
      const ev = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true });
      root.dispatchEvent(ev);
      return { intercepted: ev.defaultPrevented, text: dt.getData('text/plain') };
    })()`);
    console.log('[pv copy]', JSON.stringify({ ...pvCopy, text: pvCopy.text ? pvCopy.text.slice(0, 60) + `…(${pvCopy.text.split('\n').length} lines)` : null }));
    const docLines = docText.split(/\r?\n/);
    const expectCopy = docLines.slice(1, EXPECT_CLOSE_LINE).join('\n');
    if (pvCopy.text !== expectCopy) {
      let d = 0;
      while (d < pvCopy.text.length && pvCopy.text[d] === expectCopy[d]) d++;
      console.log('[p5 diff@]', d, JSON.stringify(pvCopy.text.slice(Math.max(0, d - 40), d + 40)));
      console.log('           vs', JSON.stringify(expectCopy.slice(Math.max(0, d - 40), d + 40)));
    }
    check(`P5 跨折叠块复制 → 剪贴板为完整行段 2..${EXPECT_CLOSE_LINE}（含隐藏 ${HIDDEN} 行）`, pvCopy.intercepted && pvCopy.text === expectCopy);
    // 不跨折叠的普通多行选区：不拦截，保持浏览器默认行为（部分行选择保真）。
    const pvPlain = await win.webContents.executeJavaScript(`(() => {
      const root = [...document.querySelectorAll('div')].find((d) => d.className && String(d.className).includes('w-max min-w-full'));
      const rows = [...document.querySelectorAll('[data-ln]')];
      const a = rows.find((e) => e.getAttribute('data-ln') === '${EXPECT_CLOSE_LINE + 1}');
      const b = rows.find((e) => e.getAttribute('data-ln') === '${EXPECT_CLOSE_LINE + 2}');
      if (!root || !a || !b) return { error: 'anchor missing' };
      const sel = window.getSelection();
      const rng = document.createRange();
      rng.setStartBefore(a); rng.setEndAfter(b);
      sel.removeAllRanges(); sel.addRange(rng);
      const dt = new DataTransfer();
      const ev = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true });
      root.dispatchEvent(ev);
      return { intercepted: ev.defaultPrevented, text: dt.getData('text/plain') };
    })()`);
    console.log('[pv plain copy]', JSON.stringify(pvPlain));
    check('P6 普通选区不拦截 copy（保持浏览器默认）', pvPlain.intercepted === false);
    // 展开复原再切模式
    await sleep(200);

    // —— 预览态 Sticky scroll ——
    const dbg = await win.webContents.executeJavaScript(`(() => {
      const els = [...document.querySelectorAll('.overflow-auto')];
      const el = document.querySelector('.h-full.overflow-auto');
      if (!el) return { error: 'no scroller', n: els.length };
      el.scrollTop = 3000;
      return {
        st: el.scrollTop,
        ch: el.clientHeight,
        sh: el.scrollHeight,
        chain: (() => { const out=[]; let p=el; while(p && p!==document.body){ out.push(p.id + ':' + getComputedStyle(p).height + '/' + getComputedStyle(p).display + '/' + getComputedStyle(p).overflow); p=p.parentElement;} return out; })(),
      };
    })()`);
    console.log('[sticky dbg]', JSON.stringify(dbg));
    await sleep(400);
    const s1 = await win.webContents.executeJavaScript(`(() => {
      const bar = document.querySelector('[data-sticky-bar]');
      return { exists: !!bar, lines: bar ? bar.children.length : 0, text: bar ? bar.textContent.trim().slice(0, 60) : null };
    })()`);
    console.log('[sticky deep]', JSON.stringify(s1));
    check('S1 预览态滚到深处 → 吸附父链条出现', s1.exists && s1.lines > 0);
    await win.webContents.executeJavaScript(`(() => {
      const el = document.querySelector('.h-full.overflow-auto');
      el.scrollTop = 0; return true;
    })()`);
    await sleep(400);
    const s2 = await win.webContents.executeJavaScript(`!!document.querySelector('[data-sticky-bar]')`);
    console.log('[sticky top]', s2);
    check('S2 回到顶部 → 吸附条消失', !s2);

    // —— 编辑态 ——
    await win.webContents.executeJavaScript(`(() => {
      const pencil = document.querySelector('button[data-action="edit"]');
      if (!pencil) throw new Error('edit button not found');
      pencil.click(); return true;
    })()`);
    await sleep(1200); // 等 CodeMirror 挂载 + lang-json 异步加载

    const edClick = await win.webContents.executeJavaScript(`(() => {
      const root = document.querySelector('.cm-editor');
      const view = root && (root.cmView?.view || root.cmView);
      if (view && !window.__dispHook) {
        window.__dispLog = [];
        const orig = view.dispatch.bind(view);
        view.dispatch = (...a) => { window.__dispLog.push(JSON.stringify(a.map((x) => ({ effects: x.effects ? String(x.effects) : null, other: Object.keys(x) })))); return orig(...a); };
        window.__dispHook = true;
      }
      const marks = [...document.querySelectorAll('.cm-lineNumbers .cm-foldMarker:not(.cm-fold-folded)')];
      for (const m of marks) {
        const numEl = m.closest('.cm-line-gutter-inner')?.querySelector('.cm-line-gutter-num');
        if (numEl?.textContent === '3') {
          const r = m.getBoundingClientRect();
          m.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
          return { clicked: true, total: marks.length, hooked: !!window.__dispHook };
        }
      }
      return { error: 'line-3 marker not found', total: marks.length };
    })()`);
    console.log('[edit click]', edClick);
    await sleep(400);
    const dispLog = await win.webContents.executeJavaScript(`window.__dispLog || []`);
    console.log('[dispatch log]', JSON.stringify(dispLog));
    const edFolded = await win.webContents.executeJavaScript(`(() => {
      const ph = document.querySelector('.cm-foldPlaceholder');
      const foldedMarks = document.querySelectorAll('.cm-foldMarker.cm-fold-folded').length;
      const lineEls = document.querySelectorAll('.cm-line').length;
      const nums = [...document.querySelectorAll('.cm-line-gutter-num')].map((e) => e.textContent).slice(0, 8);
      return { ph: !!ph, foldedMarks, lineEls, nums };
    })()`);
    console.log('[edit folded]', JSON.stringify(edFolded));
    check(`E1 编辑态行3折叠 → 下一个可见行是闭合行 ${EXPECT_CLOSE_LINE}`, edFolded.ph && edFolded.nums[3] === String(EXPECT_CLOSE_LINE));
    const e3 = await win.webContents.executeJavaScript(`(() => ({
      bgLines: document.querySelectorAll('.cm-line.cm-folded-line').length,
    }))()`);
    check('E3 编辑态折叠块头行有整行背景', e3.bgLines === 1);
    // E2：点击编辑态「⋯ N」占位胶囊 → 展开
    const edUnfold = await win.webContents.executeJavaScript(`(() => {
      const ph = document.querySelector('.cm-foldPlaceholder');
      if (!ph) return { error: 'no placeholder pill' };
      const txt = ph.textContent.trim();
      ph.click();
      return { pillText: txt };
    })()`);
    await sleep(400);
    const edAfter = await win.webContents.executeJavaScript(`(() => ({
      ph: !!document.querySelector('.cm-foldPlaceholder'),
      nums: [...document.querySelectorAll('.cm-line-gutter-num')].map((e) => e.textContent).slice(0, 6),
    }))()`);
    console.log('[edit unfold]', JSON.stringify({ ...edUnfold, ...edAfter }));
    check('E2 点击编辑态胶囊「' + edUnfold.pillText + '」→ 展开复原', !edAfter.ph && edAfter.nums[3] === '4');

    const fails = results.filter((r) => !r).length;
    console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURES`);
    app.exit(fails === 0 ? 0 : 1);
  } catch (err) {
    console.error('PROBE ERROR:', err && err.message ? err.message : err);
    app.exit(2);
  }
});

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
