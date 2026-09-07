/**
 * 控制光晕（control-glow-overlay）焦点打断探针
 * 验证：光晕 overlay 挂载/卸载/动画运行期间，已聚焦输入框的 DOM 焦点
 * 与真实按键输入是否被影响。覆盖 input / textarea / contenteditable 三类。
 */
const path = require('path');
const { app, BrowserWindow } = require('electron');

const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  :root { --brand-star: #a9832d; }
  body { background: #fff; margin: 20px; font-family: sans-serif; }
  input, textarea, [contenteditable] { display: block; width: 300px; margin: 8px 0; border: 1px solid #999; padding: 4px; }
  /* ↓ 与 src/renderer/src/styles/index.css .control-glow-overlay 逐字一致 */
  .control-glow-overlay {
    position: fixed;
    inset: 0;
    z-index: 90;
    pointer-events: none;
    animation: control-glow-pulse 1.6s ease-in-out infinite;
  }
  @keyframes control-glow-pulse {
    0%, 100% {
      box-shadow:
        inset 0 0 0 2px color-mix(in srgb, var(--brand-star) 60%, transparent),
        inset 0 0 18px 3px color-mix(in srgb, var(--brand-star) 30%, transparent),
        inset 0 0 50px 6px color-mix(in srgb, var(--brand-star) 12%, transparent);
    }
    50% {
      box-shadow:
        inset 0 0 0 2px color-mix(in srgb, var(--brand-star) 85%, transparent),
        inset 0 0 30px 5px color-mix(in srgb, var(--brand-star) 55%, transparent),
        inset 0 0 72px 10px color-mix(in srgb, var(--brand-star) 28%, transparent);
    }
  }
</style></head><body>
  <input id="inp" type="text" />
  <textarea id="ta"></textarea>
  <div id="ce" contenteditable="true"></div>
</body></html>`;

function mountGlow() {
  const d = document.createElement('div');
  d.className = 'control-glow-overlay';
  d.setAttribute('aria-hidden', 'true');
  document.body.appendChild(d);
}
function unmountGlow() {
  document.querySelector('.control-glow-overlay')?.remove();
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 500, height: 500, show: false,
    webPreferences: { offscreen: true },
  });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  win.webContents.focus();

  // 注入辅助函数（挂 globalThis —— executeJavaScript 每次独立求值，函数表达式不落全局）
  await win.webContents.executeJavaScript(
    `globalThis.mountGlow = ${mountGlow.toString()}; globalThis.unmountGlow = ${unmountGlow.toString()}; void 0`,
  );

  const results = [];
  for (const id of ['inp', 'ta', 'ce']) {
    const r = await win.webContents.executeJavaScript(`(async () => {
      const el = document.getElementById('${id}');
      el.focus();
      const before = document.activeElement === el;
      const events = [];
      el.addEventListener('blur', () => events.push('blur'));
      el.addEventListener('focus', () => events.push('focus'));

      mountGlow();                       // 光晕出现（acting true）
      const afterMount = document.activeElement === el;
      await new Promise(r => setTimeout(r, 900));  // 跑过半次脉冲周期
      const midAnim = document.activeElement === el;
      unmountGlow();                     // 光晕消失（acting false）
      const afterUnmount = document.activeElement === el;
      mountGlow(); unmountGlow();        // 高频开关（多工具连续执行）
      mountGlow();
      await new Promise(r => setTimeout(r, 100));
      const afterToggle = document.activeElement === el;
      return { before, afterMount, midAnim, afterUnmount, afterToggle, events };
    })()`);

    // 真实按键通路：光晕挂着时向聚焦元素发字符
    await win.webContents.executeJavaScript(`document.getElementById('${id}').focus(); mountGlow(); void 0`);
    for (const ch of ['a', 'b', 'c']) {
      win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
    }
    await new Promise((r) => setTimeout(r, 200));
    const typed = await win.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('${id}');
      return el.isContentEditable ? el.textContent : el.value;
    })()`);
    await win.webContents.executeJavaScript('unmountGlow(); void 0');
    results.push({ id, ...r, typedWhileGlowing: typed });
  }

  console.log(JSON.stringify(results, null, 2));
  const ok = results.every((r) =>
    r.before && r.afterMount && r.midAnim && r.afterUnmount && r.afterToggle &&
    r.events.length === 0 && r.typedWhileGlowing === 'abc');
  console.log(ok ? 'PASS: 光晕挂载/动画/卸载全程不触碰焦点与按键输入' : 'FAIL: 存在焦点打断');
  app.exit(ok ? 0 : 1);
});
