/** 临时调试：LOCATE 脚本抛错定位（用完即删）。 */
const path = require('path');
const { app, BrowserWindow } = require('electron');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.setPath('userData', path.join(app.getPath('temp'), 'cs-wfcard-dbg'));
const ROOT = path.join(__dirname, '..');
const WORK = path.join(ROOT, '.dev', 'wfcard-row-probe');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 720, height: 1100, show: false, webPreferences: { offscreen: true } });
  await win.loadFile(path.join(WORK, 'index.html'));
  await new Promise((r) => setTimeout(r, 400));
  const probe = `(() => {
    const steps = [];
    const step = (name, fn) => { try { const v = fn(); steps.push([name, 'ok']); return v; } catch (e) { steps.push([name, 'THROW: ' + String((e && e.message) || e)]); return null; } };
    const btns = step('btns', () => [...document.querySelectorAll('button[aria-expanded]')]);
    const taskBtn = step('taskBtn', () => [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('子代理任务标题标记')));
    const taskHead = step('taskHead', () => taskBtn.parentElement);
    const t1 = step('titleRowSel', () => taskBtn.querySelector('.min-w-0.flex-1 > div'));
    const t2 = step('metaRowSel', () => taskBtn.querySelector('.font-mono.text-\\\\[9\\\\.5px\\\\]'));
    const t3 = step('taskZoomSel', () => taskHead.querySelector(':scope > [role="button"]'));
    const scroller = step('scroller', () => [...document.querySelectorAll('div')].find((d) => (d.className || '').toString().includes('max-h-[380px]')));
    return { steps, hasTitle: !!t1, hasMeta: !!t2, hasZoom: !!t3, hasScroller: !!scroller, metaSel: '.font-mono.text-\\\\[9\\\\.5px\\\\]' };
  })()`;
  console.log(JSON.stringify(await win.webContents.executeJavaScript(probe), null, 2));
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
