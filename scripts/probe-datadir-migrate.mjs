/**
 * probe-datadir-migrate.mjs — 数据目录迁移验证（真实 dataDir.ts，
 * esbuild 打包 + stub electron/logger，同 probe-shadow-maint.mjs 模式）。
 *
 * 断言：
 *   A. inspectDataDir：目标不存在 → 非空=false；isCurrent 判定；''解析为默认目录。
 *   B. migrateDataDir：全量复制（含带空格的站点存储目录）、MIGRATE_SKIP 跳过
 *      Chromium 缓存/锁文件、mtime 保留、复制完成才写指针、返回计数正确。
 *   E. 预检：requiredBytes 与复制口径一致（跳过依赖/链接/易失项）、writable/
 *      freeBytes/insufficientSpace 字段齐全、不可写目标在复制前被拦截。
 *   B'. 复制策略：node_modules 任意层级排除、符号链接只复制链接本身（不穿透）、
 *      .asar 路径原样复制、复制期间 process.noAsar 置位并在收尾复原。
 *   C. 守卫：目标=当前目录抛错、目标在当前目录内部抛错，且失败不写指针。
 *   D. migrateDataDir('')：迁回默认目录 + 清除指针文件。
 *
 * 运行：node scripts/probe-datadir-migrate.mjs
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync, statSync, symlinkSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? '  ✓' : '  ✗ FAIL'} ${label}`);
  if (!cond) failures++;
};

const stubDir = mkdtempSync(join(tmpdir(), 'dd-stub-'));
const userData = mkdtempSync(join(tmpdir(), 'dd-userdata-'));
const appData = mkdtempSync(join(tmpdir(), 'dd-appdata-'));
const appPath = mkdtempSync(join(tmpdir(), 'dd-apppath-'));
globalThis.__probeUserData = userData;
globalThis.__probeAppData = appData;
globalThis.__probeAppPath = appPath;
globalThis.__csLogs = [];

writeFileSync(
  join(stubDir, 'electron.ts'),
  `export const app = {
     isPackaged: false,
     getAppPath: () => globalThis.__probeAppPath,
     getPath: (name) => name === 'appData' ? globalThis.__probeAppData : globalThis.__probeUserData,
   };\nexport const shell = {\n  openPath: async () => '',\n  openExternal: async () => '',\n  showItemInFolder: () => {},\n};\n`,
);
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => globalThis.__csLogs.push({ level, scope, msg, data });
export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };
`,
);
// worktree 修复是迁移收尾的尽力而为环节（迁移主链路不依赖它），stub 掉以避免
// 把 WorktreeService → fsService 的 Electron 依赖整条拖进探针。
writeFileSync(join(stubDir, 'worktree.ts'), 'export async function repairMigratedWorktrees() { return 0; }\n');
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export { inspectDataDir, migrateDataDir, setDataDir } from ${JSON.stringify(join(ROOT, 'src/main/config/dataDir.ts').replace(/\\/g, '/'))};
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
  alias: { '@shared': join(ROOT, 'src/shared') },
  external: ['node:*'],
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
  logLevel: 'warning',
});
const { inspectDataDir, migrateDataDir } = await import(pathToFileURL(outfile).href);

// ---------- 准备：伪造当前 userData ----------
writeFileSync(join(userData, 'settings.json'), '{"theme":"dark"}\n');
mkdirSync(join(userData, 'messages'));
writeFileSync(join(userData, 'messages', 's1.jsonl'), '{"msg":1}\n');
mkdirSync(join(userData, 'Local Storage', 'leveldb'), { recursive: true });
writeFileSync(join(userData, 'Local Storage', 'leveldb', 'CURRENT'), 'x\n');
// 应跳过的易失条目
mkdirSync(join(userData, 'Cache'));
writeFileSync(join(userData, 'Cache', 'junk'), 'c\n');
writeFileSync(join(userData, 'SingletonLock'), 'lock\n');
// 依赖目录（任意层级 node_modules 一律不迁移）
mkdirSync(join(userData, 'worktrees', 'demo', 'node_modules', 'pkg'), { recursive: true });
writeFileSync(join(userData, 'worktrees', 'demo', 'node_modules', 'pkg', 'index.js'), 'x'.repeat(4096));
mkdirSync(join(userData, 'worktrees', 'demo', 'src'), { recursive: true });
writeFileSync(join(userData, 'worktrees', 'demo', 'src', 'a.ts'), 'export {};\n');
// 含 .asar 的路径必须原样复制（Electron 下靠 noAsar 旁路，否则抛 Invalid package）
writeFileSync(join(userData, 'worktrees', 'demo', 'app.asar'), 'fake-asar-bytes');
// 符号链接（junction）：只复制链接本身，不把外链目标整棵树并进来
const linkTarget = mkdtempSync(join(tmpdir(), 'dd-linktarget-'));
writeFileSync(join(linkTarget, 'payload.bin'), Buffer.alloc(8192, 7));
let linkCreated = false;
try {
  symlinkSync(linkTarget, join(userData, 'worktrees', 'demo', 'linked-out'), 'junction');
  linkCreated = true;
} catch (err) {
  console.log(`  ! 无法创建测试用 junction（${err.code ?? err.message}）→ 跳过链接断言`);
}
// mtime 保留断言：把 settings.json 拨到过去
const oldTime = new Date('2020-01-02T03:04:05Z');
utimesSync(join(userData, 'settings.json'), oldTime, oldTime);

const target = join(tmpdir(), `dd-target-${Date.now()}`);
const pointerFile = join(appPath, '.data-path.json');

// 复制期间的 noAsar 开关：纯 Node 无 ASAR 拦截，但置位/复原行为可断言
const noAsarTrace = [];
let noAsarSeen;
Object.defineProperty(process, 'noAsar', {
  configurable: true,
  get: () => noAsarSeen,
  set: (v) => {
    noAsarSeen = v;
    noAsarTrace.push(v);
  },
});

// ---------- A. inspect ----------
const i1 = await inspectDataDir(target);
ok(i1.target === target && !i1.isCurrent && !i1.nonEmpty, 'A1 inspect: 目标不存在 → 非空=false');
const i2 = await inspectDataDir(userData);
ok(i2.isCurrent, 'A2 inspect: 目标=当前目录 → isCurrent=true');
const i3 = await inspectDataDir('');
ok(i3.target === join(appData, 'CyberSlots'), "A3 inspect: '' 解析为默认目录");

// ---------- B. migrate ----------
const progress = [];
const r = await migrateDataDir(target, (p) => progress.push({ ...p }));
ok(r.entries === 4 && r.skipped === 2, `B1 计数: entries=4 skipped=2（实际 ${r.entries}/${r.skipped}）`);
ok(readFileSync(join(target, 'settings.json'), 'utf8') === '{"theme":"dark"}\n', 'B2 settings.json 已复制');
ok(readFileSync(join(target, 'messages', 's1.jsonl'), 'utf8') === '{"msg":1}\n', 'B3 messages/ 递归复制');
ok(existsSync(join(target, 'Local Storage', 'leveldb', 'CURRENT')), 'B4 站点存储（带空格目录名）已复制');
ok(!existsSync(join(target, 'Cache')) && !existsSync(join(target, 'SingletonLock')), 'B5 Chromium 缓存/锁文件跳过');
ok(statSync(join(target, 'settings.json')).mtimeMs === statSync(join(userData, 'settings.json')).mtimeMs, 'B6 mtime 保留');
const pointer = JSON.parse(readFileSync(pointerFile, 'utf8'));
ok(pointer.dataDir === target, 'B7 复制完成后指针已写入目标');
const i4 = await inspectDataDir(target);
ok(i4.nonEmpty, 'B8 迁移后 inspect 非空=true');
// 进度推送：条目边界必发（6 个顶级条目含跳过）、items 逐条计数、负载字段完整
const lastP = progress[progress.length - 1];
ok(progress.length >= 3 && lastP.entries === 4 && lastP.totalEntries === 6, `B9 进度条目边界推送（推送 ${progress.length} 次，末态 ${lastP.entries}/${lastP.totalEntries}）`);
ok(lastP.items >= 11 && lastP.current === '' && lastP.percent === 100, `B10 进度收尾：items=${lastP.items}（node_modules 子树不计）且 percent=100`);

// ---------- B'. 复制策略 ----------
ok(!existsSync(join(target, 'worktrees', 'demo', 'node_modules')), "B'1 node_modules 任意层级均不复制");
ok(readFileSync(join(target, 'worktrees', 'demo', 'app.asar'), 'utf8') === 'fake-asar-bytes', "B'2 含 .asar 的路径原样复制（Electron 下靠 noAsar 旁路）");
ok(readFileSync(join(target, 'worktrees', 'demo', 'src', 'a.ts'), 'utf8') === 'export {};\n', "B'3 普通源码文件照常复制");
if (linkCreated) {
  const copiedLink = join(target, 'worktrees', 'demo', 'linked-out');
  ok(lstatSync(copiedLink).isSymbolicLink() && existsSync(join(copiedLink, 'payload.bin')), "B'4 junction 以链接形式复制（指回外链目标，未并入库）");
}
ok(
  noAsarTrace.includes(true) && noAsarTrace[noAsarTrace.length - 1] === undefined,
  `B'5 复制期间 process.noAsar=true 且收尾复原（trace=${JSON.stringify(noAsarTrace)}）`,
);

// ---------- C. 守卫 ----------
let threw = 0;
try { await migrateDataDir(userData); } catch { threw++; }
try { await migrateDataDir(join(userData, 'sub')); } catch { threw++; }
try { await migrateDataDir(dirname(userData)); } catch { threw++; }
ok(threw === 3, 'C1 目标=当前 / 目标在当前内部 / 当前在目标内部 均抛错');
ok(readFileSync(pointerFile, 'utf8') === JSON.stringify({ dataDir: target }, null, 2), 'C2 守卫失败后指针不变');
let threwRelative = false;
try { await migrateDataDir('relative/path'); } catch { threwRelative = true; }
ok(threwRelative, 'C3 非绝对路径抛错');

// ---------- E. 预检字段与不可写目标闸口 ----------
const expectedBytes = [
  'settings.json',
  'messages/s1.jsonl',
  'Local Storage/leveldb/CURRENT',
  'worktrees/demo/src/a.ts',
  'worktrees/demo/app.asar',
].reduce((sum, rel) => sum + statSync(join(userData, rel)).size, 0);
const i5 = await inspectDataDir(target);
ok(i5.requiredBytes === expectedBytes, `E1 requiredBytes 与复制口径一致（${i5.requiredBytes} vs ${expectedBytes}：跳过 node_modules/链接/易失项）`);
ok(typeof i5.freeBytes === 'number' && i5.freeBytes > 0 && i5.insufficientSpace === false, `E2 空间字段齐全（free=${i5.freeBytes}，insufficient=${i5.insufficientSpace}）`);
ok(i5.writable === true && i5.writeError === undefined, 'E3 可写目标 writable=true');

const blocker = join(tmpdir(), `dd-blocker-${Date.now()}`);
writeFileSync(blocker, 'not a directory');
const blockedTarget = join(blocker, 'sub');
const iBlocked = await inspectDataDir(blockedTarget);
ok(iBlocked.writable === false && typeof iBlocked.writeError === 'string' && iBlocked.writeError.length > 0, `E4 不可写目标 writable=false + 原因（${iBlocked.writeError?.slice(0, 60)}…）`);
let threwBlocked = false;
try { await migrateDataDir(blockedTarget); } catch { threwBlocked = true; }
ok(threwBlocked, 'E5 不可写目标在复制前被拦截（migrate 抛错）');
ok(readFileSync(pointerFile, 'utf8') === JSON.stringify({ dataDir: target }, null, 2), 'E6 预检失败不写指针');

// ---------- D. 迁回默认 ----------
const r2 = await migrateDataDir('');
ok(r2.target === join(appData, 'CyberSlots'), "D1 '' 迁回默认目录");
ok(existsSync(join(appData, 'CyberSlots', 'settings.json')), 'D2 默认目录数据已复制');
ok(!existsSync(pointerFile), "D3 setDataDir('') 清除指针文件");

console.log(failures === 0 ? '\n全部断言通过' : `\n${failures} 条断言失败`);
process.exit(failures === 0 ? 0 : 1);
