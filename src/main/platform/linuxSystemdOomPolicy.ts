/**
 * linuxSystemdOomPolicy.ts —— Linux systemd 用户态 scope/service 防子进程 OOM 连坐自愈。
 *
 * 背景（2026-12-07 真实线上事故）：
 *   在 Ubuntu/Debian/Fedora 等 systemd 桌面环境下，通过应用菜单 / 文件管理器启动的
 *   CyberSlots 会被放入临时用户态 scope（如 `app-cyberslots-<pid>.scope`、
 *   `app-gnome-cyberslots-<pid>.scope` 或 KDE `app-cyberslots@<id>.service`）。
 *   systemd 默认 `OOMPolicy=stop` + `KillMode=control-group`：只要 CyberSlots 下属的任意
 *   引擎或 AI 工具子进程（例如某段 python/编译脚本）触发内核 OOM Killer，systemd 就会判定
 *   整个 unit 发生 OOM，并立刻向 scope 内全部进程群发 SIGTERM（90s 后 SIGKILL），导致
 *   整个 CyberSlots 主程序和所有其他正常会话被「连坐」强杀。
 *
 * 解法：
 *   - 运行时 `systemctl --user set-property <scope> OOMPolicy=continue` 不被 systemd 支持
 *     （`OOMPolicy` 只在 unit 创建期读取），因此必须在 `$XDG_CONFIG_HOME/systemd/user/`
 *     下为 CyberSlots 专属前缀落盘 drop-in（如 `app-cyberslots-.scope.d/90-cyberslots-oom-policy.conf`）
 *     并执行一次 `systemctl --user daemon-reload`，自下次桌面启动起对所有新创建的
 *     CyberSlots scope 持久生效。
 *
 * 四条安全红线：
 *   1. 仅在 Linux 打包态运行（开发模式与非 Linux 一律不触碰系统配置）；
 *   2. 严格白名单匹配 `/proc/self/cgroup` 中的 CyberSlots 专属用户态 `app-*cyberslots*`
 *      unit，绝不写通用 `app-.scope.d` 或终端/其它应用的 drop-in，防波及无关程序；
 *   3. 幂等且零常驻开销：已落盘且内容一致时直接返回、不拉起 `systemctl`；目标文件若非
 *      本模块托管（缺托管标记）绝不覆盖用户手写配置；当前 unit 已被系统/用户配置为
 *      `OOMPolicy=continue` 时不重复写入；
 *   4. 全部步骤异步非阻塞，任何失败只记日志，绝不阻断应用启动。
 */

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { app } from 'electron';

import { cutText } from '@shared/text';
import { log } from '../log/logger';
import { writeFileAtomicSync } from '../util/atomicFile';

export const OOM_POLICY_DROPIN_FILE = '90-cyberslots-oom-policy.conf';
export const OOM_POLICY_MANAGED_MARKER = '# Managed by CyberSlots (linuxSystemdOomPolicy)';

const SYSTEMCTL_SHOW_TIMEOUT_MS = 3_000;
const SYSTEMCTL_RELOAD_TIMEOUT_MS = 5_000;
const SAFE_UNIT_NAME_RE = /^[A-Za-z0-9_.@\\:-]+$/;
/**
 * Chromium 在 `app.whenReady()` 之后才会异步经 D-Bus `StartTransientUnit` 把进程迁入
 * `app-cyberslots-<pid>.scope`（实测晚于 `logger ready` 12–22ms，高负载下可能更久）。
 * 因此首探未命中 CyberSlots unit 时做有界异步退避重探（累计 ~2.8s），绝不阻断启动。
 */
export const DEFAULT_CGROUP_RETRY_DELAYS_MS: readonly number[] = [50, 150, 350, 750, 1_500];

export interface SystemdUserUnitTarget {
  /** 当前进程所属的完整用户态 systemd unit 名（如 `app-cyberslots-2868351.scope`）。 */
  unitName: string;
  kind: 'scope' | 'service';
  section: 'Scope' | 'Service';
  /** `$XDG_CONFIG_HOME/systemd/user/` 下的前缀 drop-in 目录名（如 `app-cyberslots-.scope.d`）。 */
  dropInDirName: string;
}

export type EnsureOomPolicyResult =
  | {
      status: 'skipped';
      reason:
        | 'non-linux'
        | 'unpackaged'
        | 'no-cgroup'
        | 'not-cyberslots-unit'
        | 'user-managed'
        | 'systemctl-unavailable';
      unit?: string;
      file?: string;
    }
  | {
      status: 'unchanged';
      reason: 'already-present' | 'already-effective';
      unit: string;
      file?: string;
    }
  | {
      status: 'installed';
      unit: string;
      file: string;
      previousPolicy: string;
      reloaded: boolean;
    }
  | {
      status: 'failed';
      reason: 'write-failed';
      unit: string;
      file: string;
    };

export interface EnsureLinuxSystemdOomPolicyDeps {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  appDataDir: string;
  readCgroup: () => string | null;
  readFile: (path: string) => string | null;
  writeFileAtomic: (path: string, content: string) => void;
  queryOomPolicy: (unitName: string) => Promise<string | null>;
  daemonReload: () => Promise<boolean>;
  retryDelaysMs?: readonly number[];
  delay?: (ms: number) => Promise<void>;
}

/**
 * 判别 `-` 分段中是否包含独立词边界的 `cyberslots` 标识。
 * 覆盖 `cyberslots` / `CyberSlots` / `com.cyberslots.desktop` / `com.cyberslots\x2ddesktop`，
 * 排除 `mycyberslots` 等无关子串。
 */
function isCyberSlotsUnitSegment(segment: string): boolean {
  return /(?:^|[._\\]|\\x2d)cyberslots(?:$|[._\\])/i.test(segment);
}

/** 从 `/proc/self/cgroup` 文本提取当前进程的 systemd cgroup 路径（优先 cgroup v2 `0::`）。 */
function extractSystemdCgroupPath(cgroupText: string): string | null {
  let v1Fallback: string | null = null;
  for (const rawLine of cgroupText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const firstColon = line.indexOf(':');
    if (firstColon < 0) continue;
    const secondColon = line.indexOf(':', firstColon + 1);
    if (secondColon < 0) continue;
    const controllers = line.slice(firstColon + 1, secondColon);
    const path = line.slice(secondColon + 1);
    if (!path.startsWith('/')) continue;
    if (line.startsWith('0::')) return path;
    if (controllers === 'name=systemd' && v1Fallback === null) v1Fallback = path;
  }
  return v1Fallback;
}

/**
 * 解析 `/proc/self/cgroup`，仅当当前进程位于用户态 systemd 管理的 CyberSlots 专属
 * `app-*cyberslots*.scope` 或 `app-*cyberslots*@*.service` 时返回目标 drop-in 信息；
 * 其它一切（终端 scope、通用 slice、系统级服务、其它应用、畸形路径）一律返回 null。
 */
export function parseLinuxSystemdUserUnit(cgroupText: string): SystemdUserUnitTarget | null {
  const cgroupPath = extractSystemdCgroupPath(cgroupText);
  if (!cgroupPath) return null;
  const userMatch = /\/user@\d+\.service\/(.+)$/.exec(cgroupPath);
  if (!userMatch) return null;

  const userPath = userMatch[1];
  if (!userPath) return null;

  const segments = userPath.split('/').filter(Boolean);
  const unitName = segments[segments.length - 1];
  if (!unitName || unitName.includes('..') || !SAFE_UNIT_NAME_RE.test(unitName)) return null;

  if (unitName.endsWith('.scope')) {
    const stem = unitName.slice(0, -'.scope'.length);
    if (!stem || stem.includes('@')) return null;
    const parts = stem.split('-');
    if (parts[0] !== 'app') return null;
    let csIdx = -1;
    for (let i = 1; i < parts.length; i += 1) {
      const part = parts[i];
      if (part && isCyberSlotsUnitSegment(part)) csIdx = i;
    }
    if (csIdx < 1) return null;
    const prefix = parts.slice(0, csIdx + 1).join('-');
    const dropInDirName = csIdx < parts.length - 1 ? `${prefix}-.scope.d` : `${stem}.scope.d`;
    return { unitName, kind: 'scope', section: 'Scope', dropInDirName };
  }

  if (unitName.endsWith('.service')) {
    const stem = unitName.slice(0, -'.service'.length);
    const atIdx = stem.indexOf('@');
    if (atIdx <= 0) return null;
    const templatePrefix = stem.slice(0, atIdx);
    const instance = stem.slice(atIdx + 1);
    if (!instance || instance.includes('@')) return null;
    const parts = templatePrefix.split('-');
    if (parts[0] !== 'app') return null;
    if (!parts.slice(1).some(isCyberSlotsUnitSegment)) return null;
    return {
      unitName,
      kind: 'service',
      section: 'Service',
      dropInDirName: `${templatePrefix}@.service.d`,
    };
  }

  return null;
}

/** 生成托管 drop-in 正文（含托管标记，用于后续幂等核对与保护用户自写文件）。 */
export function buildSystemdOomPolicyDropIn(section: 'Scope' | 'Service'): string {
  return [
    OOM_POLICY_MANAGED_MARKER,
    '# Prevent a single OOM-killed engine/tool child process from causing systemd',
    '# (default OOMPolicy=stop) to terminate the entire CyberSlots desktop app.',
    `[${section}]`,
    'OOMPolicy=continue',
    '',
  ].join('\n');
}

function runSystemctl(args: readonly string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'systemctl',
      args,
      { timeout: timeoutMs, encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

function safeReadText(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function tryEnsureLinuxSystemdOomPolicyOnce(
  deps: EnsureLinuxSystemdOomPolicyDeps,
): Promise<{
  result: EnsureOomPolicyResult;
  retryable: boolean;
  cgroupPath?: string | null;
}> {
  const cgroup = deps.readCgroup();
  if (!cgroup) {
    return { result: { status: 'skipped', reason: 'no-cgroup' }, retryable: true };
  }

  const target = parseLinuxSystemdUserUnit(cgroup);
  if (!target) {
    return {
      result: { status: 'skipped', reason: 'not-cyberslots-unit' },
      retryable: true,
      cgroupPath: extractSystemdCgroupPath(cgroup),
    };
  }

  const file = join(deps.appDataDir, 'systemd', 'user', target.dropInDirName, OOM_POLICY_DROPIN_FILE);
  const want = buildSystemdOomPolicyDropIn(target.section);
  const existing = deps.readFile(file);
  if (existing !== null) {
    if (existing === want) {
      return {
        result: { status: 'unchanged', reason: 'already-present', unit: target.unitName, file },
        retryable: false,
      };
    }
    if (!existing.includes(OOM_POLICY_MANAGED_MARKER)) {
      log.info('app.startup', 'linux systemd OOMPolicy drop-in is user-managed; skipping overwrite', {
        unit: target.unitName,
        file,
      });
      return {
        result: { status: 'skipped', reason: 'user-managed', unit: target.unitName, file },
        retryable: false,
      };
    }
  }

  const currentPolicy = await deps.queryOomPolicy(target.unitName);
  if (currentPolicy === null) {
    return {
      result: { status: 'skipped', reason: 'systemctl-unavailable', unit: target.unitName },
      retryable: true,
    };
  }
  if (currentPolicy === 'continue') {
    return {
      result: { status: 'unchanged', reason: 'already-effective', unit: target.unitName },
      retryable: false,
    };
  }

  try {
    deps.writeFileAtomic(file, want);
  } catch (err) {
    log.warn('app.startup', 'linux systemd OOMPolicy drop-in write failed', { unit: target.unitName, file }, err);
    return {
      result: { status: 'failed', reason: 'write-failed', unit: target.unitName, file },
      retryable: false,
    };
  }

  const reloaded = await deps.daemonReload();
  if (reloaded) {
    log.info(
      'app.startup',
      'linux systemd OOMPolicy=continue drop-in installed (effective on next launch)',
      { unit: target.unitName, file, previousPolicy: currentPolicy },
    );
  } else {
    log.warn(
      'app.startup',
      'linux systemd OOMPolicy=continue drop-in written but daemon-reload failed',
      { unit: target.unitName, file, previousPolicy: currentPolicy },
    );
  }
  return {
    result: { status: 'installed', unit: target.unitName, file, previousPolicy: currentPolicy, reloaded },
    retryable: false,
  };
}

/** 可注入依赖的核心对账实现（供单测在无真实 systemd 环境与临时目录下逐出口覆盖）。 */
export async function ensureLinuxSystemdOomPolicyWithDeps(
  deps: EnsureLinuxSystemdOomPolicyDeps,
): Promise<EnsureOomPolicyResult> {
  if (deps.platform !== 'linux') return { status: 'skipped', reason: 'non-linux' };
  if (!deps.isPackaged) return { status: 'skipped', reason: 'unpackaged' };

  const retryDelays = deps.retryDelaysMs ?? DEFAULT_CGROUP_RETRY_DELAYS_MS;
  const delay = deps.delay ?? defaultDelay;

  let attempt = await tryEnsureLinuxSystemdOomPolicyOnce(deps);
  for (const waitMs of retryDelays) {
    if (!attempt.retryable) break;
    await delay(waitMs);
    attempt = await tryEnsureLinuxSystemdOomPolicyOnce(deps);
  }

  const { result } = attempt;
  if (result.status === 'unchanged') {
    log.info('app.startup', 'linux systemd OOMPolicy already configured', {
      reason: result.reason,
      unit: result.unit,
      ...(result.file ? { file: result.file } : {}),
    });
  } else if (result.status === 'skipped' && result.reason === 'systemctl-unavailable') {
    log.warn('app.startup', 'linux systemd OOMPolicy skipped: systemctl unavailable', {
      unit: result.unit,
    });
  } else if (result.status === 'skipped' && (result.reason === 'no-cgroup' || result.reason === 'not-cyberslots-unit')) {
    log.info('app.startup', 'linux systemd OOMPolicy skipped', {
      reason: result.reason,
      ...(attempt.cgroupPath ? { cgroupPath: cutText(attempt.cgroupPath, 180) } : {}),
    });
  }
  return result;
}

/**
 * 生产入口：启动期幂等确保当前 Linux systemd 用户态 CyberSlots unit 具备
 * `OOMPolicy=continue` 前缀 drop-in，防子进程 OOM 连坐杀掉整个应用。
 */
export function ensureLinuxSystemdOomPolicy(): Promise<EnsureOomPolicyResult> {
  if (process.platform !== 'linux' || !app.isPackaged) {
    return Promise.resolve({
      status: 'skipped',
      reason: process.platform !== 'linux' ? 'non-linux' : 'unpackaged',
    });
  }
  return ensureLinuxSystemdOomPolicyWithDeps({
    platform: process.platform,
    isPackaged: app.isPackaged,
    appDataDir: app.getPath('appData'),
    readCgroup: () => safeReadText('/proc/self/cgroup'),
    readFile: safeReadText,
    writeFileAtomic: (filePath, content) => {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileAtomicSync(filePath, content);
    },
    queryOomPolicy: (unitName) =>
      runSystemctl(['--user', 'show', unitName, '--property=OOMPolicy', '--value'], SYSTEMCTL_SHOW_TIMEOUT_MS),
    daemonReload: async () => (await runSystemctl(['--user', 'daemon-reload'], SYSTEMCTL_RELOAD_TIMEOUT_MS)) !== null,
  });
}
