/**
 * linuxChildIsolation.ts —— Linux 下引擎/终端/受管浏览器子进程的 cgroup 隔离与内存封顶。
 *
 * 为什么仅有主进程 `app-cyberslots-.scope.d` 的 `OOMPolicy=continue` 还不够：
 *   1. 如果引擎/AI 工具子进程（例如把整段视频读进 numpy 数组的 python 脚本）留在主应用的
 *      `app-cyberslots-<pid>.scope` 里且没有单独的 `MemoryMax` / `MemorySwapMax`，它仍会把
 *      整机物理内存和 8GB swap 全部吃光，拖卡整台电脑，甚至让系统 OOM 错杀内置浏览器或主程序；
 *   2. 只有当每个托管子进程（及其派生的工具孙进程树）被放进独立的 systemd transient scope
 *      （挂在共享上限 `app-cyberslots-engines.slice` 下），且每个 scope 具备：
 *        - `OOMPolicy=continue`（`memory.oom.group=0` 默认值）：触发 cgroup OOM 时内核只杀该
 *          scope 里吃内存最大的元凶进程（例如 `python`），引擎宿主本身（`omp`/`claude`/
 *          `opencode`）与 CyberSlots 主程序及所有其他会话完全存活；
 *        - `MemoryMax` + 受控 `MemorySwapMax`（按宿主物理内存比例自适应，亦可用
 *          `CS_ENGINE_MEMORY_MAX_MB` 覆盖或设为 `0` 关闭封顶）：失控子进程触顶即被内核精确
 *          拦截，绝不把整台主机拖进 swap 假死；
 *        - `oom_score_adj`（温和抬高 +150/+200）：万一发生全局系统 OOM，内核优先清理引擎子进程
 *          树，保护桌面应用主界面；
 *   3. 通过 D-Bus `org.freedesktop.systemd1.Manager.StartTransientUnit`（`busctl --user`）在
 *      `spawn()` 拿到 PID 后异步迁入独立 cgroup scope：
 *        - **零侵入现有 spawn 契约**：不包裹命令行、不展开 `$VAR`、不污染 `stderr`、不改变
 *          `pid` / `ppid` / `pgid`（`hostOrphanSweep`、`processTree`、`diagnostics` 与 `node-pty`
 *          全部原样工作）；
 *        - **完全异步非阻塞、失败可降级**：无 systemd / 无 D-Bus / 进程瞬退均不抛出、不阻断启动。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { totalmem } from 'node:os';

import { harnessEnabled, harnessProfileDirOf } from '../devHarness/isolationPolicy';

import { log } from '../log/logger';

export type LinuxChildIsolationKind =
  | 'engine-session'
  | 'engine-host'
  | 'terminal'
  | 'browser'
  | 'sidecar';

export interface IsolateLinuxChildOptions {
  pid: number | undefined;
  kind: LinuxChildIsolationKind;
  /** 短标识（如 `omp` / `claude` / `opencode`），仅用于 unit 命名与日志。 */
  tag?: string;
}

export interface MemoryCaps {
  memoryMaxBytes: number | null;
  memorySwapMaxBytes: number | null;
  sliceMemoryMaxBytes: number | null;
  sliceMemorySwapMaxBytes: number | null;
  oomScoreAdj: number;
}

export type IsolateLinuxChildResult =
  | { status: 'skipped'; reason: 'non-linux' | 'test-env' | 'invalid-pid' | 'systemd-unavailable' }
  | { status: 'isolated'; unitName: string; caps: MemoryCaps }
  | { status: 'degraded'; unitName: string; caps: MemoryCaps; reason: 'slice-caps-failed' | 'systemd-unavailable' }
  | { status: 'failed'; unitName: string; reason: 'child-exited' | 'dbus-error' };

export interface LinuxChildIsolationDeps {
  platform: NodeJS.Platform;
  isTestEnv: boolean;
  totalMemBytes: number;
  env: NodeJS.ProcessEnv;
  execCommand: (file: string, args: readonly string[], timeoutMs: number) => Promise<{ ok: boolean; stderr: string; code?: string }>;
  writeOomScoreAdj: (pid: number, scoreAdj: number) => Promise<void>;
  nextSeq: () => number;
}

export const ENGINE_SLICE_NAME = 'app-cyberslots-engines.slice';

export function resolveEngineSliceName(env: NodeJS.ProcessEnv = process.env): string {
  if (!harnessEnabled(env)) return ENGINE_SLICE_NAME;
  const profile = harnessProfileDirOf(env);
  const hash = createHash('sha1').update(profile || 'unconfigured').digest('hex').slice(0, 12);
  return `app-cyberslots-dev-${hash}-${process.pid}.slice`;
}

const SYSTEMD_CALL_TIMEOUT_MS = 3_000;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

interface KindCapProfile {
  ramRatio: number;
  swapRatio: number;
  minBytes: number;
  maxBytes: number;
  oomScoreAdj: number;
}

const KIND_PROFILES: Record<LinuxChildIsolationKind, KindCapProfile> = {
  'engine-session': { ramRatio: 0.35, swapRatio: 0.08, minBytes: 512 * MIB, maxBytes: 24 * GIB, oomScoreAdj: 200 },
  'engine-host': { ramRatio: 0.45, swapRatio: 0.10, minBytes: 768 * MIB, maxBytes: 32 * GIB, oomScoreAdj: 150 },
  terminal: { ramRatio: 0.45, swapRatio: 0.10, minBytes: 512 * MIB, maxBytes: 24 * GIB, oomScoreAdj: 200 },
  browser: { ramRatio: 0.30, swapRatio: 0.08, minBytes: 512 * MIB, maxBytes: 16 * GIB, oomScoreAdj: 200 },
  sidecar: { ramRatio: 0.20, swapRatio: 0.05, minBytes: 256 * MIB, maxBytes: 8 * GIB, oomScoreAdj: 200 },
};

function clampInt(value: number, min: number, max: number): number {
  const safeMax = Math.max(min, max);
  return Math.max(min, Math.min(safeMax, Math.floor(value)));
}

/**
 * 按主机物理内存与子进程角色计算 cgroup v2 内存上限、受控 swap 上限及 `oom_score_adj`。
 * 刻意不设 `MemoryHigh`：在受限 swap 下 `MemoryHigh` 会把进程打入内核 `D` 态节流睡眠，
 * 拖卡数十秒；直接设 `MemoryMax` + 有界 `MemorySwapMax` 能在触顶时由内核即时精准击杀元凶子进程。
 */
export function computeChildMemoryCaps(
  kind: LinuxChildIsolationKind,
  totalMemBytes: number,
  env: NodeJS.ProcessEnv = process.env,
): MemoryCaps {
  const profile = KIND_PROFILES[kind];
  const rawOverride = env.CS_ENGINE_MEMORY_MAX_MB?.trim();

  if (rawOverride !== undefined && rawOverride !== '') {
    const normalized = rawOverride.toLowerCase();
    if (normalized === '0' || normalized === 'off' || normalized === 'false' || normalized === 'unlimited') {
      return {
        memoryMaxBytes: null,
        memorySwapMaxBytes: null,
        sliceMemoryMaxBytes: null,
        sliceMemorySwapMaxBytes: null,
        oomScoreAdj: profile.oomScoreAdj,
      };
    }
    const parsedMb = Number(rawOverride);
    if (Number.isFinite(parsedMb) && parsedMb > 0) {
      const overrideBytes = Math.max(128 * MIB, Math.floor(parsedMb * MIB));
      const swapBytes = clampInt(overrideBytes * 0.25, 128 * MIB, 2 * GIB);
      const baseSlice = Number.isFinite(totalMemBytes) && totalMemBytes > 0
        ? clampInt(totalMemBytes * 0.70, Math.min(1024 * MIB, Math.floor(totalMemBytes * 0.85)), 48 * GIB)
        : overrideBytes;
      const baseSliceSwap = Number.isFinite(totalMemBytes) && totalMemBytes > 0
        ? clampInt(totalMemBytes * 0.15, 256 * MIB, 3 * GIB)
        : swapBytes;
      return {
        memoryMaxBytes: overrideBytes,
        memorySwapMaxBytes: swapBytes,
        sliceMemoryMaxBytes: Math.max(baseSlice, overrideBytes),
        sliceMemorySwapMaxBytes: Math.max(baseSliceSwap, swapBytes),
        oomScoreAdj: profile.oomScoreAdj,
      };
    }
  }

  if (!Number.isFinite(totalMemBytes) || totalMemBytes <= 0) {
    return {
      memoryMaxBytes: null,
      memorySwapMaxBytes: null,
      sliceMemoryMaxBytes: null,
      sliceMemorySwapMaxBytes: null,
      oomScoreAdj: profile.oomScoreAdj,
    };
  }

  const floorBytes = Math.min(profile.minBytes, Math.max(128 * MIB, Math.floor(totalMemBytes * 0.80)));
  const memoryMaxBytes = clampInt(totalMemBytes * profile.ramRatio, floorBytes, profile.maxBytes);
  const swapFloor = Math.min(128 * MIB, Math.max(32 * MIB, Math.floor(totalMemBytes * 0.05)));
  const memorySwapMaxBytes = clampInt(totalMemBytes * profile.swapRatio, swapFloor, 2 * GIB);
  const sliceFloor = Math.min(1024 * MIB, Math.max(256 * MIB, Math.floor(totalMemBytes * 0.85)));
  const sliceMemoryMaxBytes = clampInt(totalMemBytes * 0.70, sliceFloor, 48 * GIB);
  const sliceSwapFloor = Math.min(256 * MIB, Math.max(64 * MIB, Math.floor(totalMemBytes * 0.10)));
  const sliceMemorySwapMaxBytes = clampInt(totalMemBytes * 0.15, sliceSwapFloor, 3 * GIB);

  return {
    memoryMaxBytes,
    memorySwapMaxBytes,
    sliceMemoryMaxBytes,
    sliceMemorySwapMaxBytes,
    oomScoreAdj: profile.oomScoreAdj,
  };
}

function sanitizeUnitTag(rawTag: string | undefined, kind: LinuxChildIsolationKind): string {
  const cleaned = (rawTag ?? kind).toLowerCase().replace(/[^a-z0-9]/g, '');
  return (cleaned || kind.replace(/[^a-z0-9]/g, '')).slice(0, 24);
}

/** 构造安全的 transient scope 名称，确保符合 systemd unit 命名字符集且同 PID 不冲突。 */
export function buildChildScopeUnitName(
  kind: LinuxChildIsolationKind,
  pid: number,
  seq: number,
  tag?: string,
): string {
  const safeTag = sanitizeUnitTag(tag, kind);
  return `app-cyberslots-engine-${safeTag}-${pid}-${seq}.scope`;
}

/** 构造 `busctl --user call ... StartTransientUnit` 参数数组（无 shell、无命令解析）。 */
export function buildStartTransientScopeArgs(
  unitName: string,
  pid: number,
  caps: MemoryCaps,
  tag: string,
  sliceName = ENGINE_SLICE_NAME,
): string[] {
  const props: Array<[string, string, ...string[]]> = [
    ['PIDs', 'au', '1', String(pid)],
    ['Slice', 's', sliceName],
    ['OOMPolicy', 's', 'continue'],
    ['CollectMode', 's', 'inactive-or-failed'],
    ['MemoryAccounting', 'b', 'true'],
    ['Description', 's', `CyberSlots managed ${tag} (${pid})`],
  ];
  if (caps.memoryMaxBytes !== null) {
    props.push(['MemoryMax', 't', String(caps.memoryMaxBytes)]);
  }
  if (caps.memorySwapMaxBytes !== null) {
    props.push(['MemorySwapMax', 't', String(caps.memorySwapMaxBytes)]);
  }
  const flatProps: string[] = [];
  for (const prop of props) flatProps.push(...prop);
  return [
    '--user',
    'call',
    'org.freedesktop.systemd1',
    '/org/freedesktop/systemd1',
    'org.freedesktop.systemd1.Manager',
    'StartTransientUnit',
    'ssa(sv)a(sa(sv))',
    unitName,
    'replace',
    String(props.length),
    ...flatProps,
    '0',
  ];
}

function isHardSystemdUnavailable(code: string | undefined, stderr: string): boolean {
  if (code === 'ENOENT') return true;
  return /Failed to connect to (?:user scope )?bus|No medium found|Transport endpoint is not connected|System has not been booted with systemd/i.test(
    stderr,
  );
}

function isChildAlreadyGone(stderr: string): boolean {
  return /No such process|Unit .* already exists|not valid|PID \d+ does not exist/i.test(stderr);
}

/** 生成隔离管理器实例（状态内聚在实例内，便于生产单例与测试独立实例化）。 */
export function createLinuxChildIsolator(overrides: Partial<LinuxChildIsolationDeps> = {}) {
  let seq = 0;
  let systemdUnavailable = false;
  let unavailableLogged = false;
  let sliceCapsAppliedKey: string | undefined;
  let sliceCapsFailedKey: string | undefined;
  let slicePending: Promise<boolean> | undefined;

  const deps: LinuxChildIsolationDeps = {
    platform: process.platform,
    isTestEnv: Boolean(process.env.VITEST),
    totalMemBytes: totalmem(),
    env: process.env,
    execCommand: (file, args, timeoutMs) =>
      new Promise((resolve) => {
        execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', windowsHide: true }, (err, _stdout, stderr) => {
          if (!err) {
            resolve({ ok: true, stderr: (stderr ?? '').trim() });
            return;
          }
          const code = (err as NodeJS.ErrnoException).code;
          resolve({ ok: false, stderr: (stderr || err.message || '').trim(), ...(code ? { code } : {}) });
        });
      }),
    writeOomScoreAdj: async (pid, scoreAdj) => {
      try {
        await writeFile(`/proc/${pid}/oom_score_adj`, String(scoreAdj), 'utf8');
      } catch {
        /* 进程已退出或权限不允许时静默忽略，绝不影响子进程运行 */
      }
    },
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    ...overrides,
  };
  const harness = harnessEnabled(deps.env);
  const sliceName = resolveEngineSliceName(deps.env);

  async function ensureSliceCaps(caps: MemoryCaps): Promise<boolean> {
    if (caps.sliceMemoryMaxBytes === null) return true;
    const key = `${caps.sliceMemoryMaxBytes}:${caps.sliceMemorySwapMaxBytes ?? 'inf'}`;
    if (sliceCapsAppliedKey === key) return true;
    if (sliceCapsFailedKey === key) return false;
    if (slicePending) return slicePending;

    const props = [`MemoryMax=${caps.sliceMemoryMaxBytes}`];
    if (caps.sliceMemorySwapMaxBytes !== null) {
      props.push(`MemorySwapMax=${caps.sliceMemorySwapMaxBytes}`);
    }
    const run = deps
      .execCommand('systemctl', ['--user', 'set-property', '--runtime', sliceName, ...props], SYSTEMD_CALL_TIMEOUT_MS)
      .then((res) => {
        if (res.ok) {
          sliceCapsAppliedKey = key;
          sliceCapsFailedKey = undefined;
          return true;
        }
        if (isHardSystemdUnavailable(res.code, res.stderr)) {
          systemdUnavailable = true;
          if (!unavailableLogged) {
            unavailableLogged = true;
            log.info('platform.isolation', 'linux systemd user bus unavailable; child cgroup isolation disabled', {
              stderr: res.stderr,
            });
          }
        }
        sliceCapsFailedKey = key;
        return false;
      })
      .finally(() => {
        if (slicePending === run) slicePending = undefined;
      });
    slicePending = run;
    return run;
  }

  async function isolate(options: IsolateLinuxChildOptions): Promise<IsolateLinuxChildResult> {
    if (deps.platform !== 'linux') return { status: 'skipped', reason: 'non-linux' };
    if (deps.isTestEnv) return { status: 'skipped', reason: 'test-env' };
    const pid = options.pid;
    if (!pid || !Number.isInteger(pid) || pid <= 1) {
      return { status: 'skipped', reason: 'invalid-pid' };
    }

    const caps = computeChildMemoryCaps(options.kind, deps.totalMemBytes, deps.env);
    void deps.writeOomScoreAdj(pid, caps.oomScoreAdj);

    if (systemdUnavailable) {
      return { status: 'skipped', reason: 'systemd-unavailable' };
    }

    const sliceReady = await ensureSliceCaps(caps);
    if (!sliceReady && harness) {
      log.warn('platform.isolation', 'harness cgroup slice setup degraded', { sliceName, pid });
    }
    if (systemdUnavailable) {
      if (harness) return { status: 'degraded', unitName: sliceName, caps, reason: 'systemd-unavailable' };
      return { status: 'skipped', reason: 'systemd-unavailable' };
    }

    const tag = sanitizeUnitTag(options.tag, options.kind);
    const unitName = buildChildScopeUnitName(options.kind, pid, deps.nextSeq(), tag);
    const busctlArgs = buildStartTransientScopeArgs(unitName, pid, caps, tag, sliceName);
    const res = await deps.execCommand('busctl', busctlArgs, SYSTEMD_CALL_TIMEOUT_MS);
    if (res.ok) {
      log.debug('platform.isolation', 'child isolated into transient cgroup scope', {
        unitName,
        kind: options.kind,
        pid,
        memoryMaxMb: caps.memoryMaxBytes !== null ? Math.round(caps.memoryMaxBytes / MIB) : null,
        memorySwapMaxMb: caps.memorySwapMaxBytes !== null ? Math.round(caps.memorySwapMaxBytes / MIB) : null,
      });
      if (!sliceReady && harness) {
        return { status: 'degraded', unitName, caps, reason: 'slice-caps-failed' };
      }
      return { status: 'isolated', unitName, caps };
    }

    if (isHardSystemdUnavailable(res.code, res.stderr)) {
      systemdUnavailable = true;
      if (!unavailableLogged) {
        unavailableLogged = true;
        log.info('platform.isolation', 'linux busctl/systemd unavailable; child cgroup isolation disabled', {
          stderr: res.stderr,
        });
      }
      return { status: 'skipped', reason: 'systemd-unavailable' };
    }

    if (isChildAlreadyGone(res.stderr)) {
      return { status: 'failed', unitName, reason: 'child-exited' };
    }

    log.warn('platform.isolation', 'failed to isolate child into systemd scope', {
      unitName,
      kind: options.kind,
      pid,
      stderr: res.stderr,
    });
    return { status: 'failed', unitName, reason: 'dbus-error' };
  }

  return { isolate };
}

const defaultIsolator = createLinuxChildIsolator();

/**
 * 生产入口：在 Linux 上将已 spawn 的子进程异步迁入独立的 systemd cgroup scope 并设内存上限。
 * 绝不抛错、绝不阻塞调用方；非 Linux 或单测环境空操作。
 */
export function isolateLinuxChildProcess(options: IsolateLinuxChildOptions): Promise<IsolateLinuxChildResult> {
  return defaultIsolator.isolate(options).catch((err) => {
    log.warn('platform.isolation', 'unexpected error isolating child process', { kind: options.kind, pid: options.pid }, err);
    return { status: 'failed', unitName: '', reason: 'dbus-error' };
  });
}
