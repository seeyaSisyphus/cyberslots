/**
 * probe-fp-fold-consistency.cjs — 编辑/预览折叠一致性探针（真实组件 + 真实复现文件）：
 * 用 scripts/_badge-align.cjs 的真实内容挂载 FilePreview，锁定两个用户可见缺陷的回归：
 *   A「有些预览能折叠的，编辑态没有折叠」—— 断言预览态每个折叠点在编辑态都有箭头，
 *      且顶层 `const PRED = {` 行可折（旧 INDENT_FOLD 只认 indent>0 时缺失）；
 *   B「rects 折叠后 rects 就没了」—— 折叠 `const rects = … executeJavaScript(`(() => {``
 *      行后头部代码必须保留（范围 from=头部行尾，不再整行替换成胶囊）。
 *
 * 运行：先 node scripts/build-fp-probe.mjs，再
 *   node node_modules/electron/cli.js scripts/probe-fp-fold-consistency.cjs
 */
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

const docText = fs.readFileSync(path.join(__dirname, '_badge-align.cjs'), 'utf8');
const lines = docText.split(/\r?\n/);
// 与实现无关、直接从源文本定位两处回归锚点行（1-based）
const predLn = lines.findIndex((l) => /^\s*const PRED = \{/.test(l)) + 1;
const rectsLn = lines.findIndex((l) => /const rects = await win\.webContents\.executeJavaScript/.test(l)) + 1;
if (!predLn || !rectsLn) {
  console.error('[anchor] not found', { predLn, rectsLn });
  process.exit(2);
}
console.log('[doc]', lines.length, 'lines', { predLn, rectsLn });

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1100, height: 800, show: false, webPreferences: { offscreen: true } });
  try {
    win.webContents.on('console-message', (_e, _lvl, msg) => {
      const s = String(msg);
      if (s && !/DevTools|AUTOSIZE|Security Warning|electronjs\.org/.test(s)) console.log('[renderer]', s.slice(0, 4000));
    });
    await win.loadFile(path.join(__dirname, '_fp-probe.html'));
    const setup = await win.webContents.executeJavaScript(
      `(${function setupFn(docText) {
        const origErr = console.error.bind(console);
        console.error = (...a) => {
          for (const x of a) {
            if (x instanceof Error) origErr('STACK>>>', x.stack || x.message);
            else origErr('ERR>>>', x);
          }
        };
        window.cyberslots = {
          fsRead: () => Promise.resolve({ path: '/probe/_badge-align.cjs', text: docText, truncated: false, ext: 'cjs' }),
          gitBaseContent: () => Promise.resolve({ base: null, status: '' }),
          logWrite: () => {},
          attachmentDataUrl: () => Promise.resolve(null),
          fsWrite: () => Promise.resolve(true),
          openIn: () => Promise.resolve(true),
        };
        window.__FP__.render(
          window.__FP__.createElement(window.__FP__.FilePreview, {
            path: '/probe/_badge-align.cjs', root: '/probe', sessionId: 'probe-session', onClose: () => {},
          }),
          document.getElementById('root'),
        );
        return { mounted: true };
      }.toString()})(${JSON.stringify(docText)})`,
    );
    console.log('[setup]', setup);
    await sleep(800); // 等文件读回 + hljs 高亮

    const results = [];
    const check = (name, cond) => {
      console.log(`${cond ? '  ✓' : '  ✗ FAIL'} ${name}`);
      results.push(cond);
    };

    // —— 预览态：收集全部折叠头行号 ——
    const pvSet = await win.webContents.executeJavaScript(`(() => {
      const out = [];
      for (const b of document.querySelectorAll('.pv-fold-btn')) {
        const n = b.closest('div.group')?.querySelector('.tabular-nums')?.textContent;
        if (n) out.push(Number(n));
      }
      return [...new Set(out)].sort((a, b) => a - b);
    })()`);
    console.log('[preview fold headers]', JSON.stringify(pvSet));
    check(`A0 预览态有折叠点（${pvSet.length} 个）`, pvSet.length > 0);

    // —— 编辑态：收集全部折叠箭头行号 ——
    await win.webContents.executeJavaScript(`(() => {
      const pencil = document.querySelector('button[data-action="edit"]');
      if (!pencil) throw new Error('edit button not found');
      pencil.click(); return true;
    })()`);
    await sleep(1500); // 等 CodeMirror 挂载 + lang-javascript 异步加载
    // gutter marker 只为视口内已渲染行生成 DOM —— 顶部/底部各采一次取并集，
    // 消除「行在文档里可折但当前没渲染」的视口裁剪假象。
    const collectArrows = `(() => {
      const out = [];
      for (const m of document.querySelectorAll('.cm-lineNumbers .cm-foldMarker')) {
        const n = m.closest('.cm-line-gutter-inner')?.querySelector('.cm-line-gutter-num')?.textContent;
        if (n) out.push(Number(n));
      }
      return out;
    })()`;
    const scrollerExpr = `document.querySelector('.cm-scroller')`;
    const top = await win.webContents.executeJavaScript(collectArrows);
    await win.webContents.executeJavaScript(`(() => { const s = ${scrollerExpr}; if (s) s.scrollTop = s.scrollHeight; return true; })()`);
    await sleep(500);
    const bottom = await win.webContents.executeJavaScript(collectArrows);
    await win.webContents.executeJavaScript(`(() => { const s = ${scrollerExpr}; if (s) s.scrollTop = 0; return true; })()`);
    await sleep(400);
    const edSet = [...new Set([...top, ...bottom])].sort((a, b) => a - b);
    console.log('[edit fold arrows]', JSON.stringify(edSet));
    check(`E0 编辑态有折叠箭头（${edSet.length} 个）`, edSet.length > 0);
    const missing = pvSet.filter((n) => !edSet.includes(n));
    check(`A 预览折叠点 ⊆ 编辑折叠箭头（缺 ${JSON.stringify(missing)}）`, missing.length === 0);
    check(`A-PRED 顶层 const PRED 行 ${predLn} 有折叠箭头`, edSet.includes(predLn));

    // —— B：折叠 rects 行 → 头部文字必须保留 ——
    const folded = await win.webContents.executeJavaScript(`(${function foldLine(target) {
      const marks = [...document.querySelectorAll('.cm-lineNumbers .cm-foldMarker:not(.cm-fold-folded)')];
      for (const m of marks) {
        const numEl = m.closest('.cm-line-gutter-inner')?.querySelector('.cm-line-gutter-num');
        if (numEl?.textContent === String(target)) {
          const r = m.getBoundingClientRect();
          m.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
          return { clicked: true };
        }
      }
      return { clicked: false, total: marks.length };
    }.toString()})(${rectsLn})`);
    console.log('[rects fold click]', JSON.stringify(folded));
    await sleep(400);
    const afterFold = await win.webContents.executeJavaScript(`(() => {
      const ph = document.querySelector('.cm-foldPlaceholder');
      // 折叠后头部行仍渲染：找同时含 rects 文字与占位胶囊的那一行
      let headKept = null;
      for (const line of document.querySelectorAll('.cm-line')) {
        if (/const rects\\b/.test(line.textContent) && line.querySelector('.cm-foldPlaceholder')) {
          headKept = line.textContent.trim().slice(0, 90);
          break;
        }
      }
      return { ph: !!ph, pill: ph ? ph.textContent.trim() : null, headKept };
    })()`);
    console.log('[rects folded]', JSON.stringify(afterFold));
    check(`B rects 行 ${rectsLn} 折叠生效（胶囊「${afterFold.pill}」）`, !!afterFold.ph && /\d+/.test(afterFold.pill || ''));
    check(`B 头部代码保留（${(afterFold.headKept || '').slice(0, 40)}…）`, !!afterFold.headKept);

    // —— 展开复原 ——
    await win.webContents.executeJavaScript(`document.querySelector('.cm-foldPlaceholder')?.click()`);
    await sleep(400);
    const afterUnfold = await win.webContents.executeJavaScript(`(() => ({
      ph: !!document.querySelector('.cm-foldPlaceholder'),
      headFull: (() => {
        for (const line of document.querySelectorAll('.cm-line')) {
          const t = line.textContent;
          if (/const rects\\b/.test(t)) return t.includes('executeJavaScript') && !line.querySelector('.cm-foldPlaceholder');
        }
        return false;
      })(),
    }))()`);
    console.log('[rects unfold]', JSON.stringify(afterUnfold));
    check('B2 点胶囊展开复原（头部完整、无胶囊）', !afterUnfold.ph && afterUnfold.headFull);

    const fails = results.filter((r) => !r).length;
    console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURES`);
    app.exit(fails === 0 ? 0 : 1);
  } catch (err) {
    console.error('PROBE ERROR:', err && err.message ? err.message : err);
    app.exit(2);
  }
});

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
