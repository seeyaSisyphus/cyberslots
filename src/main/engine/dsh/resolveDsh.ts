/**
 * resolveDsh — DSH（deepseek-harness）启动形态解析与只读快照。
 *
 * 探测顺序（对齐 resolveOpencode 的 readOpencodeSnapshotAsync 模式）：
 *   1. settings 覆盖的 cliPath（显式 dsh CLI 路径，existsSync 直用）；
 *   2. 本机源码树 sourceDir（<dir>/apps/cli/src/bin.ts 存在 →
 *      `node --import tsx/esm <bin.ts>` 形态，node = 系统 Node（resolveSystemNode：
 *      DSH_NODE > PATH > 常见安装位；0.2.1-rc.2 起 engines 要求 >=24.9，更早的
 *      源码树也接受 24，故闸口按 24.9 一刀切；找不到系统 Node 时回退 Electron
 *      运行时——本机 Electron 44 内置 Node 24.21 达标，旧 Electron 33 的 20.18
 *      由闸口按真值拒绝），spawn 前过
 *      assertDshNodeRuntime 版本闸口；cwd 钉在 sourceDir 让 tsx 依赖解析命中
 *      源码树的 node_modules）；
 *   3. PATH 上的 `dsh`（真实入口 / 安全 shim 解包；找不到才保留 shell 兼容兜底）。
 *
 * 只读既有会话与凭据；**仅为跨引擎交接写入本会话自己的新会话文件**
 * （`src/main/engine/codec/dshCodec` 合成的 `<sessions>/<projectKey>/<id>/session.v3.jsonl.zstd`，
 * 原子写、绝不覆盖既有会话）。snapshot 的 home 字段仅展示（env DSH_HOME > ~/.dsh）。
 * 源码树形态只在显式配置 sourceDir 时启用（开发期），不做任何隐式猜测。
 *
 * 协议版本闸口：0.1.2-alpha.1 重构了 web 协议传输面（apiproxy 移除 → 斜杠
 * 端点 + {args} 载荷 + 强制 Cookie 认证 + /api/remote.mux 单 WS 复用），
 * 0.1.3-alpha.1 又换了会话事件面（assistant/chunk 并入 assistant/message
 * settlement、实时增量改走 assistantStream 显式开关、错误码与 commands/execute
 * 参数改名）—— 旧版 server 对本程序的调用会 404/401 或 exact-keys 拒绝，
 * 启动前按探测到的版本号提前拒绝（assertDshProtocolVersion；版本未知不证否，
 * 放行后由协议调用自然失败）。
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  isJsEntry,
  resolveCliEntry,
  resolveCommandOnPath,
  resolveExplicitCliTarget,
  stripSurroundingQuotes,
  type CliResolveOptions,
} from '../../platform/cliExecutable';
import { resolveSystemNode as sharedResolveSystemNode } from '../systemNode';
import { classifyEntry, type CliInstallType } from '../cliInstallType';

import type { DshConfigSnapshot } from '@shared/types';
import { L } from '../../i18n';
import { binaryStatFingerprint, createCliVersionProbe, parseCliSemverToken, statFileIdentity } from '../cliVersionProbe';
import { compareSemver } from '../semver';
import { spawnProbe } from '../spawnProbe';
import { parseDshJsonTyped } from './dialect/wireParse';

/** dsh 启动解析的输入（接线任务把 settings 字段映射进来；全部可选）。 */
export interface DshResolveInput {
  /** settings 覆盖的 dsh CLI 路径（最高优先）。 */
  cliPath?: string;
  /** 本机 deepseek-harness 源码树根（开发期形态；存在 apps/cli/src/bin.ts 才生效）。 */
  sourceDir?: string;
}

/** 托管 spawn 的启动规格。 */
export interface DshLaunchSpec {
  command: string;
  args: string[];
  label: string;
  shell?: boolean;
  /** spawn cwd（源码树形态 = 源码根；CLI 形态 = undefined 由调用方定）。 */
  cwd?: string;
  /** 需要注入的环境变量（源码树形态回退 Electron 运行时 = ELECTRON_RUN_AS_NODE）。 */
  env?: NodeJS.ProcessEnv;
  /** 源码树形态 = true：spawn 前需过 assertDshNodeRuntime 版本闸口。 */
  requiresNodeCheck?: boolean;
}

// dsh 源码树形态首选系统 Node（0.2.1-rc.2 起根 engines = >=24.9）；找不到时回退
// Electron 运行时（Electron 44 内置 Node 24.21 已达标；旧 Electron 33 的 20.18 缺
// stripTypeScriptTypes 等 API，boot 直接崩，由闸口按真值拒绝）。
// 下限取 24.9 而不是旧树的 ^22.19：22.19 能过旧闸口但 spawn 新树后 boot 不受支持
// （行内类型擦除等 API 缺失），而旧树声明 ^22.19 || >=24 同样接受 24.9，两代通吃。
const MIN_NODE_MAJOR = 24;
const MIN_NODE_MINOR = 9;

/** 协议版本下限：0.1.3-alpha.1 起的新 wire 面（斜杠端点/{args}/认证/remote.mux
 *  + assistant-stream 实时帧与 assistant/message settlement + 斜杠错误码 +
 *  commands/execute 的 submittedAttachments）。 */
export const MIN_DSH_VERSION = '0.1.3-alpha.1';

/** 版本是否满足新协议下限。 */
export function isDshProtocolCompatible(version: string): boolean {
  return compareSemver(version, MIN_DSH_VERSION) >= 0;
}

/** 原生交接（**写会话文件**）的版本下限 —— 与协议下限刻意分开。
 *
 * 为什么不是 {@link MIN_DSH_VERSION}：协议面与存储面是两条独立的兼容轴。
 * 0.1.3-alpha.1 起的 wire 面确实可用，但**那时引擎的 `SESSION_FORMAT_VERSION`
 * 是 2**；本程序合成的是 **v3** 会话日志，引擎侧 `sourceVersion >
 * SESSION_FORMAT_VERSION` 一律硬拒（`session-persistence-jsonl` 的
 * `SessionFormatUnsupportedError` 分支），且该会话在 `session/list` 里**整体
 * 不可见**。旧闸门只按协议版本放行 → 在 0.1.3 / 0.1.4 上会写出一个**引擎读不了
 * 的会话文件**，真机后果是 resume 被拒、历史看着像丢了（比回落文本种子更糟）。
 *
 * 各发布代的存储格式（`git show <tag>:packages/core/session/src/types.ts` 逐 tag
 * 实测，见 `dshCodec` 的 `DSH_SESSION_FORMAT_VERSION`）：
 *   · ≤0.1.2 → v0
 *   · 0.1.3 / 0.1.4 → **v2**
 *   · 0.1.5 / 0.1.6 → **v3**（本程序写的就是这一代）
 *   · 0.1.7+ → v4（v3 可被迁移读出，不拒）
 * 故写侧下限 = 首个 v3 发布代 `0.1.5-alpha.1`。 */
export const MIN_DSH_VERSION_FOR_NATIVE_HANDOVER = '0.1.5-alpha.1';

/**
 * 协议版本闸口（spawn 前调用）：探测到的版本低于下限抛可读错误；
 * 探测失败（版本未知）不证否 —— 放行后由协议调用自然失败。
 */
export async function assertDshProtocolVersion(input: DshResolveInput): Promise<void> {
  const version = await probeVersionAsync(input);
  if (!version || isDshProtocolCompatible(version)) return;
  // 来源标签与 resolveDshLaunch 同优先级（显式 CLI > 源码树 > PATH），
  // 报错里点名旧版本来自哪里、修哪里（PATH 上的旧全局安装是最常见的坑）。
  const explicit = input.cliPath ? stripSurroundingQuotes(input.cliPath) : '';
  const explicitTarget = resolveExplicitCliTarget(input.cliPath);
  const src = input.sourceDir?.trim();
  const from =
    explicitTarget?.kind === 'file'
      ? explicitTarget.path
      : explicit
        ? explicit
        : src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts'))
          ? L(`源码目录 ${src}`, `source dir ${src}`)
          : 'PATH';
  throw new Error(L(
    `dsh 版本 ${version} 过旧（来源：${from}）：0.1.3-alpha.1 起会话流改为 assistant-stream 实时帧 + assistant/message settlement，错误码与 commands/execute 参数同步换名。请升级该 dsh，或在设置页把「CLI 路径 / 源码目录」指向 ≥${MIN_DSH_VERSION} 的安装`,
    `dsh ${version} is too old (from: ${from}): since 0.1.3-alpha.1 the session stream uses assistant-stream frames plus assistant/message settlements, with renamed error codes and commands/execute arguments. Upgrade it, or point Settings → CLI path / source dir at a ≥${MIN_DSH_VERSION} install`,
  ));
}

/**
 * 解析系统 Node 运行时绝对路径（进程级缓存）。
 * 顺序：DSH_NODE 环境变量（显式逃生门）→ PATH 扫描 → Windows 常见安装位。
 */
export function resolveSystemNode(): string | undefined {
  return sharedResolveSystemNode('DSH_NODE');
}

// 版本闸口结果按 runtime 路径缓存（成功常驻；失败不缓存，用户装好 Node 后
// 下次操作即重探，无需重启应用）。
const nodeCheckCache = new Map<string, Promise<void>>();

/** 源码树形态 spawn 前的 Node 版本闸口；不达标抛可读错误（指 DSH_NODE 逃生门）。
 *  `env` 必须与真正 spawn 的一致：回退 Electron 运行时靠 `ELECTRON_RUN_AS_NODE`
 *  才会报**内置 Node 版本**（本机 Electron 44 为 24.21）；裸跑 `--version` 报的是
 *  Electron 自身版本（44.5.1，旧版 33.x 同理），会被闸口当成 Node 版本放行。 */
export function assertDshNodeRuntime(command: string, env?: NodeJS.ProcessEnv): Promise<void> {
  const key = env?.ELECTRON_RUN_AS_NODE ? `${command}|electron-as-node` : command;
  let p = nodeCheckCache.get(key);
  if (!p) {
    p = doAssertNodeRuntime(command, env);
    p.catch(() => nodeCheckCache.delete(key));
    nodeCheckCache.set(key, p);
  }
  return p;
}

async function doAssertNodeRuntime(command: string, env?: NodeJS.ProcessEnv): Promise<void> {
  let version = '';
  try {
    const res = await spawnProbe({ command, args: ['--version'], shell: false, env }, 8_000);
    version = res.stdout.trim();
  } catch {
    version = '';
  }
  const m = version.match(/v?(\d+)\.(\d+)\./);
  const ok = !!m && (Number(m[1]) > MIN_NODE_MAJOR || (Number(m[1]) === MIN_NODE_MAJOR && Number(m[2]) >= MIN_NODE_MINOR));
  if (!ok) {
    throw new Error(L(
      `dsh 需要 Node ≥${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}（当前: ${version || '未找到系统 Node'}）。请安装 Node ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ 或设 DSH_NODE 环境变量指向它`,
      `dsh requires Node ≥${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} (found: ${version || 'no system Node'}). Install Node ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ or point the DSH_NODE env var at it`,
    ));
  }
}

function isNodeRuntimeCommand(command: string): boolean {
  return command === process.execPath || /(?:^|[\\/])node(?:\.exe)?$/i.test(command);
}

function resolveDshEntry(entry: string, extraArgs: string[], opts: CliResolveOptions): DshLaunchSpec {
  const resolved = resolveCliEntry(entry, extraArgs, {
    ...opts,
    buildJsSpec: (realPath, args) => {
      const node = resolveSystemNode();
      const command = node ?? process.execPath;
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (node) delete env.ELECTRON_RUN_AS_NODE;
      else env.ELECTRON_RUN_AS_NODE = '1';
      return {
        command,
        args: [realPath, ...args],
        label: `node ${realPath}`,
        shell: false,
        env,
      };
    },
  });
  if (!resolved) throw new Error(`Cannot resolve dsh CLI entry: ${entry}`);
  const requiresNodeCheck = Boolean(
    resolved.args[0] && isJsEntry(resolved.args[0]) && isNodeRuntimeCommand(resolved.command),
  );
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    shell: resolved.shell,
    ...(resolved.env ? { env: resolved.env } : {}),
    ...(requiresNodeCheck ? { requiresNodeCheck: true } : {}),
  };
}

/** 解析启动形态：extraArgs 为 `web --port … --no-open` 等 CLI 实参。 */
export function resolveDshLaunch(
  input: DshResolveInput,
  extraArgs: string[],
  opts: CliResolveOptions = {},
): DshLaunchSpec {
  // 1) 显式 CLI 路径或 PATH 裸命令（设置了即采纳，不再静默回落源码树或默认 PATH）。
  const explicitTarget = resolveExplicitCliTarget(input.cliPath, opts);
  if (explicitTarget) {
    if (explicitTarget.kind === 'file') return resolveDshEntry(explicitTarget.path, extraArgs, opts);
    return {
      command: explicitTarget.path,
      args: extraArgs,
      label: `${explicitTarget.path} (custom)`,
      shell: explicitTarget.bare,
    };
  }
  // 2) 源码树形态（仅显式配置且 bin.ts 存在时）。跑系统 Node（Electron 自带
  // Node 版本不够）；找不到系统 Node 时回退 Electron 运行时，由版本闸口报可读错。
  const src = input.sourceDir?.trim();
  if (src) {
    const binTs = join(src, 'apps', 'cli', 'src', 'bin.ts');
    if (existsSync(binTs)) {
      const node = resolveSystemNode();
      if (node) {
        return {
          command: node,
          args: ['--import', 'tsx/esm', binTs, ...extraArgs],
          label: `dsh source (${src})`,
          cwd: src,
          requiresNodeCheck: true,
        };
      }
      return {
        command: process.execPath,
        args: ['--import', 'tsx/esm', binTs, ...extraArgs],
        label: `dsh source (${src})`,
        cwd: src,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        requiresNodeCheck: true,
      };
    }
  }
  const pathHit = resolveCommandOnPath('dsh', opts);
  if (pathHit) return resolveDshEntry(pathHit, extraArgs, opts);
  return { command: 'dsh', args: extraArgs, label: 'dsh (PATH)', shell: true };
}

/** 升级链路用的 dsh CLI 解析结果（不 spawn；与 engineCliUpdate 的 ResolvedSpec 同形）。 */
export interface DshUpdateResolved {
  command: string;
  args: string[];
  installType?: CliInstallType;
  shell?: boolean;
}

/**
 * 解析「本程序实际在用的那一份 dsh」，供引擎 CLI 升级锚定（不 spawn）。
 *
 * 三档与 `resolveDshLaunch` 同序，但**额外给出安装形态**：
 *   · 显式 `cliPath`：Windows 的 `.cmd/.bat/.ps1` npm shim 归 `path`（由 shim 反查
 *     全局根）；POSIX 的 npm bin 常是指向包内 JS 的符号链接 —— 先 `realpath`，
 *     再按 `node_modules` 布局归 `npm`。其它路径按 `classifyEntry` 如实归类；
 *   · 源码树：`node + bin.ts`（`installType:'native'`）—— 编排层按 `isNodeDriven`
 *     判「自定义 JS 入口（源码检出）」，**不代管用户 git 检出**；
 *   · PATH `dsh`：`path`（由 shim 反查 npm 全局根）。
 */
export function resolveDshCliForUpdate(input: DshResolveInput): DshUpdateResolved {
  const explicitTarget = resolveExplicitCliTarget(input.cliPath);
  if (explicitTarget) {
    if (explicitTarget.kind === 'missing') {
      return { command: explicitTarget.path, args: [], installType: 'path', shell: explicitTarget.bare };
    }
    const cli = explicitTarget.path;
    // Windows npm shim：不能按 .cmd 所在目录判 native，交给 shim 内容反查。
    if (/\.(cmd|bat|ps1)$/i.test(cli)) {
      return { command: cli, args: [], installType: 'path', shell: true };
    }
    // POSIX npm bin 是符号链接：realpath 后按 node_modules 布局归 npm；
    // 原生二进制 / 自定义 JS 检出则保持真实路径，由 classifyEntry 如实归类。
    let real = cli;
    try {
      real = realpathSync(cli);
    } catch {
      /* 保留原路径，交给 classifyEntry */
    }
    return { command: real, args: [], installType: classifyEntry(real) };
  }
  const src = input.sourceDir?.trim();
  if (src) {
    const binTs = join(src, 'apps', 'cli', 'src', 'bin.ts');
    if (existsSync(binTs)) {
      const node = sharedResolveSystemNode();
      return {
        command: node ?? process.execPath,
        args: ['--import', 'tsx/esm', binTs],
        installType: 'native',
      };
    }
  }
  return { command: 'dsh', args: [], installType: 'path', shell: true };
}

/** `~` / `~/…` / `~\…` 展开（与 dsh `@deepseek-ai/dsh-home-paths` 的 `expandHomePath`
 *  逐字同构：只有裸 `~` 与紧跟分隔符的前缀算家目录，`~user` 之类原样保留）。 */
function expandHomePath(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * 解析到的 DSH_HOME —— **与引擎 `resolveDshHome()` 同口径**（`@deepseek-ai/dsh-home-paths`
 * 的 `resolveRoot`）：`DSH_HOME` **非空白**时取它，否则 `<homedir>/.dsh`；随后
 * `resolve(expandHomePath(值))`（`~` 展开 + 相对路径按进程 cwd 绝对化）。
 * 为什么必须逐字对齐：读路径（工具结果图片实体）与写路径（交接合成附件、会话目录）
 * 都按这里的值拼路径，而引擎按它自己那份解析——口径一歪，图片就整批判 missing、
 * 交接产物则落到引擎读不到的目录（后者会让会话此后每回合失败，见 dshCodec 的硬闸门）。
 *
 * **差异边界（如实标注）**：dsh 侧还有更高优先级的一档 `settings.config.dshHome`
 * （profile 配置，`resolveRoot` 的 `configured` 参数），本进程读不到；默认 bundle 不给
 * attachment-local 配这个键（`packages/bundle/base/cordis.patch.yml`），故生产上两档
 * 等价。将来默认 bundle 引入该键时，这里要跟着读。
 */
export function dshHome(): string {
  const configured = process.env.DSH_HOME;
  const selected = configured !== undefined && configured.trim().length > 0 ? configured : join(homedir(), '.dsh');
  return resolve(expandHomePath(selected));
}

// 版本探测（缓存 / 失败 TTL / 输入变化作废 / 异步去重）收在共享件 `../cliVersionProbe`；
// 这里只留 dsh 的协议知识：跑哪条命令、超时、`--version` 串解析，以及**源码树形态直接
// 读 package.json**（跑 bin.ts --version 要整棵依赖树冷启动，太贵）。
const cliProbe = createCliVersionProbe<DshResolveInput>({
  resolve: (input) => {
    const spec = resolveDshLaunch(input, ['--version']);
    return { command: spec.command, args: spec.args, shell: spec.shell ?? false, env: spec.env };
  },
  timeoutMs: 8_000,
  parse: (out) => parseCliSemverToken(out),
  readDirect: (input) => {
    const src = input.sourceDir?.trim();
    return src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts')) ? readSourceVersion(src) : undefined;
  },
  // 探测输入变化（cliPath / sourceDir 改动）即作废缓存 —— 沿用本文件原本的键口径。
  cacheKey: (input) => `${input.cliPath?.trim() ?? ''}|${input.sourceDir?.trim() ?? ''}`,
  fingerprint: (input, resolved) => {
    const src = input.sourceDir?.trim();
    const pkgFp = src ? statFileIdentity(join(src, 'apps', 'cli', 'package.json')) : undefined;
    const binFp = resolved ? binaryStatFingerprint(resolved.command, resolved.env, resolved.args) : undefined;
    return `${pkgFp ?? ''}|${binFp ?? ''}`;
  },
});

/** 版本探测：CLI 形态跑 `dsh --version`；源码树形态读根 package.json。
 *  **解析输入在这里发布**（唯一的咽喉点：快照路径与适配器路径都过它）——
 *  同步可用性闸门（`dshNativeHandoverAvailable`）拿不到 settings，只能读这里。 */
function probeVersionAsync(input: DshResolveInput): Promise<string | undefined> {
  noteDshResolveInput(input);
  return cliProbe.versionAsync(input);
}

/**
 * 预热：发布解析输入 + 异步触发一次版本探测（失败静默 —— 探测失败就是「版本未知」，
 * 闸门自会拒绝，不额外抛）。已在缓存里时不重复探测。
 *
 * 为什么需要它：可用性闸门是**同步**的、且要求「已探到版本」。不预热的话，进程内
 * **首次**切到 dsh 会因「尚未探测」而降级成文本种子（有 compatAudit + log.warn，
 * 但用户本可拿到原生档）。构造 `DshServerHost` 时（组合根、启动即跑）调一次即可覆盖。
 */
export function warmDshProbe(input: DshResolveInput): void {
  void probeVersionAsync(input).catch(() => {
    /* 探测失败按「版本未知」处理：闸门拒绝 → 回落文本种子 + 记账，非静默 */
  });
}

function readSourceVersion(src: string): string | undefined {
  try {
    const pkg = parseDshJsonTyped<{ version?: string }>(readFileSync(join(src, 'apps', 'cli', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

/** CLI 可定位性（不 spawn 的纯静态判定：显式路径 / 源码树 / PATH 未证否）。 */
export function dshInstalledStatic(input: DshResolveInput): boolean {
  const explicitTarget = resolveExplicitCliTarget(input.cliPath);
  if (explicitTarget) return explicitTarget.kind === 'file';
  const src = input.sourceDir?.trim();
  if (src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts'))) return true;
  return cliProbe.peek() !== undefined; // PATH 形态以版本探测结果为准（未探测时不证否；peek 只读不 spawn）
}

/**
 * 托管启动前探测 `dsh` CLI 是否真实存在，避免未安装时分配端口并通过 `shell: true`
 * 拉起 `dsh web`（秒退 code 127 + 触发 Darwin 台账采集失败与看门狗噪音）。
 */
export async function isDshLaunchAvailable(input: DshResolveInput, opts?: CliResolveOptions): Promise<boolean> {
  const explicitTarget = resolveExplicitCliTarget(input.cliPath, opts);
  if (explicitTarget) {
    if (explicitTarget.kind === 'file') return true;
    if (!explicitTarget.bare) return false;
    return (await probeVersionAsync(input)) !== undefined;
  }
  const src = input.sourceDir?.trim();
  if (src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts'))) return true;
  if (resolveCommandOnPath('dsh', opts)) return true;
  return (await probeVersionAsync(input)) !== undefined;
}

/**
 * 最近一次解析输入（由 `probeVersionAsync` 统一发布，见那里的注释）。
 *
 * 为什么要有这个槽位：原生交接的可用性闸门（`dshNativeHandoverAvailable`）必须是
 * **同步**的（`NativeCodec.available()` 是同步契约），而 CLI 探测是异步的；
 * 没有它就只能按 PATH 形态判定 —— 那会让「配置了源码树、PATH 上没有 dsh」的开发
 * 形态被误判为不可用（原生交接静默降级成文本种子）。
 */
let lastResolveInput: DshResolveInput = {};

/** 发布解析输入（幂等；`cliPath`/`sourceDir` 归一成 undefined 以稳定比较）。 */
export function noteDshResolveInput(input: DshResolveInput): void {
  lastResolveInput = {
    cliPath: input.cliPath?.trim() || undefined,
    sourceDir: input.sourceDir?.trim() || undefined,
  };
}

/**
 * 只读探测结果（不 spawn）：给同步的展示面（`capability.note`）用。
 * 与 `dshNativeHandoverAvailable` 同源 —— 两者都读同一份缓存。
 */
export function peekDshVersion(): string | undefined {
  return cliProbe.peek();
}

/**
 * 原生交接（跨引擎交接重放历史）的**同步**可用性闸门。
 *
 * 只认**已探测并缓存**的版本（`cliProbe.peek()`，只读不 spawn）。**版本未知同样判
 * 不可用**：与「spawn 前版本闸口 `assertDshProtocolVersion` 的未知不证否」不同 ——
 * 那个放行后由协议调用自然失败，而这里写下的是一份**持久化的存储形态**，
 * 版本不匹配时写错形态的代价是「分片目录让 session/list 整体损坏」。
 */
export function dshNativeHandoverAvailable(): boolean {
  if (!dshInstalledStatic(lastResolveInput)) return false;
  return dshNativeHandoverRefusal(cliProbe.peek()) === undefined;
}

/**
 * 判本程序能否对给定 dsh 版本**写原生会话文件**；返回 undefined = 放行，
 * 否则返回不可用原因（进 compatAudit / 日志，替代此前一律同一句话的记账）。
 *
 * 两道版本闸门都必须过，且**它们的下限不同**（协议面与存储面是两条独立兼容轴）：
 *   · 协议 ≥ {@link MIN_DSH_VERSION}（0.1.3-alpha.1）：assistant-stream 实时帧、
 *     斜杠错误码、`commands/execute` 新参数名 —— 低于此协议面根本对不上；
 *   · 存储 ≥ {@link MIN_DSH_VERSION_FOR_NATIVE_HANDOVER}（0.1.5-alpha.1）：
 *     本程序写的是 **v3** 会话日志，0.1.3 / 0.1.4 的引擎 `SESSION_FORMAT_VERSION`
 *     只有 2，读到更高版本会**硬拒**且该会话在 `session/list` 里整体不可见。
 *     只按协议下限放行 = 写出引擎读不了的产物（比回落文本种子更糟）。
 */
export function dshNativeHandoverRefusal(version: string | undefined): string | undefined {
  if (version === undefined) return 'dsh version not probed yet';
  if (!isDshProtocolCompatible(version)) {
    return `dsh ${version} below protocol floor ${MIN_DSH_VERSION}`;
  }
  if (compareSemver(version, MIN_DSH_VERSION_FOR_NATIVE_HANDOVER) < 0) {
    return `dsh ${version} below session-format floor ${MIN_DSH_VERSION_FOR_NATIVE_HANDOVER} (writes v3 logs)`;
  }
  return undefined;
}

/** 静态只读快照（异步版本探测，不阻塞主进程；不启动 server）。 */
export async function readDshSnapshotAsync(input: DshResolveInput): Promise<DshConfigSnapshot> {
  const snap: DshConfigSnapshot = { installed: false, home: dshHome() };
  try {
    // 注意：解析输入的发布（noteDshResolveInput）在 probeVersionAsync 内部完成
    // —— 故本函数**不需要**再显式发布一次，别在这里重复。
    const version = await probeVersionAsync(input);
    snap.version = version;
    const explicitTarget = resolveExplicitCliTarget(input.cliPath);
    const src = input.sourceDir?.trim();
    if (explicitTarget) {
      if (explicitTarget.kind === 'file') {
        snap.cliPath = explicitTarget.path;
        snap.installed = true; // 显式路径存在即视为已安装（版本探测失败不否决）
      } else {
        snap.installed = false;
      }
    } else if (src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts'))) {
      snap.cliPath = join(src, 'apps', 'cli', 'src', 'bin.ts');
      snap.installed = true;
    } else {
      snap.installed = version !== undefined;
    }
  } catch (err) {
    snap.error = err instanceof Error ? err.message : String(err);
  }
  return snap;
}
