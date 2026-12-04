/**
 * processIdentity — 进程身份与「安全终止」的平台层唯一真源。
 *
 * 原实现在 `engine/dsh/dshHostRegistry`（dsh 宿主台账）；引擎共享宿主（kimi /
 * opencode）的存量清扫也需要同一套原语，故原样下沉到平台层：
 *  - `alive` / `identity`：以「pid + 启动时间身份」判定同一进程，PID 复用不会
 *    被误认成原进程（Linux 读 `/proc/<pid>/stat` 的 starttime，Windows 读
 *    CreationDate，其它 POSIX 读 `ps -o lstart=`）。
 *  - `terminate`：先复核身份再发信号，SIGTERM 后每 100ms 复核，宽限期到点仍
 *    存活且身份未漂移才升级 SIGKILL。
 *
 * 组杀语义（契约 133 / R-02）：POSIX 的 `kill(-pid)` 只在**目标自身是进程组
 * 组长**（`pgrp === pid`）时命中它那一组；否则内核直接 ESRCH，必须回退单杀。
 * 因此 `terminate` 的 `group` 默认 true（dsh 的托管 spawn 是 `detached: true`，
 * 子进程即组长），存量清扫一律传 `{ group: false }` —— 绝不组杀。
 */

import { execFile, execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

/** 延迟获取 promisify(execFile)，避免单测仅 mock `spawn` 时模块顶层加载即炸。 */
function getExecFileAsync() {
  return promisify(execFile);
}

/** SIGTERM 与 SIGKILL 之间的宽限期。 */
export const TERMINATE_GRACE_MS = 3_000;
/** 等待进程退出的上限；超时视为未能安全终止（抛错，调用方自行降级）。 */
export const TERMINATE_TIMEOUT_MS = 10_000;

/** 同步读取 macOS `lstart` 身份，供启动清扫等不能 await 的平台调用点复用。 */
export function readDarwinProcessIdentitySync(pid: number, timeoutMs = 2_000): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8',
      timeout: Math.max(1, Math.min(2_000, timeoutMs)),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C' },
    });
    const normalized = out.trim().replace(/\s+/g, ' ');
    if (/\s+Z\S*$/i.test(normalized)) return `zombie:${pid}`;
    const created = normalized.replace(/\s+\S+$/, '');
    return created ? `ps:${created}` : undefined;
  } catch {
    return undefined;
  }
}

export interface TerminateOptions {
  /**
   * POSIX 组杀开关：
   *  - `true`（默认）：先对 `-pid` 整组发信号，ESRCH（目标不是组长）回退单杀；
   *  - `false`：只杀 `pid` 本身 —— 存量清扫必须用它（组可能混有用户进程）。
   * Windows 恒为 `taskkill /T /F`（整棵树），不受此开关影响。
   */
  group?: boolean;
}

/** 进程是否存活。EPERM 说明进程存在但无权限发信号 → 视为存活（保守）。 */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM';
  }
}

/** 进程启动身份。读不到（进程不存在 / 权限 / 命令超时）返回 undefined。 */
export async function identity(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const fields = close < 0 ? [] : stat.slice(close + 2).split(' ');
      if (fields[0]?.startsWith('Z')) return `zombie:${pid}`;
      const startTicks = fields[19];
      return startTicks ? `linux:${startTicks}` : undefined;
    }
    if (process.platform === 'win32') {
      const { stdout } = await getExecFileAsync()('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString("o")`,
      ], { windowsHide: true, encoding: 'utf8', timeout: 5_000 });
      const created = stdout.trim();
      return created ? `win32:${created}` : undefined;
    }
    const psBin = process.platform === 'darwin' ? '/bin/ps' : 'ps';
    const { stdout } = await getExecFileAsync()(psBin, ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, LC_ALL: 'C' },
    });
    const normalized = stdout.trim().replace(/\s+/g, ' ');
    if (/\s+Z\S*$/i.test(normalized)) return `zombie:${pid}`;
    const created = normalized.replace(/\s+\S+$/, '');
    return created ? `ps:${created}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 等待进程退出；宽限期到点仍存活且身份未漂移则 SIGKILL。
 *
 * 身份漂移（PID 被复用）→ 立即返回；身份读不到 → 不升级，继续等待直至超时抛错，
 * 绝不把「暂时无法证明」误报成「已经安全退出」。
 */
export async function waitExit(
  pid: number,
  expectedIdentity: string,
  opts: TerminateOptions = {},
): Promise<void> {
  const group = opts.group ?? true;
  const deadline = Date.now() + TERMINATE_TIMEOUT_MS;
  let killAfter = Date.now() + TERMINATE_GRACE_MS;
  while (Date.now() < deadline) {
    if (!alive(pid)) return;
    const current = await identity(pid);
    if (current === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    if (current !== expectedIdentity) return;
    if (process.platform !== 'win32' && Date.now() >= killAfter) {
      if (group) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
        }
      } else {
        try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
      }
      killAfter = Number.POSITIVE_INFINITY;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`process ${pid} did not exit within ${TERMINATE_TIMEOUT_MS}ms`);
}

/**
 * 安全终止单个进程：复核身份 → SIGTERM → 100ms 轮询 → 宽限到期仍活且身份
 * 一致才 SIGKILL（见 `waitExit`）。
 *
 * `group` 默认 true（dsh 现状）；`{ group: false }` 只杀单进程。
 */
export async function terminate(
  pid: number,
  expectedIdentity: string,
  opts: TerminateOptions = {},
): Promise<void> {
  const group = opts.group ?? true;
  if (!alive(pid)) return;
  const current = await identity(pid);
  if (current !== expectedIdentity) {
    if (current === undefined) throw new Error(`process ${pid} identity is unavailable`);
    return;
  }
  if (process.platform === 'win32') {
    try {
      await getExecFileAsync()('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } catch (err) {
      if (alive(pid)) throw err;
    }
  } else if (group) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
    }
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
  }
  await waitExit(pid, expectedIdentity, { group });
}
