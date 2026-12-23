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
 *   node scripts/dist.mjs --linux --dir  仅生成 Linux 免安装目录 linux-unpacked（开发自测）
 *
 * 平台面（契约 340）：`--linux` 选中 Linux 产物 —— 配置（electron-builder-linux.yml）、appOutDir
 * （linux-unpacked）、占用探测面、产物完整性判据一并按平台切换，单一真源在 `scripts/pack-target.mjs`。
 * 为什么 `pack:dir:linux` 也必须走本脚本（2026-10-16 修复）：它此前直接调 electron-builder CLI，
 * 于是 typecheck 之外的**全部**闸口（占用探测 ×2、移动端新鲜度、中继依赖、Electron 运行时补齐、
 * 侧车预编译、产物完整性）都被绕过 —— 而本机常态就是「应用正从 dist/linux-unpacked 运行」：
 * 实测多个 cyberslots 进程在跑时两侧都报「通过」（写死的 win-unpacked 根本不存在），
 * 打包会直接掏空正在运行的应用目录。
 *
 * 打包前检查闸口（默认开启，两档）：
 *   1. 通用档：类型 + 静态守卫 + test/packGate.smoke.test.ts（测试基建自检，秒级）。**每个 dist 入口都跑**，
 *      但严重度分级：发布态入口整条 `npm run typecheck` 阻断；pack:dir 只让「产物正确性」项阻断
 *      （产品代码 tsc + hooks-guard），治理/棘轮守卫与 tests 类型检查降为告警（见 packDirTypecheck）；
 *      tsc 报错**全部落在测试文件**时也降为告警（测试不进产物，判据见 packdir-typecheck-tier.mjs）。
 *   2. 全量档：npm test（~640 文件 / 12 分钟）。默认**只**在发布态入口
 *      （dist / dist:win / dist:installer / dist:portable）跑；pack:dir 是开发自测
 *      产物，默认免全量，要跑加 --full-test。
 * 为什么这样分（2026-09-29 实测）：pack:dir 的产物只给自己看，却要背 12 分钟全量闸口；
 * 而全量里有一批**负载敏感**用例（真 git 子进程 / 墙钟性能断言）在 8 核满载下会假红，
 * 把「打包失败」与「代码有问题」搅成同一信号。分档后 pack:dir 反馈回到秒级，
 * 真信号（类型 / 测试基建）照样拦得住。
 * 紧急跳过用 --skip-checks（或 DIST_SKIP_CHECKS=1），跳过即视为未验证产物。
 *
 * 输出目录占用闸口（契约 340，`scripts/lock-guard.mjs`）：破坏性步骤（electron-builder 的
 * emptyDir → copyDir）之前**各跑一次**（前置检查链最前面一次 = 早失败，紧邻 builder 再一次 =
 * 兜住等待期间用户把应用启动起来）。判据分两层：**主判据 = 有没有进程正从目标目录运行**
 * （Windows 上「运行中的 exe/dll」可改名、不可删除，改名探测对它完全瞎；2026-10-09 实测），
 * rename 探测只作补充信号。扫描不可用时 Windows 上按阻断处理；紧急放行用
 * --skip-lock-gate（或 DIST_SKIP_LOCK_GATE=1），跳过即自担「产物被掏空」的风险。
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
import { appOutDirFrom, assertOutputDirFree } from './lock-guard.mjs';
import { collectMobileStaleness } from './mobile-guard.mjs';
import { isDirectExecution } from './module-main.mjs';
import { classifyTypecheckFailure } from './packdir-typecheck-tier.mjs';
import {
  DEFAULT_PACK_TARGET,
  PLATFORM_FLAG_LIST,
  VALID_PROFILES,
  appOutDirNameFor,
  hasUnpackedEntry,
  nativeUnpackedEntriesFor,
  requiredDarwinFrameworkBinariesFor,
  requiredElectronRuntimeFilesFor,
  requiredExtraResourcesFor,
  resolveEffectiveArchs,
  resolvePackTarget,
  resolveProfile,
  unexpectedNativeUnpackedEntriesIn,
  validateBinaryFile,
} from './pack-target.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON_VITE_BIN = 'node_modules/electron-vite/bin/electron-vite.js';
const ELECTRON_BUILDER_BIN = 'node_modules/electron-builder/cli.js';
const VITEST_BIN = 'node_modules/vitest/vitest.mjs';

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
  const dest = join(appOutDirFrom(ROOT, TARGET), 'data-path.json');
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
/**
 * 打包子进程的 NODE_OPTIONS 堆上限：默认补 --max-old-space-size=4096，用户已显式指定时尊重用户值。
 * 2026-12-23 实测 tsconfig.web.json 全量冷检查堆内存 ~2.37GB，超过本机 Node 默认堆（~2.24GB）会让
 * `typecheck:web › tsc` OOM 崩溃（SIGABRT，无 error TS 行，packdir-typecheck-tier 按崩溃阻断）。
 */
export function withHeapNodeOptions(current) {
  const raw = String(current ?? '').trim();
  if (/--max[-_]old[-_]space[-_]size(?:=|\s)/u.test(raw)) return raw;
  return raw ? `${raw} --max-old-space-size=4096` : '--max-old-space-size=4096';
}

export function buildEnv() {
  const { env, stripped } = applyCiPolicyForProcess({
    ...process.env,
    NODE_OPTIONS: withHeapNodeOptions(process.env.NODE_OPTIONS),
    ...(CURRENT_PROFILE === 'desktop-only' ? { CS_BUILD_PROFILE: 'desktop-only' } : {}),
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
const TARGET_VALUE_FLAGS = new Set(['--target=nsis', '--target=zip', '--target=dmg']);
const ARCH_FLAGS = new Set(['--arm64', '--x64']);
const BUILD_MODE_FLAGS = new Set(['--dir', '--installer', '--portable', ...TARGET_VALUE_FLAGS]);
const KNOWN_FLAGS = new Set([
  ...PLATFORM_FLAG_LIST,
  ...BUILD_MODE_FLAGS,
  ...ARCH_FLAGS,
  '--skip-checks',
  '--skip-lock-gate',
  '--full-test',
  '--check',
  '--help',
  '-h',
]);

export class DistUsageError extends Error {}

export const DIST_USAGE = [
  '用法：',
  '  node scripts/dist.mjs [选项]',
  '',
  '选项：',
  '  --dir                         仅生成免安装目录（win-unpacked / linux-unpacked / mac-arm64|mac）',
  '  --installer | --target=nsis   仅生成 Windows NSIS 安装包',
  '  --portable  | --target=zip    仅生成免安装 zip（仅 Windows；macOS 请用 --target=zip）',
  '  --target=dmg                  仅生成 macOS DMG 镜像（需配合 --mac）',
  '  --arm64 | --x64               指定 macOS 目标架构（互斥，仅支持 --mac）',
  '  --win | --linux | --mac       指定目标平台（默认 Windows）',
  '  --profile <full|desktop-only> 构建剖面（支持 --profile=<值>，默认 full）',
  '  --check                       只执行输出目录占用探测，不触发检查与打包',
  '  --full-test                   在 --dir 模式下也跑全量测试',
  '  --skip-checks                 跳过打包前类型检查与测试（紧急用）',
  '  --skip-lock-gate              跳过输出目录占用闸口（紧急用，不能与 --check 同用）',
  '  --help | -h                   显示帮助',
].join('\n');

/**
 * 解析并严格校验 dist 命令行参数（fail closed：未知开关、多余位置参数、非法 profile、冲突组合一律拒绝）。
 * 绝不静默忽略未知参数（否则「只想探测 --check」会误触发完整打包）。
 */
export function parseDistArgs(argv = [], env = process.env) {
  const targetArgs = [];
  let help = false;
  let check = false;
  let dir = false;
  let skipChecks = env.DIST_SKIP_CHECKS === '1';
  let skipLockGateCli = false;
  let skipLockGate = env.DIST_SKIP_LOCK_GATE === '1';
  let fullTest = false;
  const releaseTargets = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--profile') {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('-')) {
        throw new DistUsageError(`缺少 --profile 参数值（可选：${VALID_PROFILES.join(' / ')}）`);
      }
      if (!VALID_PROFILES.includes(val)) {
        throw new DistUsageError(`未知 --profile 值：${val}（可选：${VALID_PROFILES.join(' / ')}）`);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith('--profile=')) {
      const val = arg.slice('--profile='.length);
      if (!val) {
        throw new DistUsageError(`缺少 --profile 参数值（可选：${VALID_PROFILES.join(' / ')}）`);
      }
      if (!VALID_PROFILES.includes(val)) {
        throw new DistUsageError(`未知 --profile 值：${val}（可选：${VALID_PROFILES.join(' / ')}）`);
      }
      continue;
    }
    if (!KNOWN_FLAGS.has(arg)) {
      throw new DistUsageError(`未知参数：${arg}\n\n${DIST_USAGE}`);
    }
    if (arg === '--check') {
      check = true;
      continue;
    }
    if (arg === '--skip-checks') {
      skipChecks = true;
      continue;
    }
    if (arg === '--skip-lock-gate') {
      skipLockGateCli = true;
      skipLockGate = true;
      continue;
    }
    if (arg === '--full-test') {
      fullTest = true;
      continue;
    }
    if (arg === '--dir') dir = true;
    if (arg === '--installer' || arg === '--portable' || TARGET_VALUE_FLAGS.has(arg)) {
      releaseTargets.push(arg);
    }
    targetArgs.push(arg);
  }

  if (check && skipLockGateCli) {
    throw new DistUsageError('--check 与 --skip-lock-gate 冲突：--check 的唯一用途就是执行输出目录占用探测');
  }
  if (dir && releaseTargets.length > 0) {
    throw new DistUsageError(`--dir 与 ${releaseTargets.join(' / ')} 冲突：一次只能选目录打包或安装包/便携版`);
  }

  // 平台合法性（未登记平台 / 平台旗标冲突 / --linux 与 Windows 目标冲突 / arch 冲突）统一走 pack-target 单一真源。
  let target;
  let archs;
  try {
    target = resolvePackTarget(targetArgs);
    archs = resolveEffectiveArchs(target, targetArgs);
  } catch (err) {
    throw new DistUsageError(err instanceof Error ? err.message : String(err));
  }

  return {
    help,
    check,
    dir,
    skipChecks,
    skipLockGate: check ? false : skipLockGate,
    fullTest,
    profile: resolveProfile(argv),
    target,
    archs,
    targetArgs,
    releaseEntry: !dir,
  };
}

export function formatDoneLine(advisoryFailures = []) {
  return advisoryFailures.length > 0
    ? `\n[dist] done（注意：${advisoryFailures.length} 项告警档未通过）`
    : '\n[dist] done';
}

/** 运行时状态（仅在 main() 直接执行时按解析结果赋值；被测试 import 时不解析 process.argv）。 */
let TARGET = DEFAULT_PACK_TARGET;
let CURRENT_PROFILE = 'full';
let SKIP_CHECKS = false;
let SKIP_LOCK_GATE = false;
let FULL_TEST = false;
let RELEASE_ENTRY = true;

/** pack:dir 是否需要全量测试。 */
function needsFullTest() {
  return FULL_TEST || RELEASE_ENTRY;
}

/** 产物 TS 由产品代码 tsc 守住；tests 不进产物，pack:dir 里只告警。 */
const PACK_DIR_ADVISORY_SCRIPTS = new Set(['typecheck:tests']);
/**
 * `typecheck:web` 链上在 pack:dir 仍阻断的段：tsc 本体 + hooks-guard（条件调用 Hook → React #310
 * 整树黑屏，产物直接不可用）。其余守卫（契约绑定 / 基线棘轮 / 复用 / UI 约定 / 依赖方向……）
 * 管的是「仓库治理」而非「产物能否运行」—— 2026-11-06 实测：并行会话与文档会话（doc skill
 * 只许写 docs/，追加契约后补不了绑定）各自收尾后，contract-verify 等治理门禁在整合态频繁变红，
 * 让 pack:dir 几乎每次都被与产物无关的信号挡住。新增守卫默认落入告警档。
 *
 * 同理，tsc 本体仍阻断，但**报错全部落在测试文件**时降为告警（2026-11-10 实测：并行会话新加的
 * mobile 测试漏写参数类型 → TS7006 把 pack:dir 整条挡住，而测试不进产物、vitest 照常运行）。
 * 判据与自检见 `scripts/packdir-typecheck-tier.mjs`；发布态入口仍跑整条 typecheck，一条都不降。
 */
const PACK_DIR_BLOCKING_WEB_SEGMENTS = [/^tsc\s/u, /^node scripts\/hooks-guard\.mjs$/u];

/** 把 `a && b && c` 拆成段；只接受 `&&` 串联（其余 shell 语法无法逐段执行，直接报错）。 */
function splitChain(name, command) {
  if (typeof command !== 'string') throw new Error(`package.json 缺少 scripts["${name}"]`);
  const segments = command.split('&&').map((s) => s.trim()).filter(Boolean);
  for (const segment of segments) {
    if (/[|;&<>`$]/u.test(segment)) throw new Error(`scripts["${name}"] 段含无法逐段执行的 shell 语法：${segment}`);
  }
  return segments;
}

/** 执行 typecheck:web 的一段（只认 `tsc …`、`node <script> …` 与 `npm run <script>`，不依赖 shell / PATH）。 */
function runChainSegment(segment) {
  const [head, ...args] = segment.split(/\s+/u);
  if (head === 'tsc') return run('typecheck:web › tsc', 'node_modules/typescript/bin/tsc', args);
  if (head === 'node' && args.length) return run(`typecheck:web › ${args[0]}`, args[0], args.slice(1));
  if (head === 'npm' && args[0] === 'run' && args[1]) return runNpmScript(`typecheck:web › ${args[1]}`, args[1]);
  throw new Error(`typecheck:web 段无法识别（只支持 tsc / node / npm run）：${segment}`);
}

/** 命令行摘要（日志用）：npm CLI 显示成 `npm run …`，其余 node 入口显示成 `node …`。 */
function describeCommand(command, args) {
  if (command !== process.execPath) return `${command} ${args.join(' ')}`;
  const [first, ...rest] = args;
  if (typeof first === 'string' && /npm-cli\.js$/iu.test(first)) return `npm ${rest.join(' ')}`;
  return `node ${args.join(' ')}`;
}

/** npm 子进程的统一命令行（runNpmScript 与捕获式变体共用，避免两套环境策略）。 */
function npmCommandFor(script) {
  const npmCli =
    typeof process.env.npm_execpath === 'string' && /npm-cli\.js$/iu.test(process.env.npm_execpath)
      ? process.env.npm_execpath
      : null;
  return npmCli
    ? { command: process.execPath, args: [npmCli, 'run', script], shell: false }
    : { command: 'npm', args: ['run', script], shell: process.platform === 'win32' };
}

/**
 * 捕获式执行：类型检查台阶失败时要按「报错落在哪个文件」分级，必须拿到完整输出再判定，
 * 故这里不直连 stdio。成功时 tsc 本来就没有输出；失败时由调用方原样回显（日志不比流式少）。
 */
function runCaptured(label, command, args, { shell = false } = {}) {
  console.log(`\n[dist] ${label}: ${describeCommand(command, args)}`);
  return new Promise((resolveRun) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env: buildEnv(),
      shell,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (chunk) => {
      output += String(chunk);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (error) => resolveRun({ code: null, signal: null, output: `${output}${error.message}\n` }));
    child.on('exit', (code, signal) => resolveRun({ code, signal, output }));
  });
}

/** 回显捕获输出（保持失败日志完整）。 */
function echoCaptured(output) {
  if (output) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
}

/**
 * 跑一次类型检查台阶并分级：非零退出时，只有**全部** `error TS####` 都落在测试文件里才降级
 * （测试不进产物；判据与自检见 `packdir-typecheck-tier.mjs`）。返回 true = 已降级为告警。
 * 产品代码 / 配置文件 / 无定位的全局报错照旧抛出阻断 —— 那才说明产物可能坏。
 */
async function runTypecheckTiered(label, start) {
  const result = await start();
  if (result.code === 0) return false;
  echoCaptured(result.output);
  const verdict = classifyTypecheckFailure(result.output);
  if (verdict.testOnly) {
    console.warn(
      `[dist] ${label} 报错仅落在测试文件（${verdict.testErrors.length} 条）——测试不进产物，` +
        'pack:dir 降为告警；发布入口 npm run dist 仍整条阻断',
    );
    return true;
  }
  throw new Error(`${label} failed (code=${result.code ?? 'null'}, signal=${result.signal ?? 'none'})`);
}

/** typecheck:web 的一段 + 分级：tsc 走分级；其余守卫（hooks-guard / npm script）原样执行。 */
async function runChainSegmentTiered(segment) {
  const [head, ...args] = segment.split(/\s+/u);
  if (head !== 'tsc') {
    await runChainSegment(segment);
    return false;
  }
  return runTypecheckTiered('typecheck:web › tsc', () =>
    runCaptured('typecheck:web › tsc', process.execPath, [
      resolve(ROOT, 'node_modules/typescript/bin/tsc'),
      ...args,
    ]),
  );
}

/** `npm run <script>` + 分级（typecheck:node / typecheck:mobile 的产品 tsc 走同一条命令）。 */
function runNpmScriptTiered(script) {
  const { command, args, shell } = npmCommandFor(script);
  return runTypecheckTiered(`打包前类型检查: npm run ${script}`, () =>
    runCaptured('打包前类型检查', command, args, { shell }),
  );
}

/**
 * pack:dir 的分级类型检查：按 package.json 的 `typecheck` / `typecheck:web` 逐段派生（不另抄守卫名单），
 * 阻断项失败即抛；告警项失败只收集，返回失败段列表供收尾醒目打印。
 */
async function packDirTypecheck() {
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts ?? {};
  const advisoryFailures = [];
  for (const step of splitChain('typecheck', scripts.typecheck)) {
    const script = /^npm run (\S+)$/u.exec(step)?.[1];
    if (!script) throw new Error(`scripts["typecheck"] 段无法识别（只支持 npm run <script>）：${step}`);
    if (script === 'typecheck:web') {
      for (const segment of splitChain(script, scripts[script])) {
        if (PACK_DIR_BLOCKING_WEB_SEGMENTS.some((re) => re.test(segment))) {
          if (await runChainSegmentTiered(segment)) {
            advisoryFailures.push(`${script} › ${segment.split(/\s+/u)[0]}（仅测试文件类型错误）`);
          }
          continue;
        }
        try {
          if (await runChainSegmentTiered(segment)) {
            advisoryFailures.push(`${script} › ${segment.split(/\s+/u)[0]}（仅测试文件类型错误）`);
          }
        } catch {
          advisoryFailures.push(segment);
        }
      }
    } else if (PACK_DIR_ADVISORY_SCRIPTS.has(script)) {
      try {
        await runNpmScript('打包前类型检查（告警档）', script);
      } catch {
        advisoryFailures.push(`npm run ${script}`);
      }
    } else if (await runNpmScriptTiered(script)) {
      advisoryFailures.push(`npm run ${script}（仅测试文件类型错误）`);
    }
  }
  return advisoryFailures;
}

function reportAdvisoryFailures(failures) {
  if (!failures.length) return;
  console.warn(
    '\n[dist] !! pack:dir 告警档未通过（不影响产物运行，已照常继续；发布入口 npm run dist 会阻断）：\n' +
      failures.map((f) => `  - ${f}`).join('\n') +
      '\n  复跑整条链：npm run typecheck',
  );
}

function runNpmScript(label, script) {
  const { command, args, shell } = npmCommandFor(script);
  console.log(`\n[dist] ${label}: npm run ${script}`);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      // 非 npm_execpath 分支在 Windows 上需要 shell 才能解析 npm.cmd。
      shell,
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
  // 与 scripts/ensure-electron.mjs 的 distRoot() 同口径：ELECTRON_OVERRIDE_DIST_PATH 可整体
  // 改写 dist 根。只认 node_modules/electron/dist 会在该变量生效时「ensure-electron 已补齐、
  // 这里却当没装」，静默退回 115MB 镜像下载（幂等性失效）。
  //
  // 只对 Windows 产物生效：`electronDist` 是「按目录原样拷贝」，目录里必须已经是**目标平台**的
  // 运行时，而 `electron.exe` 这个标记只能证明「这份 dist 是 Windows 版」（本机 node_modules
  // 里的那份是宿主平台）。Linux 产物交给 builder 自己的 zip 缓存（`buildEnv()` 已带
  // ELECTRON_MIRROR，缓存命中即零网络），不冒「拷错平台」的险。
  if (TARGET.platform !== 'win32') return [];
  const dist = process.env.ELECTRON_OVERRIDE_DIST_PATH
    ? resolve(process.env.ELECTRON_OVERRIDE_DIST_PATH)
    : resolve(ROOT, 'node_modules/electron/dist');
  if (existsSync(resolve(dist, 'electron.exe'))) {
    return [`--config.electronDist=${dist}`];
  }
  return [];
}

/**
 * `--config`：只有非默认平台才显式传 —— Windows 保持 builder 的默认发现（electron-builder.yml），
 * 逐字不动既有行为；Linux 必须显式指向自己的配置（否则会拿 Windows 配置去打 Linux 包）。
 */
function configArgs() {
  return TARGET.configFile === DEFAULT_PACK_TARGET.configFile ? [] : ['--config', TARGET.configFile];
}

export function buildElectronBuilderArgs(target, argv = []) {
  const platformFlag = target.builderFlag;
  const archFlags = argv.filter((arg) => ARCH_FLAGS.has(arg));
  if (argv.includes('--dir')) {
    return [platformFlag, '--dir', ...archFlags];
  }
  const targets = [];
  if (argv.includes('--installer') || argv.includes('--target=nsis')) {
    targets.push('nsis');
  }
  if (argv.includes('--portable') || argv.includes('--target=zip')) {
    targets.push('zip');
  }
  if (argv.includes('--target=dmg')) {
    targets.push('dmg');
  }
  // electron-builder's computeArchToTargetNamesMap falls back to mac.target
  // (arch: [arm64, x64]) whenever `--x64`/`--arm64` is passed with empty target
  // types, causing a single-arch macOS job to silently build BOTH architectures!
  if (targets.length === 0 && target.platform === 'darwin' && archFlags.length > 0) {
    targets.push('dmg', 'zip');
  }
  // 指定了单/双目标就按指定目标打；不带目标参数时走该平台配置里的 target
  // （Windows：nsis + zip；Linux：AppImage + deb + tar.gz；macOS：dmg + zip）。
  //
  // ⚠ 目标必须**紧跟平台旗标**（`--win zip`），不能写成 `--win --publish never zip`：
  // electron-builder 的 `-w/--win` 是「接受目标列表」的选项，写在它后面的裸位置参数
  // 不被认领 → 直接打印 help 并以 1 退出（2026-10-27 实测：`npm run dist:portable`
  // 与 `dist:installer` 两个入口因此全废，只有不带目标的 `npm run dist` 能过）。
  return targets.length > 0
    ? [platformFlag, ...targets, ...archFlags, '--publish', 'never']
    : [platformFlag, ...archFlags, '--publish', 'never'];
}

function builderArgs() {
  return buildElectronBuilderArgs(TARGET, process.argv.slice(2));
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
 *
 * 主程序名（`CyberSlots.exe` / `cyberslots`）与下面的 asarUnpack 实体路径按目标平台取
 * （`PACK_TARGETS` 单一真源）：平台面写死会在另一个平台上判出「缺 CyberSlots.exe」这类
 * **假红**，白阻断一次已经成功的打包。
 */
export function requiredRuntimeFilesFor(target, arch) {
  const fw = target.frameworkResourcesRelative;
  const fwFiles = requiredElectronRuntimeFilesFor(target.platform, arch).map((f) => (fw ? `${fw}/${f}` : f));
  return [
    ...fwFiles,
    `${target.resourcesRelative}/app.asar`,
    ...requiredExtraResourcesFor(target),
  ];
}

function rerunHintFor(target, arch) {
  if (target.platform === 'darwin') return arch === 'x64' ? 'npm run pack:dir:mac -- --x64' : 'npm run pack:dir:mac';
  if (target.platform === 'linux') return 'npm run pack:dir:linux';
  return 'npm run pack:dir';
}

export function verifyArtifactAt(outDir, target, arch) {
  const rerun = rerunHintFor(target, arch);
  if (!existsSync(outDir)) {
    throw new Error(
      `产物目录不存在：${outDir}（${target.label}，配置 ${target.configFile}）——打包没有产出目标平台的解包目录，` +
        `不能按成功处理。请检查 ${target.configFile} 与其 extends 的父配置里的 directories.output、` +
        `builder 是否真的带上了 ${target.builderFlag}，然后重跑 ${rerun}`,
    );
  }
  const isDarwin = target.platform === 'darwin';
  const expectedBinaryArch = isDarwin ? arch : undefined;
  const binaryChecks = [
    target.executableRelative ?? target.executableName,
    ...requiredDarwinFrameworkBinariesFor('CyberSlots', target.platform),
  ];
  const missing = [];
  for (const f of binaryChecks) {
    const res = validateBinaryFile(join(outDir, f), expectedBinaryArch, { requireMachO: isDarwin });
    if (!res.ok) missing.push(res.reason === 'missing' ? f : `${f} (${res.reason})`);
  }
  if (isDarwin) {
    const plistRes = validateBinaryFile(join(outDir, 'CyberSlots.app/Contents/Info.plist'));
    if (!plistRes.ok) {
      missing.push(
        plistRes.reason === 'missing'
          ? 'CyberSlots.app/Contents/Info.plist'
          : `CyberSlots.app/Contents/Info.plist (${plistRes.reason})`,
      );
    }
  }
  for (const f of requiredRuntimeFilesFor(target, arch)) {
    const res = validateBinaryFile(join(outDir, f));
    if (!res.ok) missing.push(res.reason === 'missing' ? f : `${f} (${res.reason})`);
  }
  // 必须动态读取目标平台（与架构）的 nativeUnpackedEntries，避免跨平台/跨架构误验。
  for (const f of nativeUnpackedEntriesFor(target, arch)) {
    const requireMachO = isDarwin && !f.endsWith('.json');
    if (!hasUnpackedEntry(outDir, f, expectedBinaryArch, { requireMachO })) {
      missing.push(f);
    }
  }
  const unexpectedNative = unexpectedNativeUnpackedEntriesIn(outDir, target, arch);
  // locales 非空：Windows/Linux 是 locales/*.pak，macOS 是 Electron Framework Resources/*.lproj。
  const localesDir = join(outDir, target.localesRelative ?? 'locales');
  const localeSuffix = target.localeEntrySuffix ?? '.pak';
  let localeCount = 0;
  try {
    localeCount = readdirSync(localesDir).filter((name) => name.endsWith(localeSuffix)).length;
  } catch {
    /* 目录不存在按 0 处理 */
  }
  if (missing.length === 0 && unexpectedNative.length === 0 && localeCount > 0) {
    const archNote = arch ? `/${arch}` : '';
    console.log(`[dist] 产物完整性校验通过（${target.label}${archNote}：locales ${localeCount} 项）`);
    return;
  }
  const detail = [
    missing.length ? `缺 ${missing.join(', ')}` : '',
    unexpectedNative.length ? `混入异架构原生包 ${unexpectedNative.join(', ')}` : '',
    localeCount === 0 ? `${target.localesRelative ?? 'locales'}/ 无 ${localeSuffix}` : '',
  ]
    .filter(Boolean)
    .join('；');
  throw new Error(`产物不完整（${outDir}：${detail}）——多半是上一次打包被中断留下的半拷贝目录。请重跑 ${rerun}`);
}

function assertDarwinSourceNativePty(archs) {
  if (process.platform !== 'darwin' || TARGET.platform !== 'darwin') return;
  for (const arch of archs) {
    const pkgDir = `@lydell/node-pty-darwin-${arch}`;
    const hoisted = resolve(ROOT, 'node_modules', pkgDir, 'pty.node');
    const nested = resolve(ROOT, 'node_modules', '@lydell/node-pty/node_modules', pkgDir, 'pty.node');
    if (!existsSync(hoisted) && !existsSync(nested)) {
      throw new Error(
        `macOS ${arch} 构建缺少源生原生包 ${pkgDir}/pty.node（electron-builder 配置了 npmRebuild: false，交叉架构不会自动下载）。` +
          `请在独立 CI job 或本地安装对应平台包后重试（例：npm ci --os=darwin --cpu=${arch}），或指定单架构 --${process.arch === 'x64' ? 'x64' : 'arm64'}。`,
      );
    }
  }
}

function verifyArtifact(archs) {
  for (const arch of archs) {
    const outDir = appOutDirFrom(ROOT, { platform: TARGET.platform, configFile: TARGET.configFile, arch });
    verifyArtifactAt(outDir, TARGET, arch);
  }
}

async function main() {
  let parsed;
  try {
    parsed = parseDistArgs(process.argv.slice(2), process.env);
  } catch (err) {
    if (err instanceof DistUsageError) {
      console.error(`\n[dist] ${err.message}`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (parsed.help) {
    console.log(DIST_USAGE);
    return;
  }

  const PROFILE = resolveProfile(process.argv.slice(2));
  CURRENT_PROFILE = PROFILE;
  TARGET = parsed.target;
  SKIP_CHECKS = parsed.skipChecks;
  SKIP_LOCK_GATE = parsed.skipLockGate;
  FULL_TEST = parsed.fullTest;
  RELEASE_ENTRY = parsed.releaseEntry;

  const effectiveArchs = parsed.archs;
  const outDirLabels = effectiveArchs.map((arch) => appOutDirNameFor(TARGET.platform, arch)).join(', ');

  /** pack:dir 告警档失败段：前置检查后打印一次，产物完成后再打印一次（防被构建日志冲掉）。 */
  let advisoryFailures = [];
  try {
    console.log(`\n[dist] 目标平台：${TARGET.label}（配置 ${TARGET.configFile}，产物目录 ${outDirLabels}）`);
    // 占用闸口第一道：排在**所有耗时前置检查之前** —— 本仓常态就是「应用正从产物目录运行」，
    // 而探测只要毫秒级；放最后等于让用户先等几分钟（typecheck + 构建 + 移动端构建）才被告知
    // 「请先关掉程序」。
    if (SKIP_LOCK_GATE) {
      console.warn(
        '\n[dist] !! 已跳过输出目录占用闸口（--skip-lock-gate / DIST_SKIP_LOCK_GATE=1）：' +
          '占用状态下打包可能留下「被掏空但没重建」的残骸',
      );
    } else {
      for (const arch of effectiveArchs) assertOutputDirFree(ROOT, { ...TARGET, arch });
    }
    if (parsed.check) {
      const checkDirs = effectiveArchs.map((arch) => appOutDirFrom(ROOT, { ...TARGET, arch })).join(', ');
      console.log(`[dist] 占用探测通过（${TARGET.label}，目录 ${checkDirs}）`);
      return;
    }
    if (SKIP_CHECKS) {
      console.warn('\n[dist] !! 已跳过打包前检查（--skip-checks / DIST_SKIP_CHECKS=1）：产物未经类型与测试验证');
    } else {
      if (RELEASE_ENTRY) {
        await runNpmScript('打包前类型检查（含静态守卫，全部阻断）', 'typecheck');
      } else {
        advisoryFailures = await packDirTypecheck();
        reportAdvisoryFailures(advisoryFailures);
      }
      // 通用档：测试基建自检（秒级）。历史事故：Composer.goalRounds 用例全绿但
      // unhandled error 把退出码打成 1，让 pack:dir 每次必挂且极难定位。
      await run('打包前测试基建自检', VITEST_BIN, ['run', 'test/packGate.smoke.test.ts']);
      if (needsFullTest()) {
        await runNpmScript('打包前全量测试', 'test');
      } else {
        console.log('\n[dist] 已跳过全量测试（pack:dir 是开发自测产物）；要跑请加 --full-test');
      }
    }

    await run('electron-vite build', ELECTRON_VITE_BIN, ['build']);
    await run('Harness 生产残留扫描（out）', 'scripts/harness/artifact-guard.mjs', ['--out', join(ROOT, 'out')]);
    // Electron 42+ 取消了 electron 包的 postinstall（改为首次运行 bin 时惰性下载），
    // 故 `npm install` 后 dist/ 与 path.txt 都不存在：既让 electron-vite 报
    // "Electron uninstall"，也会让 electronDistArgs() 静默退回 115MB 镜像下载。
    // 打包前显式补齐（幂等；已就绪时零网络），保住「用本地 dist 打包」这条快路径。
    await run('Electron 运行时补齐', 'scripts/ensure-electron.mjs', []);
    // 移动端静态页面（产物 relay-server/mobile）必须与源码同步：mobile/dist 未跟踪、
    // 本脚本原先也不构建它，改了 mobile/src 不重跑就会静默打出旧手机端。
    if (PROFILE !== 'desktop-only') {
      await ensureMobileDist();
    } else {
      console.log('\n[dist] Desktop-only profile: skipping mobile build');
    }
    // computer-sidecar 预编译（带元数据、全用户同哈希防杀软误报）。**编译失败即阻断**：
    // 只有「系统找不到 csc.exe」（非 Windows 构建机）才是 exit 0 放行、留给用户机运行时编译。
    await run('computer-sidecar prebuild', 'scripts/build-sidecar.mjs', []);
    if (PROFILE !== 'desktop-only') {
      await ensureRelayDeps();
    } else {
      console.log('[dist] Desktop-only profile: skipping relay deps');
    }
    // 破坏性步骤（electron-builder 会先 emptyDir 掏空 appOutDir）之前的**最后一道**前置闸口：
    // 上面几步耗时几分钟，用户完全可能在这期间把应用启动起来 —— 故再探一次（探测毫秒级，重复
    // 调用无副作用），绝不带着占用开一次会掏空产物的打包。
    if (!SKIP_LOCK_GATE) {
      for (const arch of effectiveArchs) assertOutputDirFree(ROOT, { ...TARGET, arch });
    }
    assertDarwinSourceNativePty(effectiveArchs);
    await run('electron-builder', ELECTRON_BUILDER_BIN, [...configArgs(), ...electronDistArgs(), ...builderArgs()]);
    for (const arch of effectiveArchs) {
      const appOutDir = appOutDirFrom(ROOT, { ...TARGET, arch });
      const resourcesDir = join(appOutDir, TARGET.resourcesRelative ?? 'resources');
      await run(`Harness 生产残留扫描（app.asar ${arch}）`, 'scripts/harness/artifact-guard.mjs', [
        '--out', join(ROOT, 'out'),
        '--asar', join(resourcesDir, 'app.asar'),
        '--resources', resourcesDir,
      ]);
    }
    // electron-builder 已清空并重建 appOutDir：把 exe 旁数据目录权威指针补回来
    // （产物 zip/安装包在上一步已生成，不会带上本机专属指针）。仅 Windows 有这枚指针。
    restoreDataPathPointer();
    // 最后一道：确认产物不是被中断留下的半拷贝目录（缺运行时文件时阻断，别让它
    // 冒充成功产物流出去）。
    verifyArtifact(effectiveArchs);
    console.log(formatDoneLine(advisoryFailures));
    reportAdvisoryFailures(advisoryFailures);
  } catch (error) {
    console.error(`\n[dist] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (isDirectExecution(import.meta.url)) {
  void main();
}
