/**
 * cliVersionProbe — CLI 版本探测的**状态机唯一实现**（缓存 / 失败 TTL / 输入变化作废 /
 * in-flight 去重）+ 同步/异步 spawn 原语。
 *
 * 背景：4 个 `resolve*.ts`（claude / omp / opencode / dsh）各自手写一份
 * 「成功缓存一次 + 失败缓存 5 分钟 + 同步/异步两版」的状态机，于是同一类错被独立地
 * 写对又写错（本次提取的实测差异）：
 *   · **输入变化不作废缓存**：claude 记 `probedEntry`、dsh 记 `probedKey`，而 omp /
 *     opencode 没有 —— 用户在设置里改了 CLI 路径，版本读数（以及以版本为闸的能力门）
 *     仍是旧 CLI 的；
 *   · **异步探测的 in-flight 去重不带输入键**：claude / omp / opencode 三家用模块级
 *     `versionProbe ??=` 去重，第二个并发调用（**不同入参**）会拿到第一个的结果；
 *     dsh 干脆没去重（并发各 spawn 一次）;
 *   · 同步/异步各写一遍，异步版漏个守卫就与同步版口径分叉。
 *
 * 本模块把这些收成一份，**取版本的原语仍由各引擎自持**（属协议知识）：跑哪条 CLI、
 * 超时多少、stdout 怎么解析、"不 spawn 的捷径"（dsh 源码树直接读 package.json）
 * 全走注入 —— 本模块只定缓存语义。
 *
 * **刻意不做的事**：
 *   · 版本串解析（`2.1.220 (Claude Code)` / `omp/17.1.8` / `x.y.z-beta` 各不同）→ `parse`；
 *   · 超时（实测 claude 10s / omp·dsh 8s / opencode 5s）与进程 env（claude 需
 *     `claudeSpawnEnv`）→ 参数；
 *   · 版本**比较**与能力门（`>=` 语义、探测失败保守放行/保守保留）→ 留各引擎。
 */

import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

import type { MetadataProbeScheduler } from '../infra/metadataProbeScheduler';
import { prepareCliSpawnSpec, withNoAsarForPath } from '../platform/cliExecutable';
import type { SpawnSpec } from './cliSpawnSpec';
import { spawnProbe } from './spawnProbe';

let probeScheduler: MetadataProbeScheduler | null = null;
let probeInstanceCounter = 0;

/** 注入元数据探针调度器（由组合根 `src/main/index.ts` 绑定，保持本模块零 electron 依赖）。 */
export function setCliVersionProbeScheduler(scheduler: MetadataProbeScheduler | null): void {
  probeScheduler = scheduler;
}

export function statFileIdentity(filePath: string): string | undefined {
  // Electron 中 statSync/realpathSync `.asar/...` 子路径会触发 getOrCreateArchive 永久泄漏归档 fd 且返回假 mtimeMs。
  if (/\.asar[\\/]/i.test(filePath)) return undefined;
  try {
    return withNoAsarForPath(filePath, () => {
      const st = statSync(filePath);
      if (!st.isFile()) return undefined;
      let canonical = filePath;
      try {
        canonical = realpathSync(filePath);
      } catch {
        /* symlink 不可展开时退回原路径 */
      }
      return `${canonical}:${Math.trunc(st.mtimeMs)}:${st.size}`;
    });
  } catch {
    return undefined;
  }
}

function candidateNames(command: string): string[] {
  if (process.platform !== 'win32') return [command];
  if (/\.(?:exe|cmd|bat|ps1)$/i.test(command)) return [command];
  return [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`];
}

function resolveExecutableIdentity(command: string, env?: NodeJS.ProcessEnv): string {
  const trimmed = command.trim();
  if (!trimmed) return 'empty';
  const hasSep = isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\');
  if (hasSep) {
    for (const name of candidateNames(trimmed)) {
      const id = statFileIdentity(name);
      if (id) return id;
    }
    return `missing:${trimmed}`;
  }
  const pathRaw = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? '';
  for (const dir of pathRaw.split(delimiter).filter(Boolean)) {
    for (const name of candidateNames(trimmed)) {
      const id = statFileIdentity(join(dir, name));
      if (id) return id;
    }
  }
  return `missing:${trimmed}`;
}

/**
 * 基于可执行文件（及可选 CLI 入口脚本参数）在磁盘上的 `realpath + mtimeMs + size`
 * 构造版本缓存指纹：外部升级或原地覆盖二进制后立即使进程内旧版本缓存失效。
 */
export function binaryStatFingerprint(
  command: string,
  env?: NodeJS.ProcessEnv,
  args?: readonly string[],
): string {
  const cmdId = resolveExecutableIdentity(command, env);
  if (!args || args.length === 0) return cmdId;
  // node / bun 等解释器驱动场景（args[0] 为真实入口脚本而非 -e/-c 标志）：把入口脚本的 stat 一并纳入指纹。
  const entry = args.find((a) => typeof a === 'string' && a.length > 0 && !a.startsWith('-'));
  if (!entry || (!isAbsolute(entry) && !entry.includes('/') && !entry.includes('\\'))) return cmdId;
  // Electron 中 statSync `.asar/...` 子路径会触发 getOrCreateArchive 永久泄漏归档 fd，且返回假 mtimeMs；归档应由调用方直接 stat 外层 .asar 文件。
  if (/\.asar[\\/]/i.test(entry)) return cmdId;
  const entryId = statFileIdentity(entry);
  return entryId ? `${cmdId}|entry=${entryId}` : cmdId;
}

/** 探测失败的重试窗口（ms）：应用先启动、CLI 后安装时 5 分钟内重新探测。 */
export const CLI_VERSION_FAIL_TTL_MS = 300_000;

/**
 * 已建实例登记表 —— **版本作废的唯一入口**。
 *
 * 为什么必须有：成功结果是**永久缓存**（见 `usable()`），这是正确的（一次进程内
 * 同一 CLI 的版本不会自己变），但有一个真实反例：**用户升级了 CLI**。引擎升级
 * （`engineCliUpdate`）会在原地替换包文件，此时旧读数既不是「未探测」也不是
 * 「探测失败」，TTL 也管不到它 —— 不作废就会「升级成功但界面版本号永远不变」，
 * 且以版本为闸的能力门（claude `/goal`、`--forward-subagent-text`、opencode v2
 * 判定、dsh 协议下限）会继续按旧版本判定。
 *
 * 用登记表而非要求各引擎导出 `resetXxx`：5 个引擎各自导出一个重置函数既容易漏
 * （新增引擎时没人提醒），又让调用方需要知道「本进程建过哪些探测实例」。
 */
const liveProbes = new Set<{ reset: () => void; hasFailure: () => boolean }>();

/** 作废**全部**已建探测实例的缓存（引擎 CLI 升级成功后必须调用）。
 *  返回作废的实例数，供调用方记账/断言。 */
export function invalidateAllCliVersionProbes(): number {
  const n = liveProbes.size;
  for (const probe of liveProbes) {
    try {
      probe.reset();
    } catch {
      /* 单个实例重置失败不应影响其它引擎 */
    }
  }
  return n;
}

/**
 * 只作废**当前处于失败态**的探测实例。
 *
 * 用于用户显式「检查更新」：失败结果有 5 分钟 TTL，而这 5 分钟里用户完全可能
 * 已经把 CLI 修好了（例如 omp 18.14.0 要求 Bun >= 1.4.4，用户刚升完 Bun）。
 * 若 force 刷新不丢失败缓存，界面会继续报「未检测到/未安装」，看起来像刷新无效。
 * 成功结果是永久缓存，按语义不该在刷新时重探（同一进程内版本不会自己变），
 * 故这里只清失败态，不做全量作废。
 */
export function invalidateFailedCliVersionProbes(): number {
  let n = 0;
  for (const probe of liveProbes) {
    try {
      if (!probe.hasFailure()) continue;
      probe.reset();
      n += 1;
    } catch {
      /* 单个实例重置失败不应影响其它引擎 */
    }
  }
  return n;
}

/** 一次探测要跑的进程（与共享 `SpawnSpec` 对齐；`label` 对探针可选）。 */
export interface CliVersionSpawnSpec extends Pick<SpawnSpec, 'command' | 'args' | 'shell'> {
  windowsCmdPassThrough?: boolean;
  /** 进程 env（claude 需要它的 env 表）；缺省继承（**不建键**）。 */
  env?: NodeJS.ProcessEnv;
}

export interface CliVersionProbeSpec<Arg> {
  /** 解析本次要跑的启动命令 —— 引擎的协议知识（`resolveClaudeCli` / `resolveDshLaunch` …）。 */
  resolve: (arg: Arg) => CliVersionSpawnSpec;
  /** UI 异步路径的命令解析；需要系统 Node 等异步前置探测时提供，缺省沿用 resolve。 */
  resolveAsync?: (arg: Arg) => Promise<CliVersionSpawnSpec>;
  /** spawn 超时（ms）。 */
  timeoutMs: number;
  /** stdout → 版本串；`undefined` = 认不出（按**失败**缓存，5 分钟内不再探）。 */
  parse: (stdout: string) => string | undefined;
  /** 不 spawn 的捷径（dsh 源码树形态直接读 package.json：整棵依赖树冷启动太贵）。
   *  命中即返回，不再 spawn。 */
  readDirect?: (arg: Arg) => string | undefined;
  /** 缓存键：键变化即作废旧缓存（**含失败态**）。缺省 = 单一进程级缓存（但磁盘二进制
   *  指纹变化时仍会自动作废，见 `fingerprint` / `binaryStatFingerprint`）。
   *  同键的异步并发调用共享一次 spawn；不同键各自独立（不会串结果）。 */
  cacheKey?: (arg: Arg) => string;
  /** 可选（须与 `cacheKey` 成对使用）：从实际解析出的 spawn spec 重算缓存键。
   *  若排队/解析期间来源已切换（与入队键不一致），结果仍返回给本次调用方，
   *  严禁写回旧键缓存并立即移出 `inFlight`（防止 TOCTOU 缓存投毒与同键误汇合）。 */
  resolvedCacheKey?: (arg: Arg, resolved: CliVersionSpawnSpec) => string;
  /** 可选自定义缓存指纹（如 package.json mtime+version）；缺省按已解析命令做 `binaryStatFingerprint`。 */
  fingerprint?: (arg: Arg, resolved?: CliVersionSpawnSpec) => string;
  /** 失败 TTL 覆盖（缺省 `CLI_VERSION_FAIL_TTL_MS`）。 */
  failTtlMs?: number;
  /** 探测失败时从原始输出提取一句可展示的原因（stderr 优先）。
   *  典型形态：omp 18.14.0 起要求 Bun >= 1.4.4，旧 Bun 下 `omp --version`
   *  退出码 1、stdout 为空、stderr 给出根因 —— 只读 stdout 会把它误判成
   *  「未安装」。留 undefined = 不保留失败详情（仅版本语义）。 */
  errorOf?: (result: { stdout: string; stderr: string; status: number | null }) => string | undefined;
}

export interface CliVersionProbe<Arg> {
  /** 同步探测（启动 / 会话路径；会阻塞事件循环 —— UI 侧请用 `versionAsync`）。 */
  version: (arg: Arg) => string | undefined;
  /** 异步探测（UI 快照路径）：不阻塞主进程，同键 in-flight 去重 + 多 waiter 引用计数取消。 */
  versionAsync: (
    arg: Arg,
    opts?: { signal?: AbortSignal; abortable?: boolean; priority?: 'interactive' | 'background' },
  ) => Promise<string | undefined>;
  /** **只读已有结论、绝不 spawn**（「已探测到过版本吗」这类静态判定用 —— dsh 的
   *  `dshInstalledStatic` 就在这条语义上）。未探测 / 探测失败 → `undefined`。
   *  刻意**不看入参**：调用方要的是「这台机器上到底探到过版本没有」，
   *  而不是「这个入参对应的版本」（后者请走 `version`）。 */
  peek: () => string | undefined;
  /** 最近一次**失败**的可展示原因（`errorOf` 产出）；成功 / 未探测 / 已作废
   *  → `undefined`。只用于把「装了但起不来」和「没装」区分开，不参与缓存判据。 */
  lastError: () => string | undefined;
  /** 当前是否处于失败态（`invalidateFailedCliVersionProbes` 用）。 */
  hasFailure: () => boolean;
  /** 最近一次探测是否因超时 / 取消 / 调度器退避未得出结论（按 key 隔离；支持 `Arg` 本身为 `undefined` 的显式传参，不传参时检查实例是否存在未决探测）。 */
  wasInconclusive: (...args: [] | [Arg]) => boolean;
  /** 清缓存（测试 / 诊断用）。 */
  reset: () => void;
}

/**
 * 建一个版本探测实例。返回的 `version` / `versionAsync` 共用同一份缓存 ——
 * 两条路径不会各探一次（历史上同步探测与快照探测分开走，同一进程内会重复 spawn）。
 */
export function createCliVersionProbe<Arg>(spec: CliVersionProbeSpec<Arg>): CliVersionProbe<Arg> {
  const failTtl = spec.failTtlMs ?? CLI_VERSION_FAIL_TTL_MS;
  /** `undefined` = 未探测；`null` = 探测失败（TTL 内不再探）；字符串 = 成功（永不重探）。 */
  let cached: string | null | undefined;
  /** 与 `cached === null` 同拍的原因（成功 / 作废即清空）。 */
  let cachedError: string | undefined;
  const inconclusiveKeys = new Set<string>();
  let failedAt = 0;
  let probedKey: string | undefined;
  let lastResolvedSpec: CliVersionSpawnSpec | undefined;
  let probedFingerprint: string | undefined;
  /** 作废代数：reset() 之后，作废前发出的在途探测不得再写回缓存。 */
  let generation = 0;
  interface InFlightEntry {
    promise: Promise<string | undefined>;
    controller: AbortController;
    abortableWaiters: number;
    nonAbortableWaiters: number;
    settled: boolean;
  }
  const instanceId = ++probeInstanceCounter;
  let attemptSeq = 0;
  const inFlight = new Map<string, InFlightEntry>();

  const keyOf = (arg: Arg): string => spec.cacheKey?.(arg) ?? '';
  const fingerprintOf = (arg: Arg, resolved?: CliVersionSpawnSpec): string | undefined => {
    if (spec.fingerprint) return spec.fingerprint(arg, resolved);
    if (!resolved) return undefined;
    return binaryStatFingerprint(resolved.command, resolved.env, resolved.args);
  };
  /** 输入或磁盘二进制指纹变化即作废旧缓存（含失败态）。 */
  const invalidateIfStale = (arg: Arg, key: string): void => {
    if (spec.cacheKey && key !== probedKey) {
      cached = undefined;
      cachedError = undefined;
      if (probedKey !== undefined) inconclusiveKeys.delete(probedKey);
      inconclusiveKeys.delete(key);
      failedAt = 0;
      probedKey = key;
      lastResolvedSpec = undefined;
      probedFingerprint = undefined;
      return;
    }
    if (cached === undefined) return;
    if (probedFingerprint === undefined && !spec.fingerprint) return;
    const currentFp = fingerprintOf(arg, lastResolvedSpec);
    if (currentFp !== undefined && currentFp !== probedFingerprint) {
      cached = undefined;
      cachedError = undefined;
      inconclusiveKeys.delete(key);
      failedAt = 0;
      lastResolvedSpec = undefined;
      probedFingerprint = undefined;
      inFlight.delete(key);
    }
  };
  /** 结果落缓存：`undefined` → 记失败时刻（TTL 起点）与原因。 */
  const settle = (key: string, value: string | undefined, error?: string, fp?: string): string | undefined => {
    cached = value ?? null;
    cachedError = value === undefined ? error : undefined;
    inconclusiveKeys.delete(key);
    if (cached === null) failedAt = Date.now();
    probedFingerprint = fp;
    return cached ?? undefined;
  };
  /** 落缓存前先确认「这次探测的键仍是当前键」——交错时序下（先发的慢探测 + 后发换了
   *  入参的快探测）慢的那个完成时当前键已换，它的结果**只能回给它的调用方**，
   *  不得写进另一个键的缓存（否则后续同键调用会拿到别的 CLI 的版本）。 */
  const settleByKey = (
    key: string,
    value: string | undefined,
    gen: number,
    error?: string,
    fp?: string,
  ): string | undefined => {
    // 已作废（引擎 CLI 升级替换包文件）：迟到结果只回调用方，不写缓存 ——
    // 否则「未安装」会被失败 TTL 记住 5 分钟，升级结束后仍显示未安装。
    if (gen !== generation) return value;
    inconclusiveKeys.delete(key);
    if (spec.cacheKey && key !== probedKey) return value;
    return settle(key, value, error, fp);
  };
  const usable = (): string | undefined | 'miss' => {
    if (typeof cached === 'string') return cached;
    if (cached === null && Date.now() - failedAt < failTtl) return undefined;
    return 'miss';
  };

  const spawnSyncOnce = (
    arg: Arg,
    key: string,
    gen: number,
    onMatchState: (matches: boolean, resolved?: CliVersionSpawnSpec) => void,
  ): { value?: string; error?: string; fp?: string; inconclusive?: boolean; matchesKey: boolean; resolved?: CliVersionSpawnSpec } => {
    const direct = spec.readDirect?.(arg);
    if (direct) {
      let matchesKey = true;
      if (spec.cacheKey) {
        try {
          matchesKey = keyOf(arg) === key;
        } catch {
          matchesKey = false;
        }
      }
      onMatchState(matchesKey);
      return { value: direct, fp: fingerprintOf(arg), matchesKey };
    }
    const s = spec.resolve(arg);
    let actualKey = key;
    let matchesKey = true;
    if (spec.resolvedCacheKey) {
      try {
        actualKey = spec.resolvedCacheKey(arg, s);
        matchesKey = actualKey === key;
      } catch {
        matchesKey = false;
      }
    } else if (spec.cacheKey) {
      try {
        actualKey = keyOf(arg);
        matchesKey = actualKey === key;
      } catch {
        matchesKey = false;
      }
    }
    onMatchState(matchesKey, s);
    if (matchesKey && gen === generation && (!spec.cacheKey || key === probedKey)) {
      lastResolvedSpec = s;
    }
    const fp = fingerprintOf(arg, s);
    const spawnSpec = prepareCliSpawnSpec(s);
    const res = spawnSync(spawnSpec.command, spawnSpec.args, {
      shell: spawnSpec.shell ?? false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: spec.timeoutMs,
      // 有 env 才建键：其余引擎继承进程 env（与迁移前逐字一致）。
      ...(spawnSpec.env ? { env: spawnSpec.env } : {}),
    });
    const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ETIMEDOUT' || res.signal === 'SIGTERM' || res.signal === 'SIGKILL') {
      return { inconclusive: true, fp, matchesKey, resolved: s };
    }
    const stdout = res.stdout ?? '';
    const stderr = res.stderr ?? '';
    const value = spec.parse(stdout);
    return {
      value,
      error:
        value === undefined
          ? spec.errorOf?.({ stdout, stderr, status: res.status ?? null })
          : undefined,
      fp,
      matchesKey,
      resolved: s,
    };
  };

  const instance: CliVersionProbe<Arg> = {
    version(arg: Arg): string | undefined {
      const key = keyOf(arg);
      invalidateIfStale(arg, key);
      const hit = usable();
      if (hit !== 'miss') return hit;
      const gen = generation;
      let matchesKey = true;
      let resolvedSpec: CliVersionSpawnSpec | undefined;
      try {
        const result = spawnSyncOnce(arg, key, gen, (m, r) => {
          matchesKey = m;
          resolvedSpec = r;
        });
        if (!result.matchesKey) return result.value;
        if (result.inconclusive) {
          if (gen === generation) inconclusiveKeys.add(key);
          return undefined;
        }
        return settleByKey(key, result.value, gen, result.error, result.fp);
      } catch {
        if (!matchesKey) return undefined;
        return settleByKey(key, undefined, gen, undefined, fingerprintOf(arg, resolvedSpec ?? lastResolvedSpec));
      }
    },

    versionAsync(
      arg: Arg,
      opts?: { signal?: AbortSignal; abortable?: boolean; priority?: 'interactive' | 'background' },
    ): Promise<string | undefined> {
      const key = keyOf(arg);
      invalidateIfStale(arg, key);
      const hit = usable();
      if (hit !== 'miss') return Promise.resolve(hit);
      const abortable = opts?.abortable !== false;
      const extSignal = opts?.signal;
      if (abortable && extSignal?.aborted) {
        inconclusiveKeys.add(key);
        return Promise.resolve(undefined);
      }

      // 同键共享在途探测，按 waiter 引用计数隔离可取消与不可取消调用方（升级校验绝不被误杀）。
      let entry = inFlight.get(key);
      if (entry && (entry.settled || entry.controller.signal.aborted)) {
        inFlight.delete(key);
        entry = undefined;
      }
      if (!entry) {
        const gen = generation;
        const controller = new AbortController();
        const runProbe = async (signal: AbortSignal): Promise<string | undefined> => {
          let resolvedSpec: CliVersionSpawnSpec | undefined;
          let matchesKey = true;
          try {
            const direct = spec.readDirect?.(arg);
            if (direct) {
              if (spec.cacheKey) {
                try {
                  matchesKey = keyOf(arg) === key;
                } catch {
                  matchesKey = false;
                }
                if (!matchesKey) {
                  if (inFlight.get(key)?.controller === controller) inFlight.delete(key);
                  return direct;
                }
              }
              return settleByKey(key, direct, gen, undefined, fingerprintOf(arg));
            }
            const s = spec.resolveAsync ? await spec.resolveAsync(arg) : spec.resolve(arg);
            resolvedSpec = s;
            if (spec.resolvedCacheKey) {
              try {
                matchesKey = spec.resolvedCacheKey(arg, s) === key;
              } catch {
                matchesKey = false;
              }
            } else if (spec.cacheKey) {
              try {
                matchesKey = keyOf(arg) === key;
              } catch {
                matchesKey = false;
              }
            }
            if (!matchesKey && inFlight.get(key)?.controller === controller) {
              inFlight.delete(key);
            }
            if (matchesKey && gen === generation && (!spec.cacheKey || key === probedKey)) {
              lastResolvedSpec = s;
            }
            const fp = fingerprintOf(arg, s);
            const res = await spawnProbe(
              { ...s, shell: s.shell ?? false },
              spec.timeoutMs,
              { signal },
            );
            // abort / 超时哨兵：严禁写入 300s 失败缓存，标 inconclusiveKeys 供上游转 probeState:'unknown'。
            if (res.aborted || res.timedOut) {
              if (matchesKey && gen === generation) inconclusiveKeys.add(key);
              return undefined;
            }
            const value = spec.parse(res.stdout);
            if (!matchesKey) return value;
            return settleByKey(
              key,
              value,
              gen,
              value === undefined
                ? spec.errorOf?.({ stdout: res.stdout, stderr: res.stderr, status: res.status })
                : undefined,
              fp,
            );
          } catch {
            if (!matchesKey) return undefined;
            if (signal.aborted) {
              if (gen === generation) inconclusiveKeys.add(key);
              return undefined;
            }
            return settleByKey(key, undefined, gen, undefined, fingerprintOf(arg, resolvedSpec ?? lastResolvedSpec));
          }
        };
        const created: InFlightEntry = {
          controller,
          abortableWaiters: 0,
          nonAbortableWaiters: 0,
          settled: false,
          promise: (probeScheduler
            ? probeScheduler
                // cliVersionProbe 自身已按 inFlight 做同键汇合；附加单调序号避免错配驱逐后
                // A→B→A 在调度器侧误汇合到旧的 B 任务。
                .run('cliProbe', `cli-ver:${instanceId}:${gen}:${key}:${++attemptSeq}`, (sig) => runProbe(sig), {
                  priority: opts?.priority ?? 'background',
                  signal: controller.signal,
                  abortable: true,
                })
                .catch(() => {
                  if (gen === generation) inconclusiveKeys.add(key);
                  return undefined;
                })
            : runProbe(controller.signal)
          ).finally(() => {
            created.settled = true;
            if (inFlight.get(key) === created) inFlight.delete(key);
          }),
        };
        inFlight.set(key, created);
        entry = created;
      }

      if (abortable && extSignal) entry.abortableWaiters += 1;
      else entry.nonAbortableWaiters += 1;

      if (!abortable || !extSignal) {
        return entry.promise.finally(() => {
          entry!.nonAbortableWaiters = Math.max(0, entry!.nonAbortableWaiters - 1);
        });
      }

      return new Promise<string | undefined>((resolve) => {
        let detached = false;
        const detach = (): void => {
          if (detached) return;
          detached = true;
          extSignal.removeEventListener('abort', onAbort);
          entry!.abortableWaiters = Math.max(0, entry!.abortableWaiters - 1);
        };
        const onAbort = (): void => {
          detach();
          if (!entry!.settled && entry!.nonAbortableWaiters === 0 && entry!.abortableWaiters === 0) {
            if (inFlight.get(key) === entry) inFlight.delete(key);
            entry!.controller.abort();
          }
          resolve(undefined);
        };
        if (extSignal.aborted) {
          onAbort();
          return;
        }
        extSignal.addEventListener('abort', onAbort, { once: true });
        void entry!.promise.then((val) => {
          detach();
          resolve(val);
        });
      });
    },

    peek(): string | undefined {
      return typeof cached === 'string' ? cached : undefined;
    },

    lastError(): string | undefined {
      return cachedError;
    },

    hasFailure(): boolean {
      return cached === null;
    },

    wasInconclusive(...args: [] | [Arg]): boolean {
      if (args.length > 0) return inconclusiveKeys.has(keyOf(args[0] as Arg));
      return inconclusiveKeys.size > 0;
    },

    /** 清缓存。**不撤在途探测**，但 `generation++` 后迟到的结果只回调用方、
     *  不再写回缓存（声明 `cacheKey` 的引擎还有 probedKey 双保险；未声明 cacheKey
     *  的 opencode 也不会把替换窗口的失败读数写回）。
     *  生产出口有三个：本引擎自己的 `resetXxxProbeCache`（诊断口）、
     *  `invalidateAllCliVersionProbes()`（引擎 CLI 升级成功后全量作废）与
     *  `invalidateFailedCliVersionProbes()`（用户显式刷新时只清失败态）。 */
    reset(): void {
      generation++;
      cached = undefined;
      cachedError = undefined;
      inconclusiveKeys.clear();
      failedAt = 0;
      probedKey = undefined;
      lastResolvedSpec = undefined;
      probedFingerprint = undefined;
      inFlight.clear();
    },
  };
  // 登记进全局表：引擎 CLI 升级成功后按此全量作废（见 invalidateAllCliVersionProbes）。
  liveProbes.add(instance);
  return instance;
}

export interface ParseCliSemverOptions {
  /** 允许两段式版本号（如 opencode 的 `2.0`）。 */
  allowTwoPart?: boolean;
  /** 从 trim 后字符串起始锚定（允许前导 `v`）。 */
  anchorStart?: boolean;
  /** 锚定到 trim 后字符串末尾。 */
  anchorEnd?: boolean;
  /** 固定前缀正则源码（如 `omp\\/`），置于版本号捕获组之前。 */
  prefix?: string;
}

/**
 * 从 CLI `--version` 输出提取完整语义化版本串，强制首尾边界（防止 `2.5.2.1` 被截断成前缀 `2.5.2`）。
 */
export function parseCliSemverToken(
  stdout: string,
  options: ParseCliSemverOptions = {},
): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;

  const core = options.allowTwoPart
    ? '(?:\\d+\\.\\d+(?:\\.\\d+)*)'
    : '(?:\\d+\\.\\d+\\.\\d+(?:\\.\\d+)*)';
  const preBuild =
    '(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
  const versionBody = `(${core}${preBuild})`;
  const endLookahead = '(?![0-9A-Za-z_-]|\\.[0-9A-Za-z_-])';
  const endAnchor = options.anchorEnd ? '$' : '';

  let patternSource: string;
  if (options.prefix) {
    patternSource = `${options.anchorStart ? '^' : ''}${options.prefix}v?${versionBody}${endLookahead}${endAnchor}`;
  } else if (options.anchorStart) {
    patternSource = `^v?${versionBody}${endLookahead}${endAnchor}`;
  } else {
    patternSource = `(?<![0-9A-Za-z.])(?:v(?=\\d))?${versionBody}${endLookahead}${endAnchor}`;
  }

  return trimmed.match(new RegExp(patternSource))?.[1];
}
