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

// 夹具基线刻意避开系统临时目录：生产侧对「临时目录」有明确闸门
// （writeFallbackPointer 拒绝把临时路径写进全局兜底锚点），夹具若落在
// temp 下会把闸门与业务断言混在一起，测不出真实语义。
const PROBE_BASE = join(ROOT, '.dev', 'probe-data-dir-pointer');
rmSync(PROBE_BASE, { recursive: true, force: true });
mkdirSync(PROBE_BASE, { recursive: true });

const stubDir = mkdtempSync(join(PROBE_BASE, 'dp-stub-'));
const appData = mkdtempSync(join(PROBE_BASE, 'dp-appdata-'));
const defaultDir = join(appData, 'CyberSlots');
const oldExeDir = mkdtempSync(join(PROBE_BASE, 'dp-oldexe-'));
const newExeDir = mkdtempSync(join(PROBE_BASE, 'dp-newexe-'));
const userData = mkdtempSync(join(PROBE_BASE, 'dp-userdata-')); // 旧 userData（迁移源）
const targetDir = mkdtempSync(join(PROBE_BASE, 'dp-target-')); // 迁移目标（新 userData）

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
  commandLine: { getSwitchValue: (n) => (n === 'user-data-dir' ? (globalThis.__probeCliUserData ?? '') : '') },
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
// worktree 修复是迁移收尾的尽力而为环节（迁移主链路不依赖它），stub 掉以避免
// 把 WorktreeService → fsService 的 Electron 依赖（BrowserWindow/dialog）整条
// 拖进探针 stub。
writeFileSync(join(stubDir, 'worktree.ts'), 'export async function repairMigratedWorktrees() { return 0; }\n');
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export {
  migrateDataDir,
  scheduleOldDataDirRemoval,
  processPendingOldDataDir,
  resolveUserDataDir,
  logDataDirResolution,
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
      b.onResolve({ filter: /worktree[\\/]WorktreeService$/ }, () => ({ path: join(stubDir, 'worktree.ts') }));
    },
  },
  ],
  logLevel: 'silent',
});

const {
  migrateDataDir,
  scheduleOldDataDirRemoval,
  processPendingOldDataDir,
  setDataDir,
  resolveUserDataDir,
  logDataDirResolution,
} = await import(`file://${outfile.replace(/\\/g, '/')}`);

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

// ---- G. 临时目录污染闸门 + 来源诊断 -----------------------------------------

// 场景：隔离运行（冒烟/探针）把 exe 旁指针指向临时目录。若照旧同步进兜底，
// 此后「重建删掉 exe 旁指针 → 穿透读兜底」就会把正式启动带到临时空目录
// （2026-09-24 实测事故）。此处断言：临时目录绝不写入全局兜底。
// 真正的系统临时目录（闸门判据即 tmpdir()）：模拟隔离实例把 userData 落在 temp。
const tempUserData = mkdtempSync(join(tmpdir(), 'dp-temp-userdata-'));
writeFileSync(join(newExeDir, 'data-path.json'), JSON.stringify({ dataDir: tempUserData }, null, 2));
rmSync(fallback, { force: true });
globalThis.__probePaths.userData = tempUserData;
resolveUserDataDir();
check('G1 临时目录指针不写入兜底指引', !existsSync(fallback));

// 非临时目录（正常自定义目录）照旧同步进兜底（B 组语义不回归）。
writeFileSync(join(newExeDir, 'data-path.json'), JSON.stringify({ dataDir: targetDir }, null, 2));
resolveUserDataDir();
check('G2 正常目录仍同步进兜底', JSON.parse(readFileSync(fallback, 'utf8')).dataDir === targetDir);

// 来源诊断：解析结果应记账并在 ready 后输出（source 表明谁赢了）。
globalThis.__csLogs.length = 0;
logDataDirResolution();
const diag = globalThis.__csLogs.find((l) => l.msg === 'data dir resolved');
check('G3 输出数据目录来源诊断行', !!diag && diag.data.source === 'beside' && diag.data.dir === targetDir);

// 无 exe 旁指针时来源应为 fallback（兜底指引生效）。
rmSync(join(newExeDir, 'data-path.json'));
globalThis.__csLogs.length = 0;
resolveUserDataDir();
logDataDirResolution();
const diag2 = globalThis.__csLogs.find((l) => l.msg === 'data dir resolved');
check('G4 无 exe 旁指针时来源标记 fallback', !!diag2 && diag2.data.source === 'fallback');

// CS_USER_DATA_DIR 让位：隔离运行直指目标目录，且不污染兜底。
// 注意用非临时目录——隔离运行若落在非常规路径（如 scratch），同样不得污染兜底。
const isoDir = mkdtempSync(join(PROBE_BASE, 'dp-iso-'));
rmSync(fallback, { force: true });
process.env.CS_USER_DATA_DIR = isoDir;
globalThis.__csLogs.length = 0;
const forcedDir = resolveUserDataDir();
logDataDirResolution();
delete process.env.CS_USER_DATA_DIR;
const diag3 = globalThis.__csLogs.find((l) => l.msg === 'data dir resolved');
check('G5 CS_USER_DATA_DIR 优先且标记 env', forcedDir === isoDir && !!diag3 && diag3.data.source === 'env');
check('G6 让位运行不污染兜底指引', !existsSync(fallback));

// --user-data-dir 命令行开关（2026-09-24 事故的真实触发方式）：同样让位且不污染。
// 用非临时目录以证明「让位判据来自开关本身」，而非仅靠临时目录闸门兜住。
globalThis.__probeCliUserData = isoDir;
globalThis.__csLogs.length = 0;
const cliDir = resolveUserDataDir();
logDataDirResolution();
const diag4 = globalThis.__csLogs.find((l) => l.msg === 'data dir resolved');
check('G7 --user-data-dir 让位且标记 cli', cliDir === isoDir && !!diag4 && diag4.data.source === 'cli');
check('G8 命令行隔离不污染兜底指引', !existsSync(fallback));

rmSync(tempUserData, { recursive: true, force: true });

console.log('');
if (failures > 0) {
  console.log(`${failures} FAILURES`);
  process.exitCode = 1;
} else {
  console.log('ALL PASS');
}

// ---- 清理 --------------------------------------------------------------------

rmSync(PROBE_BASE, { recursive: true, force: true });
