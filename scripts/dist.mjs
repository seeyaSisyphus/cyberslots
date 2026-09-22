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
 * 用 node 直接调用本地 CLI，避免依赖 cmd/bash 的 set/cross-env 语法，
 * Windows / WSL / CI 行为一致。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON_VITE_BIN = 'node_modules/electron-vite/bin/electron-vite.js';
const ELECTRON_BUILDER_BIN = 'node_modules/electron-builder/cli.js';

// 与旧的 Windows 脚本保持一致：构建期间不走系统代理。
// electron-builder 只认环境变量，不读 .npmrc 的 electron_mirror，
// 这里显式带上与 .npmrc 相同的镜像，避免国内网络回源 GitHub 卡死。
function buildEnv() {
  return {
    ...process.env,
    NO_PROXY: process.env.NO_PROXY || '*',
    ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
    ELECTRON_BUILDER_BINARIES_MIRROR:
      process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/',
  };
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
      shell: true,
      stdio: 'inherit',
    });
    child.on('error', rejectRun);
    child.on('exit', (code) =>
      code === 0 ? resolveRun() : rejectRun(new Error(`relay-server npm install failed (code=${code ?? 'null'})`)),
    );
  });
}

try {
  if (SKIP_CHECKS) {
    console.warn('\n[dist] !! 已跳过打包前检查（--skip-checks / DIST_SKIP_CHECKS=1）：产物未经类型与测试验证');
  } else {
    await runNpmScript('打包前类型检查（含两道 AST 守卫）', 'typecheck');
    await runNpmScript('打包前测试', 'test');
  }
  await run('electron-vite build', ELECTRON_VITE_BIN, ['build']);
  // computer-sidecar 预编译（带元数据、全用户同哈希防杀软误报）；失败仅告警不阻断。
  await run('computer-sidecar prebuild', 'scripts/build-sidecar.mjs', []);
  await ensureRelayDeps();
  await run('electron-builder', ELECTRON_BUILDER_BIN, [...electronDistArgs(), ...builderArgs()]);
  console.log('\n[dist] done');
} catch (error) {
  console.error(`\n[dist] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
