/**
 * cliUpdateHistory — 引擎 CLI 升级/回退本地历史账本（原子写入，仅落盘摘要）。
 *
 * 存在理由：
 *  1. 「一键回退」需要知道经本应用上次升级前的 `from` 版本（以及原生单二进制的 `.bak` 路径），
 *     重启客户端后仍可回退；
 *  2. 「防重踩」需要记住用户主动回退（或装后自动回滚）离开的坏版本 `rolledBackFrom`，
 *     下次在升级弹窗里温柔提醒「你曾从该版本回退」。
 *
 * 安全纪律：
 *  - 所有版本号均经 `parseSemver` 严格校验并剥前导 `v`，拒绝异常字符串流入命令或比较；
 *  - 原生 `.bak` 备份路径严格限定在 `targetPath` 同目录且命名匹配 `<target>.<ver>.bak(.\d+)?`，
 *    并拒绝覆盖软链接或脚本文件，防止跨路径覆盖或破坏软链；
 *  - 历史落盘只是增强能力：任何读写失败都只记 warn，绝不阻断升级或回退主流程。
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { EngineCliRollbackTarget, EngineId } from '@shared/types';
import { latestTestedVersion } from '@shared/engineCertification';
import { L } from '../i18n';
import { log } from '../log/logger';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { isSamePath } from '../util/pathFlavor';
import { backupPathFor } from './engineResumableDownload';
import { compareSemver, parseSemver } from './semver';

export const ENGINE_CLI_HISTORY_FILENAME = 'engine-cli-history.json';

export interface EngineCliHistoryEntry {
  /** 经本应用上一次升级前的版本（仅当 from 与升级后 to 不同时记录）。 */
  previousVersion?: string;
  /** 上一次升级到的目标版本。 */
  upgradedTo?: string;
  /** 上一次升级完成时刻（ISO）。 */
  upgradedAt?: string;
  /** 原生单二进制升级前保留的本地备份路径（供瞬时回退）。 */
  backupPath?: string;
  /** 用户主动回退（或装后自动回滚）离开的版本；当 latest 仍等于该版时弹窗提醒防重踩。 */
  rolledBackFrom?: string;
  /** 回退发生时刻（ISO）。 */
  rolledBackAt?: string;
}

export interface EngineCliHistoryFile {
  version: 1;
  engines: Partial<Record<EngineId, EngineCliHistoryEntry>>;
}

function emptyHistory(): EngineCliHistoryFile {
  return { version: 1, engines: {} };
}

function historyPath(dir: string): string {
  return join(dir, ENGINE_CLI_HISTORY_FILENAME);
}

function sanitizeString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 严格 semver 规范化（剥前导 v，拒绝非 semver 字符串进入历史账本或命令拼接）。 */
export function normalizeHistoryVersion(raw: unknown): string | undefined {
  const s = sanitizeString(raw);
  if (!s) return undefined;
  const parsed = parseSemver(s);
  if (!parsed) return undefined;
  return s.replace(/^v/i, '');
}

function sanitizeEntry(raw: unknown): EngineCliHistoryEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const previousVersion = normalizeHistoryVersion(rec.previousVersion);
  const upgradedTo = normalizeHistoryVersion(rec.upgradedTo);
  const upgradedAt = sanitizeString(rec.upgradedAt);
  const backupPath = sanitizeString(rec.backupPath);
  const rolledBackFrom = normalizeHistoryVersion(rec.rolledBackFrom);
  const rolledBackAt = sanitizeString(rec.rolledBackAt);
  const entry: EngineCliHistoryEntry = {
    ...(previousVersion ? { previousVersion } : {}),
    ...(upgradedTo ? { upgradedTo } : {}),
    ...(upgradedAt ? { upgradedAt } : {}),
    ...(backupPath ? { backupPath } : {}),
    ...(rolledBackFrom ? { rolledBackFrom } : {}),
    ...(rolledBackAt ? { rolledBackAt } : {}),
  };
  return Object.keys(entry).length > 0 ? entry : undefined;
}

/** 读取全部引擎 CLI 升级历史；缺失或损坏时静默回退为空账本。 */
export function readCliUpdateHistory(dir: string | undefined): EngineCliHistoryFile {
  if (!dir) return emptyHistory();
  const file = historyPath(dir);
  if (!existsSync(file)) return emptyHistory();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { engines?: Record<string, unknown> };
    const engines: Partial<Record<EngineId, EngineCliHistoryEntry>> = {};
    if (parsed && typeof parsed === 'object' && parsed.engines && typeof parsed.engines === 'object') {
      for (const [key, value] of Object.entries(parsed.engines)) {
        const clean = sanitizeEntry(value);
        if (clean) engines[key as EngineId] = clean;
      }
    }
    return { version: 1, engines };
  } catch (err) {
    log.warn('engine.update', 'failed to read CLI update history; ignoring', { error: String(err) });
    return emptyHistory();
  }
}

export function readEngineCliHistoryEntry(
  dir: string | undefined,
  engine: EngineId,
): EngineCliHistoryEntry | undefined {
  return readCliUpdateHistory(dir).engines[engine];
}

function writeCliUpdateHistory(dir: string, history: EngineCliHistoryFile): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeJsonAtomicSync(historyPath(dir), history);
  } catch (err) {
    log.warn('engine.update', 'failed to write CLI update history', { error: String(err) });
  }
}

/** 升级成功后记账：保存上一版本与可选原生备份路径，并清除已失效的防重踩标记。 */
export function recordCliUpgradeSuccess(
  dir: string | undefined,
  input: { engine: EngineId; from?: string; to?: string; backupPath?: string; now?: string },
): void {
  if (!dir) return;
  const from = normalizeHistoryVersion(input.from);
  const to = normalizeHistoryVersion(input.to);
  if (!from || !to || compareSemver(from, to) === 0) return;
  const history = readCliUpdateHistory(dir);
  const backupPath = sanitizeString(input.backupPath);
  history.engines[input.engine] = {
    previousVersion: from,
    upgradedTo: to,
    upgradedAt: input.now ?? new Date().toISOString(),
    ...(backupPath ? { backupPath } : {}),
  };
  writeCliUpdateHistory(dir, history);
}

/** 主动回退成功后记账：记住刚离开的版本（防过几天重踩），仅保留严格低于目标版的旧 previousVersion。 */
export function recordCliRollbackSuccess(
  dir: string | undefined,
  input: { engine: EngineId; from?: string; to?: string; now?: string },
): void {
  if (!dir) return;
  const from = normalizeHistoryVersion(input.from);
  const to = normalizeHistoryVersion(input.to);
  if (!from || !to || compareSemver(from, to) === 0) return;
  const history = readCliUpdateHistory(dir);
  const prev = history.engines[input.engine];
  const keepPrevious =
    prev?.previousVersion && compareSemver(prev.previousVersion, to) < 0
      ? prev.previousVersion
      : undefined;
  history.engines[input.engine] = {
    ...(keepPrevious ? { previousVersion: keepPrevious } : {}),
    ...(keepPrevious && prev?.backupPath ? { backupPath: prev.backupPath } : {}),
    rolledBackFrom: from,
    rolledBackAt: input.now ?? new Date().toISOString(),
  };
  writeCliUpdateHistory(dir, history);
}

/** 升级装后失败触发自动回滚时记账：同样记住踩坑版本，供下次点升级时提醒。 */
export function recordCliAutoRollback(
  dir: string | undefined,
  input: { engine: EngineId; badVersion?: string; now?: string },
): void {
  if (!dir) return;
  const bad = normalizeHistoryVersion(input.badVersion);
  if (!bad) return;
  const history = readCliUpdateHistory(dir);
  const prev = history.engines[input.engine] ?? {};
  history.engines[input.engine] = {
    ...prev,
    rolledBackFrom: bad,
    rolledBackAt: input.now ?? new Date().toISOString(),
  };
  writeCliUpdateHistory(dir, history);
}

/** 校验目标文件是否为可安全原地替换的普通原生二进制（拒绝软链接、脚本、非 .exe 的 Windows 目标）。 */
export function isSafeNativeBinaryTarget(targetPath: string): boolean {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
  } catch {
    return false;
  }
  if (/\.(cmd|bat|ps1|sh)$/i.test(targetPath)) return false;
  if (process.platform === 'win32' && !/\.exe$/i.test(targetPath)) return false;
  try {
    const fd = openSync(targetPath, 'r');
    try {
      const head = Buffer.alloc(2);
      const read = readSync(fd, head, 0, 2, 0);
      if (read >= 2 && head[0] === 0x23 && head[1] === 0x21) return false;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  return true;
}

/** 校验本地备份路径严格受限于目标二进制同目录、普通文件且匹配 `<target>.<ver>.bak(.\d+)?`。 */
export function isConfinedBackupPath(
  targetPath: string,
  backupPath: string | undefined,
  expectedVersion?: string,
): boolean {
  if (!backupPath) return false;
  if (!isSamePath(dirname(backupPath), dirname(targetPath))) return false;
  const targetName = basename(targetPath);
  const backupName = basename(backupPath);
  if (!backupName.startsWith(`${targetName}.`)) return false;
  if (!/\.bak(?:\.\d+(?:-\d+)?)?$/.test(backupName)) return false;
  if (expectedVersion) {
    const safeVer = expectedVersion.replace(/[^\w.-]+/g, '_');
    const expectedPrefix = `${targetName}.${safeVer}.bak`;
    if (backupName !== expectedPrefix && !backupName.startsWith(`${expectedPrefix}.`)) return false;
  }
  try {
    const st = lstatSync(backupPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function validConfinedBackup(
  targetPath: string,
  backupPath: string | undefined,
  expectedVersion: string,
): string | undefined {
  return backupPath && isConfinedBackupPath(targetPath, backupPath, expectedVersion) ? backupPath : undefined;
}

export interface ComputeRollbackTargetsInput {
  engine: EngineId;
  currentVersion: string | undefined;
  method: 'npm' | 'self';
  /** npm 形态下返回展示命令；未提供表示不可走 npm 回退。 */
  formatNpmCommand?: (version: string) => string;
  /** 原生单二进制目标路径（用于查找本地 `.bak` 备份）。 */
  nativeTargetPath?: string;
  historyEntry?: EngineCliHistoryEntry;
}

/**
 * 推导单引擎当前可用的回退目标列表（按优先级：previous 优先于 tested，去重，严格低于当前版本）。
 * 只返回主进程确实能执行的目标：npm 全局锚定可装任意旧版；原生安装仅当目标是普通原生二进制
 * 且同目录本地 `.bak` 存在时才返回。
 */
export function computeRollbackTargets(input: ComputeRollbackTargetsInput): EngineCliRollbackTarget[] {
  const current = normalizeHistoryVersion(input.currentVersion);
  if (!current) return [];

  const nativeSafe =
    input.method === 'self' && input.nativeTargetPath
      ? isSafeNativeBinaryTarget(input.nativeTargetPath)
      : false;

  const targets: EngineCliRollbackTarget[] = [];
  const seen = new Set<string>([current]);

  const tryPush = (rawVersion: string | undefined, source: 'previous' | 'tested'): void => {
    const version = normalizeHistoryVersion(rawVersion);
    if (!version || seen.has(version)) return;
    // 回退只允许严格低于当前版本（两边都经 parseSemver 校验，避免 localeCompare 误判）。
    if (compareSemver(version, current) >= 0) return;

    if (input.method === 'npm' && input.formatNpmCommand) {
      seen.add(version);
      targets.push({
        version,
        source,
        method: 'npm',
        command: input.formatNpmCommand(version),
      });
      return;
    }

    if (input.method === 'self' && nativeSafe && input.nativeTargetPath) {
      const candidateBackup =
        source === 'previous'
          ? (validConfinedBackup(input.nativeTargetPath, input.historyEntry?.backupPath, version) ??
            validConfinedBackup(input.nativeTargetPath, backupPathFor(input.nativeTargetPath, version), version))
          : validConfinedBackup(input.nativeTargetPath, backupPathFor(input.nativeTargetPath, version), version);
      if (!candidateBackup) return;
      seen.add(version);
      targets.push({
        version,
        source,
        method: 'backup',
        backupPath: candidateBackup,
        command: L(
          `从本地备份恢复（${candidateBackup}）`,
          `Restore from local backup (${candidateBackup})`,
        ),
      });
    }
  };

  tryPush(input.historyEntry?.previousVersion, 'previous');
  tryPush(latestTestedVersion(input.engine), 'tested');
  return targets;
}
