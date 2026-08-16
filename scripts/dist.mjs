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

function run(label, bin, args) {
  console.log(`\n[dist] ${label}: node ${bin} ${args.join(' ')}`);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [resolve(ROOT, bin), ...args], {
      cwd: ROOT,
      // 与旧的 Windows 脚本保持一致：构建期间不走系统代理。
      // electron-builder 只认环境变量，不读 .npmrc 的 electron_mirror，
      // 这里显式带上与 .npmrc 相同的镜像，避免国内网络回源 GitHub 卡死。
      env: {
        ...process.env,
        NO_PROXY: process.env.NO_PROXY || '*',
        ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
        ELECTRON_BUILDER_BINARIES_MIRROR:
          process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/',
      },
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
  return targets.length > 0 ? ['--win', ...targets] : ['--win'];
}

try {
  await run('electron-vite build', ELECTRON_VITE_BIN, ['build']);
  await run('electron-builder', ELECTRON_BUILDER_BIN, [...electronDistArgs(), ...builderArgs()]);
  console.log('\n[dist] done');
} catch (error) {
  console.error(`\n[dist] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
