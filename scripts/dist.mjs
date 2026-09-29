/**
 * CyberSlots 分发构建入口。
 *
 * 默认一次产出 electron-builder.yml 中配置的两种 Windows 产物：
 *   1. NSIS 安装包  → CyberSlots-<version>-win-x64-setup.exe
 *   2. 免安装绿色版 → CyberSlots-<version>-win-x64-portable.zip
 *
 * 可选模式：
 *   node scripts/dist.mjs --dir        仅生成 win-unpacked（开发自测）
 *   node scripts/dist.mjs --installer  仅生成 NSIS 安装包
 *   node scripts/dist.mjs --portable   仅生成免安装 zip
 *
 * 打包前检查闸口（默认开启）：先跑 npm run typecheck（类型 + 两道 AST 守卫）
 * 与 npm test，全部通过才继续构建；紧急跳过用 --skip-checks（或 DIST_SKIP_CHECKS=1），
 * 跳过即视为未验证产物。
 *
 * 移动端：electron-builder.yml 会把 mobile/dist 打进产物（relay-server/mobile）。
 * mobile/dist 是未跟踪的构建产物，本脚本在打包前按 mtime 校验其新鲜度，缺产物或
 * 落后于 mobile/src、src/shared 就自动重跑 build:mobile（失败阻断）。
 *
 * 用 node 直接调用本地 CLI，避免依赖 cmd/bash 的 set/cross-env 语法，
 * Windows / WSL / CI 行为一致。
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { applyCiPolicyForProcess } from './ci-guard.mjs';
import { collectMobileStaleness } from './mobile-guard.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON_VITE_BIN = 'node_modules/electron-vite/bin/electron-vite.js';
const ELECTRON_BUILDER_BIN = 'node_modules/electron-builder/cli.js';

/**
 * 打包后恢复 exe 旁的数据目录权威指针（data-path.json）。
 *
 * electron-builder 每次打包都会 emptyDir(appOutDir) 清空 win-unpacked，
 * 连用户/程序写在 exe 旁的 data-path.json 一并抹掉。此后启动只能穿透读
 * 默认目录里的兜底指引——兜底一旦被隔离运行（冒烟/探针）指向临时目录，
 * 重建后就会「数据目录跑到别处」。打包期从默认目录兜底把权威指针补回来，
 * 让「重建」不再丢失用户的数据目录选择。
 *
 * 只认默认目录里的兜底（%APPDATA%\CyberSlots\data-path.json）；临时目录
 * 来源判为污染跳过。失败仅告警不阻断打包。
 */
function restoreDataPathPointer() {
  const appData = process.env.APPDATA;
  if (!appData) return;
  const defaultDir = join(appData, 'CyberSlots');
  const src = join(defaultDir, 'data-path.json');
  const dest = join(ROOT, 'dist/win-unpacked/data-path.json');
  try {
    if (!existsSync(src)) return;
    const raw = JSON.parse(readFileSync(src, 'utf8').replace(/^\uFEFF/, ''));
    const dir = typeof raw?.dataDir === 'string' ? raw.dataDir.trim() : '';
    if (!dir) return;
    const tmp = tmpdir();
    if (dir === tmp || dir.startsWith(tmp + '\\') || dir.startsWith(tmp + '/')) {
      console.warn(`[dist] 兜底指针指向临时目录，判为污染不恢复：${dir}`);
      return;
    }
    if (!existsSync(dest)) mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    console.log(`[dist] 已恢复 exe 旁数据目录指针 → ${dir}`);
  } catch (err) {
    console.warn(`[dist] 恢复数据目录指针失败（不阻断）：${err instanceof Error ? err.message : String(err)}`);
  }
}

let phantomCiReported = false;

// 与旧的 Windows 脚本保持一致：构建期间不走系统代理。
// electron-builder 只认环境变量，不读 .npmrc 的 electron_mirror，
// 这里显式带上与 .npmrc 相同的镜像，避免国内网络回源 GitHub 卡死。
// 另剔掉开发壳注入的假 CI（见 ci-guard.mjs）：它在 electron-builder 里会切到发布分支
// （日志 "artifacts will be published if draft release exists"）并跳过写
// dist/builder-effective-config.yaml，在 vitest 里会把内联快照更新锁成只读 ——
// 都不是本机打包该有的语义。真 CI（自带 vendor 变量）不受影响。
function buildEnv() {
  const { env, stripped } = applyCiPolicyForProcess({
    ...process.env,
    NO_PROXY: process.env.NO_PROXY || '*',
    ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
    ELECTRON_BUILDER_BINARIES_MIRROR:
      process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/',
  });
  if (stripped && !phantomCiReported) {
    phantomCiReported = true;
    console.log(`\n[dist] 已忽略开发壳注入的 CI=${stripped}（子进程按本机语义运行；真 CI 自带 vendor 变量时不会剥）`);
  }
  return env;
}

function run(label, bin, args) {
  console.log(`\n[dist] ${label}: node ${bin} ${args.join(' ')}`);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [resolve(ROOT, bin), ...args], {
      cwd: ROOT,
      env: buildEnv(),
      stdio: 'inherit',
    });
    child.on('error', rejectRun);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolveRun();
        return;
      }
      rejectRun(new Error(`${label} failed (code=${code ?? 'null'}, signal=${signal ?? 'none'})`));
    });
  });
}

/**
 * electron devDependency 安装后会带好当前平台的 Electron 目录；只要里面是
 * Windows 版（electron.exe），就直接用本地目录打包，省去 115MB zip 下载。
 * Linux/macOS 上交叉打 Windows 包时没有 electron.exe，仍走镜像下载。
 */
/**
 * 打包前检查闸口：覆盖 dist / dist:win / dist:installer / dist:portable / pack:dir
 * 全部入口。跳过开关只用于紧急场景，跳过时不具备任何类型/测试保证。
 */
const SKIP_CHECKS = process.argv.includes('--skip-checks') || process.env.DIST_SKIP_CHECKS === '1';

function runNpmScript(label, script) {
  const npmCli =
    typeof process.env.npm_execpath === 'string' && /npm-cli\.js$/iu.test(process.env.npm_execpath)
      ? process.env.npm_execpath
      : null;
  console.log(`\n[dist] ${label}: npm run ${script}`);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, 'run', script] : ['run', script], {
      cwd: ROOT,
      // 非 npm_execpath 分支在 Windows 上需要 shell 才能解析 npm.cmd。
      shell: npmCli ? false : process.platform === 'win32',
      env: buildEnv(),
      stdio: 'inherit',
    });
    child.on('error', rejectRun);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolveRun();
        return;
      }
      rejectRun(new Error(`${label} failed (code=${code ?? 'null'}, signal=${signal ?? 'none'})`));
    });
  });
}

function electronDistArgs() {
  const dist = resolve(ROOT, 'node_modules/electron/dist');
  if (existsSync(resolve(dist, 'electron.exe'))) {
    return [`--config.electronDist=${dist}`];
  }
  return [];
}

function builderArgs() {
  const argv = process.argv.slice(2);
  if (argv.includes('--dir')) {
    return ['--win', '--dir'];
  }
  const targets = [];
  if (argv.includes('--installer') || argv.includes('--target=nsis')) {
    targets.push('nsis');
  }
  if (argv.includes('--portable') || argv.includes('--target=zip')) {
    targets.push('zip');
  }
  // 指定了单/双目标就按指定目标打；不带目标参数时走 electron-builder.yml
  // 的 win.target（固定为 nsis + zip 两种）。
  return targets.length > 0 ? ['--win', '--publish', 'never', ...targets] : ['--win', '--publish', 'never'];
}

/**
 * 内置局域网中继（resources/relay-server）随包分发、以 ELECTRON_RUN_AS_NODE 独立
 * 运行，其运行时依赖（ws）必须存在于自己的 node_modules 里（打包产物旁没有可向上
 * 解析的 node_modules，asar 内的依赖对 RUN_AS_NODE 子进程不可见）。electron-builder
 * 的 extraResources 原样拷贝目录，打包前缺依赖就直接装（失败阻断——否则产物必坏）。
 */
function ensureRelayDeps() {
  if (existsSync(resolve(ROOT, 'resources/relay-server/node_modules/ws'))) return Promise.resolve();
  console.log('\n[dist] relay-server deps: npm install --omit=dev (resources/relay-server)');
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
      cwd: resolve(ROOT, 'resources/relay-server'),
      // 与其他子进程同一条环境策略（含假 CI 剥离）：避免「有的子进程剥、有的不剥」
      // 的半应用状态给后续改动埋坑。
      env: buildEnv(),
      shell: true,
      stdio: 'inherit',
    });
    child.on('error', rejectRun);
    child.on('exit', (code) =>
      code === 0 ? resolveRun() : rejectRun(new Error(`relay-server npm install failed (code=${code ?? 'null'})`)),
    );
  });
}

/**
 * 移动端静态页面守卫：产物 relay-server/mobile 必须与源码同步。
 * 判据与两个 mtime 坑见 scripts/mobile-guard.mjs 的模块注释；这里只负责
 * 「过期就重建、失败阻断」。
 */
function ensureMobileDist() {
  const stale = collectMobileStaleness(ROOT);
  if (!stale) {
    console.log('\n[dist] mobile/dist 新鲜，跳过移动端构建');
    return Promise.resolve();
  }
  console.log(`\n[dist] mobile 构建：${stale}`);
  // 全新克隆没有 mobile/node_modules（它是独立 package），build 会因 vite 缺失直接
  // 失败。报错必须指路 —— 否则只看到一句 code=1，不知道缺的是移动端依赖。
  const depsMissing = !existsSync(resolve(ROOT, 'mobile/node_modules'));
  if (depsMissing) console.log('[dist] 检测到 mobile/node_modules 缺失，构建可能因缺依赖失败');
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('npm', ['run', 'build', '--prefix', 'mobile'], {
      cwd: ROOT,
      env: buildEnv(),
      shell: true,
      stdio: 'inherit',
    });
    child.on('error', rejectRun);
    child.on('exit', (code) => {
      if (code === 0) {
        resolveRun();
        return;
      }
      const hint = depsMissing ? '；mobile/node_modules 缺失，先执行 npm install --prefix mobile' : '';
      rejectRun(new Error(`mobile build failed (code=${code ?? 'null'})${hint}`));
    });
  });
}

/**
 * 打包产物完整性校验（防「半拷贝」产物）。
 *
 * electron-builder 拷 Electron 运行时的顺序是**先 emptyDir(appOutDir) 清空、再
 * copyDir 拷贝**（app-builder-lib/out/electron/ElectronFramework.js）。这两步之间
 * 被中断（Ctrl-C、kill、外层超时）就会留下一个「看着有 exe、实际缺一堆运行时文件」
 * 的半成品。它的失败模式极隐蔽：exe 在、能双击，但 Chromium 启动时报
 * `Failed to load .../resources.pak`，渲染层缺资源；产物却像是打成功了。
 *
 * 本仓实测踩过：一次被 kill 的打包留下 win-unpacked，顶层只剩 11 个文件、
 * locales/ 为空（完整产物是 20 个顶层 + 55 个 locale），后续每次启动都报 pak 错误。
 *
 * 判据取 Electron 运行时**必需**文件（对照 electron/dist 与已验证的良好产物）。
 * 注意 LICENSE / version 不在判据里：builder 的 cleanupAfterUnpack 会把它们
 * 有意删除或改名为 LICENSE.electron.txt，不是缺失。
 */
const REQUIRED_RUNTIME_FILES = [
  'CyberSlots.exe',
  'icudtl.dat',
  'resources.pak',
  'chrome_100_percent.pak',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  'resources/app.asar',
];

function verifyArtifact() {
  const outDir = resolve(ROOT, 'dist/win-unpacked');
  if (!existsSync(outDir)) return;
  const missing = REQUIRED_RUNTIME_FILES.filter((f) => !existsSync(join(outDir, f)));
  // locales 非空：半拷贝时它常是空目录（好产物 55 个 .pak）。
  let localeCount = 0;
  try {
    localeCount = readdirSync(join(outDir, 'locales')).length;
  } catch {
    /* 目录不存在按 0 处理 */
  }
  if (missing.length === 0 && localeCount > 0) {
    console.log(`[dist] 产物完整性校验通过（locales ${localeCount} 项）`);
    return;
  }
  const detail = [
    missing.length ? `缺 ${missing.join(', ')}` : '',
    localeCount === 0 ? 'locales/ 为空' : '',
  ]
    .filter(Boolean)
    .join('；');
  throw new Error(
    `产物不完整（${detail}）——多半是上一次打包被中断留下的半拷贝目录。请重跑 npm run pack:dir`,
  );
}

try {
  if (SKIP_CHECKS) {
    console.warn('\n[dist] !! 已跳过打包前检查（--skip-checks / DIST_SKIP_CHECKS=1）：产物未经类型与测试验证');
  } else {
    await runNpmScript('打包前类型检查（含两道 AST 守卫）', 'typecheck');
    await runNpmScript('打包前测试', 'test');
  }
  await run('electron-vite build', ELECTRON_VITE_BIN, ['build']);
  // 移动端静态页面（产物 relay-server/mobile）必须与源码同步：mobile/dist 未跟踪、
  // 本脚本原先也不构建它，改了 mobile/src 不重跑就会静默打出旧手机端。
  await ensureMobileDist();
  // computer-sidecar 预编译（带元数据、全用户同哈希防杀软误报）；失败仅告警不阻断。
  await run('computer-sidecar prebuild', 'scripts/build-sidecar.mjs', []);
  await ensureRelayDeps();
  await run('electron-builder', ELECTRON_BUILDER_BIN, [...electronDistArgs(), ...builderArgs()]);
  // electron-builder 已清空并重建 win-unpacked：把 exe 旁数据目录权威指针补回来
  // （产物 zip/安装包在上一步已生成，不会带上本机专属指针）。
  restoreDataPathPointer();
  // 最后一道：确认产物不是被中断留下的半拷贝目录（缺运行时文件时阻断，别让它
  // 冒充成功产物流出去）。
  verifyArtifact();
  console.log('\n[dist] done');
} catch (error) {
  console.error(`\n[dist] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
