/**
 * probe-data-dir-pointer.mjs — 数据目录指引机制验证（真实 dataDir.ts，
 * esbuild 打包 + stub electron，同 probe-path-rebase.mjs 模式）。
 *
 * 覆盖本轮改动：
 *   A. 打包版迁移：exe 旁指针 + 默认目录兜底指引双双写入（isPackaged=true）。
 *   B. 新 exe 文件夹（无 exe 旁指针）→ 兜底指引生效，readPointer 穿透找回
 *      迁移后的目录（免安装版换文件夹更新的核心场景）。
 *   C. 延迟删除：scheduleOldDataDirRemoval 写待删标记到新目录；换新 exe
 *      位置后 processPendingOldDataDir 执行（trashItem 被调、标记清除）。
 *   D. 删除的是默认目录 → 兜底指引重建（指向当前指针值）。
 *   E. 防误删：未知目录 schedule 抛错；dev 模式（isPackaged=false）兜底不启用。
 *   F. 迁移复制跳过 data-path.json（兜底指引不进新目录）。
 */

import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

// ---- stub 与目录布局 ---------------------------------------------------------

const stubDir = mkdtempSync(join(tmpdir(), 'dp-stub-'));
const appData = mkdtempSync(join(tmpdir(), 'dp-appdata-'));
const defaultDir = join(appData, 'CyberSlots');
const oldExeDir = mkdtempSync(join(tmpdir(), 'dp-oldexe-'));
const newExeDir = mkdtempSync(join(tmpdir(), 'dp-newexe-'));
const userData = mkdtempSync(join(tmpdir(), 'dp-userdata-')); // 旧 userData（迁移源）
const targetDir = mkdtempSync(join(tmpdir(), 'dp-target-')); // 迁移目标（新 userData）

globalThis.__csLogs = [];
globalThis.__trash = [];
globalThis.__probeState = { isPackaged: true, execPath: join(oldExeDir, 'CyberSlots.exe') };
globalThis.__probePaths = { userData, appData };

// process.execPath 可写：pointerFile() 打包分支直接读它，探针改写以模拟
// 「不同文件夹的 exe」。
process.execPath = join(oldExeDir, 'CyberSlots.exe');

writeFileSync(
  join(stubDir, 'electron.ts'),
  `export const app = {
  get isPackaged() { return globalThis.__probeState.isPackaged; },
  getAppPath: () => ${JSON.stringify(stubDir)},
  getPath: (n) => (n === 'appData' ? ${JSON.stringify(appData)} : globalThis.__probePaths.userData),
  setPath: (n, v) => { globalThis.__probePaths[n] = v; },
};
export const shell = { trashItem: async (p) => { globalThis.__trash.push(p); } };
`,
);
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => globalThis.__csLogs.push({ level, scope, msg, data });
export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };
`,
);
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export {
  migrateDataDir,
  scheduleOldDataDirRemoval,
  processPendingOldDataDir,
  resolveUserDataDir,
  setDataDir,
} from ${JSON.stringify(join(ROOT, 'src/main/config/dataDir.ts').replace(/\\/g, '/'))};
`,
);
const outfile = join(stubDir, 'bundle.mjs');
await build({
  entryPoints: [join(stubDir, 'entry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  alias: { '@shared': join(ROOT, 'src/shared') },
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: join(stubDir, 'electron.ts') }));
        b.onResolve({ filter: /log[\\/]logger$/ }, () => ({ path: join(stubDir, 'logger.ts') }));
      },
    },
  ],
  logLevel: 'silent',
});

const { migrateDataDir, scheduleOldDataDirRemoval, processPendingOldDataDir, setDataDir } = await import(
  `file://${outfile.replace(/\\/g, '/')}`
);

// ---- 造数据 -----------------------------------------------------------------

// 旧 exe 旁已有指针（老版本在用自定义目录）。
writeFileSync(join(oldExeDir, 'data-path.json'), JSON.stringify({ dataDir: userData }, null, 2));
// 旧 userData 里的数据文件（签名用）+ 一个 Chromium 锁文件（删除前应被摘除）。
mkdirSync(join(userData, 'pasted'), { recursive: true });
writeFileSync(join(userData, 'settings.json'), '{"theme":"dark"}');
writeFileSync(join(userData, 'pasted', 'a.png'), 'png-bytes');
writeFileSync(join(userData, 'lockfile'), 'lock');

// ---- A. 打包版迁移：双指针写入 ----------------------------------------------

const r = await migrateDataDir(targetDir);
const besideOld = JSON.parse(readFileSync(join(oldExeDir, 'data-path.json'), 'utf8'));
const fallback = join(defaultDir, 'data-path.json');

let failures = 0;
const check = (name, cond) => {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.error(`FAIL  ${name}`);
  }
};

check('A1 迁移成功', r.sourceDir === userData && r.target === targetDir);
check('A2 exe 旁指针指向新目录', besideOld.dataDir === targetDir);
check('A3 兜底指引已写入默认目录', existsSync(fallback));
check('A4 兜底指引指向新目录', JSON.parse(readFileSync(fallback, 'utf8')).dataDir === targetDir);
check('A5 新目录未复制 data-path.json', !existsSync(join(targetDir, 'data-path.json')));
check('A6 原目录非默认目录时 beaconAtSource=false', r.beaconAtSource === false);

// ---- B. 新 exe 文件夹：兜底指引穿透 -------------------------------------------

// 模拟免安装版更新：新 exe 解压到新文件夹（无指针），旧文件夹连同指针仍在。
process.execPath = join(newExeDir, 'CyberSlots.exe');
const resolved = setDataDir(targetDir); // 新 exe 旁写指针（如用户重新选择同目录）
check('B1 新 exe 旁指针写入', JSON.parse(readFileSync(join(newExeDir, 'data-path.json'), 'utf8')).dataDir === targetDir);
check('B2 setDataDir 返回 applied', resolved.pending === targetDir);

// 更关键：新 exe 旁无指针时（用户没重新选目录，直接启动），readPointer 应穿透兜底。
// 通过 scheduleOldDataDirRemoval 的 next 校验间接验证（它内部用 readPointer）。
rmSync(join(newExeDir, 'data-path.json'));
let scheduleNext = '';
try {
  scheduleOldDataDirRemoval(targetDir);
} catch (err) {
  scheduleNext = String(err.message);
}
check('B3 无 exe 旁指针时 next 判定来自兜底（拒删 next 目录）', scheduleNext.includes('next data directory'));

// ---- C. 延迟删除 ------------------------------------------------------------

// 恢复新 exe 旁指针，调度删除旧 userData。
writeFileSync(join(newExeDir, 'data-path.json'), JSON.stringify({ dataDir: targetDir }, null, 2));
scheduleOldDataDirRemoval(userData);
const marker = join(targetDir, 'pending-remove.json');
check('C1 待删标记写入新目录（next 目录）', existsSync(marker));
check('C2 标记内容指向旧目录', JSON.parse(readFileSync(marker, 'utf8')).removeOld === userData);
check('C3 调度不实际删除（延迟语义）', existsSync(userData) && globalThis.__trash.length === 0);

// 模拟重启：processPendingOldDataDir 执行（此时 userData 已指向新目录）。
globalThis.__probePaths.userData = targetDir;
await processPendingOldDataDir();
check('C4 执行后旧目录进回收站', globalThis.__trash.includes(userData));
check('C5 待删标记已清除', !existsSync(marker));

// ---- D. 删除默认目录 → 兜底重建 ----------------------------------------------

// 重置：指针指向 targetDir，调度删除默认目录（迁离默认目录的场景）。
mkdirSync(defaultDir, { recursive: true });
writeFileSync(join(defaultDir, 'settings.json'), '{"theme":"dark"}');
writeFileSync(join(defaultDir, 'lockfile'), 'lock');
scheduleOldDataDirRemoval(defaultDir);
globalThis.__trash.length = 0;
await processPendingOldDataDir();
check('D1 默认目录进回收站', globalThis.__trash.includes(defaultDir));
check('D2 兜底指引已重建（指向当前指针）', existsSync(fallback) && JSON.parse(readFileSync(fallback, 'utf8')).dataDir === targetDir);

// ---- E. 防误删守卫 -----------------------------------------------------------

let threw = 0;
try { scheduleOldDataDirRemoval(join(appData, 'RandomDir')); } catch { threw++; }
try { scheduleOldDataDirRemoval('relative/path'); } catch { threw++; }
mkdirSync(join(appData, 'RandomDir'), { recursive: true });
writeFileSync(join(appData, 'RandomDir', 'note.txt'), 'not app data');
try { scheduleOldDataDirRemoval(join(appData, 'RandomDir')); } catch { threw++; }
check('E1 未知/相对路径/无签名目录均拒删', threw === 3);

// dev 模式（isPackaged=false）：兜底不启用，setDataDir 不写兜底文件。
globalThis.__probeState.isPackaged = false;
rmSync(fallback, { force: true });
setDataDir(targetDir);
check('E2 dev 模式不写兜底指引', !existsSync(fallback));

globalThis.__probeState.isPackaged = true;

globalThis.__probePaths.userData = defaultDir;
mkdirSync(join(defaultDir, 'pasted'), { recursive: true });
writeFileSync(join(defaultDir, 'settings.json'), '{"theme":"dark"}');
writeFileSync(join(defaultDir, 'pasted', 'a.png'), 'png-bytes');
const target2 = mkdtempSync(join(tmpdir(), 'dp-target2-'));
const r2 = await migrateDataDir(target2);
check('F1 原目录=默认目录时 beaconAtSource=true', r2.beaconAtSource === true);
rmSync(target2, { recursive: true, force: true });

console.log('');
if (failures > 0) {
  console.log(`${failures} FAILURES`);
  process.exitCode = 1;
} else {
  console.log('ALL PASS');
}

// ---- 清理 --------------------------------------------------------------------

rmSync(stubDir, { recursive: true, force: true });
rmSync(oldExeDir, { recursive: true, force: true });
rmSync(newExeDir, { recursive: true, force: true });
rmSync(userData, { recursive: true, force: true });
rmSync(targetDir, { recursive: true, force: true });
rmSync(appData, { recursive: true, force: true });
