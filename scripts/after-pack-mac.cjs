'use strict';

/**
 * after-pack-mac.cjs — macOS 无 Apple Developer 证书降级构建的由内向外 ad-hoc 重签钩子。
 *
 * 为什么不能用 electron-builder 的 `mac.identity: "-"`：
 *   app-builder-lib@25.1.8 的 `macCodeSign.js` 会调 `/usr/bin/security find-identity` 查钥匙串，
 *   且 `@electron/osx-sign` 默认附带 `--timestamp`（要求联网 Apple TSA），与 ad-hoc `-` 冲突。
 *   而完全不签会让 Electron 上游自带的 arm64 ad-hoc 签名与被改名/改 plist 后的 bundle 失配，
 *   触发 macOS Gatekeeper 报「已损坏」而非普通的未公证开发者提示。
 *
 * 纪律：
 *   1. 仅当 `process.platform === 'darwin'`、`electronPlatformName === 'darwin'`、
 *      `CS_MAC_ADHOC_SIGN === '1'` 且 `CSC_LINK` 为空时执行；正式签名构建绝不介入；
 *   2. 严格按「Mach-O 叶子 → .framework/.xpc 等包 → 嵌套 Helper .app → 顶层 .app」
 *      由内向外签名（同深度下避免 Helper 先于 Framework 签）；遍历跳过所有符号链接；
 *   3. ad-hoc 签名严禁加 `--options runtime`（无 Team ID 下开启 Hardened Runtime 的库校验会启动崩溃），
 *      必须带 `--timestamp=none`，且仅对 `.app` 附带 entitlements.mac.plist；
 *   4. 签完后立即执行 `codesign --verify --deep --strict --verbose=2` 硬校验，失败即阻断。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ENTITLEMENTS_PATH = path.resolve(__dirname, '..', 'resources', 'mac', 'entitlements.mac.plist');
const BUNDLE_EXTENSIONS = new Set(['.framework', '.xpc', '.appex', '.plugin', '.bundle']);

const MACHO_MAGIC_32 = 0xfeedface;
const MACHO_MAGIC_64 = 0xfeedfacf;
const MACHO_FAT_MAGIC_32 = 0xcafebabe;
const MACHO_FAT_MAGIC_64 = 0xcafebabf;
const MIN_MACHO_FILE_BYTES = 28;
const MAX_FAT_ARCH_COUNT = 16;

/**
 * 判定当前打包上下文是否应执行 ad-hoc 重签。
 * 必须同时满足 darwin 宿主、darwin 目标、显式开启 `CS_MAC_ADHOC_SIGN=1` 且未配置 `CSC_LINK`。
 */
function shouldRunAdHocSign(context, env = process.env, platform = process.platform) {
  if (platform !== 'darwin') return false;
  if (!context || context.electronPlatformName !== 'darwin') return false;
  if (!env || env.CS_MAC_ADHOC_SIGN !== '1') return false;
  return !String(env.CSC_LINK || '').trim();
}

/**
 * 通过文件头魔数判断常规文件是否为 Mach-O（Thin 32/64 BE/LE 或 Fat 32/64）。
 * Fat 魔数 `0xcafebabe` 与 Java `.class` 共用，通过 `1 <= nfat <= 16` 与最小切片长度排除误判。
 */
function isMachOFile(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size < MIN_MACHO_FILE_BYTES) return false;

  const buf = Buffer.allocUnsafe(8);
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, 8, 0);
    if (bytesRead < 8) return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close errors */
      }
    }
  }

  const magicBE = buf.readUInt32BE(0);
  const magicLE = buf.readUInt32LE(0);
  if (
    magicBE === MACHO_MAGIC_32 ||
    magicBE === MACHO_MAGIC_64 ||
    magicLE === MACHO_MAGIC_32 ||
    magicLE === MACHO_MAGIC_64
  ) {
    return true;
  }

  if (magicBE === MACHO_FAT_MAGIC_32 || magicBE === MACHO_FAT_MAGIC_64) {
    const nfat = buf.readUInt32BE(4);
    const entrySize = magicBE === MACHO_FAT_MAGIC_64 ? 32 : 20;
    return nfat >= 1 && nfat <= MAX_FAT_ARCH_COUNT && st.size >= 8 + nfat * entrySize;
  }

  return false;
}

function compareTargetOrder(a, b) {
  if (b.depth !== a.depth) return b.depth - a.depth;
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

/**
 * 收集 `.app` 内需要 ad-hoc 签名的全部目标并按由内向外四阶段排序：
 *   1. Mach-O 文件（按路径深度降序）；
 *   2. 嵌套 `.framework` / `.xpc` / `.appex` / `.plugin` / `.bundle`（按深度降序）；
 *   3. 嵌套 Helper `.app`（按深度降序）；
 *   4. 顶层 `.app` 本体。
 * 全程使用 `lstatSync` 并跳过符号链接（防 `Versions/Current` 重复扫描与乱序）。
 */
function collectAdHocSignTargets(appPath) {
  const machos = [];
  const bundles = [];
  const nestedApps = [];

  const contentsDir = path.join(appPath, 'Contents');
  function walk(dirPath) {
    let entries;
    try {
      entries = fs.readdirSync(dirPath).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry);
      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;

      const depth = fullPath.split(path.sep).length;
      if (st.isFile()) {
        if (isMachOFile(fullPath)) {
          machos.push({ path: fullPath, kind: 'macho', depth });
        }
        continue;
      }
      if (!st.isDirectory()) continue;

      const ext = path.extname(entry).toLowerCase();
      walk(fullPath);
      if (ext === '.app') {
        nestedApps.push({ path: fullPath, kind: 'app', depth });
      } else if (BUNDLE_EXTENSIONS.has(ext)) {
        bundles.push({ path: fullPath, kind: 'bundle', depth });
      }
    }
  }

  if (fs.existsSync(contentsDir)) {
    walk(contentsDir);
  }

  machos.sort(compareTargetOrder);
  bundles.sort(compareTargetOrder);
  nestedApps.sort(compareTargetOrder);

  return [
    ...machos,
    ...bundles,
    ...nestedApps,
    { path: appPath, kind: 'app', depth: 0 },
  ];
}

/** 构造单目标 `codesign` 参数（不加 `--options runtime`，仅 `.app` 附带 entitlements）。 */
function buildCodesignArgs(target, entitlementsPath) {
  const args = ['--force', '--sign', '-', '--timestamp=none'];
  if (target.kind === 'app' && entitlementsPath) {
    args.push('--entitlements', entitlementsPath);
  }
  args.push(target.path);
  return args;
}

function defaultExecCodesign(args) {
  execFileSync('/usr/bin/codesign', args, { stdio: 'inherit' });
}

/** 对已打包的 `.app` 执行由内向外 ad-hoc 重签与 `--verify --deep --strict` 自检。 */
function adHocSignApp(appPath, opts = {}) {
  const entitlementsPath = opts.entitlementsPath ?? DEFAULT_ENTITLEMENTS_PATH;
  const execCodesign = opts.execCodesign ?? defaultExecCodesign;

  if (!appPath || !fs.existsSync(appPath)) {
    throw new Error(`ad-hoc codesign target missing: ${appPath}`);
  }
  if (!entitlementsPath || !fs.existsSync(entitlementsPath)) {
    throw new Error(`macOS entitlements file missing: ${entitlementsPath}`);
  }

  const targets = collectAdHocSignTargets(appPath);
  for (const target of targets) {
    execCodesign(buildCodesignArgs(target, entitlementsPath));
  }
  execCodesign(['--verify', '--deep', '--strict', '--verbose=2', appPath]);
  return targets;
}

/** electron-builder `afterPack` 钩子入口。 */
async function afterPack(context) {
  if (!shouldRunAdHocSign(context)) return;
  const appInfo = context && context.packager ? context.packager.appInfo : null;
  const productFilename = (appInfo && appInfo.productFilename) || 'CyberSlots';
  const appPath = path.join(context.appOutDir, `${productFilename}.app`);
  const targets = adHocSignApp(appPath);
  console.log(`[after-pack-mac] ad-hoc signed and verified ${appPath} (${targets.length} targets)`);
}

exports.default = afterPack;
exports.afterPack = afterPack;
exports.shouldRunAdHocSign = shouldRunAdHocSign;
exports.isMachOFile = isMachOFile;
exports.collectAdHocSignTargets = collectAdHocSignTargets;
exports.buildCodesignArgs = buildCodesignArgs;
exports.adHocSignApp = adHocSignApp;
