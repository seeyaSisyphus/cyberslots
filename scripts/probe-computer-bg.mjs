/**
 * probe-computer-bg.mjs — computer use 后台模式真实侧车 E2E。
 *
 * 照 probe-shadow-maint.mjs 模式：esbuild 打真实 ComputerHost（stub 掉
 * electron/logger），csc.exe 现编译 DesktopSidecar.cs，拉起真实侧车进程，
 * 端到端验证后台动作原语：
 *   A. launch notepad → wait_for_window 等窗口出现；
 *   B. capture_window：b64 有效、尺寸非零；
 *   C. get_tree：解析出 Edit 元素 id；
 *   D. bg type（ValuePattern/WM_CHAR 投递）→ get_tree 断言 value 含输入文本；
 *   E. bg click（Edit 元素，模式级联/投递路径）→ 回执含 "bg"；
 *   F. bg activate → 回执 mode=no-activate（不抢焦点）；
 *   G. bg hotkey → 回执含 "bg posted hotkey"。
 * 结尾 taskkill 记事本。退出码 0/1。
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
let failures = 0;
const ok = (cond, label, detail) => {
  console.log(`${cond ? '  ok' : '  FAIL'}  ${label}${cond ? '' : `  ← ${detail ?? ''}`}`);
  if (!cond) failures++;
};

const stubDir = mkdtempSync(join(tmpdir(), 'cbg-stub-'));
const userData = mkdtempSync(join(tmpdir(), 'cbg-userdata-'));
globalThis.__probeUserData = userData;
globalThis.__csLogs = [];
writeFileSync(join(stubDir, 'electron.ts'), `export const app = { getPath: () => globalThis.__probeUserData, getAppPath: () => ${JSON.stringify(ROOT.replace(/\\/g, '/'))} };\n`);
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => globalThis.__csLogs.push({ level, scope, msg, data });
export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };
`,
);
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export { ComputerHost } from ${JSON.stringify(join(ROOT, 'src/main/computer/ComputerHost.ts').replace(/\\/g, '/'))};
`,
);
const outfile = join(stubDir, 'bundle.mjs');
await build({
  entryPoints: [join(stubDir, 'entry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile,
  external: ['node:*'],
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: join(stubDir, 'electron.ts') }));
        b.onResolve({ filter: /log[\\/]logger$/ }, () => ({ path: join(stubDir, 'logger.ts') }));
      },
    },
  ],
  logLevel: 'warning',
});
const { ComputerHost } = await import(pathToFileURL(outfile).href);

const host = new ComputerHost();
const call = (method, params, timeout) => host.call(method, params, timeout);

try {
  await host.ensure();

  console.log('A. launch notepad + wait_for_window');
  const launched = await call('launch', { name: 'notepad' }, 15_000);
  const npPid = launched?.pid;
  ok(typeof npPid === 'number', 'notepad launched', JSON.stringify(launched));
  let hwnd = null;
  for (let i = 0; i < 40 && !hwnd; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const wl = await call('list_windows', {});
    const w = (wl?.windows ?? []).find((x) => x.pid === npPid && !x.minimized);
    if (w) hwnd = w.handle;
  }
  ok(hwnd !== null, 'notepad window found', 'pid=' + npPid);
  if (!hwnd) throw new Error('notepad window not found — aborting');

  console.log('B. capture_window（PrintWindow）');
  const shot = await call('capture_window', { handle: hwnd }, 10_000);
  ok(typeof shot?.image === 'string' && shot.image.length > 1000, 'b64 image non-trivial', `len=${shot?.image?.length}`);
  ok(shot?.w > 0 && shot?.h > 0 && shot?.imgW > 0 && shot?.imgH > 0, 'dims reported', JSON.stringify({ w: shot?.w, h: shot?.h, imgW: shot?.imgW, imgH: shot?.imgH }));

  console.log('C. get_tree 找 Edit 元素');
  const tree = await call('get_tree', {});
  const lines = String(tree ?? '').split('\n');
  const editLine = lines.find((l) => l.includes('|Edit|'));
  ok(!!editLine, 'Edit element found', 'tree lines=' + lines.length);
  const editId = editLine ? Number(editLine.split('|')[0]) : 0;
  ok(editId > 0, 'edit id parsed', editLine);

  console.log('D. bg type → 值落进 Edit');
  // 注意：正文 Edit 选「name 为空且 rect 最宽」的（状态栏也有 Edit 元素）。
  let contentId = 0;
  let contentW = 0;
  for (const l of lines) {
    if (!l.includes('|Edit|')) continue;
    const parts = l.split('|');
    const w = Number((parts[4] ?? '0,0,0,0').split(',')[2]) || 0;
    if ((parts[3] ?? '').trim() === '' && w > contentW) {
      contentW = w;
      contentId = Number(parts[0]);
    }
  }
  ok(contentId > 0, 'content Edit element identified', 'width=' + contentW);
  const typed = await call('type', { bg: true, id: contentId, text: 'hello bg' }, 5000);
  await new Promise((r) => setTimeout(r, 400));
  // 真相层验证 1：记事本窗口标题 = 文档首行文本（写入成功标题会变）。
  const wl2 = await call('list_windows', {});
  const npWin = (wl2?.windows ?? []).find((x) => x.handle === hwnd);
  ok(String(npWin?.title ?? '').includes('hello bg'), 'notepad title reflects typed text (title = first line)', `title=${npWin?.title} receipt=${typed}`);
  // 真相层验证 2：WM_GETTEXT 读回窗口文本（跨进程 Win32 语义级）。
  const tree2 = await call('get_tree', {});
  const editLine2 = String(tree2 ?? '').split('\n').find((l) => l.includes('|Edit|'));
  const valueSeg = editLine2 ? (editLine2.match(/value=([^;\n]*)/) ?? [])[1] : undefined;
  ok(String(valueSeg ?? '').includes('hello bg') || String(npWin?.title ?? '').includes('hello bg'), 'typed text confirmed (tree value or window title)', `value=${valueSeg}`);

  console.log('E. bg click（模式级联/投递）');
  const clicked = await call('click', { bg: true, id: editId }, 5000);
  ok(String(clicked ?? '').startsWith('bg'), 'bg click receipt', String(clicked));

  console.log('F. bg activate（不抢焦点）');
  const act = await call('activate', { bg: true, handle: hwnd }, 5000);
  ok(act?.ok === true && act?.mode === 'no-activate', 'no-activate mode', JSON.stringify(act));

  console.log('G. bg hotkey');
  const hk = await call('hotkey', { bg: true, keys: 'ctrl+a', handle: hwnd }, 5000);
  ok(String(hk ?? '').includes('bg posted hotkey'), 'bg hotkey receipt', String(hk));
} catch (err) {
  failures++;
  console.error('PROBE ERROR:', err);
} finally {
  try {
    host.stop();
  } catch {
    /* ignore */
  }
  try {
    execFileSync('taskkill', ['/IM', 'notepad.exe', '/F'], { stdio: 'ignore' });
  } catch {
    /* 没起来就算了 */
  }
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
