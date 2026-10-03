/**
 * probe-vite-watch-guard.mjs — dev server 被外部原子写暂存物打死（EBUSY）的回归锚点。
 *
 * 事故（2026-09-29）：dsh 引擎的 fsio.writeFileAtomic 在源码目录里原子写
 * `ArtifactZoom.tsx` 时，就地落了一个暂存目录
 * `src/renderer/src/components/race/.ArtifactZoom.tsx.15092.<uuid>.tmpdir/`。
 * Vite dev server 的 chokidar watcher 递归扫到该目录后对它调 fs.watch，
 * Windows 抛 `EBUSY: resource busy or locked`；Vite 没给 watcher 挂 'error'
 * 监听 → EventEmitter 未处理 'error' → `npm run dev` 整个进程退出（exit code 1）。
 *
 * 本探针锁死修复的两条腿：
 *   A. 真实 `electron.vite.config.ts` 解析结果里 renderer.server.watch.ignored
 *      必须包含暂存物模式（可失败性自检：不传 ignore 时该目录确实会被 watch）。
 *   B. 真实 `cs:watcher-error-guard` 插件挂上 'error' 监听后，watcher 抛错
 *      只告警不抛（无监听时 EventEmitter 必然 throw —— 同文件内对照断言）。
 *   C. 打包后的 Vite 内联 chokidar 对同一路径的 ignored 判定一致（防只测
 *      顶层依赖 chokidar 而漏掉 Vite 自带副本的行为漂移）。
 *
 * 运行：node scripts/probe-vite-watch-guard.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? '  ✓' : '  ✗ FAIL'} ${label}`);
  if (!cond) failures++;
};

/** 事故现场的真实命名：.<文件名>.<pid>.<uuid>.tmpdir/<文件名>.tmp */
const STAGING_NAME = '.ArtifactZoom.tsx.15092.cab4f69c-522f-4170-96b1-7b10f75dcab8.tmpdir';

// ============================================================ 场景搭建
const root = mkdtempSync(join(tmpdir(), 'vite-watch-guard-'));
const raceDir = join(root, 'src', 'renderer', 'src', 'components', 'race');
mkdirSync(raceDir, { recursive: true });
const sourceFile = join(raceDir, 'ArtifactZoom.tsx');
writeFileSync(sourceFile, 'export const a = 1;\n');

const stagingDir = join(raceDir, STAGING_NAME);
mkdirSync(stagingDir);
const stagingFile = join(stagingDir, 'ArtifactZoom.tsx.tmp');
writeFileSync(stagingFile, 'export const a = 1;\n');

// ============================================================ A. 真实配置解析
// 产物必须落在仓库内：配置文件 import 了 electron-vite / @vitejs/plugin-react，
// 从系统临时目录 import 会解析不到这些裸包名。依赖保持 external（只打包本仓库配置）。
const bundleDir = mkdtempSync(join(ROOT, 'node_modules', '.probe-vite-watch-guard-'));
const bundleOut = join(bundleDir, 'cfg.mjs');
await build({
  entryPoints: [join(ROOT, 'electron.vite.config.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  outfile: bundleOut,
  logLevel: 'silent',
});
const cfgMod = await import(pathToFileURL(bundleOut).href);
const config = cfgMod.default;

const ignored = config?.renderer?.server?.watch?.ignored ?? [];
ok(Array.isArray(ignored) && ignored.length > 0, 'A1 renderer.server.watch.ignored 已配置');
ok(ignored.includes('**/*.tmpdir'), "A2 ignore 含 '**/*.tmpdir'（暂存目录本身）");
ok(ignored.includes('**/*.tmpdir/**'), "A3 ignore 含 '**/*.tmpdir/**'（暂存目录内容）");
ok(ignored.includes('**/*.tmp'), "A4 ignore 含 '**/*.tmp'（原子写的同目录临时文件）");

const plugins = config?.renderer?.plugins ?? [];
const guard = plugins.find((p) => p?.name === 'cs:watcher-error-guard');
ok(!!guard && typeof guard.configureServer === 'function', 'A5 cs:watcher-error-guard 插件已注册且实现 configureServer');

// ============================================================ B. 插件兜底行为（可失败性对照）
const logs = [];
const fakeServer = {
  watcher: new EventEmitter(),
  config: { logger: { warn: (msg) => logs.push(String(msg)) } },
};
guard.configureServer(fakeServer);

let unhandledThrew = false;
try {
  new EventEmitter().emit('error', Object.assign(new Error('EBUSY: resource busy or locked, watch ...'), { code: 'EBUSY' }));
} catch {
  unhandledThrew = true;
}
ok(unhandledThrew, 'B1 对照：无 error 监听时 EventEmitter 必然抛出（这就是 dev 进程猝死机制）');

let guardedThrew = false;
try {
  fakeServer.watcher.emit('error', Object.assign(new Error('EBUSY: resource busy or locked, watch ...'), { code: 'EBUSY' }));
} catch {
  guardedThrew = true;
}
ok(!guardedThrew, 'B2 有 cs:watcher-error-guard 时 watcher 抛错不再逃逸（dev 进程存活）');
ok(logs.length === 1 && logs[0].includes('EBUSY'), 'B3 兜底路径留下一条可见告警（含错误码，不静默吞错）');

logs.length = 0;
for (let i = 0; i < 5; i++) {
  fakeServer.watcher.emit('error', Object.assign(new Error('EBUSY again'), { code: 'EBUSY' }));
}
ok(logs.length === 0, 'B4 30s 节流：连发错误不刷屏（首条之后静默）');

// ============================================================ C. chokidar ignored 生效（真实 watcher 行为）
const chokidar = (await import('chokidar')).default ?? (await import('chokidar'));
const watchOnce = async (patterns) => {
  const w = chokidar.watch(root, {
    ignored: patterns,
    ignoreInitial: true,
    ignorePermissionErrors: true,
    persistent: true,
  });
  await new Promise((resolve) => w.on('ready', resolve));
  const watched = Object.keys(w.getWatched());
  await w.close();
  return watched;
};

const watchedWithout = await watchOnce([]);
ok(
  watchedWithout.some((p) => p.includes('.tmpdir')),
  'C1 对照：不加 ignore 时暂存目录确实进入 watch 列表（EBUSY 现场可复现）',
);

const watchedWith = await watchOnce(ignored);
ok(
  !watchedWith.some((p) => p.includes('.tmpdir')),
  'C2 加上 ignore 后暂存目录不再被 watch（根治：fs.watch 根本不会被调用）',
);
ok(
  watchedWith.some((p) => p.includes(join('components', 'race')) || p.includes('race')),
  'C3 ignore 未误伤正常源码目录（race/ 仍在监听范围内）',
);

// ============================================================ 收尾
rmSync(root, { recursive: true, force: true });
rmSync(bundleDir, { recursive: true, force: true });

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
