/**
 * engineCliUpdate — 引擎 CLI「版本检测 + 一键升级已装引擎」的主进程唯一实现。
 *
 * ## 覆盖范围（重要）
 * 覆盖：kimi / codex / opencode / omp / claude / pi / qoder / **dsh（仅 npm 全局形态）**。
 * 按安装形态分流：
 *   · npm 全局根 → 本程序锚定后执行 npm 安装；
 *   · 原生安装 / 只能经 PATH 解析 → **委托引擎自带更新器**（omp `update`、
 *     claude `update`、opencode `upgrade`、codex `update`、kimi `upgrade --yes`）。
 *     不另造安装点、不代管安装/卸载/频道切换，只在用户显式点击后执行。
 * dsh 的两条特殊边界：
 *   · **只走 `next` 通道**：dsh 仍是 rc，npm `latest` 反而停在更旧的 rc；spec 声明
 *     `distTag:'next'`，安装目标钉到本次查到的版本，绝不降级；
 *   · **源码树形态不代管**：`settings.dshSourceDir` 生效时 resolver 返回 node+bin.ts，
 *     编排层按「自定义 JS 入口（源码检出）」判 unmanaged —— 升全局包是假动作，
 *     代管用户 git 检出越过「永不写用户领地」红线。
 *
 * ## 为什么需要它
 * 本程序早就有版本探测（`cliVersionProbe` / `engineConfigs`）与**以版本为闸的能力门**
 * （`rejectNonV2` 拒 opencode v1、`assertDshProtocolVersion` 拒旧 dsh、claude 的
 * `/goal` 与 `--forward-subagent-text` 版本门），但闸门拒绝时只抛一句
 * 「请升级：npm i -g @opencode/cli」—— 程序自己判定不可用，却把用户赶去终端。
 * 本模块把这条死胡同接上：**检测 → 定位真正生效的那一份 → 停引擎 → 升级 → 校验**。
 *
 * ## 三条设计红线
 *
 * **① 只升级「本程序实际在用的那一份」。** 引擎解析走 `newestNpmPackage`（跨所有
 * npm 全局根取最高版本），而 `npm i -g` 装进 PATH 最靠前的 prefix —— 两者在 Windows
 * 上经常不是同一处（`npmGlobal.ts` 模块注释整段在讲这件事）。所以升级目标必须
 * **从解析结果反推**（哪个 node_modules 根、哪个包名），而**不是**硬编码包名 + 裸
 * `npm i -g`：后者要么另装一份被遮蔽（版本号不动，用户以为升级失败），要么反过来
 * 顶替掉原来那份（更糟）。
 *
 * **② 只在能确定归属的那一处动手。** npm 形态的锚定 prefix 必须等于
 * `npm prefix -g` 的输出；原生/PATH 形态只运行**解析结果指向的那个 CLI** 自带的
 * 更新器（`exec.command` 就是本程序 spawn 会话用的同一份）。pnpm global / nvm
 * 这类既不在 npm 全局根、也无法确认自带更新器会动哪一份的形态仍判 `unmanaged`
 * —— 用 `--prefix` 硬塞会造出第二个安装点。
 *
 * **③ 忙则排队，等空闲再执行。** 升级要先杀掉该引擎全部进程（Windows 上引擎持有
 * exe 句柄时写不进去），在跑的回合会被打断。忙时**入队**（可取消、完成主动告知），
 * 回合收尾/后台账本归零时统一 flush —— 不让用户盯着对话结束再回来点一次。
 *
 * **④ 进度只呈现观测到的事实，慢网另有可续传兜底。** 升级是分钟级动作，必须让
 * 用户看见「在下什么、还剩多久」：直连下载逐块精确；厂商更新器下载期间**一行都
 * 不打印**（omp 实测），只能轮询它写盘的临时文件大小。更关键的是 omp 自己把整条
 * 下载包在 15 分钟硬超时里且不支持 Range —— 214MB 包在 248KB/s 下必然差最后几百
 * KiB 被杀。故对「原生单 exe + 官方 release 提供 size/digest」的形态，本模块可在
 * 慢网/更新器失败时接管为可续传直连（`engineResumableDownload`），默认路径仍是
 * 厂商更新器（契约 437）。
 *
 * ## 与既有缓存的关系
 * `current` 复用 `engineConfigs` 快照（设置页本就在读，10s TTL）；npm 形态的
 * `latest` 走本模块自己的 registry 缓存，原生形态的「是否有新版/目标版本」走
 * 自带更新器的 check（如 `omp update --check`）缓存，TTL 同为 10 分钟、显式刷新
 * 可 force。**升级成功后必须作废版本探测缓存** —— `cliVersionProbe` 的成功结果是
 * 永久缓存（见其 `usable()`），不作废就会「升级成功但界面版本号永远不变」，这正是
 * cc-switch #4701 的原始 bug。
 */

import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';

import { basename, delimiter, dirname } from 'node:path';

import type {
  AppSettings,
  EngineCliUpdatePhase,
  EngineCliUpdatePlan,
  EngineCliUpdateProgress,
  EngineCliUpdateResult,
  EngineCliVersionInfo,
  EngineId,
} from '@shared/types';
import { certifiedVersionList } from '@shared/engineCertification';
import { L } from '../i18n';
import { log } from '../log/logger';
import { npmShimSuffixes, resolveNpmCliJs, resolveNpmCommand } from '../platform/npmExecutable';
import { isAbsolutePath, isPathWithin, isSamePath, relativePath } from '../util/pathFlavor';
import { invalidateAllCliVersionProbes } from './cliVersionProbe';
import { invalidateEngineConfigVersionCache } from '../config/engineConfigs';
import { clearPiCatalog } from './pi/piCatalog';
import { classifyEntry, normalizeInstallType, type CliInstallType } from './cliInstallType';
import { compareVersions, newestNpmPackage, npmNodeModulesRoots } from './npmGlobal';
import {
  decideAfterInstall,
  needsCertification,
  resolveUpdateTarget,
} from './engineCliUpdatePolicy';
import { spawnProbe, spawnProbeWithProgress, type SpawnProbeProgressResult, type SpawnProbeResult } from './spawnProbe';
import {
  adoptVendorTemp,
  backupPathFor,
  downloadWithResume,
  installDownloadedBinary,
  listUpdateArtifacts,
  moveFileWithRetry,
  partPathFor,
  probeDownloadSpeed,
  removeUpdateArtifacts,
  resolveReleaseAsset,
  type ReleaseAsset,
} from './engineResumableDownload';
import { resolveSystemNode } from './systemNode';
import { resolveClaudeCli } from './claude/resolveClaude';
import { resolveCodexCli } from './codex/resolveCodex';
import { resolveKimiCli } from './kimi/resolveKimi';
import { resolveOmpCli, lastOmpVersionError } from './ompShared/resolveOmp';
import { PI_NPM_PACKAGE, resolvePiCli } from './pi/resolvePi';
import { QODER_NPM_PACKAGE, resolveQoderCli } from './qoder/resolveQoder';
import { resolveAntigravityCli } from './antigravity/resolveAntigravity';
import { resolveOpencodeCli } from './opencode/resolveOpencode';
import { resolveDshCliForUpdate } from './dsh/resolveDsh';
import type { EngineCliPlanReading } from './engineCliReadings';

// --------------------------------------------------------------- 引擎声明表

/** 解析产物里我们关心的字段（各 `resolve*Cli` 的公共子集）。 */
interface ResolvedSpec {
  command: string;
  args: string[];
  /** codex 直启 vendor exe 时回写：npm 托管包根（…/@openai/codex）。 */
  managedRoot?: string;
  /** 解析器产出的安装形态（npm / native / path）。 */
  installType?: CliInstallType;
  /** PATH 形态的 shell 解析开关（原生 exe 不需要）。 */
  shell?: boolean;
}

/** 自带更新器的检查结果（只用于原生/PATH 形态）。 */
export interface SelfCheckResult {
  /** 更新器报告的当前版本（可选，用于补齐快照缺失）。 */
  current?: string;
  /** 更新器报告的目标版本（可选；没有 check 能力时为空）。 */
  latest?: string;
  /** true = 明确有新版；false = 明确已最新；undefined = 输出不可解析。 */
  hasUpdate?: boolean;
}

/**
 * 厂商自带更新器声明。
 *
 * 为什么由各引擎声明、而不是编排层按引擎名写 `if`：五个引擎的更新子命令与
 * 非交互参数各不相同（omp `update`、claude `update`、opencode `upgrade`、
 * codex `update`、kimi `upgrade --yes`），新增引擎只填这里。
 *
 * `checkArgs` 是**可选**的：目前 omp（`update --check`）与 qoder（`update --check`）
 * 提供「只查不装」。没有 check 的引擎不能拿 npm registry 的 latest 当原生频道
 * 的目标（原生分发与 npm 分发不一定同源），因此只能显示「由更新器判断」，由用户
 * 显式点击后让更新器自己决定。
 */
interface SelfUpdater {
  /** 执行更新的子命令参数（追加到解析出的 CLI 之后）。 */
  updateArgs: string[];
  /** 仅检查不安装的子命令参数。 */
  checkArgs?: string[];
  /** 解析 check 输出。 */
  parseCheck?: (out: string) => SelfCheckResult | undefined;
  /** 更新执行硬超时（GitHub releases 大包；默认 45 分钟）。 */
  timeoutMs?: number;
  /** 停滞超时（无输出且无可观测文件增长）。omp 可观测临时文件 → 2 分钟；
   *  其余更新器下载期间完全静默 → 给 10 分钟，避免把慢下载误杀。 */
  stallTimeoutMs?: number;
  /** check 超时（网络查询；默认 15 秒）。 */
  checkTimeoutMs?: number;
  /** 更新器按 PATH 反查自身二进制时，把解析到的 exe 目录前置到 PATH
   *  （omp 实测：`omp update` 用 PATH 找 omp，而不是 process.execPath）。 */
  prependCommandDir?: boolean;
  /** 明确表示「已是最新」的输出（仅用于没有 check 目标的引擎）。 */
  upToDatePattern?: RegExp;
  /** 明确表示「未自动安装、需手动处理」的输出（退出码 0 也可能出现）。 */
  manualPattern?: RegExp;
  /**
   * 可续传直连下载的资产声明（原生单 exe 形态）。
   *
   * 只在「更新器自己把下载包在硬超时里、且不支持 Range」时启用：此时慢网下
   * 更新器必然在固定分钟数被杀，重试又从零开始。本程序按官方 release 元数据
   * 的 size/digest 接管下载，`Range` 续传、校验后替换同一路径。
   *
   * 不声明 = 该引擎没有这条兜底通道，一切照旧委托更新器。
   */
  resumable?: {
    /** GitHub `owner/repo`（release 资产的唯一真源）。 */
    repo: string;
    /** 平台/架构 → release 资产名；返回 undefined = 该平台不提供直连资产。 */
    assetName: (platform: NodeJS.Platform, arch: string) => string | undefined;
    /** 版本号 → release tag（omp 是 `v18.12.6`）。 */
    tagOf: (version: string) => string;
    /** 更新器自身的下载硬超时（超过它必然中断；用于「值不值得先试更新器」判定）。 */
    updaterTimeoutMs?: number;
  };
}

interface EngineCliSpec {
  /** 声明的 npm 包名。锚定失败（PATH shim 形态）时用于兜底定位，并用于取 latest。
   *  原生安装引擎为 undefined —— 它一律不可自动升级。 */
  npmPackage?: string;
  /** npm registry 的 dist-tag（缺省 `latest`）。dsh 的 rc 发布在 `next`，而 `latest`
   *  反而停在更旧的 rc —— 用 latest 会得到「已领先/无更新」的假结论。 */
  distTag?: string;
  /** npm 11.19+ 的 install 脚本放行清单（顶层包名自动包含）。dsh 的传递原生依赖
   *  （node-pty / koffi / subprocess helper 等）必须列全，否则升级 bump 到它们时
   *  安装脚本被拦，装出一个「包在但跑不起来」的壳。 */
  allowScripts?: readonly string[];
  /** 解析当前生效的 CLI 启动形态（**不 spawn**，纯路径判定）。 */
  resolve: (settings: AppSettings) => ResolvedSpec;
  /** 原生/PATH 形态的委托更新器（npm 全局形态仍走 npm，不用它）。 */
  selfUpdater?: SelfUpdater;
  /** 当前版本读不到时，取最近一次版本探测失败的展示原因。
   *  用途：包确实装着、但 CLI 起不来（如 omp 18.14.0 要求 Bun >= 1.4.4），
   *  版本表不能把它写成「未安装」；同时把根因透给用户。 */
  versionError?: () => string | undefined;
}

/**
 * 解析 `omp update --check` 的输出（纯函数，导出供单测直接钉）。
 *
 * 真机实测（2026-10-19，omp/18.8.7）：
 *   Current version: 18.8.7
 *   New version available: 18.12.2
 * 已最新时输出 `Already up to date.`（无目标版本行）。输出可能带 ANSI 颜色，
 * 先剥掉再匹配；认不出返回 undefined（编排层按「可委托更新」处理，不编造目标）。
 */
export function parseOmpUpdateCheck(out: string): SelfCheckResult | undefined {
  const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
  const stripV = (v: string | undefined): string | undefined => v?.replace(/^v/i, '');
  // 只取 semver 形状，避免把 `18.12.2.` 这类尾标点带进 compareVersions。
  const VERSION = String.raw`v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?`;
  const current = stripV(new RegExp(`Current version:\\s*(${VERSION})`, 'i').exec(clean)?.[1]);
  const latest = stripV(new RegExp(`New version available:\\s*(${VERSION})`, 'i').exec(clean)?.[1]);
  if (latest) return { current, latest, hasUpdate: true };
  // 只认完整的「已最新」行；`Not up to date` 这类否定句不能误判成已最新。
  // 允许行首状态符号（真机输出是 `✔ Already up to date`）。
  if (/^\s*[^\p{L}\p{N}]*\s*(?:already\s+up to date|(?:omp\s+)?is\s+up to date|up to date)\.?\s*$/imu.test(clean)) {
    return { current, latest: current, hasUpdate: false };
  }
  return current ? { current } : undefined;
}

/**
 * 解析 `qodercli update --check` 的输出（纯函数，导出供单测直接钉）。
 *
 * 真机实测（2026-11-10，qodercli/1.1.86，已是最新时）：
 *   Qoder CLI update (check only)
 *
 *   Checking for updates...
 *   Already at the latest version (1.1.86).
 * 有新版时的文案取自 1.1.86 二进制里的字符串 `Update available: `（是否同时打印
 * 当前版本未知），故只认目标版本，`current` 交给快照补齐。
 *
 * 认不出就返回 undefined：编排层按 `delegated` 处理，**不编造目标版本** ——
 * 一个假的「有新版」会换来一次假的升级与一次假回滚。
 */
export function parseQoderUpdateCheck(out: string): SelfCheckResult | undefined {
  const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
  const VERSION = String.raw`v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?`;
  const upToDate = new RegExp(`already at the latest version\\s*\\(\\s*(${VERSION})\\s*\\)`, 'i').exec(clean);
  const upToDateVersion = upToDate?.[1];
  if (upToDateVersion) {
    const version = upToDateVersion.replace(/^v/i, '');
    return { current: version, latest: version, hasUpdate: false };
  }
  const availableVersion = new RegExp(`update available:\\s*(${VERSION})`, 'i').exec(clean)?.[1];
  if (availableVersion) return { latest: availableVersion.replace(/^v/i, ''), hasUpdate: true };
  return undefined;
}

const ENGINE_CLI_SPECS: Partial<Record<EngineId, EngineCliSpec>> = {
  kimi: {
    npmPackage: '@moonshot-ai/kimi-code',
    resolve: () => resolveKimiCli([]),
    // `-y/--yes` 跳过确认提示（无 TTY 时不能等 stdin）。
    selfUpdater: {
      updateArgs: ['upgrade', '--yes'],
      upToDatePattern: /already up to date/i,
      manualPattern: /to update manually|manually, run/i,
    },
  },
  codex: {
    npmPackage: '@openai/codex',
    resolve: () => resolveCodexCli([]),
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually/i,
    },
  },
  opencode: {
    // v2 起包名是 @opencode/cli（旧名 opencode-ai）。**不写死**：锚定路径反推出的
    // 包名才是这台机器上真正装着的那一个（两个都装着时也各归各）。
    npmPackage: '@opencode/cli',
    resolve: () => resolveOpencodeCli([]),
    selfUpdater: {
      updateArgs: ['upgrade'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually/i,
    },
  },
  'omp': {
    npmPackage: '@oh-my-pi/pi-coding-agent',
    // oh-my-pi 的解析器接受显式路径参数，但 settings 里**没有** ompCliPath 字段
    // （只有 claude / dsh 有路径覆盖）—— 故这里不传，与 SessionManager 的
    // spawn 路径逐字一致（`resolveOmpCli(args, this.opts.cliPath)`，opts 恒空）。
    resolve: () => resolveOmpCli([]),
    // omp 的 npm 包在启动前校验 Bun 运行时（18.14.0 起 engines.bun >= 1.4.4）。
    // 包升级成功但 Bun 太旧时 `omp --version` 直接失败 —— 版本表必须展示根因，
    // 不能把「装上了但起不来」写成「未安装」。
    versionError: lastOmpVersionError,
    // 唯一提供「只检查不安装」的引擎：目标与是否有新版都以更新器输出为准，
    // **绝不用 npm registry 的 latest 当原生频道目标**（两条分发不一定同源）。
    selfUpdater: {
      updateArgs: ['update'],
      checkArgs: ['update', '--check'],
      parseCheck: parseOmpUpdateCheck,
      // 原生 exe 走 GitHub releases（约 214MB），5 分钟 npm 超时不够。
      // 刻意比 omp 自己的 15 分钟上限**早 10 秒**触发：本程序先杀进程，omp 来不及
      // 执行它 catch 里的 unlink，临时分片得以保留 → 随后被可续传直连接管补完。
      // 若让 omp 自己超时，它会删掉分片，续传就没了（18.2.8/18.8.7/18.12.6 实测）。
      timeoutMs: 15 * 60_000 - 10_000,
      // 显式「检查更新」最多 15s；设置页首屏非 force 只等 5s，超时降级为
      // 「可委托更新」，不让一个引擎拖住整块版本列表。
      checkTimeoutMs: 15_000,
      // omp update 用 PATH 反查自身二进制（实测不是 process.execPath）；把解析到的
      // exe 目录前置，确保升级的就是本程序实际 spawn 的那一份。
      prependCommandDir: true,
      upToDatePattern: /already\s+up to date/i,
      manualPattern: /kept up to date by|managed by|update manually|manually/i,
      // 更新器自己的下载硬超时（18.2.8 / 18.8.7 / 18.12.6 实测同一常量）：
      // 214 MiB 包在慢网下必然 15:00 被杀，且不支持 Range 续传 → 本程序可接管。
      resumable: {
        repo: 'can1357/oh-my-pi',
        assetName: (platform, arch) => {
          if (platform === 'win32') return arch === 'arm64' ? 'omp-windows-arm64.exe' : 'omp-windows-x64.exe';
          if (platform === 'darwin') return arch === 'arm64' ? 'omp-darwin-arm64' : 'omp-darwin-x64';
          if (platform === 'linux') return arch === 'arm64' ? 'omp-linux-arm64' : 'omp-linux-x64';
          return undefined;
        },
        tagOf: (version) => `v${version.replace(/^v/i, '')}`,
        updaterTimeoutMs: 15 * 60_000,
      },
    },
  },
  pi: {
    npmPackage: PI_NPM_PACKAGE,
    // 1.4.0 的官方自更新入口是包管理器子命令 `pi update self`（`package-manager-cli.ts`
    // 的 update 族；`self` 是 `pi` 的别名）。原生 bun 二进制形态由 Pi 自己按安装形态
    // 路由；不可自更新时它打印明确提示（manualPattern 捕获）。
    resolve: (settings) => resolvePiCli([], settings.piCliPath),
    selfUpdater: {
      updateArgs: ['update', 'self'],
      upToDatePattern: /already\s+up to date|is\s+up to date/i,
      manualPattern: /cannot self-update|update manually|please upgrade manually/i,
    },
  },
  qoder: {
    npmPackage: QODER_NPM_PACKAGE,
    resolve: (settings) => resolveQoderCli([], settings.qoderCliPath),
    // 官方安装脚本装原生二进制，自带 `qodercli update`（Auto-Upgrade 默认开启）。
    // npm 兼容形态由本模块锚定 npm 全局根后执行 npm 安装。
    //
    // **原生形态唯一能给出结论的引擎**：`update --check` 只查不装（实测 1.1.86：
    // `Already at the latest version (1.1.86).`，退出码 0）。不接这条，Qoder 行就
    // 永远停在「可委托更新」—— 用户点了「检查并更新」只得到一次什么都没变的成功。
    selfUpdater: {
      updateArgs: ['update'],
      checkArgs: ['update', '--check'],
      parseCheck: parseQoderUpdateCheck,
      upToDatePattern: /already at the latest version|(?:already|is)\s+up to date/i,
      manualPattern: /update manually|please upgrade manually|auto-?upgrade is disabled/i,
    },
  },
  antigravity: {
    resolve: (settings) => resolveAntigravityCli([], settings.antigravityCliPath),
    selfUpdater: {
      updateArgs: ['update'],
      // 已最新时的真机文案是 `You are already on the latest version.`（取自 1.5.4
      // 二进制）；旧 pattern 只认 "up to date"，认不出 → 收尾只能沉默。
      // 注意：这里**只**识别输出，不做版本查询（agy 的版本源另议）。
      upToDatePattern: /already on the latest version|(?:already|is)\s+up to date|no updates available/i,
      manualPattern: /update manually|please upgrade manually|download interrupted/i,
    },
  },
  claude: {
    npmPackage: '@anthropic-ai/claude-code',
    resolve: (settings) => resolveClaudeCli([], settings.claudeCliPath),
    // `claude update` 自己按安装形态路由（native / npm-global / package-manager），
    // 没有 check-only 子命令 → 原生/PATH 形态显示「由更新器判断」。
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually|updates are disabled/i,
    },
  },
  // dsh：只对 **npm 全局形态**提供升级，且只走 `next` 通道。
  //   · 源码树形态（settings.dshSourceDir 指向用户的 git checkout）仍**不代管**：
  //     resolver 返回 node + bin.ts，编排层按「自定义 JS 入口（源码检出）」判
  //     unmanaged —— 升全局包在源码树形态下是假动作，代管用户检出越过红线；
  //   · rc 频道：npm `latest` 反而停在更旧的 rc，真正的发布在 `next`（distTag）；
  //     安装目标钉到本次查到的 next 版本，`versionState` 已保证绝不降级；
  //   · `allowScripts` 必须覆盖 dsh 的传递原生依赖（见字段注释）。
  dsh: {
    npmPackage: '@deepseek-ai/dsh',
    distTag: 'next',
    allowScripts: [
      '@deepseek-ai/dsh-subprocess-local',
      'koffi',
      'node-pty',
      '@google/genai',
      'protobufjs',
    ],
    resolve: (settings) =>
      resolveDshCliForUpdate({ cliPath: settings.dshCliPath, sourceDir: settings.dshSourceDir }),
  },
};

// ------------------------------------------------------------- 锚定（核心）

interface NpmAnchor {
  /** npm prefix（node_modules 的父目录）—— `npm i -g --prefix` 的目标。 */
  prefix: string;
  /** 反推出的包名（@scope/name 或 name）。 */
  packageName: string;
  /** 包根绝对路径（…/node_modules/<packageName>）。 */
  packageRoot: string;
  /** 触发锚定的那个绝对路径（展示用）。 */
  entry: string;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** node_modules 根 → npm prefix。POSIX 全局根是 `<prefix>/lib/node_modules`，
 *  Windows 是 `<prefix>/node_modules`；两者都必须还原成真正的 `npm prefix -g`，
 *  否则 `npm install --prefix` 会装到 `<prefix>/lib/lib/...` 这类错误位置。 */
function nodeModulesPrefix(nodeModules: string): string {
  const n = normalizePath(nodeModules);
  if (n.endsWith('/lib/node_modules')) return n.slice(0, -'/lib/node_modules'.length);
  return n.slice(0, -'/node_modules'.length);
}

/** 把候选绝对路径逐个映射回「哪个 npm 全局根的 node_modules 下的哪个包」。
 *  取**第一个命中**（调用方按可信度排序：managedRoot 优先于 command）。 */
function locateNpmAnchor(candidates: ReadonlyArray<string | undefined>): NpmAnchor | undefined {
  const roots = npmNodeModulesRoots().map((r) => normalizePath(r));
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = normalizePath(raw);
    for (const nodeModules of roots) {
      // 归属判定与包名切分共用 pathFlavor 的 flavor：Windows 形态大小写不敏感，
      // POSIX 保留大小写（不再无条件小写，否则 /opt/Foo 与 /opt/foo 会被并成一份）。
      if (!isPathWithin(norm, nodeModules)) continue;
      const rel = relativePath(nodeModules, norm);
      if (!rel) continue;
      const rest = rel.split(/[\\/]/);
      if (!rest[0]) continue;
      // 作用域包占两段（@scope/name）。
      const packageName = rest[0].startsWith('@') ? `${rest[0]}/${rest[1] ?? ''}` : rest[0];
      if (!packageName || packageName.endsWith('/')) continue;
      return {
        prefix: nodeModulesPrefix(nodeModules),
        packageName,
        packageRoot: `${nodeModules}/${packageName}`,
        entry: norm,
      };
    }
  }
  return undefined;
}

/** 从解析产物里挑出「可锚定的绝对路径」候选，按可信度排序。
 *  - `managedRoot`（codex 直启 vendor exe 时给出）指向**包根**，比 vendor exe 精确；
 *  - 再扫 command + args：`command` 是 electron/node 或 bun shim 时，真正的包路径在
 *    args 里（kimi/codex/claude 的 `node <cli.js>` 形态、omp 的 `bun.cmd <cli.js>` 形态）。 */
function anchorCandidates(spec: ResolvedSpec): string[] {
  const out: string[] = [];
  if (spec.managedRoot) out.push(spec.managedRoot);
  for (const p of [spec.command, ...spec.args]) {
    if (!p) continue;
    // 只看绝对路径（相对/裸命令名交给 PATH，不可锚定）。用共享判据同时覆盖
    // 盘符、POSIX 根与 UNC（旧实现只认盘符/正斜杠会漏掉 UNC 入口）。
    if (!isAbsolutePath(p)) continue;
    out.push(p);
  }
  return out;
}

/** 裸命令名（PATH 形态）的候选路径：在各 npm 全局根的 bin 位找同名 shim。
 *
 *  为什么需要它：引擎解析器的 PATH 兜底给的是**裸命令名**（`resolveKimiCli` /
 *  `resolveCodexCli` / `resolveOmpCli` 等的最后一档 `{ command: '<name>', shell: true }`），
 *  但它**确实**可能是 npm 全局安装（如 `%APPDATA%\npm\node_modules\@deepseek-ai\dsh`）。
 *  只看解析产物会把它误判成 unmanaged「无法确定升级目标」—— dsh 上实测踩到
 *  （探针 ②；dsh 现虽不纳入本功能，该兜底对同样走 PATH 的其它引擎依然成立）。
 *  npm 全局 prefix 的 bin 位在 Windows 就是 prefix 自身（`<prefix>\<name>.cmd`），
 *  POSIX 是 `<prefix>/bin`。shim 内容里写着真实包路径，读它比按包名猜更准
 *  （同一 prefix 下装了 v1/v2 两个包名时也能分清）。 */
function pathShimCandidates(command: string): string[] {
  if (!command) return [];
  // 绝对路径的 shim（如用户显式配置 `%APPDATA%\npm\claude.cmd`）直接读它；
  // 旧实现遇到路径分隔符直接返回空，导致绝对 shim 永远锚不到 npm 全局根。
  if (/[\\/]/.test(command)) return [command];
  const name = command.replace(/\.(cmd|bat|ps1|exe)$/i, '');
  const out: string[] = [];
  for (const nodeModules of npmNodeModulesRoots()) {
    const prefix = nodeModulesPrefix(nodeModules);
    for (const ext of npmShimSuffixes(process.platform)) {
      out.push(`${prefix}/${name}${ext}`);
      out.push(`${prefix}/bin/${name}${ext}`);
    }
  }
  return out;
}

/** 从 npm shim 文本里抠出它真正启动的包路径（`node_modules\<pkg>\...`）。
 *  Windows `.cmd` / `.ps1` 与 POSIX shim 都写成绝对/`%dp0%` 相对形式，统一按
 *  `node_modules/<pkg>/` 子串提取（提取不到返回 undefined，退回按声明包名定位）。 */
export function packageFromShimText(text: string): string | undefined {
  const m = /node_modules[\\/](@[^\\/\s"']+[\\/][^\\/\s"']+|[^\\/\s"']+)/.exec(text);
  const hit = m?.[1];
  return hit ? hit.replace(/\\/g, '/') : undefined;
}

/** PATH 形态的锚定：读 shim 文本 → 包名 → 在该 prefix 下定位包根。 */
function locateAnchorViaShim(command: string, declaredPackage?: string): NpmAnchor | undefined {
  for (const shim of pathShimCandidates(command)) {
    let pkg: string | undefined;
    let entry = normalizePath(shim);
    try {
      if (!existsSync(shim)) continue;
      // POSIX 的 npm bin 常是指向包内 JS/原生二进制的符号链接：先从链接目标路径
      // 反推包名，**不读目标文件**（可能是 200MB+ 的原生二进制）。
      const real = realpathSync(shim);
      if (real !== shim) {
        const fromLink = packageFromShimText(real);
        if (fromLink) {
          pkg = fromLink;
          entry = normalizePath(real);
        }
      }
      if (!pkg) {
        // 只读小型文本 shim；大文件/二进制不读，避免卡住主进程或误解析。
        const st = statSync(shim);
        if (!st.isFile() || st.size > 256 * 1024) continue;
        const text = readFileSync(shim, 'utf8');
        // shim 里的包名优先；读不到再用声明包名（shim 只写 node_modules\<pkg> 的
        // 相对片段时也能落地）。两者都没有就跳过这个 shim。
        pkg = packageFromShimText(text) ?? declaredPackage;
      }
    } catch {
      continue;
    }
    if (!pkg) continue;
    for (const nodeModules of npmNodeModulesRoots().map((r) => normalizePath(r))) {
      const prefix = nodeModulesPrefix(nodeModules);
      if (!isPathWithin(entry, prefix)) continue;
      const packageRoot = `${nodeModules}/${pkg}`;
      if (!existsSync(packageRoot)) continue;
      return { prefix, packageName: pkg, packageRoot, entry };
    }
  }
  return undefined;
}

/**
 * 接管厂商更新器留下的分片：把它改名成本模块的稳定分片名，后续 `Range` 续传。
 * 只在「文件比现有分片更大」时接管 —— 接错只会多下一次（最终 digest 兜底）。
 */
async function adoptVendorTempFor(dp: DirectPlan, since: number): Promise<void> {
  const adopted = adoptVendorTemp(dp.targetPath, since, dp.asset.size);
  if (!adopted) return;
  try {
    const adoptedSize = statSync(adopted).size;
    const existingSize = existsSync(dp.partPath) ? statSync(dp.partPath).size : 0;
    if (adoptedSize <= existingSize) return;
    removeUpdateArtifacts([dp.partPath]);
    // 用带重试的 rename：`.new` 可能被杀毒/索引器/存活更新器短暂占用。
    await moveFileWithRetry(adopted, dp.partPath);
    log.info('engine.update', 'adopted vendor updater temp file for resume', { bytes: adoptedSize });
  } catch (err) {
    log.warn('engine.update', 'failed to adopt vendor updater temp file', undefined, err);
  }
}

// ------------------------------------------------------- npm 全局 prefix

let npmGlobalPrefixCache: string | null | undefined;

/** `npm prefix -g` 的结果（缓存）。undefined = 尚未探测；null = 探测失败。
 *  探测失败时**一律判不可升级** —— 我们连 npm 都跑不起来，自然也装不了。 */
function npmGlobalPrefix(): string | undefined {
  if (npmGlobalPrefixCache !== undefined) return npmGlobalPrefixCache ?? undefined;
  try {
    const launch = npmLaunch(['prefix', '-g']);
    const res = spawnSync(launch.command, launch.args, {
      ...(launch.shell ? { shell: true } : {}),
      ...(launch.env ? { env: launch.env } : {}),
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
    const line = (res.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    npmGlobalPrefixCache = line ? normalizePath(line) : null;
  } catch {
    npmGlobalPrefixCache = null;
  }
  return npmGlobalPrefixCache ?? undefined;
}

/** 测试/诊断用：清 npm prefix 缓存。 */
export function resetNpmGlobalPrefixCache(): void {
  npmGlobalPrefixCache = undefined;
}

interface NpmLaunchSpec {
  command: string;
  args: string[];
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
  /** 是否走 node + npm-cli.js（仅用于失败日志区分主路径/兜底路径）。 */
  viaNpmCli: boolean;
}

/**
 * npm prefix / registry / install 的**唯一**命令解析入口（契约 408）。
 *
 * 不扫描任意 npm 全局根：prefix 未知时必须用 PATH 上实际那一份 npm 的 CLI
 * （优先有效 `npm_execpath`，其次按 PATH 顺序解析 shim），否则会拿旧 npm 的
 * prefix/registry 读数去做升级计划。显式 prefix 只优先该 prefix 自己的
 * npm-cli.js（与升级目标一致），找不到再走同一 PATH 解析。
 *
 * 找到 CLI 后统一 `node <npm-cli.js>`：参数数组直传、与路径内容无关；找不到
 * 才退回平台 shim，Windows `.cmd` 需要 shell 才能启动，该兜底仅处理内部常量参数。
 */
function npmLaunch(args: readonly string[], prefix?: string): NpmLaunchSpec {
  const resolution = resolveNpmCliJs({ platform: process.platform, prefix });
  if (!resolution) {
    return { ...resolveNpmCommand({ platform: process.platform, args }), viaNpmCli: false };
  }

  const systemNode = resolveSystemNode();
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (systemNode) delete env.ELECTRON_RUN_AS_NODE;
  else env.ELECTRON_RUN_AS_NODE = '1';

  return {
    ...resolveNpmCommand({
      platform: process.platform,
      args,
      npmCliJs: resolution.npmCliJs,
      nodePath: systemNode ?? process.execPath,
    }),
    env,
    viaNpmCli: true,
  };
}

// --------------------------------------------------------- latest 版本查询

/** npm registry 查询缓存 TTL（10 分钟）：版本检查是低频动作，但用户会反复点开
 *  设置页；每次开页都打 registry 既慢又不礼貌。显式「检查更新」走 force。 */
const LATEST_TTL_MS = 10 * 60_000;
/** 单次 registry 请求超时。 */
const LATEST_TIMEOUT_MS = 12_000;

interface LatestEntry {
  value?: string;
  failedAt?: number;
}
const latestCache = new Map<string, LatestEntry>();
const latestInFlight = new Map<string, Promise<string | undefined>>();

/** 本机 npm registry。查询与安装必须同源 —— 用 npmjs.org 查到「有新版」而实际
 *  装的是镜像（或反之）会得到自相矛盾的结论。本机实测 `registry.npmmirror.com`。 */
let registryCache: string | undefined;
function npmRegistry(): string {
  if (registryCache !== undefined) return registryCache;
  let value = 'https://registry.npmjs.org';
  try {
    const launch = npmLaunch(['config', 'get', 'registry']);
    const res = spawnSync(launch.command, launch.args, {
      ...(launch.shell ? { shell: true } : {}),
      ...(launch.env ? { env: launch.env } : {}),
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
    const line = (res.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    if (line && /^https?:\/\//.test(line)) value = line.replace(/\/+$/, '');
  } catch {
    /* 读不到就用官方源 */
  }
  registryCache = value;
  return value;
}

/** 测试/诊断用：清 registry 缓存。 */
export function resetNpmRegistryCache(): void {
  registryCache = undefined;
}

/** scoped 包名要编码 `/` 为 `%2F`（registry 的 URL 约定）。 */
function registryUrl(packageName: string): string {
  const base = npmRegistry();
  // 非 scoped 直接拼；scoped 保留 @scope 原样、只编码斜杠（与 npm 自身行为一致）。
  const path = packageName.startsWith('@') ? packageName.replace('/', '%2F') : packageName;
  return `${base}/${path}`;
}

async function fetchLatest(packageName: string, tag: string): Promise<string | undefined> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LATEST_TIMEOUT_MS);
  try {
    const res = await fetch(registryUrl(packageName), {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { 'dist-tags'?: Record<string, unknown> };
    const latest = data['dist-tags']?.[tag];
    return typeof latest === 'string' && latest.trim() ? latest.trim() : undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** latest 查询（缓存 + 失败 TTL + 同键去重）。失败按 `LATEST_TTL_MS` 缓存 ——
 *  离线时不该每次开页都等一轮超时。`tag` 缺省 latest；dsh 用 next（见 spec）。 */
function latestFor(packageName: string, force: boolean, tag = 'latest'): Promise<string | undefined> {
  const key = `${packageName}@${tag}`;
  const cached = latestCache.get(key);
  if (!force && cached) {
    if (cached.value) return Promise.resolve(cached.value);
    if (cached.failedAt && Date.now() - cached.failedAt < LATEST_TTL_MS) return Promise.resolve(undefined);
  }
  const running = latestInFlight.get(key);
  if (running) return running;
  const p = fetchLatest(packageName, tag)
    .then((value) => {
      latestCache.set(key, value ? { value } : { failedAt: Date.now() });
      return value;
    })
    .catch((err) => {
      latestCache.set(key, { failedAt: Date.now() });
      log.warn('engine.update', 'latest version lookup failed', { packageName, tag, registry: npmRegistry() }, err);
      return undefined;
    })
    .finally(() => {
      if (latestInFlight.get(key) === p) latestInFlight.delete(key);
    });
  latestInFlight.set(key, p);
  return p;
}

/** 自带更新器 check 结果缓存（成功/失败都带 TTL；低频动作，设置页会反复打开）。 */
const selfCheckCache = new Map<string, { value?: SelfCheckResult; at?: number; failedAt?: number }>();
const selfCheckInFlight = new Map<string, Promise<SelfCheckResult | undefined>>();
/** 代数：作废缓存后，作废前发出的 check 结果不得再写回。 */
let selfCheckGeneration = 0;

/** 清空自带更新器 check 缓存（升级成功后必须调用，否则界面会继续显示旧目标）。 */
function invalidateSelfCheckCache(): void {
  selfCheckGeneration++;
  selfCheckCache.clear();
  selfCheckInFlight.clear();
}

/** 测试/诊断用：清 latest 缓存（npm registry + 自带更新器 check 一起清）。 */
export function resetLatestCache(): void {
  latestCache.clear();
  latestInFlight.clear();
  invalidateSelfCheckCache();
}

// ------------------------------------------------- 自带更新器 check 查询

/** 自带更新器/原生 exe 的执行环境：只有以 Electron 自身跑 JS 入口时才需要
 *  `ELECTRON_RUN_AS_NODE`；原生 exe / shell shim 必须剥掉，避免污染其子进程。 */
function selfSpawnEnv(command: string, prependCommandDir = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  if (prependCommandDir && /[\\/]/.test(command)) {
    const dir = dirname(command);
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    env[key] = env[key] ? `${dir}${delimiter}${env[key]}` : dir;
  }
  return env;
}

function selfCheckKey(engine: EngineId, resolved: ResolvedSpec): string {
  return `${engine}|${resolved.command}|${resolved.args.join('\u0000')}`;
}

/**
 * 跑一次「只检查不安装」的更新器命令（目前只有 omp 声明了 checkArgs）。
 * 失败/超时/解析不出都返回 undefined —— 编排层据此降级为「可委托更新」，
 * 绝不把「查不到」伪装成「已最新」或「有新版」。
 */
function checkSelfUpdate(
  engine: EngineId,
  spec: EngineCliSpec,
  resolved: ResolvedSpec,
  force: boolean,
): Promise<SelfCheckResult | undefined> {
  const updater = spec.selfUpdater;
  if (!updater?.checkArgs?.length || !updater.parseCheck) return Promise.resolve(undefined);
  const key = selfCheckKey(engine, resolved);
  const cached = selfCheckCache.get(key);
  if (!force && cached) {
    if (cached.value && cached.at && Date.now() - cached.at < LATEST_TTL_MS) return Promise.resolve(cached.value);
    if (cached.failedAt && Date.now() - cached.failedAt < LATEST_TTL_MS) return Promise.resolve(undefined);
  }
  const running = selfCheckInFlight.get(key);
  if (running) return running;

  const generation = selfCheckGeneration;
  const args = [...resolved.args, ...updater.checkArgs];
  // 非 force（设置页首屏）用更短的等待：常见情况 <1s 就能拿到目标；网络卡住时
  // 最多 5s 就降级为「可委托更新」，不让一个引擎拖住整块版本列表。显式「检查更新」
  // 才给足 15s。
  const configuredTimeout = updater.checkTimeoutMs ?? 15_000;
  const timeoutMs = force ? configuredTimeout : Math.min(configuredTimeout, 5_000);
  const p = spawnProbe(
    {
      command: resolved.command,
      args,
      shell: resolved.shell,
      env: selfSpawnEnv(resolved.command, updater.prependCommandDir),
    },
    timeoutMs,
  )
    .then((res) => {
      // 升级成功/显式作废后，旧代 check 的结果不得写回缓存（否则界面继续显示旧目标）。
      if (generation !== selfCheckGeneration) return undefined;
      if (res.timedOut || res.status !== 0) {
        selfCheckCache.set(key, { failedAt: Date.now() });
        log.warn('engine.update', 'self-updater check failed', {
          engine,
          command: resolved.command,
          status: res.status,
          timedOut: res.timedOut,
          error: res.error,
        });
        return undefined;
      }
      const parsed = updater.parseCheck!(`${res.stdout}\n${res.stderr}`);
      if (!parsed) {
        selfCheckCache.set(key, { failedAt: Date.now() });
        log.warn('engine.update', 'self-updater check output unparsed', { engine, command: resolved.command });
        return undefined;
      }
      selfCheckCache.set(key, { value: parsed, at: Date.now() });
      return parsed;
    })
    .catch((err) => {
      if (generation === selfCheckGeneration) selfCheckCache.set(key, { failedAt: Date.now() });
      log.warn('engine.update', 'self-updater check threw', { engine, command: resolved.command }, err);
      return undefined;
    })
    .finally(() => {
      if (selfCheckInFlight.get(key) === p) selfCheckInFlight.delete(key);
    });
  selfCheckInFlight.set(key, p);
  return p;
}

// ---------------------------------------------------------------- 计划计算

/** 自带更新器硬超时：GitHub releases 大包（omp exe 约 214–256MB）。
 *  omp 自己还会在 15 分钟掐断（见其 `BINARY_DOWNLOAD_TIMEOUT_MS`），故这里给足
 *  45 分钟只对「没有自带硬上限」的更新器有意义；omp 走可续传直连兜底。 */
const DEFAULT_SELF_UPDATE_TIMEOUT_MS = 45 * 60_000;
/** 停滞超时：连续这么久既无输出、也无临时文件增长才杀（区分「慢」与「卡死」）。 */
const SELF_UPDATE_STALL_TIMEOUT_MS = 2 * 60_000;
/** 残留临时文件的「老」判据：超过它才敢在开始前清理（避免删掉别人正在写的）。
 *  给足 24h：用户上次被 15 分钟上限杀掉的分片可能隔夜还在，那是最有价值的续传起点。 */
const STALE_ARTIFACT_MS = 24 * 60 * 60_000;

// ------------------------------------------------------------- 进度推送

/** 升级进度出口（组合根接线：推渲染层）。 */
export let onEngineCliUpdateProgress: ((p: EngineCliUpdateProgress) => void) | undefined;
export function setEngineCliUpdateProgressListener(
  fn: ((p: EngineCliUpdateProgress) => void) | undefined,
): void {
  onEngineCliUpdateProgress = fn;
}

/** 进度节流：字节类更新最多 5 次/秒；阶段切换不受限（用户要立刻看到阶段变了）。 */
const PROGRESS_THROTTLE_MS = 200;
const progressStartedAt = new Map<EngineId, number>();
const progressLast = new Map<EngineId, { at: number; phase: EngineCliUpdatePhase }>();

function beginProgress(engine: EngineId): void {
  progressStartedAt.set(engine, Date.now());
  progressLast.delete(engine);
}

function endProgress(engine: EngineId): void {
  progressStartedAt.delete(engine);
  progressLast.delete(engine);
}

interface ProgressPatch {
  phase: EngineCliUpdatePhase;
  via?: 'updater' | 'direct';
  receivedBytes?: number;
  totalBytes?: number;
  bytesPerSec?: number;
  etaMs?: number;
  resumedFrom?: number;
}

/**
 * 推一条进度。**只推观测到的事实**：没有字节数就不带 `receivedBytes`，
 * 由渲染层走不确定态 —— 绝不按「时间过了多少」编造百分比。
 */
function emitProgress(engine: EngineId, patch: ProgressPatch, force = false): void {
  // 升级已收尾（endProgress 清掉 startedAt）后，迟到的事件一律丢弃 ——
  // 否则「已取消/已失败」的卡片下面又会冒出一行进度。
  if (!progressStartedAt.has(engine)) return;
  const now = Date.now();
  const prev = progressLast.get(engine);
  if (!force && prev && prev.phase === patch.phase && now - prev.at < PROGRESS_THROTTLE_MS) return;
  progressLast.set(engine, { at: now, phase: patch.phase });
  const etaMs =
    patch.etaMs ??
    (patch.receivedBytes != null &&
    patch.totalBytes != null &&
    patch.bytesPerSec != null &&
    patch.bytesPerSec > 0 &&
    patch.receivedBytes < patch.totalBytes
      ? Math.round(((patch.totalBytes - patch.receivedBytes) / patch.bytesPerSec) * 1000)
      : undefined);
  const progress: EngineCliUpdateProgress = {
    engine,
    phase: patch.phase,
    via: patch.via,
    receivedBytes: patch.receivedBytes,
    totalBytes: patch.totalBytes,
    bytesPerSec: patch.bytesPerSec,
    etaMs,
    resumedFrom: patch.resumedFrom,
    startedAt: progressStartedAt.get(engine) ?? now,
    updatedAt: now,
  };
  try {
    onEngineCliUpdateProgress?.(progress);
  } catch (err) {
    // 进度是旁路信号：推送失败（窗口销毁/序列化异常）绝不能中断升级本身。
    log.warn('engine.update', 'progress listener threw', { engine }, err);
  }
}

export interface PlanInput {
  engine: EngineId;
  settings: AppSettings;
  /** 快照里的当前版本（来自 engineConfigs；undefined = 未探到/未安装）。 */
  currentVersion?: string;
  /** 快照明确给出的安装态。`false` = 确认没有该 CLI：计划层在 resolver 之前直接判
   *  `not-installed`，不再拿版本读数缺失去猜安装状态；`undefined` = 未知（旧快照 /
   *  无该字段），维持原判据。
   *
   *  **绝不能**把「版本探测失败」当成 false 传进来：装了但起不来（如 omp 的 Bun
   *  版本门）必须保留 `unknown` + 根因，否则会把可修复的故障误报成没装。 */
  installed?: boolean;
  force: boolean;
  /** 用户显式「仍要升级」：目标解析取 registry latest（而不是回落到已认证旧版），
   *  装后认证闸放行且**不撤销**用户选择。未传 = 严格只升已认证版本。 */
  allowUncertified?: boolean;
}

/** 自带更新器的执行规格（内部形态，不下发渲染层）。 */
export interface EngineCliExec {
  method: 'self';
  command: string;
  args: string[];
  shell?: boolean;
  timeoutMs: number;
  /** 停滞超时（无输出/无文件增长才杀；与硬超时分离）。 */
  stallTimeoutMs: number;
  /** 把命令所在目录前置到 PATH（omp update 按 PATH 反查自身二进制）。 */
  prependCommandDir?: boolean;
}

/** 单引擎升级计划（内部形态：含锚定细节，不下发渲染层）。 */
export interface EngineCliPlanInternal {
  info: EngineCliVersionInfo;
  plan?: EngineCliUpdatePlan;
  /** 自带更新器的真实执行规格（npm 计划不用，执行时由 `spawnNpmInstall` 组装）。 */
  exec?: EngineCliExec;
}

/** 从解析产物推断安装形态（resolver 未产出时按路径布局兜底）。
 *  注意：这里只做「像不像 npm 包」的粗判；是否真的在 npm 全局根由后面的锚定再判。 */
function installTypeOf(resolved: ResolvedSpec): CliInstallType {
  const explicit = normalizeInstallType(resolved.installType);
  if (explicit) return explicit;
  if (resolved.managedRoot) return 'npm';
  for (const p of [resolved.command, ...resolved.args]) {
    if (p && classifyEntry(p) === 'npm') return 'npm';
  }
  if (resolved.shell || classifyEntry(resolved.command) === 'path') return 'path';
  return 'native';
}

/** 解析产物是否是「node/Electron 跑一个 JS 入口」而不是原生 CLI 二进制。
 *  自定义 JS 检出（如 `claudeCliPath=~/src/claude-code/cli.js`）不能委托它自己的
 *  `update`：那会代管用户源码树，越过「永不写用户领地」红线。 */
function isNodeDriven(resolved: ResolvedSpec): boolean {
  if (resolved.command === process.execPath) return true;
  const base = basename(resolved.command).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

/** 展示用命令行（只用于确认弹窗；真正执行走 `exec` 内部规格）。 */
function displayCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
}

/** npm 安装的 `--allow-scripts` 清单：顶层包 + spec 声明的传递原生依赖。 */
function npmAllowScripts(packageName: string, spec: EngineCliSpec | undefined): string {
  return [packageName, ...(spec?.allowScripts ?? [])].join(',');
}

/** npm 安装目标：**钉到计划解析出的版本**（`plan.to`），绝不把 `@latest` 交给
 *  npm 再解析一次 —— check→install 之间 latest 漂移会装上未认证版本（TOCTOU）。
 *  only when target is unavailable 才退回 `latest`，让 npm 的报错如实暴露问题。 */
function npmInstallTarget(_spec: EngineCliSpec | undefined, target: string | undefined): string {
  return target ?? 'latest';
}

/** 版本状态判定（与 npm 链路共用同一口径）。 */
function versionState(
  latest: string | undefined,
  current: string | undefined,
): EngineCliVersionInfo['state'] {
  if (!latest || !current) return latest && !current ? 'not-installed' : 'unknown';
  const cmp = compareVersions(latest, current);
  return cmp > 0 ? 'outdated' : cmp < 0 ? 'ahead' : 'current';
}

/**
 * 原生/PATH 形态：委托厂商自带更新器。
 *
 * 与 npm 链路的区别：
 *   · 不查 npm registry（原生分发与 npm 分发不一定同源，registry 的 latest 不能
 *     当原生频道的目标）；
 *   · 只有声明了 `checkArgs` 的引擎能提前知道「是否有新版」（omp）；其余引擎
 *     显示 `delegated`，由用户显式点击后让更新器自己判断；
 *   · 执行前仍走同一套忙闸 / 停引擎 / 版本校验。
 */
async function computeSelfPlan(
  input: PlanInput,
  spec: EngineCliSpec,
  resolved: ResolvedSpec,
  installType: CliInstallType,
  base: EngineCliVersionInfo,
): Promise<EngineCliPlanInternal> {
  const { engine, currentVersion, force } = input;
  const updater = spec.selfUpdater!;
  const check = await checkSelfUpdate(engine, spec, resolved, force);
  // 有 check 时以更新器报告的当前版本为准，但若快照读数更新（例如更新器 check 命中
  // 了 10 分钟缓存、而 engineConfigs 已重探到新版本），取两者中较新的那个。
  const checkCurrent = check?.current;
  const current =
    checkCurrent && currentVersion
      ? compareVersions(currentVersion, checkCurrent) >= 0
        ? currentVersion
        : checkCurrent
      : (checkCurrent ?? currentVersion);
  const latest = check?.latest;
  const certifiedList = certifiedVersionList(engine);
  const target = resolveUpdateTarget({
    latest,
    current,
    certified: certifiedList,
    allowUncertified: input.allowUncertified === true,
    // 委托更新器（selfUpdater）不能指定版本：目标只能是更新器自己报的 latest。
    pinnable: false,
  });
  const channel: EngineCliVersionInfo['channel'] = installType === 'native' ? 'native' : 'path';
  const updateCommand = displayCommand(resolved.command, [...resolved.args, ...updater.updateArgs]);

  if (!current && !check && installType !== 'native') {
    // PATH 形态既没有版本读数也没有 check 结果：无法确认已安装，也不提供「安装」动作。
    return {
      info: {
        ...base,
        current: undefined,
        state: 'unmanaged',
        channel: 'path',
        reason: L(
          '未探到版本（当前经 PATH 解析），无法确认安装状态',
          'No version detected (resolved via PATH); installation state cannot be confirmed',
        ),
      },
    };
  }

  let state: EngineCliVersionInfo['state'];
  if (!current && !check) {
    // 原生形态至少已由 resolver 确认文件存在，可委托更新器修复/升级。
    state = 'delegated';
  } else if (check?.hasUpdate === true) {
    // 更新器说「有新版」：目标以它为准；本机快照比它还新则按 ahead 处理。
    state = latest && current ? versionState(latest, current) : 'outdated';
  } else if (check?.hasUpdate === false) {
    state = latest && current ? versionState(latest, current) : 'current';
  } else {
    // 没有 check-only 能力 / check 失败：不知道是否有新版，但可以委托更新器。
    state = 'delegated';
  }

  const info: EngineCliVersionInfo = {
    ...base,
    current,
    latest,
    state,
    channel,
    certified: target.certified,
    // 原生/PATH 形态没有 npm 锚点：不展示 npm 包名（避免把 npm 分发版本误当目标）。
    // 原生 exe 的绝对路径让用户看清「动的是哪一份」；PATH 形态只有命令名。
    // node 驱动的入口（理论上已被 isNodeDriven 拦住）展示 JS 入口而不是 node 二进制。
    anchorEntry:
      resolved.command === process.execPath
        ? resolved.args.find((a) => /[\\/]/.test(a))
        : /[\\/]/.test(resolved.command)
          ? resolved.command
          : undefined,
    updateMethod: 'self',
    updateCommand,
    // 可续传直连只对「原生单 exe + 已知目标版本」成立：npm/bun shim 的替换语义
    // 归厂商更新器；没有 check 目标时不能拿 GitHub latest 猜频道（可能降级）。
    resumable: !!updater.resumable && installType === 'native' && !!latest,
  };
  if (state !== 'outdated' && state !== 'delegated') return { info };

  return {
    info,
    plan: {
      engine,
      method: 'self',
      from: current,
      to: target.to,
      command: updateCommand,
      certified: target.certified,
    },
    exec: {
      method: 'self',
      command: resolved.command,
      args: [...resolved.args, ...updater.updateArgs],
      shell: resolved.shell,
      timeoutMs: updater.timeoutMs ?? DEFAULT_SELF_UPDATE_TIMEOUT_MS,
      // 只有能观测到文件增长的更新器才敢用 2 分钟停滞；其余静默下载给 10 分钟。
      stallTimeoutMs:
        updater.stallTimeoutMs ??
        (updater.resumable ? SELF_UPDATE_STALL_TIMEOUT_MS : 10 * 60_000),
      prependCommandDir: updater.prependCommandDir,
    },
  };
}

export async function computeEngineCliPlan(input: PlanInput): Promise<EngineCliPlanInternal> {
  const { engine, settings, currentVersion, installed, force } = input;
  const spec = ENGINE_CLI_SPECS[engine];
  // 探不到版本时带上最近一次失败的根因（目前由 omp 声明）。它不是「未安装」的
  // 证据，只是「读不出版本」的解释；state 稍后按锚定结果纠正。
  const currentError = !currentVersion ? spec?.versionError?.() : undefined;
  const base: EngineCliVersionInfo = {
    engine,
    current: currentVersion,
    state: 'unknown',
    channel: 'unknown',
    ...(currentError ? { reason: currentError } : {}),
  };

  // 无 spec = 本功能**不覆盖**该引擎（如 dsh：未发稳定版 + 常以源码树运行）。
  // 与「不覆盖该引擎」刻意分开报 —— 两者都不给升级
  // 动作，但原因不同，文案必须如实，不能都推给「原生安装」。
  if (!spec) {
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'native',
        reason: L('本程序不代为升级该引擎', 'This app does not upgrade this engine'),
      },
    };
  }
  // 快照明确说「没有这个 CLI」时，安装态是**已知事实**，不能再拿版本读数缺失
  // 去猜。必须在 resolver 之前收口：PATH 形态的 resolver 找不到时会返回裸命令名
  // （`installType:'path'` 只表示「可能在 PATH 上」，不是「不存在」），继续往下会
  // 落进 `unmanaged` 兜底并输出「无法确认安装状态」—— 同一事实两套说法。
  //
  // 两个例外保持原判据：
  //   · 有版本探测根因（omp 的 Bun 版本门）= 装了但起不来，保留 unknown + 根因；
  //   · 版本号仍在 = 快照自相矛盾，以更强的「探到了版本」为准。
  if (installed === false && !currentVersion && !currentError) {
    return {
      info: {
        ...base,
        current: undefined,
        state: 'not-installed',
        channel: 'unknown',
      },
    };
  }

  // 解析当前生效形态（纯路径判定，不 spawn）。
  let resolved: ResolvedSpec;
  try {
    resolved = spec.resolve(settings);
  } catch {
    return { info: base };
  }

  const installType = installTypeOf(resolved);

  // 原生安装：绝不落进 npm 锚定（否则会误报「经 PATH 解析」或另装一份）。
  // 有自带更新器就委托它；没有才如实判不可升级。
  if (installType === 'native') {
    if (isNodeDriven(resolved)) {
      return {
        info: {
          ...base,
          state: 'unmanaged',
          channel: 'native',
          reason: L('自定义 JS 入口（源码检出），本程序不代为升级', 'Custom JS entry (source checkout); not upgraded by this app'),
        },
      };
    }
    if (spec.selfUpdater) return computeSelfPlan(input, spec, resolved, installType, base);
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'native',
        reason: L('原生安装（未声明自带更新器），本程序不代为升级', 'Native install without a self-updater; not upgraded by this app'),
      },
    };
  }

  // 锚定顺序：解析产物里的绝对路径 → PATH shim 反查（裸命令名形态）。
  // PATH 形态**先尝试 npm 锚定**：它可能确实是 npm 全局安装的 shim（只是解析器
  // 只拿到了裸命令名）；锚不到才委托更新器，不再直接判死。
  const anchor =
    locateNpmAnchor(anchorCandidates(resolved)) ?? locateAnchorViaShim(resolved.command, spec.npmPackage);

  if (!anchor && installType === 'path') {
    if (spec.selfUpdater && !isNodeDriven(resolved)) {
      return computeSelfPlan(input, spec, resolved, installType, base);
    }
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'path',
        reason: L('未定位到 npm 全局安装（当前经 PATH 解析），无法确定升级目标', 'No npm global install located (resolved via PATH); the upgrade target cannot be determined'),
      },
    };
  }

  const packageName = anchor?.packageName ?? spec.npmPackage;
  if (!packageName) {
    return { info: { ...base, state: 'unmanaged', channel: 'native' } };
  }

  const latest = await latestFor(packageName, force, spec.distTag);
  // 目标解析必须在计划阶段完成并钉死：latest 已认证才升 latest，否则取最高
  // 已认证且 > current；都没有则保留 latest（未认证）交给认证闸拦截。
  const certifiedList = certifiedVersionList(engine);
  const target = resolveUpdateTarget({
    latest,
    current: currentVersion,
    certified: certifiedList,
    allowUncertified: input.allowUncertified === true,
  });

  // 锚定失败（npm 包布局但不在已知全局根）：用声明包名兜底看看这台机器上装没装，
  // 但**不据此执行** —— 没有锚点就说不清 npm 会动哪一份。
  if (!anchor) {
    const fallback = newestNpmPackage(packageName);
    return {
      info: {
        ...base,
        latest,
        state: 'unmanaged',
        channel: 'path',
        package: packageName,
        anchorEntry: fallback?.packageRoot,
        reason: L('未定位到 npm 全局安装（当前经 PATH 解析），无法确定升级目标', 'No npm global install located (resolved via PATH); the upgrade target cannot be determined'),
      },
    };
  }

  const globalPrefix = npmGlobalPrefix();

  // 状态判定：**先判可执行性，再判版本** —— 不可升级的位置即便落后也不该显示
  // 「可更新 + 升级按钮」（点了必然失败）。
  // 锚点已定位到包根 = 包确实装着；此时读不到版本只能说明 CLI 起不来（或探测
  // 瞬时失败），**绝不能**再写「未安装」——否则升级把运行时依赖顶升级后会
  // 出现「包在、CLI 在，界面却说未安装」的自相矛盾态。
  const state: EngineCliVersionInfo['state'] =
    !currentVersion && anchor ? 'unknown' : versionState(target.to ?? latest, currentVersion);

  // 读不到 npm 全局根 ≠ 装在非全局根：前者是**探测失败**（npm 不可用 / 超时），
  // 后者是**确定结论**（pnpm global / nvm 等）。两者都不代升级，但原因必须分开
  // 说 —— 否则用户会去折腾安装位置，而真正该修的是 npm 本身（同一事实两套说法）。
  if (!globalPrefix) {
    return {
      info: {
        ...base,
        latest,
        state: 'unmanaged',
        // 连 npm 全局根都读不到，渠道也无从确认：不能再标成「非 npm 全局」。
        channel: 'unknown',
        package: packageName,
        anchorRoot: anchor.prefix,
        anchorEntry: anchor.entry,
        reason: L(
          '无法读取 npm 全局根（npm prefix -g 失败），无法确认升级目标；修复 npm/PATH 后点「检查更新」重试',
          'Could not read the npm global root (npm prefix -g failed), so the upgrade target cannot be confirmed. Fix npm/PATH and retry with "Check for updates".',
        ),
      },
    };
  }

  // 确认在 npm 全局根之外（pnpm / nvm 等）：位置是确定事实，如实说明不代为升级。
  if (!isSamePath(globalPrefix, anchor.prefix)) {
    return {
      info: {
        ...base,
        latest,
        state: 'unmanaged',
        channel: 'npm-external',
        package: packageName,
        anchorRoot: anchor.prefix,
        anchorEntry: anchor.entry,
        reason: L(
          `安装位置不在 npm 全局根（${anchor.prefix}），本程序不代为升级`,
          `Installed outside the npm global root (${anchor.prefix}); not upgraded by this app`,
        ),
      },
    };
  }

  // 与执行形态对齐：npm 11.19+/12 默认拦 install 脚本，必须带 --allow-scripts。
  const updateCommand = `npm install -g --prefix "${anchor.prefix}" --allow-scripts=${npmAllowScripts(packageName, spec)} ${packageName}@${npmInstallTarget(spec, target.to)}`;
  const info: EngineCliVersionInfo = {
    ...base,
    latest,
    state,
    channel: packageName === '@oh-my-pi/pi-coding-agent' ? 'npm-bun' : 'npm',
    package: packageName,
    anchorRoot: anchor.prefix,
    anchorEntry: anchor.entry,
    updateMethod: 'npm',
    updateCommand,
    certified: target.certified,
  };

  if (state !== 'outdated' || target.to === undefined) return { info };

  return {
    info,
    plan: {
      engine,
      method: 'npm',
      package: packageName,
      from: currentVersion,
      to: target.to,
      prefix: anchor.prefix,
      packageRoot: anchor.packageRoot,
      // 仅展示：真正执行时主进程会重新解析一遍，不信任渲染层回传（防命令注入面扩大）。
      command: updateCommand,
      certified: target.certified,
    },
  };
}

// ------------------------------------------------------------------ 执行

/** 忙闸 + 停引擎：由 SessionManager 注入（避免 engine 层反向依赖）。 */
export interface EngineCliUpdateGate {
  /** 该引擎此刻挡着换代的会话数（0 = 可安全停进程）。 */
  busySessions: (engine: EngineId) => number;
  /** 停掉该引擎全部进程并等死透（调用方已确认 busySessions === 0）。 */
  stopEngine: (engine: EngineId) => Promise<void>;
}

/** 升级结果。用**单一形状**（而非 ok 判别联合）是因为消费端几乎总要读
 *  `code`/`message` 做提示，判别联合会逼出满屏 `if (!res.ok)` 缩窄；
 *  `ok` 只表达成败，细节字段在成功时缺席。
 *  `queued: true` = 引擎忙，已入队等空闲（既非成功也非失败）。 */
export interface EngineCliUpdateOutcome {
  ok: boolean;
  engine: EngineId;
  from?: string;
  to?: string;
  code?: EngineCliUpdateErrorCode;
  message?: string;
  /** 已入队等空闲（引擎忙，回合收尾后自动执行）。 */
  queued?: boolean;
  /** 入队时挡着的会话数。 */
  blockers?: number;
  /** 失败时仍可续传（分片已保留）。 */
  resumable?: boolean;
  /** 已落盘的续传字节数（失败时）。 */
  partialBytes?: number;
  /** 资产总字节数（失败时）。 */
  totalBytes?: number;
  /** 破坏性失败后已自动回滚到升级前的版本。 */
  rolledBack?: boolean;
  /** 自动回滚未能完成的原因（原失败 `code`/`message` 仍保留）。 */
  rollbackError?: string;
  /** 稳定原因（`code` 的细分；等 `src/shared/types.ts` 扩 code 后可直接替代）。 */
  reason?: string;
}

/** 与 IPC 返回的 `EngineCliUpdateResult.code` 单一真源（避免两处联合漂移）。 */
export type EngineCliUpdateErrorCode = NonNullable<EngineCliUpdateResult['code']>;

/** 排队态结果（忙时入队，等引擎回到空闲再执行）。与 `EngineCliUpdateOutcome`
 *  同形状（`queued: true`），消费端只需看一个字段分流。 */
export type EngineCliUpdateQueued = EngineCliUpdateOutcome & { queued: true; blockers: number };

export interface EngineCliUpdateDeps {
  gate: EngineCliUpdateGate;
  /** 重新读取当前版本（升级后校验用；注入以便单测）。 */
  readCurrent: (engine: EngineId) => Promise<string | undefined>;
}

/** 升级执行期的引擎占用集（并发保护 + UI「进行中」态）。 */
const running = new Set<EngineId>();

/**
 * 升级开始前的「稳定版本读数」快照（按引擎）。
 *
 * 为什么必须有：设置页的版本表每次都从实时探针重算。升级期间 CLI 的包目录 /
 * 可执行文件正被 npm 或厂商更新器替换，探针会读到「文件暂时不在」的瞬时态 ——
 * npm 行变成「未安装」、PATH/原生行变成「无法自动升级 / 无法确认安装状态」。
 * 用户看到的就不再是「正在升级」，而是「怎么突然坏了」。
 *
 * 故 `running` 中的引擎一律回放升级开始前的权威读数；升级收尾后再重探
 * （失败/取消路径还会作废版本缓存，见 `runEngineCliUpdate` 的 finally）。
 */
const stableInfo = new Map<EngineId, EngineCliVersionInfo>();

/** 只把「确实探到当前版本」的读数记为稳定读数：unknown / not-installed 可能是
 *  替换窗口或网络探测失败留下的瞬时态，不能让它覆盖上一拍的好读数。 */
function isAuthoritativeInfo(info: EngineCliVersionInfo): boolean {
  return info.current !== undefined && info.state !== 'unknown' && info.state !== 'not-installed';
}

/** 测试/诊断：清空稳定读数快照。 */
export function resetEngineCliUpdateStableInfo(): void {
  stableInfo.clear();
}

/** 共享同一 CLI 二进制的引擎家族 —— 目前没有多壳引擎，家族退化为单成员。 */
function engineFamily(engine: EngineId): EngineId[] {
  return [engine];
}

function busyForEngine(engine: EngineId, gate: EngineCliUpdateGate): number {
  return engineFamily(engine).reduce((sum, e) => sum + gate.busySessions(e), 0);
}

async function stopEngineFamily(engine: EngineId, gate: EngineCliUpdateGate): Promise<void> {
  for (const e of engineFamily(engine)) await gate.stopEngine(e);
}

export function engineCliUpdateRunning(): EngineId[] {
  return [...running];
}

/** 测试/诊断：清空运行账本与进度快照（生产路径由 finally 清理）。 */
export function resetEngineCliUpdateRunning(): void {
  running.clear();
  progressStartedAt.clear();
  progressLast.clear();
}

/**
 * 排队账本：引擎忙时**入队等空闲**，而不是让用户反复回来点。
 *
 * 为什么排队而不是拒绝：升级要停该引擎全部进程，忙时确实不能动手；但「等回合收尾」
 * 是用户点下按钮那一刻就已表达的意图，让他盯着对话结束再手动点一次是把调度责任
 * 推给用户。这与既有的子代理配置生效账本（`subagentApplyPending`）同构 ——
 * 空闲即落地、忙则挂着，回合收尾时统一 flush。
 *
 * 与子代理账本的差异：那个是**会话级/全局配置**的隐式副作用（用户改设置即产生），
 * 这个是**用户显式点按的一次性动作**，故必须可取消（`cancelQueuedEngineCliUpdate`）
 * 且完成后要主动告知（`onEngineCliUpdateOutcome`）—— 排队期用户可能早已离开设置页。
 */
const queued = new Map<
  EngineId,
  { requestedAt: number; blockers: number; allowUncertified?: boolean; enforceCertification?: boolean }
>();

export function engineCliUpdateQueued(): EngineId[] {
  return [...queued.keys()];
}

/** 升级状态变化通知出口（直接升级 / 排队收口 / 入队共用；组合根接线：推渲染层）。 */
export let onEngineCliUpdateOutcome: ((outcome: EngineCliUpdateOutcome) => void) | undefined;
export function setEngineCliUpdateOutcomeListener(
  fn: ((outcome: EngineCliUpdateOutcome) => void) | undefined,
): void {
  onEngineCliUpdateOutcome = fn;
}

/**
 * 升级状态广播：**直接升级、排队收口与「计划期间变忙而入队」共用同一出口**。
 *
 * 为什么直接升级也要广播：设置页可能在升级期间被切走/重挂载，新实例只拿到
 * 「updating 含该引擎」的快照；没有事件，它会在升级结束后永远停在「升级中」
 * （发起升级的那个组件实例的 IPC promise 收尾已经管不到新实例）。
 * 为什么 queued 也广播：running→queued 是非终态变化，重挂载实例同样需要它才能
 * 从「升级中」切到「排队中」并拿到取消入口。
 * busy（重复点击）不是状态变化，不广播。
 */
export function emitEngineCliUpdateOutcome(outcome: EngineCliUpdateOutcome): void {
  if (outcome.code === 'busy') return;
  try {
    onEngineCliUpdateOutcome?.(outcome);
  } catch (err) {
    // 状态广播是旁路信号：窗口销毁/监听器异常绝不能把一次成功升级变成 IPC 失败。
    log.warn('engine.update', 'outcome listener threw', { engine: outcome.engine }, err);
  }
}

/** 入队（已排队则幂等更新 blockers）。 */
function enqueue(engine: EngineId, blockers: number, options: EngineCliUpdateOptions = {}): EngineCliUpdateQueued {
  queued.set(engine, {
    requestedAt: Date.now(),
    blockers,
    ...(options.allowUncertified === true ? { allowUncertified: true } : {}),
    ...(options.enforceCertification === true ? { enforceCertification: true } : {}),
  });
  log.info('engine.update', 'engine CLI upgrade queued (engine busy)', { engine, blockers });
  return { ok: false, queued: true, engine, blockers };
}

/** 取消排队（用户在 UI 上反悔）。返回是否确有排队项被取消。 */
export function cancelQueuedEngineCliUpdate(engine: EngineId): boolean {
  const removed = queued.delete(engine);
  if (removed) log.info('engine.update', 'queued engine CLI upgrade cancelled', { engine });
  return removed;
}

/** 测试/诊断：清空排队账本。 */
export function resetEngineCliUpdateQueue(): void {
  queued.clear();
}

/** npm 安装超时：镜像慢时几分钟是常态，给足。 */
const NPM_INSTALL_TIMEOUT_MS = 5 * 60_000;
/** 失败详情只回传末尾若干行（npm 的报错在尾部，整段日志塞进 UI 没意义）。 */
const FAILURE_TAIL_LINES = 12;

/** 失败详情上限：只回传尾部若干行，且总字符数有硬上限（更新器可能用 \r 刷进度）。 */
const FAILURE_TAIL_CHARS = 8_000;

function tail(text: string, n: number): string {
  // 剥 ANSI 颜色；`\r` 进度行按换行处理，避免整段进度挤成一行。
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '\n');
  const lines = clean.trim().split(/\n/).filter(Boolean);
  const joined = lines.slice(Math.max(0, lines.length - n)).join('\n');
  return joined.length > FAILURE_TAIL_CHARS ? joined.slice(-FAILURE_TAIL_CHARS) : joined;
}

/** npm 计划的完整形态（执行前由 computeEngineCliPlan 保证字段齐备）。 */
type NpmUpdatePlan = EngineCliUpdatePlan & {
  method: 'npm';
  package: string;
  prefix: string;
  packageRoot: string;
};

/**
 * 执行厂商自带更新器（原生/PATH 形态）。
 *
 * 与 npm 安装的差异：
 *   · 不经 shell 拼接参数（数组直传；PATH 形态才用 resolver 给的 shell 开关）；
 *   · stdin 关闭（spawnProbe 固定 `stdio:['ignore',…]`）—— 各引擎的更新子命令
 *     必须是非交互的；kimi 用 `--yes` 跳过确认，其余命令本身无提示；
 *   · 超时按引擎声明（默认 45 分钟）+ 停滞超时（2 分钟无输出且无文件增长）；
 *   · 进度只能靠**轮询它写盘的临时文件**：omp 下载 214MB 期间一行都不打印。
 */
function vendorTempBytes(target: string, since: number): number {
  let max = 0;
  for (const p of listUpdateArtifacts(target)) {
    if (!p.endsWith('.new')) continue;
    try {
      const st = statSync(p);
      // 只看本次升级窗口内写过的文件：旧残片的大小不能当成本次进度。
      if (st.isFile() && st.mtimeMs >= since - 1_000) max = Math.max(max, st.size);
    } catch {
      /* 并发删除/重命名 */
    }
  }
  return max;
}

/** 从更新器输出行推导阶段（omp 的稳定文案；认不出返回 undefined = 保持当前阶段）。 */
export function phaseFromUpdaterLine(line: string): EngineCliUpdatePhase | undefined {
  // 更新器可能带 ANSI 颜色（chalk）；阶段判定必须先在纯文本上做。
  const text = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (/^Downloading\b/i.test(text)) return 'downloading';
  if (/^Verified\s+sha256:/i.test(text)) return 'verifying';
  if (/^Installing update/i.test(text)) return 'installing';
  return undefined;
}

function spawnSelfUpdate(
  engine: EngineId,
  exec: EngineCliExec,
  opts: { totalBytes?: number; onChild?: (kill: () => void) => void },
): Promise<{ res: SpawnProbeProgressResult; partialBytes: number }> {
  const target = exec.command;
  const startedAt = Date.now();
  // 从 0 起算：不把上一次失败留下的 `.new` 当作本次进度基线（否则新文件更小
  // 时会永远「无增长」，2 分钟误杀健康下载）。
  let lastBytes = 0;
  let lastAt = Date.now();
  let bytesPerSec = 0;
  // 阶段只能前进：进入更新器时上一个阶段已经是 stopping，这里不能再退回 preparing。
  let phase: EngineCliUpdatePhase = 'downloading';
  let lineBuf = '';

  const push = (force = false): void => {
    emitProgress(
      engine,
      {
        phase,
        via: 'updater',
        receivedBytes: lastBytes > 0 ? lastBytes : undefined,
        totalBytes: opts.totalBytes,
        bytesPerSec: bytesPerSec > 0 ? bytesPerSec : undefined,
        resumedFrom: 0,
      },
      force,
    );
  };
  push(true);

  return spawnProbeWithProgress(
    {
      command: exec.command,
      args: exec.args,
      shell: exec.shell ?? false,
      env: selfSpawnEnv(exec.command, exec.prependCommandDir),
    },
    {
      timeoutMs: exec.timeoutMs,
      stallTimeoutMs: exec.stallTimeoutMs,
      onSpawn: (_child, kill) => opts.onChild?.(kill),
      onTick: () => {
        const bytes = vendorTempBytes(target, startedAt);
        if (bytes <= lastBytes) return false;
        const now = Date.now();
        const dt = (now - lastAt) / 1000;
        if (dt > 0.5) bytesPerSec = (bytes - lastBytes) / dt;
        lastBytes = bytes;
        lastAt = now;
        push();
        return true;
      },
      onStdout: (chunk) => {
        lineBuf += chunk;
        const parts = lineBuf.split(/\r?\n/);
        lineBuf = parts.pop() ?? '';
        // 防御：更新器若用 \r 刷进度（不换行），缓冲区不能无限涨。
        if (lineBuf.length > 4_096) lineBuf = lineBuf.slice(-4_096);
        for (const line of parts) {
          const next = phaseFromUpdaterLine(line);
          if (next && next !== phase) {
            phase = next;
            push(true);
          }
        }
      },
    },
  ).then((res) => ({
    res,
    partialBytes: Math.max(lastBytes, vendorTempBytes(target, startedAt)),
  }));
}

// ------------------------------------------------- 原生单 exe 可续传直连

/** 当前升级的可取消句柄（直连下载的 AbortController / 更新器子进程的 kill）。 */
const aborters = new Map<EngineId, () => void>();
/** 用户已取消的引擎：用于**阻止取消后自动回退到直连**（否则等于取消无效）。 */
const cancelledEngines = new Set<EngineId>();

/** 取消正在进行的升级（下载/更新器）或排队项。返回是否确有动作被取消。 */
export function cancelEngineCliUpdate(engine: EngineId): boolean {
  const phase = progressLast.get(engine)?.phase;
  // 校验/安装阶段取消会落在「旧文件已移走、新文件未就位」或「更新器 backup/temp
  // 交换」的窗口里；宁可拒绝取消，也不能制造一个没有 CLI 的状态。
  if (phase === 'verifying' || phase === 'installing') {
    log.info('engine.update', 'cancel refused during install phase', { engine, phase });
    return false;
  }
  const abort = aborters.get(engine);
  if (abort) {
    cancelledEngines.add(engine);
    abort();
    log.info('engine.update', 'running engine CLI upgrade cancelled', { engine });
    return true;
  }
  return cancelQueuedEngineCliUpdate(engine);
}

interface DirectPlan {
  asset: ReleaseAsset;
  targetPath: string;
  partPath: string;
  backupPath: string;
  fromVersion?: string;
}

/** 原生单 exe 才允许直连替换：shim / 脚本启动器 / node 入口 / symlink 一律不碰。 */
function isPlainNativeBinary(exec: EngineCliExec): boolean {
  if (exec.shell) return false;
  const p = exec.command;
  let st;
  try {
    // 必须用 lstat：stat 会跟随 symlink，把 Homebrew/Nix/asdf 的入口当成普通文件，
    // 替换时把入口本身 rename 走，直接破坏包管理器。
    st = lstatSync(p);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isFile()) return false;
  if (/\.(cmd|bat|ps1|sh)$/i.test(p)) return false;
  if (process.platform === 'win32' && !/\.exe$/i.test(p)) return false;
  // 原生 CLI 是几十~几百 MB 的二进制；小文件是 shim / 脚本。
  if (st.size < 1_000_000) return false;
  // 无扩展名的 POSIX shebang shim（`#!/bin/sh`）也拒绝。
  try {
    const fd = openSync(p, 'r');
    try {
      const head = Buffer.alloc(2);
      readSync(fd, head, 0, 2, 0);
      if (head[0] === 0x23 && head[1] === 0x21) return false;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  return true;
}

function cleanStaleArtifacts(target: string): void {
  const stale: string[] = [];
  for (const p of listUpdateArtifacts(target)) {
    // **只清厂商的 `.new`**：`.part` 是本模块的续传数据，隔几天再点升级也要能接着下。
    if (!p.endsWith('.new')) continue;
    try {
      if (Date.now() - statSync(p).mtimeMs > STALE_ARTIFACT_MS) stale.push(p);
    } catch {
      /* 已消失 */
    }
  }
  if (stale.length > 0) {
    removeUpdateArtifacts(stale);
    log.info('engine.update', 'stale engine update artifacts removed', { count: stale.length });
  }
}

/**
 * 判断这次升级是否值得走「可续传直连」。
 *
 * 判据（全部满足才接管）：
 *   ① 原生单 exe，且引擎声明了 `resumable`；
 *   ② 目标版本必须已知（`plan.to`；没有 check 目标时**不接管**，避免猜错频道）；
 *   ③ 已有本模块续传分片（上次中断），或 24h 内可接管的厂商 `.new`
 *      （典型：上次被 omp 自己的 15 分钟上限杀掉）→ **直接续传**，不再测速；
 *   ④ 否则测速：预计下载时间超过更新器自带硬上限的 80% → 直接接管；
 *      否则先让更新器自己下（默认路径，符合契约 437）。
 *
 * 任何一步失败都返回 undefined → 回退更新器，绝不因为「拿不到元数据」卡死升级。
 */
async function buildDirectPlan(
  engine: EngineId,
  plan: EngineCliUpdatePlan,
  exec: EngineCliExec,
  opts: { force?: boolean; out?: { asset?: ReleaseAsset } } = {},
): Promise<DirectPlan | undefined> {
  const resumable = ENGINE_CLI_SPECS[engine]?.selfUpdater?.resumable;
  if (!resumable) return undefined;
  if (!isPlainNativeBinary(exec)) return undefined;
  // **目标版本必须已知**：没有 check 目标时不能用 GitHub latest 猜 —— 原生频道可能
  // 是 canary / 内测，猜错会把用户降级。宁可不接管，让更新器自己判断。
  if (!plan.to) return undefined;
  const assetName = resumable.assetName(process.platform, process.arch);
  if (!assetName) return undefined;

  let asset: ReleaseAsset;
  try {
    asset = await resolveReleaseAsset({
      repo: resumable.repo,
      tag: resumable.tagOf(plan.to),
      assetName,
    });
  } catch (err) {
    log.warn('engine.update', 'resumable asset metadata unavailable; falling back to updater', { engine }, err);
    return undefined;
  }

  // 把资产大小带出去：即便最后让更新器自己下，进度条也能显示「已下 / 总量」。
  if (opts.out) opts.out.asset = asset;
  const targetPath = exec.command;
  const partPath = partPathFor(targetPath, asset.version);
  const backupPath = backupPathFor(targetPath, plan.from);

  // ③ 已有分片：无条件续传（这是「上次差 586 KiB」场景的直达路径）。
  try {
    if (existsSync(partPath) && statSync(partPath).size > 0) {
      return { asset, targetPath, partPath, backupPath, fromVersion: plan.from };
    }
  } catch {
    /* 继续测速 */
  }

  // ③b 已有厂商 `.new`（上次被更新器自己的 15 分钟上限杀掉留下的）→ 接管成稳定
  // 分片再续传。**这是用户报障场景的直达路径**：223,655,098 / 224,254,976 的分片
  // 还在机器上，第一次点升级就应该从 99.7% 继续，而不是从 0 重下 214MB。
  const adopted = adoptVendorTemp(targetPath, Date.now() - 24 * 60 * 60_000, asset.size);
  if (adopted) {
    try {
      if (existsSync(partPath)) removeUpdateArtifacts([partPath]);
      await moveFileWithRetry(adopted, partPath);
      log.info('engine.update', 'adopted existing updater temp for resume', {
        engine,
        bytes: statSync(partPath).size,
        totalBytes: asset.size,
      });
      return { asset, targetPath, partPath, backupPath, fromVersion: plan.from };
    } catch (err) {
      log.warn('engine.update', 'failed to adopt existing updater temp', { engine }, err);
    }
  }

  if (opts.force) return { asset, targetPath, partPath, backupPath, fromVersion: plan.from };

  // ④ 测速：更新器来得及就让它下（默认路径），来不及才接管。
  const speed = await probeDownloadSpeed(asset);
  if (!speed) return undefined;
  const cap = resumable.updaterTimeoutMs ?? DEFAULT_SELF_UPDATE_TIMEOUT_MS;
  const etaMs = (asset.size / speed.bytesPerSec) * 1000;
  if (etaMs <= cap * 0.8) return undefined;
  log.info('engine.update', 'vendor updater too slow for its own cap; using resumable download', {
    engine,
    sizeBytes: asset.size,
    etaMs: Math.round(etaMs),
    capMs: cap,
  });
  return { asset, targetPath, partPath, backupPath, fromVersion: plan.from };
}

interface DirectOutcome {
  ok: boolean;
  code?: EngineCliUpdateErrorCode;
  message?: string;
  resumable?: boolean;
  partialBytes?: number;
  totalBytes?: number;
}

async function runDirectDownload(engine: EngineId, dp: DirectPlan): Promise<DirectOutcome> {
  const ctrl = new AbortController();
  aborters.set(engine, () => ctrl.abort());
  let startBytes = 0;
  try {
    startBytes = existsSync(dp.partPath) ? statSync(dp.partPath).size : 0;
  } catch {
    startBytes = 0;
  }
  try {
    emitProgress(
      engine,
      {
        phase: 'downloading',
        via: 'direct',
        receivedBytes: startBytes,
        totalBytes: dp.asset.size,
        resumedFrom: startBytes,
      },
      true,
    );
    const dl = await downloadWithResume({
      asset: dp.asset,
      partPath: dp.partPath,
      signal: ctrl.signal,
      onProgress: (p) =>
        emitProgress(engine, {
          phase: 'downloading',
          via: 'direct',
          receivedBytes: p.receivedBytes,
          totalBytes: p.totalBytes,
          bytesPerSec: p.bytesPerSec,
          resumedFrom: p.resumedFrom,
        }),
    });
    emitProgress(
      engine,
      { phase: 'verifying', via: 'direct', receivedBytes: dl.receivedBytes, totalBytes: dl.totalBytes, resumedFrom: dl.resumedFrom },
      true,
    );
    if (ctrl.signal.aborted) throw new Error('upgrade cancelled');
    emitProgress(engine, { phase: 'installing', via: 'direct', receivedBytes: dl.receivedBytes, totalBytes: dl.totalBytes }, true);
    await installDownloadedBinary({
      targetPath: dp.targetPath,
      partPath: dp.partPath,
      backupPath: dp.backupPath,
      verify: async (installed) => {
        // 只验「能跑起来」；版本是否达标由调用方统一重探校验。
        // 刚写盘的 exe 在 Windows 上可能被杀毒/索引器短暂占用 → 退避重试，
        // 不能因为一次 EBUSY 就把一次成功的替换回滚掉。
        // 214MB 新 exe 首次被 Defender 扫描时 `--version` 可能很慢；给 60s × 2，
        // 避免把一次完好的安装误判成失败回滚。
        for (let attempt = 0; attempt < 2; attempt++) {
          const probe = await spawnProbe({ command: installed, args: ['--version'] }, 60_000);
          if (probe.status === 0) return true;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 1_000));
        }
        return false;
      },
    });
    return { ok: true };
  } catch (err) {
    let partialBytes = 0;
    try {
      partialBytes = existsSync(dp.partPath) ? statSync(dp.partPath).size : 0;
    } catch {
      partialBytes = 0;
    }
    const cancelled = ctrl.signal.aborted;
    const raw = err instanceof Error ? err.message : String(err);
    const message = cancelled
      ? L('已取消升级（已下载部分已保留，可继续）', 'Upgrade cancelled (downloaded bytes are kept for resume)')
      : /failed to back up/.test(raw)
        ? L(
            '无法备份旧版本文件（被占用 / 空间不足 / 无权限）。已下载的升级包已保留，处理后重试即可继续。',
            'Could not back up the previous binary (in use / out of space / permission denied). The downloaded update is kept; retry after fixing it.',
          )
        : /EBUSY|EPERM|被占用/.test(raw)
          ? L(
              `目标文件被占用，无法替换（可能还有其它 ${engine} 进程在运行）。请关闭后重试。`,
              `The target file is in use and cannot be replaced (another ${engine} process may be running). Close it and retry.`,
            )
          : /EACCES/.test(raw)
            ? L(
                '没有写入目标目录的权限，无法替换。请检查安装目录权限后重试（已下载部分会保留）。',
                'No permission to write to the target directory. Check the install directory permissions and retry (downloaded bytes are kept).',
              )
            : /ENOSPC|no space left/i.test(raw)
          ? L(
              '磁盘空间不足，无法写入升级包。清理空间后重试（已下载部分会保留）。',
              'Not enough disk space to write the update. Free some space and retry (downloaded bytes are kept).',
            )
          : raw;
    log.warn('engine.update', 'resumable direct download failed', {
      engine,
      cancelled,
      partialBytes,
      totalBytes: dp.asset.size,
    });
    return {
      ok: false,
      code: cancelled ? 'cancelled' : 'download-failed',
      message,
      resumable: partialBytes > 0,
      partialBytes,
      totalBytes: dp.asset.size,
    };
  } finally {
    aborters.delete(engine);
  }
}

/** npm 安装的执行结果 + 「npm 进程是否真的跑起来」。
 *
 * 后者是自动回滚的闸门：npm-cli.js 缺失 / spawn 直接失败时包文件一个字节都没动，
 * 再跑一次 npm 只会在同一个故障上再失败一次；只有进程确实启动过（含被超时杀掉）
 * 才可能已经动过包目录。 */
interface NpmInstallRun {
  res: SpawnProbeResult;
  executed: boolean;
}

/**
 * npm 失败的可读诊断（纯函数，导出供单测直接钉）。
 *
 * 典型现场（2026-11-10，opencode 2.2.6→2.2.7，registry = registry.npmmirror.com）：
 * 主包 `@opencode/cli@2.2.7` 已同步，但它 postinstall 里**二次 `npm i`** 的平台包
 * `@opencode/cli-linux-x64@2.2.7` 还没同步 → `ETARGET notarget`。镜像按包异步同步，
 * 主包与平台包天然有时间差；而 npm 的报错是二层 tail（`npm error npm error …`），
 * 用户从中读不出「等一会儿再点」或「换源」这个动作。
 *
 * 只认两件事：① registry 不是官方源；② 缺失的包**不是**本次安装目标本身
 * （目标本身不存在是另一码事，原样透出 npm 报错更准确）。
 */
export function explainNpmFailure(args: {
  stderr: string;
  registry: string;
  packageName?: string;
  target?: string;
  prefix?: string;
  allowScripts?: string;
}): string | undefined {
  const { stderr, registry, packageName, target, prefix, allowScripts } = args;
  if (!packageName) return undefined;
  if (registry.replace(/\/+$/, '') === 'https://registry.npmjs.org') return undefined;
  const missing = /notarget No matching version found for\s+((?:@[^\s@]+\/)?[^\s@]+)@([^\s]+)/.exec(stderr);
  if (!missing) return undefined;
  const missingName = missing[1] ?? '';
  const missingVersion = (missing[2] ?? '').replace(/[.,;:]+$/, '');
  if (!missingName || !missingVersion) return undefined;
  if (missingName === packageName) return undefined;
  const command =
    `npm_config_registry=https://registry.npmjs.org npm i -g --prefix "${prefix ?? '<npm 全局根>'}"` +
    `${allowScripts ? ` --allow-scripts=${allowScripts}` : ''} ${packageName}@${target ?? 'latest'}`;
  return L(
    `你的 npm 源（${registry}）还没同步 ${missingName}@${missingVersion}：上游已发版、镜像滞后，不是版本不存在。等镜像同步后重试；或本次临时改走官方源（postinstall 里的嵌套 npm 会继承这个环境变量）：\n${command}`,
    `Your npm registry (${registry}) has not synced ${missingName}@${missingVersion} yet — upstream is ahead of the mirror; the version does exist. Retry once the mirror catches up, or install from the official registry for this run (the nested npm in postinstall inherits the env var):\n${command}`,
  );
}

/**
 * 以 `node <npm-cli.js> install -g …` 形态执行 npm（**不经 shell**）。
 *
 * Windows 上 `npm.cmd` + `shell:true` 会让 cmd.exe 拼接参数：含空格的 prefix
 * （node 官方安装器的默认布局 `C:/Program Files/nodejs`）被拆成多个 argv slot，
 * 多出的裸词被 npm 当 GitHub 仓库解析 → `git ls-remote` → exit 128（2026-10-14
 * 实测）。数组参数直传 spawn 则由 Node 保证一元素一 slot，与路径内容无关。
 *
 * 命令形态统一走 `npmLaunch`（与 `npm prefix -g` / registry 查询同源）：
 * node 运行时优先系统 Node（Electron 跑脚本需 ELECTRON_RUN_AS_NODE，且内置
 * Node 版本可能过老 —— 同 resolveKimi 的 node 策略）。
 *
 * **安装与常量探测的失败分流**：prefix/registry 的参数是内部常量，解析不到
 * npm-cli.js 时可以退回平台 shim；但 install 参数含用户 `--prefix <path>`，
 * 解析不到 CLI 时**绝不**交给 Windows `npm.cmd` + `shell:true`（含空格 prefix
 * 会被 cmd.exe 拆成多个 argv slot，契约 408）。此时不 spawn 任何进程，直接返回
 * npm-failed，由上层如实回报「未执行安装」。
 *
 * 失败诊断：自定义 registry（国内镜像等）可能缺包或未同步，安装失败时把 registry
 * 与 npm 错误尾部一并落日志 —— 否则只剩一句 ETARGET，无法区分「版本不存在」与
 * 「镜像没同步」。
 *
 * 正向安装的 target 按频道取（dsh 的 next 钉本次查到的版本）；自动回滚显式传
 * 升级前读到的确切版本，**绝不复用 dist-tag**。
 */
function spawnNpmInstall(
  plan: NpmUpdatePlan,
  target = npmInstallTarget(ENGINE_CLI_SPECS[plan.engine], plan.to),
): Promise<NpmInstallRun> {
  // `--allow-scripts=<pkg>` 必须是**单个** `=` 形式参数：写成 `--allow-scripts <pkg>`
  // 会把包名当成该 flag 的值吞掉，安装目标随之丢失。`--prefix` 锚定到解析出的
  // 那一份；`--allow-scripts` 兜住 npm 11.19+/12 默认拦截依赖 install 脚本的行为
  // （实测 claude-code 带 postinstall，被拦会装出一个「在但跑不起来」的壳）。

  // 先读取 registry，用于失败时的诊断和友好提示
  const registry = npmRegistry();
  const isOfficialRegistry = registry === 'https://registry.npmjs.org';

  // 频道与 allow-scripts 都按引擎 spec 取：dsh 的 rc 在 `next`（latest 反而是旧版），
  // 且其传递原生依赖必须一起放行。普通引擎保持 `@latest` / 仅顶层包。
  const spec = ENGINE_CLI_SPECS[plan.engine];
  const args = [
    'install',
    '-g',
    '--prefix',
    plan.prefix,
    `--allow-scripts=${npmAllowScripts(plan.package, spec)}`,
    `${plan.package}@${target}`,
  ];
  const launch = npmLaunch(args, plan.prefix);

  if (!launch.viaNpmCli) {
    // 不执行任何进程：没有 npm-cli.js 时唯一能启动 npm 的形态是平台 shim
    // （Windows 必须 shell:true），而 install 参数含用户 prefix —— 含空格路径
    // 会被 cmd.exe 拆分，宁可不升级也不能破坏契约 408。
    log.warn('engine.update', 'npm install skipped: no safely executable npm-cli.js', {
      engine: plan.engine,
      package: plan.package,
      prefix: plan.prefix,
    });
    return Promise.resolve({
      res: {
        status: null,
        stdout: '',
        stderr: L(
          '找不到可安全执行的 npm-cli.js，未执行安装；请修复 npm 安装或 PATH 后重试',
          'Could not find a safely executable npm-cli.js; installation was not run. Repair the npm installation or PATH and retry.',
        ),
        timedOut: false,
        error: 'npm-cli-not-found',
      },
      executed: false,
    });
  }

  return spawnProbe(
    {
      command: launch.command,
      args: launch.args,
      ...(launch.env ? { env: launch.env } : {}),
    },
    NPM_INSTALL_TIMEOUT_MS,
  ).then((res) => {
    // 如果失败且不是官方 registry，记录警告以便上层给出友好提示
    if (res.status !== 0 && !isOfficialRegistry) {
      const detail = res.stderr || res.stdout;
      log.warn('engine.update', 'npm install failed; custom registry may lack package', {
        engine: plan.engine,
        package: plan.package,
        registry,
        detail: detail?.slice(0, 500),
      });
    }
    return { res, executed: res.error === undefined };
  });
}

/** 自动回滚结果（合并进原失败 outcome；成功/失败二者至多一个出现）。 */
interface RollbackPatch {
  rolledBack?: true;
  rollbackError?: string;
}

const SELF_ROLLBACK_UNSUPPORTED = 'unsupported';

/**
 * npm 回滚：把包重新安装到升级前读到的**确切版本**（`plan.from`）。
 *
 * 与正向升级共用 `spawnNpmInstall`，因此 npm 可执行文件、`--prefix` 与
 * `--allow-scripts` 口径完全一致。绝不能用 `npmInstallTarget` / dist-tag：
 * dsh 的 `next` 会装到更新的 rc，拿它「回滚」等于再升一次。
 */
async function rollbackNpmInstall(plan: NpmUpdatePlan, reason: string): Promise<RollbackPatch> {
  const from = plan.from;
  if (!from) {
    log.warn('engine.update', 'npm rollback skipped: source version unknown', {
      engine: plan.engine,
      package: plan.package,
      reason,
    });
    return { rollbackError: 'missing-from-version' };
  }
  log.info('engine.update', 'engine CLI rollback started', {
    engine: plan.engine,
    package: plan.package,
    from,
    prefix: plan.prefix,
    reason,
  });
  let run: NpmInstallRun;
  try {
    run = await spawnNpmInstall(plan, from);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(
      'engine.update',
      'engine CLI rollback threw',
      { engine: plan.engine, package: plan.package, from, reason },
      err,
    );
    return { rollbackError: detail };
  }
  if (run.res.status === 0) {
    log.info('engine.update', 'engine CLI rollback succeeded', {
      engine: plan.engine,
      package: plan.package,
      from,
      reason,
    });
    return { rolledBack: true };
  }
  const detail =
    tail(run.res.stderr || run.res.stdout, FAILURE_TAIL_LINES) ||
    run.res.error ||
    `npm exited with code ${run.res.status}`;
  log.warn('engine.update', 'engine CLI rollback failed', {
    engine: plan.engine,
    package: plan.package,
    from,
    reason,
    status: run.res.status,
    timedOut: run.res.timedOut,
    detail: detail.slice(0, 500),
  });
  return { rollbackError: detail };
}

/**
 * 厂商自带更新器的回滚：只在 `engineResumableDownload` 的备份语义能确认
 * 「上一版本备份」存在时恢复它。
 *
 * 原生形态没有统一的官方回滚协议；确认不到备份就**不盲动**（绝不猜版本、
 * 绝不从 registry 拉包替换），只把 `unsupported` 如实回传给调用方。
 */
async function rollbackSelfUpdate(
  engine: EngineId,
  targetPath: string,
  fromVersion: string | undefined,
  reason: string,
): Promise<RollbackPatch> {
  // 与直连安装共用同一命名：`<target>.<from>.bak`（from 缺失时 `.previous.bak`）。
  const backupPath = backupPathFor(targetPath, fromVersion);
  let hasBackup = false;
  try {
    hasBackup = existsSync(backupPath) && lstatSync(backupPath).isFile();
  } catch {
    hasBackup = false;
  }
  if (!hasBackup) {
    log.info('engine.update', 'self-updater rollback unsupported: no previous-version backup', {
      engine,
      targetPath,
      fromVersion,
      backupPath,
      reason,
    });
    return { rollbackError: SELF_ROLLBACK_UNSUPPORTED };
  }
  log.info('engine.update', 'engine CLI rollback started (restore previous binary)', {
    engine,
    targetPath,
    backupPath,
    fromVersion,
    reason,
  });
  try {
    await moveFileWithRetry(backupPath, targetPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(
      'engine.update',
      'engine CLI rollback failed (restore previous binary)',
      { engine, targetPath, backupPath, fromVersion, reason },
      err,
    );
    return { rollbackError: detail };
  }
  log.info('engine.update', 'engine CLI rollback succeeded (previous binary restored)', {
    engine,
    targetPath,
    backupPath,
    fromVersion,
    reason,
  });
  return { rolledBack: true };
}

/**
 * 破坏性失败后的自动回滚分流。
 *
 * 回滚只针对「可能已经动过安装文件」的失败：
 *   · npm 形态：npm 进程确实启动过（`npmExecuted`），含超时被杀；
 *   · self 形态：更新器确实启动过（调用方用 `res.error` 排除 spawn 失败）。
 * 取消 / 入队 / 计划期失败 / 从未 spawn 的路径由调用方提前返回，这里不会触发。
 */
async function rollbackDestructiveFailure(args: {
  engine: EngineId;
  method: 'npm' | 'self';
  plan: EngineCliUpdatePlan;
  execCommand?: string;
  npmExecuted: boolean;
  reason: string;
}): Promise<RollbackPatch> {
  if (cancelledEngines.has(args.engine)) {
    log.info('engine.update', 'engine CLI rollback skipped: upgrade cancelled', {
      engine: args.engine,
      method: args.method,
      reason: args.reason,
    });
    return {};
  }
  if (args.method === 'npm') {
    if (!args.npmExecuted) {
      log.info('engine.update', 'npm rollback skipped: install process never ran', {
        engine: args.engine,
        reason: args.reason,
      });
      return {};
    }
    return rollbackNpmInstall(args.plan as NpmUpdatePlan, args.reason);
  }
  if (!args.execCommand) {
    log.warn('engine.update', 'self-updater rollback skipped: updater command unknown', {
      engine: args.engine,
      reason: args.reason,
    });
    return { rollbackError: SELF_ROLLBACK_UNSUPPORTED };
  }
  return rollbackSelfUpdate(args.engine, args.execCommand, args.plan.from, args.reason);
}

/**
 * 执行一次引擎 CLI 升级（**唯一入口**）。
 *
 * 顺序是契约（Windows 上引擎持有 exe 句柄时 npm 写不进去）：
 *   忙闸 → 重新解析计划（不信渲染层）→ 停引擎并等死透 → npm → 校验版本
 *   → 破坏性失败自动回滚（npm 钉确切 from；self 仅恢复已确认的备份）→ 作废缓存
 *
 * 状态广播收在这里：直接升级、排队收口与「计划期间变忙而入队」共用同一出口。
 * 设置页可能在升级期间被切走/重挂载，新实例只拿到「updating 含该引擎」的快照；
 * 没有事件，它会在升级结束后永远停在「升级中」/排队态切换后仍停在「升级中」。
 * `busy`（重复点击）不是状态变化，不广播。
 */
export async function runEngineCliUpdate(
  engine: EngineId,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
  options: EngineCliUpdateOptions = {},
): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> {
  const outcome = await runEngineCliUpdateCore(engine, settings, deps, options);
  emitEngineCliUpdateOutcome(outcome);
  return outcome;
}

export interface EngineCliUpdateOptions {
  /** 用户入口（IPC/一键升级）置 true：有认证清单的引擎只升已验证版本。
   *  内部/测试直调默认 false，保持低层执行器的可达性。 */
  enforceCertification?: boolean;
  /** 显式允许升级到未认证版本（用户点「仍要升级」时的逃生口）。 */
  allowUncertified?: boolean;
}

async function runEngineCliUpdateCore(
  engine: EngineId,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
  options: EngineCliUpdateOptions = {},
): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> {
  if (running.has(engine)) {
    return {
      ok: false,
      engine,
      code: 'busy',
      message: L('该引擎已有升级在进行中', 'An upgrade for this engine is already running'),
    };
  }

  // ① 忙闸：有在跑的会话就**入队等空闲**（不停进程、不打断回合）。
  // omp 家族共享同一二进制（当前只有 omp 一个成员）：任一会话在跑都不能动 exe。
  const blocking = busyForEngine(engine, deps.gate);
  if (blocking > 0) return enqueue(engine, blocking, options);

  // ② 先占住 running，再算计划 —— 计划里有 15s 的 omp check / 12s registry 查询，
  // 不先占锁会让并发点击/队列 sweep 各自再跑一遍 stopEngine + 更新器。
  running.add(engine);
  cancelledEngines.delete(engine);
  beginProgress(engine);
  // 计划阶段（check/registry/元数据/测速）就可能十几秒：先给「准备中」+ 可取消，
  // 否则用户点完升级后一段时间里既看不到进度、也没有退路。
  // 这里的 abort 只置取消标记（真正的进程/下载句柄稍后覆盖），由各检查点收口。
  aborters.set(engine, () => undefined);
  emitProgress(engine, { phase: 'preparing' }, true);
  let method: 'npm' | 'self' = 'npm';
  /** npm 进程是否确实启动过（失败自动回滚的闸门；npm-cli 缺失时为 false）。 */
  let npmExecuted = false;
  /** 是否已进入破坏性阶段（停引擎/安装/更新器）。外层 catch 只据此决定回滚。 */
  let destructiveStarted = false;
  /** self 形态更新器的可执行命令（catch 回滚需要）。 */
  let updaterCommand: string | undefined;
  /** 计划在执行期一直可见：catch 回滚需要 from/to/prefix。 */
  let plan: EngineCliUpdatePlan | undefined;
  /** 是否真的走到了「升级成功」出口：失败/取消路径要在 finally 里作废版本缓存。 */
  let succeeded = false;
  /** 这次尝试是否动过包文件 / 读到了不可信的探测失败：决定 finally 是否作废版本缓存。 */
  let shouldInvalidate = false;
  try {
    // 绝不信任渲染层回传的命令/包名（命令注入面）。
    const computed = await computeEngineCliPlan({
      engine,
      settings,
      currentVersion: await deps.readCurrent(engine),
      force: true,
      allowUncertified: options.allowUncertified,
    });
    const { info, exec } = computed;
    plan = computed.plan;
    // 升级开始前的权威读数：升级期间设置页重算版本表时回放它（见 stableInfo 注释）。
    // 探测失败（current 缺失）不写入 —— 否则重试时会回放「未安装」这个坏读数。
    if (isAuthoritativeInfo(info)) stableInfo.set(engine, info);
    if (!plan) {
      // 计划阶段就读不到当前版本（替换窗口 / 探测失败）：这次读数不可信，
      // 收尾时必须作废缓存，否则 5 分钟失败 TTL 会让版本表一直「未安装」。
      shouldInvalidate ||= !info.current && (info.state === 'not-installed' || info.state === 'unknown');
      if (cancelledEngines.has(engine)) {
        return {
          ok: false,
          engine,
          from: undefined,
          to: undefined,
          code: 'cancelled',
          message: L('已取消升级', 'Upgrade cancelled'),
        };
      }
      return {
        ok: false,
        engine,
        // 只有「确实已最新/领先」才是中性 not-outdated；unmanaged / not-installed /
        // unknown（离线、探测失败）都必须作为可展示的失败原因，不能被 UI 静默吞掉。
        code: info.state === 'current' || info.state === 'ahead' ? 'not-outdated' : 'not-upgradable',
        message:
          info.reason ??
          (info.state === 'current' || info.state === 'ahead'
            ? L('该引擎已是最新版本', 'This engine is already up to date')
            : info.state === 'not-installed'
              ? L(
                  '未探到当前版本（可能正在升级或探测失败），请稍后重试',
                  'Could not read the current version (an upgrade or probe may be in progress); please retry shortly',
                )
              : L('该引擎当前无法自动升级', 'This engine cannot be upgraded automatically right now')),
      };
    }

    method = plan.method;
    // 版本认证闸：有认证清单的引擎，目标版本未认证时默认拒绝。升级流程是
    // 「doctor 录制 → 审阅差异 → promote 台账 → 把版本写进 @shared/engineCertification」，
    // 而不是先升上去再靠用户踩雷。显式 allowUncertified 才放行（UI 的「仍要升级」）。
    //
    // 目标未知（kimi delegated、omp check 失败）必须拦住：`needsCertification`
    // 对「有清单但版本未知」返回 true，而不是把「无法证明已认证」当成放行。
    // 无清单引擎（undefined）永不设闸；有体系但零认证版本（[]）必须全部拒绝。
    if (
      options.enforceCertification === true &&
      needsCertification({
        certifiedList: certifiedVersionList(engine),
        version: plan.to,
        allowUncertified: options.allowUncertified,
      })
    ) {
      return {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'uncertified',
        message: L(
          `目标版本 ${plan.to ?? ''} 尚未通过兼容性认证。请先运行 npm run engine:doctor -- --engine ${engine} 录制并审阅差异，再升级。`,
          `Target version ${plan.to ?? ''} is not compatibility-certified yet. Run npm run engine:doctor -- --engine ${engine} first, review the diff, then upgrade.`,
        ),
      };
    }
    // 计划阶段可能耗时（omp check 15s / registry 12s）；期间用户可能新开回合。
    // 停进程前必须复查忙闸，否则会打断「用户点完升级后才开始」的对话。
    const blockingAfterPlan = busyForEngine(engine, deps.gate);
    if (blockingAfterPlan > 0) {
      // 用户已点取消：不能因为「又忙了」把取消变成排队（排队后会自动执行）。
      if (cancelledEngines.has(engine)) {
        return {
          ok: false,
          engine,
          from: plan.from,
          to: plan.to,
          code: 'cancelled',
          message: L('已取消升级', 'Upgrade cancelled'),
        };
      }
      return enqueue(engine, blockingAfterPlan, options);
    }

    // 自带更新器执行规格必须在任何破坏性动作（stopEngine）之前校验。
    if (method === 'self' && !exec) {
      log.warn('engine.update', 'self-updater exec spec missing', { engine });
      return {
        ok: false,
        engine,
        code: 'updater-failed',
        message: L('更新器执行规格缺失，请重试', 'The updater execution spec is missing; please retry'),
      };
    }

    log.info('engine.update', 'engine CLI upgrade started', {
      engine,
      method,
      from: plan.from,
      to: plan.to,
      package: plan.package,
      prefix: plan.prefix,
      // 自带更新器只记命令与参数（无正文/无凭据）。
      updater: method === 'self' ? exec?.command : undefined,
    });

    // ③ 先决定通道（可能打一次 release 元数据 + 测速请求），再停引擎 ——
    //    别让用户在「引擎已经被停掉」的状态下干等网络探测。
    const directMeta: { asset?: ReleaseAsset } = {};
    const direct =
      method === 'self' ? await buildDirectPlan(engine, plan, exec!, { out: directMeta }) : undefined;
    // 探测期间用户可能已点取消：不能再停引擎/起下载。
    if (cancelledEngines.has(engine)) {
      return {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'cancelled',
        message: L('已取消升级', 'Upgrade cancelled'),
      };
    }
    // 网络探测（元数据 12s + 测速 10s）期间用户可能新起会话：停进程前必须再查一次，
    // 否则会把「点完升级后才开始的对话」直接 dispose 掉。
    const blockingAfterProbe = busyForEngine(engine, deps.gate);
    if (blockingAfterProbe > 0) return enqueue(engine, blockingAfterProbe, options);

    emitProgress(engine, { phase: 'stopping' }, true);
    // 从这里开始进入「会动包文件」的阶段：失败/取消时版本缓存必须作废
    // （见 finally）。计划阶段（not-outdated / 已知的 unmanaged）不动文件，不作废。
    shouldInvalidate = true;
    // 停引擎家族并等死透（omp 家族共享同一 exe）。
    await stopEngineFamily(engine, deps.gate);
    if (cancelledEngines.has(engine)) {
      return {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'cancelled',
        message: L('已取消升级', 'Upgrade cancelled'),
      };
    }

    // ④ 执行升级：npm 全局形态走锚定安装；原生/PATH 形态**默认**委托厂商更新器，
    //    只有在「慢到必然撞更新器自带硬上限」或「已有续传分片」时才接管为直连。
    let res: SpawnProbeResult & { stalled?: boolean };
    if (method === 'self') {
      if (direct) {
        destructiveStarted = true;
        updaterCommand = exec!.command;
        const outcome = await runDirectDownload(engine, direct);
        if (!outcome.ok) {
          return { engine, from: plan.from, to: plan.to, ...outcome };
        }
        res = { status: 0, stdout: '', stderr: '', timedOut: false };
      } else {
        const vendorStartedAt = Date.now();
        destructiveStarted = true;
        updaterCommand = exec!.command;
        cleanStaleArtifacts(exec!.command);
        const vendor = await spawnSelfUpdate(engine, exec!, {
          totalBytes: directMeta.asset?.size,
          onChild: (kill) => aborters.set(engine, kill),
        }).finally(() => aborters.delete(engine));
        res = vendor.res;
        if (res.timedOut || res.status !== 0) {
          // 用户主动取消：不得再自动回退到直连（那等于取消无效），但要把更新器
          // 已经下到的分片接管成本模块的 `.part` —— 下次点「继续下载」直接续传，
          // 而不是从 0 开始。
          if (cancelledEngines.has(engine)) {
            const asset = directMeta.asset;
            if (asset) {
              const targetPath = exec!.command;
              await adoptVendorTempFor(
                {
                  asset,
                  targetPath,
                  partPath: partPathFor(targetPath, asset.version),
                  backupPath: backupPathFor(targetPath, plan.from),
                  fromVersion: plan.from,
                },
                vendorStartedAt,
              );
              let partialBytes = 0;
              try {
                const part = partPathFor(targetPath, asset.version);
                partialBytes = existsSync(part) ? statSync(part).size : 0;
              } catch {
                partialBytes = 0;
              }
              return {
                ok: false,
                engine,
                from: plan.from,
                to: plan.to,
                code: 'cancelled',
                message: L('已取消升级（已下载部分已保留，可继续）', 'Upgrade cancelled (downloaded bytes are kept for resume)'),
                resumable: partialBytes > 0,
                partialBytes,
                totalBytes: asset.size,
              };
            }
            // 拿不到资产元数据也**不删** `.new`：它可能是 99% 的分片，留给下次接管
            // 或 24h stale 清理；瞬时元数据故障不该让用户重下 214MB。
            return {
              ok: false,
              engine,
              from: plan.from,
              to: plan.to,
              code: 'cancelled',
              message: L('已取消升级', 'Upgrade cancelled'),
            };
          }
          // 更新器失败：若它留下了可接管的分片，直接续传补完（典型：214MB 包
          // 在 99.7% 处被它自己的 15 分钟上限杀掉）。分片被它清掉时从零直连。
          // 更新器明确说「由包管理器托管 / 请手动升级」时**不得**接管替换：
          // 那是外部工具的地盘，硬换会造出第二个安装点。
          const updaterOut = `${res.stderr}\n${res.stdout}`;
          const updaterSpec = ENGINE_CLI_SPECS[engine]?.selfUpdater;
          // 「由包管理器托管 / 请手动升级」或「已是最新」都不该触发全量直连。
          const managed =
            updaterSpec?.manualPattern?.test(updaterOut) === true ||
            updaterSpec?.upToDatePattern?.test(updaterOut) === true;
          const fallback = managed ? undefined : await buildDirectPlan(engine, plan, exec!, { force: true });
          if (fallback) {
            await adoptVendorTempFor(fallback, vendorStartedAt);
            const outcome = await runDirectDownload(engine, fallback);
            if (outcome.ok) {
              res = { status: 0, stdout: '', stderr: '', timedOut: false };
            } else {
              return { engine, from: plan.from, to: plan.to, ...outcome };
            }
          } else {
            // 无法接管也不删本次 `.new`：可能只是元数据/网络瞬时失败，分片留给下次
            // 接管（`buildDirectPlan` 会优先接管 24h 内的 `.new`）。
            log.info('engine.update', 'vendor updater failed; keeping temp for later resume', {
              engine,
              bytes: vendor.partialBytes,
            });
          }
        }
      }
    } else {
      emitProgress(engine, { phase: 'installing' }, true);
      destructiveStarted = true;
      const npmRun = await spawnNpmInstall(plan as NpmUpdatePlan);
      npmExecuted = npmRun.executed;
      res = npmRun.res;
    }

    const timeoutMinutes = Math.max(
      1,
      Math.round(((method === 'self' ? exec?.timeoutMs : NPM_INSTALL_TIMEOUT_MS) ?? 0) / 60_000),
    );
    if (res.timedOut) {
      const stalledMinutes = Math.max(
        1,
        Math.round(((method === 'self' ? exec?.stallTimeoutMs : 0) ?? SELF_UPDATE_STALL_TIMEOUT_MS) / 60_000),
      );
      log.warn('engine.update', 'engine CLI upgrade timed out', {
        engine,
        method,
        package: plan.package,
        stalled: res.stalled === true,
      });
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: method === 'self' ? 'updater-timeout' : 'npm-failed',
        message:
          method === 'self'
            ? res.stalled
              ? L(
                  `更新器 ${stalledMinutes} 分钟无任何进展（无输出、无文件增长），已中止`,
                  `Updater made no progress for ${stalledMinutes} minutes; aborted`,
                )
              : L(`更新器超时（${timeoutMinutes} 分钟）`, `Updater timed out (${timeoutMinutes} minutes)`)
            : L(`npm 安装超时（${timeoutMinutes} 分钟）`, `npm install timed out (${timeoutMinutes} minutes)`),
      };
      return {
        ...failure,
        ...(await rollbackDestructiveFailure({
          engine,
          method,
          plan,
          execCommand: method === 'self' ? exec?.command : undefined,
          npmExecuted,
          reason: 'upgrade-timeout',
        })),
      };
    }
    if (res.status !== 0) {
      // 自带更新器常把进度写 stdout、错误写 stderr；失败时两路都要回传尾部。
      const combined = `${res.stderr}\n${res.stdout}`;
      const detail = tail(method === 'self' ? combined : res.stderr || res.stdout, FAILURE_TAIL_LINES);
      // 更新器**自身**的硬上限：必须点名，否则用户会以为是本程序超时。
      const vendorCap = /Timed out downloading release binary after (\d+) minutes/i.exec(combined);
      // 镜像未同步（主包到了、平台子包没到）是 npm 链路最高频的真因：先把结论翻成
      // 人话，再把原始 tail 附在后面 —— 只给二层 npm 报错等于什么都没说。
      const registryHint =
        method === 'npm'
          ? explainNpmFailure({
              stderr: combined,
              registry: npmRegistry(),
              packageName: plan.package,
              target: plan.to,
              prefix: plan.prefix,
              allowScripts: plan.package
                ? npmAllowScripts(plan.package, ENGINE_CLI_SPECS[engine])
                : undefined,
            })
          : undefined;
      log.warn('engine.update', 'engine CLI upgrade failed', {
        engine,
        method,
        package: plan.package,
        status: res.status,
        error: res.error,
        vendorCap: vendorCap?.[1],
        registryHint: registryHint !== undefined,
      });
      const rawMessage =
        (vendorCap
          ? L(
              `更新器自身的 ${vendorCap[1]} 分钟下载上限触发（不是本程序超时）。${detail}`,
              `The updater's own ${vendorCap[1]}-minute download cap fired (not this app). ${detail}`,
            )
          : detail) ||
        res.error ||
        (method === 'self'
          ? L(`更新器退出码 ${res.status}`, `Updater exited with code ${res.status}`)
          : L(`npm 退出码 ${res.status}`, `npm exited with code ${res.status}`));
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: method === 'self' ? 'updater-failed' : 'npm-failed',
        message: registryHint ? `${registryHint}\n\n${rawMessage}` : rawMessage,
      };
      // spawn 直接失败（ENOENT 等）时更新器一个字节都没写，别对同一个故障再回滚一次。
      const updaterRan = method !== 'self' || res.error === undefined;
      return {
        ...failure,
        ...(updaterRan
          ? await rollbackDestructiveFailure({
              engine,
              method,
              plan,
              execCommand: method === 'self' ? exec?.command : undefined,
              npmExecuted,
              reason: 'upgrade-failed',
            })
          : {}),
      };
    }

    // ⑤ 校验：重探版本。**必须先作废缓存**，否则读到的是升级前那份永久缓存
    // —— 会把一次成功的升级误报成 `version-unchanged`。
    // 两条缓存都要清：`cliVersionProbe`（claude/omp/opencode/dsh）与
    // `engineConfigs` 的 versionCache（codex/kimi 不走前者）。
    invalidateAllCliVersionProbes();
    invalidateEngineConfigVersionCache();
    // Pi 的模型目录缓存由活会话写入（进程级），升级后旧目录可能引用已不存在的模型
    // → 一并作废，下一次活会话重新拉取（与版本探针同一时机，契约 336）。
    clearPiCatalog();
    // 自带更新器的 check 结果同样要作废：否则下一次非 force 读取仍报旧目标版本。
    invalidateSelfCheckCache();
    const after = await deps.readCurrent(engine);
    // 升级前读得到、升级后读不到 —— 这不是「成功」，而是 CLI 被换成起不来的版本
    // （实测：omp 18.14.0 要求 Bun >= 1.4.4，旧 Bun 下 `omp --version` 直接退出 1；
    // 旧逻辑 `after` 为空时跳过版本校验，UI 报成功、引擎却再也起不来，版本表随后
    // 显示「未安装」）。必须如实失败，并把根因（stderr）透给用户。
    if (plan.from && !after) {
      const detail = ENGINE_CLI_SPECS[engine]?.versionError?.();
      log.warn('engine.update', 'engine CLI unreadable after upgrade', {
        engine,
        method,
        before: plan.from,
        target: plan.to,
        detail,
      });
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'version-unchanged',
        reason: 'version-unreadable',
        message: L(
          `升级命令已成功执行，但升级后无法读取版本 —— CLI 可能无法启动。${detail ? `\n${detail}` : ''}`,
          `The upgrade command succeeded but the version is unreadable afterwards — the CLI may fail to start.${detail ? `\n${detail}` : ''}`,
        ),
      };
      return {
        ...failure,
        ...(await rollbackDestructiveFailure({
          engine,
          method,
          plan,
          execCommand: method === 'self' ? exec?.command : undefined,
          npmExecuted,
          reason: 'version-unreadable',
        })),
      };
    }
    const updater = ENGINE_CLI_SPECS[engine]?.selfUpdater;
    const updaterOutput = `${res.stdout}\n${res.stderr}`;
    // 没有 check 目标的引擎（claude/opencode/codex/kimi）：退出码 0 不代表真的升级了。
    // 已知「请手动更新」输出必须如实报失败；已知「已最新」输出按成功；其余保持
    // 既有的「信任更新器」语义（vendor 自己最清楚）。
    if (method === 'self' && !plan.to) {
      // 已知「请手动更新」输出优先于版本读数：即使 from/after 缺失（原生安装版本
      // 探测失败），也不能把「未自动安装」报成成功。
      if (updater?.manualPattern?.test(updaterOutput)) {
        log.warn('engine.update', 'self-updater requires manual update', { engine, from: plan.from });
        return {
          ok: false,
          engine,
          code: 'updater-manual',
          message:
            tail(updaterOutput, FAILURE_TAIL_LINES) ||
            L('更新器未自动安装，请按更新器输出手动升级', 'The updater did not install automatically; upgrade manually as instructed'),
        };
      }
      if (after && plan.from && after === plan.from && !updater?.upToDatePattern?.test(updaterOutput)) {
        log.warn('engine.update', 'self-updater reported success but version unchanged', {
          engine,
          from: plan.from,
          after,
        });
      }
    }
    // 自带更新器没有 check 能力时 `to` 为空：更新器说成功即成功（它自己知道
    // 是否已最新），不做「版本未变」误报；有目标版本时才校验是否真的升上去。
    if (plan.to && after && compareVersions(after, plan.to) < 0) {
      log.warn('engine.update', 'engine CLI version unchanged after upgrade', {
        engine,
        method,
        before: plan.from,
        after,
        target: plan.to,
      });
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        code: 'version-unchanged',
        reason: 'version-unchanged',
        message: L(
          `升级命令已成功执行，但版本仍为 ${after}（目标 ${plan.to}）—— 可能被另一处安装遮蔽。`,
          `The upgrade command succeeded but the version is still ${after} (target ${plan.to}) — another install may be shadowing it.`,
        ),
      };
      return {
        ...failure,
        ...(await rollbackDestructiveFailure({
          engine,
          method,
          plan,
          execCommand: method === 'self' ? exec?.command : undefined,
          npmExecuted,
          reason: 'version-unchanged',
        })),
      };
    }

    // 装后认证闸：单一谓词（allowUncertified / 无清单 / self 无 target 都在
    // decideAfterInstall 内处理）。落在未认证版本 = 必须回滚，而不是报 ok:true。
    const afterDecision = decideAfterInstall({
      before: plan.from,
      after,
      target: plan.to,
      // 装后认证检查只在用户入口（enforceCertification）生效：内部/测试直调
      // 保持低层执行器可达性（与装前闸同一口径），但用户显式 allowUncertified
      // 仍由 decideAfterInstall 保证“不再撤销”。
      certifiedList:
        options.enforceCertification === true ? certifiedVersionList(engine) : undefined,
      allowUncertified: options.allowUncertified,
      method,
    });
    if (afterDecision.code === 'uncertified-after-install') {
      log.warn('engine.update', 'engine CLI uncertified after upgrade', {
        engine,
        method,
        before: plan.from,
        after,
        target: plan.to,
        allowUncertified: options.allowUncertified === true,
      });
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'uncertified',
        reason: 'uncertified-after-install',
        message: L(
          `升级后版本 ${after} 未通过兼容性认证（目标 ${plan.to ?? ''}），已自动回滚。` +
            '请先运行 npm run engine:doctor 认证该版本；用户显式「仍要升级」时才能跳过此闸。',
          `Installed version ${after} is not compatibility-certified (target ${plan.to ?? ''}); rolled back. ` +
            'Certify it with npm run engine:doctor first; only an explicit "upgrade anyway" may skip this gate.',
        ),
      };
      return {
        ...failure,
        ...(await rollbackDestructiveFailure({
          engine,
          method,
          plan,
          execCommand: method === 'self' ? exec?.command : undefined,
          npmExecuted,
          reason: 'uncertified-after-install',
        })),
      };
    }

    const to = after ?? plan.to;
    // 无目标版本的引擎（没有 check 能力）：更新器**自己说**已最新时只记日志，
    // 不据此宣称「已是最新」—— 静默退出 0 不等于已最新，结论留给渲染层按
    // 「ok + 版本没变」如实回执（「更新器已执行，版本仍是 x」）。
    const upToDate =
      method === 'self' && !plan.to && updater?.upToDatePattern?.test(updaterOutput) === true;
    emitProgress(engine, { phase: 'done' }, true);
    log.info('engine.update', 'engine CLI upgrade finished', {
      engine,
      method,
      from: plan.from,
      to,
      upToDate,
    });
    succeeded = true;
    return { ok: true, engine, from: plan.from, to };
  } catch (err) {
    log.warn('engine.update', 'engine CLI upgrade threw', { engine, method }, err);
    // 破坏性阶段之后的异常（典型：安装成功后 deps.readCurrent 抛错）必须回滚，
    // 否则 CLI 已被替换、用户却只看到失败。保留原失败 code/message，附带回滚结果。
    const patch: RollbackPatch =
      destructiveStarted && plan !== undefined
        ? await rollbackDestructiveFailure({
            engine,
            method,
            plan,
            execCommand: updaterCommand,
            npmExecuted,
            reason: 'upgrade-threw',
          })
        : {};
    return {
      ok: false,
      engine,
      code: method === 'self' ? 'updater-failed' : 'npm-failed',
      reason: 'upgrade-threw',
      message: err instanceof Error ? err.message : String(err),
      ...patch,
    };
  } finally {
    running.delete(engine);
    aborters.delete(engine);
    cancelledEngines.delete(engine);
    endProgress(engine);
    // 升级窗口结束：稳定读数只服务于「进行中」，收尾后必须清掉 —— 否则下一拍
    // 重算若赶上探测失败，会把旧读数当成权威值继续回放。
    stableInfo.delete(engine);
    // 失败/取消/超时：尝试期间「包目录正被替换」的瞬时探针失败会被版本缓存
    // 记住 5 分钟，不清就会在升级结束后继续显示「未安装 / 无法自动升级」。
    // 成功路径已在回读校验前作废过（契约 336），这里不重复清 —— 否则刚校验
    // 到的新版本读数会被丢掉，下一次开页又要多 spawn 一轮探测。
    // 计划阶段就读不到当前版本（shouldInvalidate 由 !plan 分支置位）也要清。
    if (!succeeded && shouldInvalidate) {
      invalidateAllCliVersionProbes();
      invalidateEngineConfigVersionCache();
      invalidateSelfCheckCache();
    }
  }
}

/** 全部引擎的计划（设置页「引擎版本」Section 的数据源）。
 *  `readings` 由调用方从 engineConfigs 快照传入（复用其 10s 缓存），同时携带
 *  **版本与安装态** —— 只传版本会让计划层退回「靠版本号猜安装态」的旧病。 */
export async function computeAllEngineCliPlans(
  settings: AppSettings,
  readings: Partial<Record<EngineId, EngineCliPlanReading>>,
  force: boolean,
): Promise<EngineCliVersionInfo[]> {
  const engines = Object.keys(ENGINE_CLI_SPECS) as EngineId[];
  // 显式「检查更新」必须真的重探 npm 全局根：`npm prefix -g` 失败会被进程级缓存成
  // null，用户修好 npm 后不重探就会一直停在「无法读取 npm 全局根」；nvm/volta 切换
  // 后旧 prefix 也会把升级锚到别的根。整批只重探一次（首个引擎 spawn，其余复用缓存）。
  if (force) resetNpmGlobalPrefixCache();
  const plans = await Promise.all(
    engines.map(async (engine) => {
      // 升级中的引擎：包文件正被替换，实时探针读到的是瞬时态，不能拿它覆盖用户
      // 看到的稳定读数（见 `stableInfo` 注释）。回放升级开始前的那一拍。
      if (running.has(engine)) {
        const stable = stableInfo.get(engine);
        if (stable) return stable;
      }
      const reading = readings[engine];
      const info = (
        await computeEngineCliPlan({
          engine,
          settings,
          currentVersion: reading?.version,
          installed: reading?.installed,
          force,
        })
      ).info;
      // 探针 await 期间升级可能刚好开始（排队 flush / 另一入口）：此时算出的读数
      // 可能落在替换窗口里，仍以稳定快照为准。
      if (running.has(engine)) {
        const stable = stableInfo.get(engine);
        if (stable) return stable;
      }
      // 只记录权威读数：unknown / not-installed 不覆盖上一拍的好读数。
      if (isAuthoritativeInfo(info)) stableInfo.set(engine, info);
      return info;
    }),
  );
  return plans;
}

/**
 * 引擎回到空闲时的排队收口 —— 由 SessionManager 在 `flushEngineSubagentApply` 的
 * 同一批钩子（会话状态转 idle / 后台账本归零）上调用。
 *
 * 单飞：同一引擎的 flush 重入直接返回（flush 由事件驱动，短时间可能连发多次）。
 * 仍忙（还有别的会话在跑）则保留排队项，等下一次钩子。
 */
const flushing = new Set<EngineId>();

export async function flushQueuedEngineCliUpdate(
  engine: EngineId,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
): Promise<void> {
  // omp 家族共享同一二进制：任一成员空闲都来收口「家族里那个真正排队」的引擎。
  const target = engineFamily(engine).find((e) => queued.has(e));
  if (!target || flushing.has(target)) return;
  // 已有一次升级在跑（用户手动点的）→ 保留排队项，等它结束后再收口；
  // 否则 runEngineCliUpdate 会以「已有升级在进行中」直接返回，被误当成失败上报。
  if (running.has(target)) return;
  // 复查忙闸：入队时的 blockers 可能已变（别的会话又起来了）。
  const blocking = busyForEngine(target, deps.gate);
  if (blocking > 0) {
    const previous = queued.get(target)!;
    queued.set(target, { ...previous, blockers: blocking });
    return;
  }
  const queuedEntry = queued.get(target)!;
  flushing.add(target);
  queued.delete(target);
  try {
    // 状态广播已收口在 runEngineCliUpdate（直接升级、排队收口与「计划期变忙入队」
    // 同一出口）；queued 也会广播，让重挂载的设置页能从「升级中」切到「排队中」。
    await runEngineCliUpdate(target, settings, deps, {
      allowUncertified: queuedEntry.allowUncertified === true,
      enforceCertification: queuedEntry.enforceCertification === true,
    });
  } catch (err) {
    log.warn('engine.update', 'queued engine CLI upgrade flush failed', { engine: target }, err);
  } finally {
    flushing.delete(target);
  }
}

// ------------------------------------------------------- 探针访问口（只读）
// `scripts/probe-engine-cli-update.mjs` 需要独立复核「探测到的 registry / prefix 与
// 本机 npm 配置一致」——不复用缓存实现才能互相独立验证。生产代码不用这两个口。

/** 探针用：本机 npm registry（绕过缓存，每次现读）。 */
export function npmRegistryForProbe(): string {
  registryCache = undefined;
  return npmRegistry();
}

/** 探针用：本机 `npm prefix -g`（绕过缓存，每次现读）。 */
export function npmGlobalPrefixForProbe(): string | undefined {
  npmGlobalPrefixCache = undefined;
  return npmGlobalPrefix();
}
