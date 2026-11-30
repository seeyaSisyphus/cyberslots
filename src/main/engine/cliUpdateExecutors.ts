/**
 * cliUpdateExecutors —— 引擎 CLI 升级执行器（vendor 自带更新器、可续传直连、npm 安装）与回滚实现。
 * 从 engineCliUpdate.ts 抽出。
 */
import { chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, openSync, readSync, rmSync, statSync } from 'node:fs';

import type { EngineCliUpdatePhase, EngineCliUpdatePlan, EngineId } from '@shared/types';
import { sanitizeEngineUpdateRegistry } from '@shared/engineDefaults';
import { L } from '../i18n';
import { log } from '../log/logger';
import { newestNpmDebugLog, npmLaunch, npmRegistry, selfSpawnEnv } from './cliUpdateDiscovery';
import { isConfinedBackupPath, isSafeNativeBinaryTarget } from './cliUpdateHistory';
import { npmAllowScripts, npmInstallTarget } from './cliUpdatePlan';
import {
  aborters,
  cancelledEngines,
  DEFAULT_SELF_UPDATE_TIMEOUT_MS,
  emitProgress,
  FAILURE_TAIL_CHARS,
  FAILURE_TAIL_LINES,
  NPM_INSTALL_STALL_TIMEOUT_MS,
  NPM_INSTALL_TIMEOUT_MS,
  SELF_ROLLBACK_UNSUPPORTED,
  STALE_ARTIFACT_MS,
  type DirectOutcome,
  type DirectPlan,
  type EngineCliExec,
  type NpmInstallRun,
  type NpmUpdatePlan,
  type RollbackPatch,
} from './cliUpdateState';
import { statFileIdentity } from './cliVersionProbe';
import {
  adoptVendorTemp,
  backupPathFor,
  downloadWithResume,
  installDownloadedBinary,
  listUpdateArtifacts,
  moveFileWithRetry,
  partPathFor,
  probeDownloadSpeed,
  pruneTimestampedBackups,
  removeUpdateArtifacts,
  resolveReleaseAsset,
  type ReleaseAsset,
} from './engineResumableDownload';
import { enginePlugin } from './plugins';
import { spawnProbe, spawnProbeWithProgress, type SpawnProbeProgressResult } from './spawnProbe';

export function tail(text: string, n: number): string {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '\n');
  const lines = clean.trim().split(/\n/).filter(Boolean);
  const joined = lines.slice(Math.max(0, lines.length - n)).join('\n');
  return joined.length > FAILURE_TAIL_CHARS ? joined.slice(-FAILURE_TAIL_CHARS) : joined;
}

export async function adoptVendorTempFor(dp: DirectPlan, since: number): Promise<void> {
  const adopted = adoptVendorTemp(dp.targetPath, since, dp.asset.size);
  if (!adopted) return;
  try {
    const adoptedSize = statSync(adopted).size;
    const existingSize = existsSync(dp.partPath) ? statSync(dp.partPath).size : 0;
    if (adoptedSize <= existingSize) return;
    removeUpdateArtifacts([dp.partPath]);
    await moveFileWithRetry(adopted, dp.partPath);
    log.info('engine.update', 'adopted vendor updater temp file for resume', { bytes: adoptedSize });
  } catch (err) {
    log.warn('engine.update', 'failed to adopt vendor updater temp file', undefined, err);
  }
}

function vendorTempBytes(target: string, since: number): number {
  let max = 0;
  for (const p of listUpdateArtifacts(target)) {
    if (!p.endsWith('.new')) continue;
    try {
      const st = statSync(p);
      if (st.isFile() && st.mtimeMs >= since - 1_000) max = Math.max(max, st.size);
    } catch {
      /* 并发删除/重命名 */
    }
  }
  return max;
}

export function phaseFromUpdaterLine(line: string): EngineCliUpdatePhase | undefined {
  const text = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (/^Downloading\b/i.test(text)) return 'downloading';
  if (/^Verified\s+sha256:/i.test(text)) return 'verifying';
  if (/^Installing update/i.test(text)) return 'installing';
  return undefined;
}

export function spawnSelfUpdate(
  engine: EngineId,
  exec: EngineCliExec,
  opts: { totalBytes?: number; onChild?: (kill: () => void) => void },
): Promise<{ res: SpawnProbeProgressResult; partialBytes: number }> {
  const target = exec.command;
  const startedAt = Date.now();
  let lastBytes = 0;
  let lastAt = Date.now();
  let bytesPerSec = 0;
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

function isPlainNativeBinary(exec: EngineCliExec): boolean {
  if (exec.shell) return false;
  const p = exec.command;
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isFile()) return false;
  if (/\.(cmd|bat|ps1|sh)$/i.test(p)) return false;
  if (process.platform === 'win32' && !/\.exe$/i.test(p)) return false;
  if (st.size < 1_000_000) return false;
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

let backupSeq = 0;

/** 独立副本复制：优先 CoW clone（APFS/Btrfs/XFS 零空间瞬时），不支持则常规复制。
 *  绝不用硬链接：外部更新器若原地写（O_TRUNC）会同时破坏共享 inode 的备份，
 *  且 POSIX rename(2) 对同 inode 硬链接是静默 no-op。 */
function copyFileIndependent(src: string, dest: string): void {
  try {
    copyFileSync(src, dest, fsConstants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dest);
  }
}

export interface NativePreBackup {
  backupPath: string;
  targetIdentity: string | undefined;
}

/**
 * 原生单二进制升级前的独立备份：仅对普通本地可执行文件（非脚本/软链）生效，
 * 备份失败绝不阻断升级；成功时返回实际备份路径与升级前文件身份（用于失败时判定目标是否被动过）。
 */
export function backupNativeBinaryIfPlain(
  exec: EngineCliExec,
  fromVersion: string | undefined,
): NativePreBackup | undefined {
  if (!fromVersion || !isPlainNativeBinary(exec)) return undefined;
  const targetPath = exec.command;
  const targetIdentity = statFileIdentity(targetPath);
  const preferred = backupPathFor(targetPath, fromVersion);
  const dest = existsSync(preferred) ? `${preferred}.${Date.now()}-${++backupSeq}` : preferred;
  try {
    copyFileIndependent(targetPath, dest);
    return { backupPath: dest, targetIdentity };
  } catch {
    return undefined;
  }
}

/** 安全清理未消费的临时/预备份文件（如取消、无新版、或回退直连前清理重复预备份）。 */
export function cleanupUnusedBackup(backupPath: string | undefined): void {
  if (!backupPath) return;
  try {
    rmSync(backupPath, { force: true });
  } catch {
    /* 清理失败不影响主流程 */
  }
}

/** 清理本模块创建的旧带时间戳原生备份，保留最新 N 份。 */
export function pruneNativeBackups(targetPath: string, keep = 2): void {
  if (typeof pruneTimestampedBackups === 'function') pruneTimestampedBackups(targetPath, keep);
}

/**
 * 从本地 `.bak` 恢复原生单二进制：校验目标非软链/脚本且备份路径严格受限于同目录，
 * 先独立复制到临时文件再原子 rename 覆盖目标（替换失败时原备份完好无损、可重试）。
 */
export async function restoreNativeBinaryBackup(
  targetPath: string,
  backupPath: string,
  expectedVersion?: string,
): Promise<void> {
  if (!isSafeNativeBinaryTarget(targetPath)) {
    throw new Error(`refusing to overwrite non-plain native target: ${targetPath}`);
  }
  if (!isConfinedBackupPath(targetPath, backupPath, expectedVersion)) {
    throw new Error(`backup path rejected or missing: ${backupPath}`);
  }
  const stagePath = `${targetPath}.rollback-${process.pid}-${Date.now()}-${++backupSeq}.tmp`;
  try {
    copyFileIndependent(backupPath, stagePath);
    await moveFileWithRetry(stagePath, targetPath);
    if (process.platform !== 'win32') {
      try {
        chmodSync(targetPath, 0o755);
      } catch {
        /* 权限位失败不阻断 */
      }
    }
  } catch (err) {
    try {
      rmSync(stagePath, { force: true });
    } catch {
      /* 忽略临时文件清理错误 */
    }
    throw err;
  }
}

export function cleanStaleArtifacts(target: string): void {
  const stale: string[] = [];
  for (const p of listUpdateArtifacts(target)) {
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

export async function buildDirectPlan(
  engine: EngineId,
  plan: EngineCliUpdatePlan,
  exec: EngineCliExec,
  opts: { force?: boolean; out?: { asset?: ReleaseAsset } } = {},
): Promise<DirectPlan | undefined> {
  const resumable = enginePlugin(engine)?.cliSpec?.selfUpdater?.resumable;
  if (!resumable) return undefined;
  if (!isPlainNativeBinary(exec)) return undefined;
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

  if (opts.out) opts.out.asset = asset;
  const targetPath = exec.command;
  const partPath = partPathFor(targetPath, asset.version);
  const backupPath = backupPathFor(targetPath, plan.from);

  try {
    if (existsSync(partPath) && statSync(partPath).size > 0) {
      return { asset, targetPath, partPath, backupPath, fromVersion: plan.from };
    }
  } catch {
    /* 继续测速 */
  }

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

export async function runDirectDownload(engine: EngineId, dp: DirectPlan): Promise<DirectOutcome> {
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
    const installed = await installDownloadedBinary({
      targetPath: dp.targetPath,
      partPath: dp.partPath,
      backupPath: dp.backupPath,
      verify: async (installedPath) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const probe = await spawnProbe({ command: installedPath, args: ['--version'] }, 60_000);
          if (probe.status === 0) return true;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 1_000));
        }
        return false;
      },
    });
    return { ok: true, ...(installed?.backupPath ? { backupPath: installed.backupPath } : {}) };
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
    const rolledBack = /installed binary failed verification/.test(raw);
    return {
      ok: false,
      code: cancelled ? 'cancelled' : 'download-failed',
      message,
      resumable: partialBytes > 0,
      partialBytes,
      totalBytes: dp.asset.size,
      ...(rolledBack ? { rolledBack: true } : {}),
    };
  } finally {
    aborters.delete(engine);
  }
}

export function spawnNpmInstall(
  plan: NpmUpdatePlan,
  target = npmInstallTarget(enginePlugin(plan.engine)?.cliSpec, plan.to),
): Promise<NpmInstallRun> {
  const overrideRegistry = sanitizeEngineUpdateRegistry(plan.registry);
  const registry = overrideRegistry || npmRegistry();
  const isOfficialRegistry = registry === 'https://registry.npmjs.org';
  const spec = enginePlugin(plan.engine)?.cliSpec;
  const args = [
    'install',
    '-g',
    '--prefix',
    plan.prefix,
    `--allow-scripts=${npmAllowScripts(plan.package, spec)}`,
    ...(overrideRegistry ? [`--registry=${overrideRegistry}`] : []),
    `${plan.package}@${target}`,
  ];
  const launch = npmLaunch(args, plan.prefix);

  if (!launch.viaNpmCli) {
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

  // npm 安装：停滞超时（而不是 5 分钟墙钟）。opencode 等平台二进制包要下几百 MB，
  // 镜像 400KB/s 时正常下载就要十几分钟；原先墙钟会在 4/5 处把正常下载杀掉再自动回滚。
  // 活动真源 = npm 自己写的 debug 日志字节增长量（非 TTY 下没有进度条输出）。
  const startedAt = Date.now();
  let lastBytes = 0;
  let lastAt = Date.now();
  let bytesPerSec = 0;
  return spawnProbeWithProgress(
    {
      command: launch.command,
      args: launch.args,
      ...(launch.env ? { env: launch.env } : {}),
    },
    {
      timeoutMs: NPM_INSTALL_TIMEOUT_MS,
      stallTimeoutMs: NPM_INSTALL_STALL_TIMEOUT_MS,
      onSpawn: (_child, kill) => aborters.set(plan.engine, kill),
      onTick: () => {
        const logFile = newestNpmDebugLog(startedAt);
        const bytes = logFile?.size ?? 0;
        if (bytes <= lastBytes) return false;
        const now = Date.now();
        const dt = (now - lastAt) / 1000;
        if (dt > 0.5) bytesPerSec = (bytes - lastBytes) / dt;
        lastBytes = bytes;
        lastAt = now;
        emitProgress(plan.engine, {
          phase: 'installing',
          via: 'npm',
          // 日志量（不是下载量）：只用于呈现「npm 仍在动」与速度，不画百分比。
          receivedBytes: bytes,
          bytesPerSec: bytesPerSec > 0 ? bytesPerSec : undefined,
        });
        return true;
      },
    },
  ).then((res) => {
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

async function rollbackSelfUpdate(
  engine: EngineId,
  targetPath: string,
  fromVersion: string | undefined,
  reason: string,
  opts?: { backupPath?: string; preTargetIdentity?: string },
): Promise<RollbackPatch> {
  // 若预备份由本次运行创建且目标二进制根本未被修改，直接清理预备份，不谎报 rolledBack: true。
  if (
    opts?.backupPath &&
    opts.preTargetIdentity !== undefined &&
    statFileIdentity(targetPath) === opts.preTargetIdentity
  ) {
    cleanupUnusedBackup(opts.backupPath);
    log.info('engine.update', 'self-updater failed before touching binary; removed unused pre-backup', {
      engine,
      reason,
    });
    return {};
  }
  const preferred = opts?.backupPath ?? backupPathFor(targetPath, fromVersion);
  const backupPath = existsSync(preferred) ? preferred : backupPathFor(targetPath, fromVersion);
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
    if (process.platform !== 'win32') {
      try {
        chmodSync(targetPath, 0o755);
      } catch {
        /* 权限位失败不阻断 */
      }
    }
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

export async function rollbackDestructiveFailure(args: {
  engine: EngineId;
  method: 'npm' | 'self';
  plan: EngineCliUpdatePlan;
  execCommand?: string;
  npmExecuted: boolean;
  reason: string;
  backupPath?: string;
  preTargetIdentity?: string;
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
  return rollbackSelfUpdate(args.engine, args.execCommand, args.plan.from, args.reason, {
    backupPath: args.backupPath,
    preTargetIdentity: args.preTargetIdentity,
  });
}
