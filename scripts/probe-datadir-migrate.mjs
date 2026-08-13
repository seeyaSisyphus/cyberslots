/**
 * probe-datadir-migrate.mjs — 数据目录迁移验证（真实 dataDir.ts，
 * esbuild 打包 + stub electron/logger，同 probe-shadow-maint.mjs 模式）。
 *
 * 断言：
 *   A. inspectDataDir：目标不存在 → 非空=false；isCurrent 判定；''解析为默认目录。
 *   B. migrateDataDir：全量复制（含带空格的站点存储目录）、MIGRATE_SKIP 跳过
 *      Chromium 缓存/锁文件、mtime 保留、复制完成才写指针、返回计数正确。
 *   C. 守卫：目标=当前目录抛错、目标在当前目录内部抛错，且失败不写指针。
 *   D. migrateDataDir('')：迁回默认目录 + 清除指针文件。
 *
 * 运行：node scripts/probe-datadir-migrate.mjs
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync, statSync } from 'node:fs';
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
   };\n`,
);
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => globalThis.__csLogs.push({ level, scope, msg, data });
export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };
`,
);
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
// mtime 保留断言：把 settings.json 拨到过去
const oldTime = new Date('2020-01-02T03:04:05Z');
utimesSync(join(userData, 'settings.json'), oldTime, oldTime);

const target = join(tmpdir(), `dd-target-${Date.now()}`);
const pointerFile = join(appPath, '.data-path.json');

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
ok(r.entries === 3 && r.skipped === 2, `B1 计数: entries=3 skipped=2（实际 ${r.entries}/${r.skipped}）`);
ok(readFileSync(join(target, 'settings.json'), 'utf8') === '{"theme":"dark"}\n', 'B2 settings.json 已复制');
ok(readFileSync(join(target, 'messages', 's1.jsonl'), 'utf8') === '{"msg":1}\n', 'B3 messages/ 递归复制');
ok(existsSync(join(target, 'Local Storage', 'leveldb', 'CURRENT')), 'B4 站点存储（带空格目录名）已复制');
ok(!existsSync(join(target, 'Cache')) && !existsSync(join(target, 'SingletonLock')), 'B5 Chromium 缓存/锁文件跳过');
ok(statSync(join(target, 'settings.json')).mtimeMs === statSync(join(userData, 'settings.json')).mtimeMs, 'B6 mtime 保留');
const pointer = JSON.parse(readFileSync(pointerFile, 'utf8'));
ok(pointer.dataDir === target, 'B7 复制完成后指针已写入目标');
const i4 = await inspectDataDir(target);
ok(i4.nonEmpty, 'B8 迁移后 inspect 非空=true');
// 进度推送：条目边界必发（5 个顶级条目含跳过）、items 逐条计数、负载字段完整
const lastP = progress[progress.length - 1];
ok(progress.length >= 3 && lastP.entries === 3 && lastP.totalEntries === 5, `B9 进度条目边界推送（推送 ${progress.length} 次，末态 ${lastP.entries}/${lastP.totalEntries}）`);
ok(lastP.items >= 6 && typeof lastP.current === 'string', `B10 进度 items 计数（=${lastP.items}）+ current 字段`);

// ---------- C. 守卫 ----------
let threw = 0;
try { await migrateDataDir(userData); } catch { threw++; }
try { await migrateDataDir(join(userData, 'sub')); } catch { threw++; }
try { await migrateDataDir(dirname(userData)); } catch { threw++; }
ok(threw === 3, 'C1 目标=当前 / 目标在当前内部 / 当前在目标内部 均抛错');
ok(readFileSync(pointerFile, 'utf8') === JSON.stringify({ dataDir: target }, null, 2), 'C2 守卫失败后指针不变');
try { await migrateDataDir('relative/path'); threw++; } catch { /* 非绝对路径抛错 */ }
ok(threw === 3, 'C3 非绝对路径抛错');

// ---------- D. 迁回默认 ----------
const r2 = await migrateDataDir('');
ok(r2.target === join(appData, 'CyberSlots'), "D1 '' 迁回默认目录");
ok(existsSync(join(appData, 'CyberSlots', 'settings.json')), 'D2 默认目录数据已复制');
ok(!existsSync(pointerFile), "D3 setDataDir('') 清除指针文件");

console.log(failures === 0 ? '\n全部断言通过' : `\n${failures} 条断言失败`);
process.exit(failures === 0 ? 0 : 1);
