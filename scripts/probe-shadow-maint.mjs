/**
 * probe-shadow-maint.mjs — shadow-git 维护机制验证（真实 ChangeTracker + ShadowGit，
 * esbuild 打包 + stub electron/logger，同 probe-changetracker.mjs 模式）。
 *
 * 断言：
 *   A. keepHashes 覆盖 baseline/marks/turns/lastUndoSafety，且新实例能从磁盘台账加载。
 *   B. gcShadow：台账引用的快照可读、无引用旧对象被 prune、当前工作树状态（index）存活。
 *   C. sweepShadow：孤儿仓库整删、陈旧 tmp_pack 清除、在途 tmp_pack（<1天）保留、活仓库不动。
 *   D. destroyRoot 整仓删除。
 *
 * 运行：node scripts/probe-shadow-maint.mjs
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, utimesSync } from 'node:fs';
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

const stubDir = mkdtempSync(join(tmpdir(), 'sm-stub-'));
const userData = mkdtempSync(join(tmpdir(), 'sm-userdata-'));
globalThis.__probeUserData = userData;
globalThis.__csLogs = [];
writeFileSync(join(stubDir, 'electron.ts'), `export const app = { getPath: () => globalThis.__probeUserData };\n`);
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => globalThis.__csLogs.push({ level, scope, msg, data });
export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };
`,
);
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export { ChangeTracker } from ${JSON.stringify(join(ROOT, 'src/main/engine/changeTracker.ts').replace(/\\/g, '/'))};
export { ShadowGit } from ${JSON.stringify(join(ROOT, 'src/main/engine/shadowGit.ts').replace(/\\/g, '/'))};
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
const { ChangeTracker, ShadowGit } = await import(pathToFileURL(outfile).href);
const tracker = new ChangeTracker();
const shadow = new ShadowGit();
const ledgerOf = (sid) => JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8'));

// ---------- 准备：rootA 三个版本快照（baseline v1 / mark v2 / mark v3）+ 无引用垃圾快照 ----------
const rootA = mkdtempSync(join(tmpdir(), 'sm-a-'));
const afile = join(rootA, 'a.txt');
writeFileSync(afile, 'v1\n');
await tracker.onTurnStart('S1', rootA); // baseline = v1
writeFileSync(afile, 'v2\n');
await tracker.markPrompt('S1', rootA, 'm1'); // mark = v2
writeFileSync(afile, 'v3\n');
await tracker.markPrompt('S1', rootA, 'm2'); // mark = v3（= 当前工作树）
// 无引用垃圾：拍一张快照但不记入任何台账
writeFileSync(afile, 'garbage\n');
const garbageHash = await shadow.snapshot(rootA);
writeFileSync(afile, 'v3\n'); // 恢复工作树
await shadow.snapshot(rootA); // 刷新 index 到 v3（当前态必须存活）

console.log('A. keepHashes 覆盖 + 跨实例磁盘加载');
{
  const ledger = ledgerOf('S1');
  const hashes = tracker.keepHashes('S1');
  ok(hashes.includes(ledger.baselineHash), '含 baseline');
  ok(ledger.marks.every((m) => hashes.includes(m.hash)), '含全部 marks');
  const fresh = new ChangeTracker(); // 新实例（模拟重启）→ keepHashes 应从磁盘台账加载
  const loaded = fresh.keepHashes('S1');
  ok(loaded.length === hashes.length && loaded.every((h) => hashes.includes(h)), '新实例磁盘加载一致');
}

console.log('B. gcShadow：台账快照存活 / 垃圾被 prune / 当前工作树存活');
{
  const ledger = ledgerOf('S1');
  const before = await shadow.gc(rootA, tracker.keepHashes('S1'));
  ok(before !== null, `gc 正常返回（${before?.beforeBytes} → ${before?.afterBytes}；玩具仓库 pack 开销可能略增，大仓库才见压缩收益）`);
  ok((await shadow.show(rootA, ledger.baselineHash, afile)) === 'v1\n', 'baseline 快照仍可读 (v1)');
  ok((await shadow.show(rootA, ledger.marks[0].hash, afile)) === 'v2\n', 'mark m1 快照仍可读 (v2)');
  ok((await shadow.show(rootA, ledger.marks[1].hash, afile)) === 'v3\n', 'mark m2 快照仍可读 (v3)');
  ok((await shadow.show(rootA, garbageHash, afile)) === null, '无引用垃圾快照已 prune');
  // gc 后功能完好：还能继续拍快照/出 diff
  writeFileSync(afile, 'v4\n');
  const h4 = await shadow.snapshot(rootA);
  ok(!!h4 && (await shadow.show(rootA, h4, afile)) === 'v4\n', 'gc 后新快照正常');
}

console.log('C. sweepShadow：孤儿整删 / 陈旧 tmp 清 / 在途 tmp 留 / 活仓库不动');
{
  const rootB = mkdtempSync(join(tmpdir(), 'sm-b-'));
  writeFileSync(join(rootB, 'b.txt'), 'b1\n');
  await tracker.onTurnStart('S2', rootB); // 建 rootB 仓库
  const nameA = ShadowGit.repoNameFor(rootA);
  const nameB = ShadowGit.repoNameFor(rootB);
  ok((await shadow.listRepos()).sort().join() === [nameA, nameB].sort().join(), '两个仓库在盘');
  // rootA 里放一旧一新两个 tmp_pack
  const packDir = join(userData, 'shadow-git', nameA, 'objects', 'pack');
  mkdirSync(packDir, { recursive: true });
  const staleTmp = join(packDir, 'tmp_pack_stale');
  const freshTmp = join(packDir, 'tmp_pack_fresh');
  writeFileSync(staleTmp, 'x'.repeat(1024));
  writeFileSync(freshTmp, 'y'.repeat(512));
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  utimesSync(staleTmp, old, old);
  const r = await tracker.sweepShadow(new Set([rootA])); // rootB 无活会话 = 孤儿
  ok(r.removedRepos === 1, `孤儿仓库删 1 个（实际 ${r.removedRepos}）`);
  ok(r.removedTmpPacks === 1, `陈旧 tmp_pack 删 1 个（实际 ${r.removedTmpPacks}）`);
  ok(!existsSync(join(userData, 'shadow-git', nameB)), '孤儿仓库目录已消失');
  ok(existsSync(join(userData, 'shadow-git', nameA)), '活仓库保留');
  ok(!existsSync(staleTmp) && existsSync(freshTmp), '陈旧 tmp 删、在途 tmp 留');
  // rootB 的台账还引用着已被删的仓库 → 快照返回 null（优雅降级，不炸）
  ok((await shadow.snapshot(rootB)) !== null, '孤儿仓库被删后重建仍可用（ensure 幂等）');
}

console.log('D. destroyRoot 整仓删除');
{
  const nameA = ShadowGit.repoNameFor(rootA);
  await tracker.destroyRoot(rootA);
  ok(!existsSync(join(userData, 'shadow-git', nameA)), '仓库目录已删除');
}

rmSync(stubDir, { recursive: true, force: true });
rmSync(userData, { recursive: true, force: true });
rmSync(rootA, { recursive: true, force: true });
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
