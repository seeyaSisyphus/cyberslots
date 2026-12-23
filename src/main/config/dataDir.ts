/**
 * Data directory resolution.
 *
 * userData 必须在 app ready 之前决定，因此「自定义数据路径」不能存在
 * userData/settings.json 里（鸡生蛋）。这里用独立的指针文件：
 *   - Windows/Linux 打包版：exe 同级 data-path.json（权威，读写都走它），
 *     默认目录（%APPDATA%\CyberSlots 或 ~/.config/CyberSlots）内保留兜底指引
 *   - macOS 打包版：单指针落位 ~/Library/Application Support/CyberSlots/data-path.json
 *     （绝不写入已签名的 .app 包内部）
 *   - dev：项目根 .data-path.json
 * 指针文件为 JSON，只放一个字段 `dataDir`（'' 或缺失 = 默认目录）。
 *
 * 优先级：exe 旁指针 → 默认目录里的兜底指引（仅打包版）→ 默认目录
 * （%APPDATA%\CyberSlots）。兜底指引解决免安装版换文件夹更新后新 exe
 * 身旁无指针的问题：默认目录是唯一跨 exe 位置不变的锚点。
 * 目标目录不存在时启动阶段自动创建；创建失败回退默认目录并记日志。
 */

import { app, shell } from 'electron';
import { type Dirent, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { cp, lstat, readdir, readlink, stat, statfs, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, posix, win32 } from 'node:path';
import { tmpdir } from 'node:os';

import type { DataDirInspect, DataDirMigrateProgress, DataDirMigrateResult, DataDirStatus } from '@shared/ipc';
import { dirSize } from '../fs/dirSize';
import { L } from '../i18n';
import { log } from '../log/logger';
import { writeFileAtomicSync, writeJsonAtomicSync } from '../util/atomicFile';
import { isPathWithin } from '../util/pathFlavor';
import {
  canonicalPathOrAncestorOf,
  isPathWithinPhysical,
  pathVolumeCaseInsensitive,
  samePhysicalPath,
} from '../util/pathIdentity';
import {
  rebaseCronTasks,
  rebaseMessages,
  rebaseOutbox,
  rebasePiSessionHeaderCwd,
  rebaseRaces,
  rebaseSessionMetas,
} from './pathRebase';
import { repairMigratedWorktrees } from '../worktree/WorktreeService';
import { harnessEnabled, harnessProductionDataDirsEnv, harnessStrictIsolationEnv } from '../devHarness/isolationPolicy';

function isSamePathIdentity(a: string, b: string): boolean {
  return samePhysicalPath(a, b);
}

function assertMigrationTargetsDistinct(target: string, current: string): void {
  const canonTarget = canonicalPathOrAncestorOf(target);
  const canonCurrent = canonicalPathOrAncestorOf(current);
  if (samePhysicalPath(canonTarget, canonCurrent)) {
    throw new Error(L(`迁移目标就是当前数据目录: ${target}`, `Migration target is the current data directory: ${target}`));
  }
  // 嵌套拒绝：current↔target 互为祖先或物理别名会让 cp 自我递归/覆盖源。
  if (isPathWithinPhysical(canonTarget, canonCurrent)) {
    throw new Error(L('迁移目标不能位于当前数据目录内部', 'Migration target must not be inside the current data directory'));
  }
  if (isPathWithinPhysical(canonCurrent, canonTarget)) {
    throw new Error(L('迁移目标不能包含当前数据目录', 'Migration target must not contain the current data directory'));
  }
}

/** 指针文件绝对路径（随运行形态切换；macOS 打包态写入 ~/Library/Application Support/CyberSlots，绝不修改密封的 .app 包）。 */
function pointerFile(): string {
  if (!app.isPackaged) return join(app.getAppPath(), '.data-path.json');
  if (process.platform === 'darwin') return fallbackPointerFile();
  return join(dirname(process.execPath), 'data-path.json');
}

/** 默认目录里的兜底指引文件（仅打包版启用：exe 旁指针缺失/非法时才读它，
 *  免安装版换文件夹更新后新 exe 由此找回迁移后的数据目录）。 */
function fallbackPointerFile(): string {
  return join(defaultDataDir(), 'data-path.json');
}

/** 未配置时的默认数据目录。 */
export function defaultDataDir(): string {
  return join(app.getPath('appData'), 'CyberSlots');
}

type PointerReadStatus =
  | { status: 'missing' }
  | { status: 'empty' }
  | { status: 'ok'; dir: string }
  | { status: 'invalid'; error: string };

/** 解析单个指针文件（BOM 容忍；区分缺失 / 显式置空 / 合法绝对路径 / 损坏或纯文本）。 */
function readPointerFileStatus(f: string): PointerReadStatus {
  if (!existsSync(f)) return { status: 'missing' };
  let raw: string;
  try {
    // BOM 容忍：外部工具（如 PowerShell）重写过的文件可能带 UTF-8 BOM。
    raw = readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    return { status: 'invalid', error: err instanceof Error ? err.message : String(err) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { status: 'invalid', error: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', error: 'expected JSON object {"dataDir": "/abs/path"}' };
  }
  const value = (parsed as { dataDir?: unknown }).dataDir;
  if (value === undefined || value === null) return { status: 'empty' };
  if (typeof value !== 'string') {
    return { status: 'invalid', error: 'dataDir field must be a string' };
  }
  const trimmed = value.trim();
  if (!trimmed) return { status: 'empty' };
  if (!isAbsolute(trimmed)) {
    return { status: 'invalid', error: `dataDir must be an absolute path: ${trimmed}` };
  }
  return { status: 'ok', dir: normalize(trimmed) };
}

/** 解析单个指针文件（BOM 容忍；'' / 非字符串 / 非绝对路径 → undefined）。 */
function readPointerFile(f: string): string | undefined {
  const res = readPointerFileStatus(f);
  return res.status === 'ok' ? res.dir : undefined;
}

/** 数据目录来源：exe 旁权威指针 / 默认目录兜底指引 / 默认目录本身。 */
export type DataDirSource = 'beside' | 'fallback' | 'default';

/** macOS 每用户临时目录（`$TMPDIR` 典型形态 `/var/folders/<2>/<id>/T` 与 `/private/var/folders/.../T`）。 */
const DARWIN_USER_TMPDIR_RE = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/i;

/**
 * 与宿主平台无关的「临时根」词法判定。
 *
 * 为什么需要它：darwin 分支要在**任意宿主**上判定 POSIX 临时根（单测在 Windows 宿主上
 * 把 platform 模拟成 darwin）。此时 `/tmp`、`/var/folders/...` 在 Windows 上并不存在，
 * `isPathWithinPhysical` 的 realpath 语义会退化成假阴性；反过来 Windows 的 `%TEMP%`
 * （`C:\Users\RUNNER~1\...`）在 posix 语义下也切不出父级。
 *
 * 两种形态**分开**归一，互不折叠 —— 早先版本统一 `\`→`/` + 无条件小写，在真实 macOS 上
 * 会误拒三类合法目录：`/tmp/../Users/me/Data`（未折叠 `..`）、`/TMP/data`（POSIX 区分
 * 大小写）、`/tmp\mydata`（POSIX 下 `\` 是普通文件名字符，见 `util/pathFlavor`）：
 *  - POSIX 形态（前导 `/`）：`posix.normalize` 折叠 `.`/`..` 与重复分隔符，**保留大小写**，
 *    反斜杠按普通字符处理；根集合 = 固定 POSIX 临时根 + 宿主 tmpdir（若为 POSIX 形态）；
 *  - Windows 形态（盘符 / 反斜杠）：`win32.normalize` + 忽略大小写（Windows 文件系统
 *    大小写不敏感），只用于比对宿主自身的 `%TEMP%`。
 */
function isTempPathLexical(p: string): boolean {
  const raw = p.trim();
  if (!raw) return false;
  const stripTrailing = (s: string): string => s.replace(/[\\/]+$/u, '');
  const hostTmp = tmpdir();
  if (raw.startsWith('/')) {
    const child = stripTrailing(posix.normalize(raw)) || '/';
    const roots = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'];
    if (hostTmp.startsWith('/')) {
      const hostRoot = stripTrailing(posix.normalize(hostTmp));
      // 宿主 tmpdir 归一到 `/` 时不作为根（否则任何绝对路径都会被判成临时目录）
      if (hostRoot.length > 1) roots.push(hostRoot);
    }
    if (roots.some((root) => child === root || child.startsWith(`${root}/`))) return true;
    // `/var/folders/<2>/<id>/T` 形态复用既有常量（不再手写第二份正则）
    return DARWIN_USER_TMPDIR_RE.test(child);
  }
  // 宿主是 POSIX 时，Windows 形态路径不可能落在其临时根下
  if (hostTmp.startsWith('/')) return false;
  const child = stripTrailing(win32.normalize(raw)).toLowerCase();
  const root = stripTrailing(win32.normalize(hostTmp)).toLowerCase();
  if (root.length < 2) return false;
  return child === root || child.startsWith(`${root}\\`);
}

/** 兜底指引是否被指向了临时目录。隔离跑打包版（冒烟/探针）曾把临时 userData
 *  经 syncFallbackPointer 写进全局兜底，此后「重建删掉 exe 旁指针 → 穿透读
 *  兜底」就会把正式启动带到临时目录（表现为数据全空、路径莫名改变）。
 *  兜底是跨 exe 位置的全局锚点，指向临时目录必非用户本意，故判为污染并忽略。
 *  判定走 `util/pathFlavor.isPathWithin`（child, root）：tmpdir 自身与其子目录
 *  都算临时；Windows 形态大小写不敏感，POSIX 保留大小写。 */
function isTempDir(p: string): boolean {
  if (process.platform === 'darwin') {
    // macOS 启动环境（Terminal / SSH / launchd / Finder）间 $TMPDIR 可能在 /var/folders/.../T
    // 与未设置（回落 /tmp）间切换：双向对称识别 tmpdir()、/tmp、/private/tmp、/var/tmp、
    // /private/var/tmp 及 /var/folders/.../T，杜绝「首次生效、换环境重启静默回落默认目录」。
    const canonical = canonicalPathOrAncestorOf(p).normalize('NFC');
    return (
      // 词法判定先行：跨宿主（Windows 上跑 darwin 分支）时 realpath 语义会假阴性。
      isTempPathLexical(p) ||
      isPathWithinPhysical(p, tmpdir()) ||
      isPathWithinPhysical(p, '/tmp') ||
      isPathWithinPhysical(p, '/private/tmp') ||
      isPathWithinPhysical(p, '/var/tmp') ||
      isPathWithinPhysical(p, '/private/var/tmp') ||
      DARWIN_USER_TMPDIR_RE.test(canonical)
    );
  }
  return isPathWithin(p, tmpdir());
}

/** 校验目标路径是否允许作为数据目录指针（setDataDir / inspectDataDir / migrateDataDir 统一前置闸口）。 */
function dataDirPointerRejection(path: string): string | undefined {
  const pending = path.trim();
  if (!pending) return undefined;
  if (!isAbsolute(pending)) {
    return L(`数据目录必须是绝对路径: ${pending}`, `Data dir must be an absolute path: ${pending}`);
  }
  if (isSamePathIdentity(pointerFile(), fallbackPointerFile()) && isTempDir(pending)) {
    return L('数据目录指针不能指向系统临时目录', 'Data directory pointer cannot target the system temp directory');
  }
  return undefined;
}

/** 显式隔离运行的目标目录（优先级最高，绕过全部指针）：
 *  - CS_USER_DATA_DIR 环境变量（本程序自有开关，供自动化/冒烟使用）
 *  - --user-data-dir 命令行开关（Chromium 原生语义）
 *  两者语义一致 = 「本次运行别碰真实数据目录」。除目录让位外，还必须跳过
 *  全局兜底锚点同步：兜底跨 exe 位置长期存活，被隔离目录占位后，后续
 *  「重建删掉 exe 旁指针 → 穿透读兜底」会把正式启动带到隔离目录
 *  （2026-09-24 实测事故即此形态）。 */
function isolationOverride(): { dir: string; source: 'env' | 'cli' } | undefined {
  const env = (process.env.CS_USER_DATA_DIR ?? '').trim();
  if (env && isAbsolute(env)) return { dir: normalize(env), source: 'env' };
  try {
    const cli = (app.commandLine.getSwitchValue('user-data-dir') ?? '').trim();
    if (cli && isAbsolute(cli)) return { dir: normalize(cli), source: 'cli' };
  } catch {
    /* app.commandLine 不可用时按未指定处理 */
  }
  return undefined;
}

function readPointerDetailed(): {
  dir?: string;
  source: DataDirSource;
  ignoredTempDir?: string;
  pointerError?: string;
} {
  const pf = pointerFile();
  const fb = fallbackPointerFile();
  const singlePointer = isSamePathIdentity(pf, fb);
  const beside = readPointerFileStatus(pf);
  let pointerError: string | undefined;

  if (beside.status === 'ok') {
    if (!singlePointer || !isTempDir(beside.dir)) {
      return { dir: beside.dir, source: 'beside' };
    }
    return { source: 'default', ignoredTempDir: beside.dir };
  }
  if (beside.status === 'empty') {
    // 存在且显式置空（{"dataDir": ""}）= 用户显式恢复默认，不穿透兜底。
    return { source: 'default' };
  }
  if (beside.status === 'invalid') {
    pointerError = `${pf}: ${beside.error}`;
  }
  if (!app.isPackaged || singlePointer) {
    return pointerError ? { source: 'default', pointerError } : { source: 'default' };
  }
  const fallback = readPointerFileStatus(fb);
  if (fallback.status === 'ok') {
    if (isTempDir(fallback.dir)) {
      return {
        source: 'default',
        ignoredTempDir: fallback.dir,
        ...(pointerError ? { pointerError } : {}),
      };
    }
    return {
      dir: fallback.dir,
      source: 'fallback',
      ...(pointerError ? { pointerError } : {}),
    };
  }
  if (fallback.status === 'invalid') {
    const fbErr = `${fb}: ${fallback.error}`;
    pointerError = pointerError ? `${pointerError}; ${fbErr}` : fbErr;
  }
  return pointerError ? { source: 'default', pointerError } : { source: 'default' };
}

/** 读用户配置的数据目录及其来源：exe 旁指针优先；打包版且其缺失/非法/置空时
 *  穿透读默认目录里的兜底指引；再无 → 默认目录。 */
export function readPointerWithSource(): { dir?: string; source: DataDirSource } {
  const { dir, source } = readPointerDetailed();
  return dir !== undefined ? { dir, source } : { source };
}

/** 读用户配置的数据目录（无 → undefined = 用默认目录）。 */
function readPointer(): string | undefined {
  return readPointerWithSource().dir;
}

/** 尽力而为写/清兜底指引（失败只留痕）。value '' = 删除文件。 */
function writeFallbackPointer(value: string): void {
  if (!app.isPackaged) return;
  const f = fallbackPointerFile();
  if (f === pointerFile()) return;
  try {
    if (value) {
      // 全局兜底锚点不接受临时目录：兜底跨 exe 位置存活，是「换文件夹后找回
      // 数据目录」的长期锚点，临时目录天然不可长期持有。一旦被隔离运行
      // （冒烟/探针/测试驱动 setDataDir）写入临时路径，后续「重建删掉 exe 旁
      // 指针 → 穿透读兜底」就会把正式启动带到临时空目录——2026-09-24 实测
      // 事故形态。此处统一拦在唯一写入点，setDataDir 与自动同步一并覆盖。
      if (isTempDir(value)) {
        log.warn('app.startup', 'temp dir refused as fallback anchor', { dir: value, file: f });
        return;
      }
      mkdirSync(dirname(f), { recursive: true });
      writeJsonAtomicSync(f, { dataDir: value });
    } else if (existsSync(f)) {
      unlinkSync(f);
    }
  } catch (err) {
    log.warn('settings', 'failed to sync fallback data path pointer', { file: f }, err);
  }
}

/** 启动时把 exe 旁指针同步进兜底（last-launched-wins：内容有变才写）。
 *  只在有 exe 旁值时同步——不把「新 exe 文件夹刚解压无指针」pin 进兜底，
 *  避免兜底反过来覆盖更早的权威值。 */
function syncFallbackPointer(): void {
  if (!app.isPackaged) return;
  const f = fallbackPointerFile();
  const pf = pointerFile();
  if (f === pf) return;
  const beside = readPointerFile(pf);
  if (!beside) return;
  if (readPointerFile(f) === beside) return;
  writeFallbackPointer(beside);
}

/**
 * 启动早期解析并应用数据目录。必须在 app ready 之前调用一次
 * （此后 userData 会被 Chromium 锁定到已定路径）。
 */
function strictIsolationOverride(fallback: string): { dir: string; source: 'env' } {
  const raw = (process.env.CS_USER_DATA_DIR ?? '').trim();
  if (!raw || !isAbsolute(raw)) {
    throw new Error('Strict isolation requires an absolute CS_USER_DATA_DIR');
  }
  const target = canonicalPathOrAncestorOf(normalize(raw));
  const production = new Set<string>([fallback]);
  const declared = harnessProductionDataDirsEnv();
  if (harnessEnabled() && !declared) {
    throw new Error('Harness strict isolation requires the production data directory list');
  }
  if (declared) {
    let entries: unknown;
    try {
      entries = JSON.parse(declared);
    } catch (error) {
      throw new Error(`Harness production data directory list must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string' || !isAbsolute(entry))) {
      throw new Error('Harness production data directory list must contain only absolute paths');
    }
    for (const entry of entries as string[]) production.add(entry);
  }
  const pointer = readPointerDetailed();
  if (pointer.dir) production.add(pointer.dir);
  for (const candidate of production) {
    const physical = canonicalPathOrAncestorOf(candidate);
    if (isPathWithinPhysical(target, physical) || isPathWithinPhysical(physical, target)) {
      throw new Error(`Strict isolation target overlaps the production data directory: ${target}`);
    }
  }
  const cli = (app.commandLine.getSwitchValue('user-data-dir') ?? '').trim();
  if (cli && (!isAbsolute(cli) || canonicalPathOrAncestorOf(normalize(cli)) !== target)) {
    throw new Error('--user-data-dir must match CS_USER_DATA_DIR in Harness strict isolation');
  }
  return { dir: target, source: 'env' };
}

export function resolveUserDataDir(): string {
  const fallback = defaultDataDir();
  const strictFlag = harnessStrictIsolationEnv().trim().toLowerCase();
  if (strictFlag && strictFlag !== '1' && strictFlag !== '0' && strictFlag !== 'false' && strictFlag !== 'off') {
    throw new Error(`Unknown strict isolation flag value: ${strictFlag}`);
  }
  const strict = strictFlag === '1';
  const forced = strict ? strictIsolationOverride(fallback) : isolationOverride();
  const pointer = forced ? undefined : readPointerDetailed();
  const override = forced?.dir ?? pointer?.dir;
  let effectiveSource: DataDirSource | 'env' | 'cli' = forced?.source ?? pointer?.source ?? 'default';
  let fallbackError = '';
  let requestedDir = '';

  const target = override ?? fallback;
  try {
    mkdirSync(target, { recursive: true });
    app.setPath('userData', target);
  } catch (err) {
    if (strict) throw err;
    requestedDir = target;
    fallbackError = err instanceof Error ? err.message : String(err);
    effectiveSource = 'default';
    try {
      mkdirSync(fallback, { recursive: true });
      app.setPath('userData', fallback);
    } catch (err2) {
      fallbackError = `${fallbackError}; default: ${err2 instanceof Error ? err2.message : String(err2)}`;
    }
  }
  // 本函数跑在 app ready 之前，此刻 logger 尚未就绪（写路径不可用，且在 setPath 前调用 log 会把
  // dirReady 锁在错误目录），故只记账，由 initLogger() 之后的 logDataDirResolution() 统一输出。
  resolution = {
    dir: app.getPath('userData'),
    source: effectiveSource,
    beside: app.isPackaged ? pointerFile() : '',
    fallbackFile: app.isPackaged ? fallbackPointerFile() : '',
    fallbackDir: app.isPackaged ? (readPointerFile(fallbackPointerFile()) ?? '') : '',
    isolationOverride: forced?.dir ?? '',
    ignoredTempDir: pointer?.ignoredTempDir ?? '',
    pointerError: pointer?.pointerError ?? '',
    requestedDir,
    fallbackError,
  };
  // 隔离运行或目标目录不可用已回落默认时，不把失效路径同步进全局兜底指引。
  if (!forced && !fallbackError) syncFallbackPointer();
  return app.getPath('userData');
}

/** 本次启动的数据目录解析结果（resolveUserDataDir 记账，供 ready 后输出）。 */
let resolution:
  | {
      dir: string;
      source: DataDirSource | 'env' | 'cli';
      beside: string;
      fallbackFile: string;
      fallbackDir: string;
      isolationOverride: string;
      ignoredTempDir: string;
      pointerError: string;
      requestedDir: string;
      fallbackError: string;
    }
  | undefined;

/** 输出数据目录来源诊断行（须在 initLogger() 之后调用一次）。
 *  三个来源谁赢了、兜底指引当前指向哪、以及为何忽略指针/回落默认，一行可见——
 *  「重建或重启后跑到别处」类问题无需再靠翻文件系统猜。 */
export function logDataDirResolution(): void {
  if (!resolution) return;
  if (resolution.pointerError) {
    log.warn('app.startup', 'invalid data path pointer ignored', { error: resolution.pointerError });
  }
  if (resolution.ignoredTempDir) {
    log.warn('app.startup', 'temp dir pointer ignored as stale global anchor', { dir: resolution.ignoredTempDir });
  }
  if (resolution.fallbackError) {
    log.error('app.startup', 'data dir unavailable, falling back to default userData', {
      target: resolution.requestedDir,
      fallback: resolution.dir,
      error: resolution.fallbackError,
    });
  }
  log.info('app.startup', 'data dir resolved', { ...resolution });
}

/** 返回当前生效目录、默认目录、指针状态与是否偏离默认（供设置页正确控制「恢复默认」与重启提示）。 */
export function getDataDirStatus(): DataDirStatus {
  const current = app.getPath('userData');
  const def = defaultDataDir();
  const pointer = readPointer() ?? '';
  const effectiveNext = pointer || def;
  return {
    current,
    defaultDir: def,
    pointer,
    isCustom: !isSamePathIdentity(current, def) || (!!pointer && !isSamePathIdentity(pointer, def)),
    needsRestart: !isSamePathIdentity(effectiveNext, current),
  };
}

export interface DataDirResult {
  /** 本次启动实际生效的数据目录（重启前不会变）。 */
  current: string;
  /** 已写入指针、待下次启动生效的目录（'' = 恢复默认）。 */
  pending: string;
  /** pending 与 current 相同（设置后重启已生效，或目标即当前目录）。 */
  applied: boolean;
}

/** 写入数据目录指针（'' = 清除指针恢复默认）。目录本身在下次启动时自动创建。
 *  exe 旁是权威写（失败 throw）；打包版兜底指引尽力而为同步。 */
export function setDataDir(path: string): DataDirResult {
  const pending = path.trim();
  const f = pointerFile();
  const rejection = dataDirPointerRejection(pending);
  if (rejection) {
    const err = new Error(rejection);
    if (pending && isAbsolute(pending)) {
      log.warn('app.startup', 'temp dir refused as global macOS data pointer', { dir: pending, file: f });
    } else {
      log.error('settings', 'data dir rejected', { path: pending }, err);
    }
    throw err;
  }
  try {
    if (pending) {
      mkdirSync(dirname(f), { recursive: true });
      writeJsonAtomicSync(f, { dataDir: pending });
    } else if (existsSync(f)) {
      unlinkSync(f);
    }
  } catch (err) {
    log.error('settings', 'failed to persist data path pointer', { file: f, pending }, err);
    throw err;
  }
  writeFallbackPointer(pending);
  const current = app.getPath('userData');
  return { current, pending, applied: isSamePathIdentity(pending || defaultDataDir(), current) };
}

// ------------------------------------------------------------- migration

/** 迁移时跳过的 userData 顶级条目：Chromium 缓存/锁文件/崩溃转储等纯易失物，
 *  新目录让 Chromium 自建；站点存储（Local Storage / IndexedDB / Cookies…）
 *  可能承载渲染层持久化状态，照样复制（活库拷贝最坏是略旧，可接受）。
 *  data-path.json = 默认目录里的兜底指引：迁移后由 setDataDir 重写新值，
 *  复制旧值只会成为误导性残留（新目录的指引由权威指针推导）。 */
export const MIGRATE_SKIP = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'ShaderCache',
  'blob_storage',
  'Shared Dictionary',
  'Crashpad',
  'VideoDecodeStats',
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile',
  'data-path.json',
]);

/** 测试目标目录是否可写（尝试在目标目录写入并删除一个微型探针文件）。 */
async function checkWritable(target: string): Promise<{ writable: boolean; error?: string }> {
  try {
    mkdirSync(target, { recursive: true });
    const probe = join(target, `.migrate-perm-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    await writeFile(probe, '');
    await unlink(probe);
    return { writable: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { writable: false, error: msg };
  }
}

/** 获取目标路径所在驱动器的可用空间（字节）。 */
async function checkDiskSpace(target: string): Promise<{ freeBytes: number | null }> {
  try {
    const s = await statfs(target);
    return { freeBytes: s.bavail * s.bsize };
  } catch {
    return { freeBytes: null };
  }
}

/** 预览迁移目标（供渲染层弹窗展示路径与空间/权限前置健康检查）。path '' = 默认目录。 */
export async function inspectDataDir(path: string): Promise<DataDirInspect> {
  const target = normalize(path.trim() || defaultDataDir());
  const current = app.getPath('userData');
  const rejection = dataDirPointerRejection(path);
  if (rejection) {
    return {
      target,
      isCurrent: isSamePathIdentity(target, current),
      nonEmpty: false,
      writable: false,
      writeError: rejection,
      freeBytes: null,
      requiredBytes: 0,
      insufficientSpace: false,
    };
  }
  let nonEmpty = false;
  try {
    nonEmpty = (await readdir(target)).length > 0;
  } catch {
    /* 目标不存在 → 空 */
  }

  const { writable, error: writeError } = await checkWritable(target);

  let requiredBytes = 0;
  try {
    const entries = await readdir(current, { withFileTypes: true });
    const copyable = entries.filter((e) => !MIGRATE_SKIP.has(e.name));
    requiredBytes = await prescanBytes(copyable, current);
  } catch {
    /* 预扫失败按 0 */
  }

  const { freeBytes } = await checkDiskSpace(target);
  const insufficientSpace = freeBytes !== null && requiredBytes > 0 && freeBytes < requiredBytes;

  return {
    target,
    isCurrent: isSamePathIdentity(target, current),
    nonEmpty,
    writable,
    writeError,
    freeBytes,
    requiredBytes,
    insufficientSpace,
  };
}

/** 进度推送节流间隔（ms）——大目录复制期间 cp filter 逐条回调，
 *  不节流会把 IPC 通道刷爆。 */
const PROGRESS_THROTTLE_MS = 120;

/** 复制前预扫当前 userData 字节数（用于总进度百分比 + 目标空间充足性）。
 *  口径必须与复制阶段严格一致：跳过 node_modules（cp filter 排除的依赖目录）
 *  与符号链接/junction（只复制链接本身、不穿透目标），否则空间闸口会虚高误拦。
 *  扫描失败按 0 返回 —— percent 退化为 null（不定进度），复制照常。 */
async function prescanBytes(entries: { name: string; isDirectory(): boolean }[], base: string): Promise<number> {
  // 逐条 await 求值后收集再求和 —— 严禁在并发回调里写 `total += await …`：
  //  复合赋值先读后写，读与写之间隔着 await 挂起点，并发兄弟会彼此覆盖
  //  （实测 N 个条目只剩最后完成项的字节数），空间闸口与总进度都会严重失真。
  const parts = await Promise.all(
    entries.map(async (e) => {
      try {
        return e.isDirectory()
          ? await dirSize(join(base, e.name), { skipNodeModules: true })
          : (await stat(join(base, e.name))).size;
      } catch {
        return 0; /* 单点失败按 0 —— 概率极低（readdir 刚成功），总量略小无害 */
      }
    }),
  );
  let total = 0;
  for (const n of parts) total += n;
  return total;
}

/** 把当前 userData 全量复制到新目录并写入指针（'' = 迁回默认目录）。
 *  复制完成后才写指针——失败/中断则维持原目录，目标目录可能留有半成品，
 *  重试会覆盖同名文件收敛。旧目录内容保留不删（用户确认无误后手动清理）。
 *  进度带总百分比：复制前预扫源目录字节数，cp filter 逐条 stat 累加已复制
 *  字节（元数据近似，非严格字节级）；预扫失败 → percent = null 渲染层退化
 *  为不定进度。onProgress 可选：条目级边界必发，条目内部按节流推送。 */
export async function migrateDataDir(
  path: string,
  onProgress?: (p: DataDirMigrateProgress) => void,
): Promise<DataDirMigrateResult> {
  const started = Date.now();
  const rejection = dataDirPointerRejection(path);
  if (rejection) {
    throw new Error(rejection);
  }
  const target = normalize(path.trim() || defaultDataDir());
  const current = app.getPath('userData');
  assertMigrationTargetsDistinct(target, current);
  // 前置检查 1：目标目录写权限
  const { writable, error: writeError } = await checkWritable(target);
  if (!writable) {
    throw new Error(`${L('目标目录不可写入或无权限', 'Target directory is not writable')}: ${writeError ?? target}`);
  }
  assertMigrationTargetsDistinct(target, current);

  const entries = await readdir(current, { withFileTypes: true });
  // 预扫待复制条目字节数（跳过项不计）。GB 级目录秒级耗时，一次性成本。
  const copyable = entries.filter((e) => !MIGRATE_SKIP.has(e.name));
  const totalBytes = await prescanBytes(copyable, current);
  const hasBytes = totalBytes > 0;

  // 前置检查 2：目标磁盘可用空间充足性
  const { freeBytes } = await checkDiskSpace(target);
  if (freeBytes !== null && hasBytes && freeBytes < totalBytes) {
    const freeGb = (freeBytes / (1024 * 1024 * 1024)).toFixed(2);
    const reqGb = (totalBytes / (1024 * 1024 * 1024)).toFixed(2);
    throw new Error(L(`目标磁盘可用空间不足（剩余 ${freeGb} GB，需 ${reqGb} GB）`, `Insufficient disk space (${freeGb} GB free, ${reqGb} GB required)`));
  }

  const skipped = entries.length - copyable.length;
  let copied = 0;
  let copiedBytes = 0;
  let items = 0;
  let lastEmit = 0;
  const emit = (name: string, force = false): void => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < PROGRESS_THROTTLE_MS) return;
    lastEmit = now;
    const percent = hasBytes ? Math.min(99, Math.floor((copiedBytes / totalBytes) * 100)) : null;
    try {
      onProgress({ current: name, items, entries: copied, totalEntries: entries.length, percent });
    } catch {
      /* 进度回调异常不阻断复制 */
    }
  };

  // 复制阶段：临时禁用 Electron ASAR 拦截。Electron 对任何含 `.asar` 的路径都
  //  走归档分支（实测 33.x：非归档包路径直接抛 `Invalid package <path>`），
  //  userData 内的检出目录常带 .asar 资源，不旁路必崩；finally 保证复原。
  type ElectronProcess = NodeJS.Process & { noAsar?: boolean };
  const ep = process as ElectronProcess;
  const prevNoAsar = ep.noAsar;
  ep.noAsar = true;
  try {
    for (const e of copyable) {
      emit(e.name, true);
      // preserveTimestamps：保留原 mtime，避免迁移后依赖时间戳的缓存
      // （按 path+size+mtime 指纹去重的本地缓存）整库失效、白烧外部 API。
      await cp(join(current, e.name), join(target, e.name), {
        recursive: true,
        force: true,
        preserveTimestamps: true,
        filter: async (src, dest) => {
          // 1. 依赖目录 node_modules 绝不迁移（非业务数据，体积庞大且可能含损坏外链/ASAR）
          if (basename(src) === 'node_modules') return false;

          // 2. 符号链接安全处理（Windows 普通权限无法创建 symlink 时不致命阻断）
          try {
            const ls = await lstat(src);
            if (ls.isSymbolicLink()) {
              try {
                const linkTarget = await readlink(src);
                if (process.platform === 'win32') {
                  const targetStat = await stat(linkTarget).catch(() => null);
                  const type = targetStat?.isDirectory() ? 'junction' : 'file';
                  await symlink(linkTarget, dest, type);
                } else {
                  await symlink(linkTarget, dest);
                }
              } catch (linkErr) {
                log.warn('settings', 'skipped symlink during migration due to permissions', { src, dest }, linkErr);
              }
              return false;
            }
            if (ls.isFile()) copiedBytes += ls.size;
          } catch {
            /* 状态获取失败跳过 */
          }
          items += 1;
          emit(e.name);
          return true;
        },
      });
      copied += 1;
      emit(e.name, true);
    }
  } finally {
    ep.noAsar = prevNoAsar;
  }
  if (onProgress) {
    try {
      onProgress({ current: '', items, entries: copied, totalEntries: entries.length, percent: hasBytes ? 100 : null });
    } catch {
      /* 同上 */
    }
  }
  // 路径 rebase：复制刚完成、指针未写 —— 把新目录下持久化数据里的旧前缀
  // 统一改写为新前缀（消息 attachments/魔法贴标记、cron/赛马附件、scratch
  // 会话 cwd、outbox 排队消息）。源目录保持原样（待删除的备份，不做双写）。
  // 失败只记日志绝不抛出 —— rebase 是尽力而为的修复，不能阻断迁移本身。
  let rebased = 0;
  try {
    rebased = rebaseTargetDir(target, current);
  } catch (err) {
    log.warn('settings', 'data dir path rebase failed', { target }, err);
  }
  // worktree 双指针修复（G10）：rebase 已把 sessions.json 里的检出路径改写
  // 到新目录，源仓库 .git/worktrees/<name>/gitdir 仍指旧路径 —— 逐个 repair。
  // 尽力而为不阻断迁移；源仓库失踪的跳过（恢复时走 ensureAlive 报错链路）。
  try {
    await repairMigratedWorktrees(target);
  } catch (err) {
    log.warn('settings', 'worktree repair after migration failed', { target }, err);
  }
  setDataDir(path);
  const result: DataDirMigrateResult = {
    target,
    entries: copied,
    skipped,
    durationMs: Date.now() - started,
    sourceDir: current,
    rebased,
    // 原目录 = 默认目录（打包版）时，兜底指引就落在里面：渲染层据此提示
    // 用户勿手动整删（程序删除路径会自动重建指引，手动删不会）。
    beaconAtSource: app.isPackaged && isSamePathIdentity(current, defaultDataDir()),
  };
  log.info('settings', 'data dir migrated', { target, entries: copied, skipped, durationMs: result.durationMs, rebased });
  return result;
}

/** 对新目录下的持久化数据做路径前缀改写；返回改写文件数。
 *  单文件失败 warn 后继续；无文件/解析失败按 0 跳过。 */
function rebaseTargetDir(target: string, oldRoot: string): number {
  const rebaseOptions = process.platform === 'darwin' ? { caseInsensitive: pathVolumeCaseInsensitive(oldRoot) } : undefined;
  let count = 0;
  // rebase 函数统一返回 { changed, value } —— 调用方写回 value，规避按
  // 字段名猜测取值的脆弱写法。
  const rewrite = (file: string, fn: (parsed: unknown) => { changed: boolean; value: unknown }): void => {
    try {
      if (!existsSync(file)) return;
      const r = fn(JSON.parse(readFileSync(file, 'utf8')) as unknown);
      if (!r.changed) return;
      writeFileAtomicSync(file, JSON.stringify(r.value));
      count += 1;
    } catch (err) {
      log.warn('settings', 'path rebase file skipped', { file }, err);
    }
  };
  // messages/*.json（含 *.undo-bak.json 全量备份，结构同款）。
  const msgsDir = join(target, 'messages');
  try {
    for (const name of readdirSync(msgsDir)) {
      if (!name.endsWith('.json')) continue;
      rewrite(join(msgsDir, name), (p) => {
        const r = rebaseMessages(p, oldRoot, target, rebaseOptions);
        return { changed: r.changed, value: r.msgs };
      });
    }
    // 增量 journal（*.journal.jsonl）：一行一个 op，op.msg 与快照同构 ——
    // 逐行改写，坏行原样保留（重放侧本就容忍残行）。
    for (const name of readdirSync(msgsDir)) {
      if (!name.endsWith('.journal.jsonl')) continue;
      const file = join(msgsDir, name);
      try {
        const lines = readFileSync(file, 'utf8').split('\n');
        let changed = false;
        const out = lines.map((line) => {
          const t = line.trim();
          if (!t) return line;
          try {
            const op = JSON.parse(t) as { op?: string; msg?: unknown };
            if (op.op !== 'put' || !op.msg) return line;
            const r = rebaseMessages([op.msg], oldRoot, target, rebaseOptions);
            if (!r.changed) return line;
            changed = true;
            return JSON.stringify({ ...op, msg: r.msgs[0] });
          } catch {
            return line;
          }
        });
        if (changed) {
          writeFileAtomicSync(file, out.join('\n'));
          count += 1;
        }
      } catch (err) {
        log.warn('settings', 'path rebase journal skipped', { file }, err);
      }
    }
  } catch {
    /* 目录不存在 = 无消息，跳过 */
  }
  // pi-sessions/**/*.jsonl：递归原子改写首行 session.cwd（涵盖扁平交接文件与按项目分子目录的真实会话）。
  // 采用白名单制：仅把确认首行合法且已完成对齐的 .jsonl 记入 verifiedPiSessionFiles；
  // 任一目录读错（非 ENOENT）、文件读/写错或损坏首行均不进白名单，由 rebaseSessionMetas 自动保持旧 engineSessionCwd 阻断恢复。
  const verifiedPiSessionFiles = new Set<string>();
  const piDir = join(target, 'pi-sessions');
  const piWalkStack = [piDir];
  while (piWalkStack.length > 0) {
    const dir = piWalkStack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        log.warn('settings', 'path rebase pi-sessions dir scan skipped', { dir }, err);
      }
      continue;
    }
    for (const entry of entries) {
      const fullPath = join(dir, String(entry.name));
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        piWalkStack.push(fullPath);
        continue;
      }
      if (!entry.isFile() || !String(entry.name).endsWith('.jsonl')) continue;
      try {
        const raw = readFileSync(fullPath, 'utf8');
        const r = rebasePiSessionHeaderCwd(raw, oldRoot, target, rebaseOptions);
        if (!r.validHeader) {
          log.warn('settings', 'path rebase pi session header invalid; resume will stay cwd-blocked', { file: fullPath });
          continue;
        }
        if (r.changed) {
          writeFileAtomicSync(fullPath, r.content);
          count += 1;
        }
        verifiedPiSessionFiles.add(fullPath);
      } catch (err) {
        log.warn('settings', 'path rebase pi session header skipped', { file: fullPath }, err);
      }
    }
  }
  rewrite(join(target, 'sessions.json'), (p) => {
    const r = rebaseSessionMetas(p, oldRoot, target, {
      ...rebaseOptions,
      verifiedPiSessionFiles,
    });
    return { changed: r.changed, value: r.metas };
  });
  rewrite(join(target, 'cron-tasks.json'), (p) => {
    const r = rebaseCronTasks(p, oldRoot, target, rebaseOptions);
    return { changed: r.changed, value: r.tasks };
  });
  rewrite(join(target, 'races.json'), (p) => {
    const r = rebaseRaces(p, oldRoot, target, rebaseOptions);
    return { changed: r.changed, value: r.groups };
  });
  rewrite(join(target, 'outbox.json'), (p) => {
    const r = rebaseOutbox(p, oldRoot, target, rebaseOptions);
    return { changed: r.changed, value: r.outbox };
  });
  if (count > 0) log.info('settings', 'data dir path rebase done', { target, files: count });
  return count;
}

/** 待删标记文件：记在「重启后生效目录」（指针指向或默认）里，下次启动时执行。
 *  立即删在 Windows 上必然失败——Chromium/LevelDB 句柄要到进程退出才释放；
 *  延迟到从新目录启动后删，彼时旧目录无任何句柄。 */
function pendingRemoveFile(): string {
  return join(readPointer() ?? defaultDataDir(), 'pending-remove.json');
}

/** 目录「曾经是本程序 userData」的合法性：白名单（默认目录/当前指针）∪
 *  签名检查（顶层有 settings.json / sessions.json / cron-tasks.json /
 *  races.json 之一）。覆盖自定义→自定义迁移：旧 custom 目录不在白名单，
 *  但签名足以证明它确实是本程序的数据目录（防误删任意目录的底线不变）。 */
function isKnownDataDir(p: string): boolean {
  const pointer = readPointer();
  if (isSamePathIdentity(p, defaultDataDir()) || (pointer && isSamePathIdentity(p, pointer))) return true;
  try {
    const names = readdirSync(p);
    return ['settings.json', 'sessions.json', 'cron-tasks.json', 'races.json'].some((f) => names.includes(f));
  } catch {
    return false;
  }
}

/** 调度删除迁移后的原数据目录（dataDirRemoveOld IPC）：校验后写待删标记，
 *  实际删除延迟到下次启动（processPendingOldDataDir）。重启是迁移收尾的
 *  必经步骤（settings/渲染层都要换目录），标记文件随指针一起落在新目录。 */
export function scheduleOldDataDirRemoval(path: string): void {
  const p = path.trim();
  if (!p || !isAbsolute(p)) throw new Error(`invalid path: ${path}`);
  // 拒删「重启后将生效的目录」而非进程内当前目录——迁移完成但未重启时
  // 进程内 userData 仍是旧目录（sourceDir 恰好就是它），按当前判必误拒。
  const next = readPointer() ?? defaultDataDir();
  if (isSamePathIdentity(p, next)) {
    throw new Error('refusing to delete the next data directory');
  }
  if (!isKnownDataDir(p)) throw new Error('path is not a known data directory of this app');
  const f = pendingRemoveFile();
  mkdirSync(dirname(f), { recursive: true });
  writeJsonAtomicSync(f, { removeOld: p });
  log.info('settings', 'old data dir removal scheduled', { path: p, marker: f });
}

/** 启动时执行待删标记（从新目录运行，旧目录已无句柄）：MIGRATE_SKIP 逐项
 *  摘锁（Chromium 锁文件删不掉的瞬态）后整目录进回收站。失败保留标记
 *  下次重试；标记非法（非本程序数据目录/内容损坏）直接清除。
 *  删除的是默认目录时重建兜底指引/macOS 主指针（它在默认目录内随目录进了回收站，
 *  先捕获并按 last-launched-wins 语义原位写回）。 */
export async function processPendingOldDataDir(): Promise<void> {
  // 隔离运行（CS_USER_DATA_DIR / --user-data-dir）严禁消费或删除真实用户数据目录的待删标记。
  if (isolationOverride()) return;
  const currentUserData = app.getPath('userData');
  const f = join(currentUserData, 'pending-remove.json');
  let p: string | undefined;
  try {
    if (!existsSync(f)) return;
    const parsed = JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) as { removeOld?: unknown };
    const v = typeof parsed.removeOld === 'string' ? parsed.removeOld.trim() : '';
    p = v && isAbsolute(v) ? normalize(v) : undefined;
  } catch {
    p = undefined;
  }
  if (!p) {
    try {
      unlinkSync(f);
    } catch { /* 摘不掉也无害：内容已判非法，下次再清 */ }
    log.warn('settings', 'invalid pending-remove marker cleared', { file: f });
    return;
  }
  const preservedPointer = readPointer();
  const next = preservedPointer ?? defaultDataDir();
  if (isSamePathIdentity(p, currentUserData) || isSamePathIdentity(p, next) || !isKnownDataDir(p)) {
    try {
      unlinkSync(f);
    } catch { /* 同上 */ }
    log.warn('settings', 'stale pending-remove marker cleared', { file: f, path: p });
    return;
  }
  const deletingDefault = isSamePathIdentity(p, defaultDataDir());
  const pf = pointerFile();
  const fb = fallbackPointerFile();
  const singleGlobalPointer = isSamePathIdentity(pf, fb);

  if (!existsSync(p)) {
    if (deletingDefault && preservedPointer && singleGlobalPointer) {
      try {
        mkdirSync(dirname(pf), { recursive: true });
        writeJsonAtomicSync(pf, { dataDir: preservedPointer });
      } catch (err) {
        log.warn('settings', 'failed to restore missing macOS data path pointer before clearing marker', { file: pf }, err);
        return;
      }
    }
    try {
      unlinkSync(f);
    } catch { /* 同上 */ }
    log.info('settings', 'pending old data dir already gone', { path: p });
    return;
  }

  // Chromium 锁文件（删不掉的瞬态）先摘除，剩余目录进回收站（macOS 单指针模式下绝不提前删 data-path.json）。
  for (const name of MIGRATE_SKIP) {
    if (singleGlobalPointer && deletingDefault && name === 'data-path.json') continue;
    try {
      rmSync(join(p, name), { recursive: true, force: true, maxRetries: 1 });
    } catch { /* 单项失败不阻断：trashItem 整目录兜底 */ }
  }

  if (deletingDefault && preservedPointer && singleGlobalPointer) {
    // macOS 打包态无 exe 旁指针，唯一指针即 defaultDataDir()/data-path.json：
    // 绝不整体 trash defaultDataDir 导致主指针随根目录消失；只将同级旧条目逐个移入回收站，
    // 确保主指针始终留在原位且可回读后才清待删标记（失败则保留标记下次重试）。
    let entries: string[];
    try {
      entries = readdirSync(p);
    } catch (err) {
      log.warn('settings', 'list default data dir failed, will retry next launch', { path: p }, err);
      return;
    }
    for (const entry of entries) {
      if (entry === 'data-path.json') continue;
      try {
        await shell.trashItem(join(p, entry));
      } catch (err) {
        log.warn('settings', 'trash default data dir entry failed, will retry next launch', { path: join(p, entry) }, err);
        return;
      }
    }
    try {
      if (readPointerFile(pf) !== preservedPointer) {
        mkdirSync(dirname(pf), { recursive: true });
        writeJsonAtomicSync(pf, { dataDir: preservedPointer });
      }
    } catch (err) {
      log.warn('settings', 'failed to verify data path pointer after clearing default dir entries', { file: pf }, err);
      return;
    }
    log.info('settings', 'old default data dir contents removed while preserving pointer', { path: p });
    try {
      unlinkSync(f);
    } catch { /* 摘不掉也无害：下次启动会幂等重校 */ }
    return;
  }

  try {
    await shell.trashItem(p);
  } catch (err) {
    log.warn('settings', 'trash old data dir failed, will retry next launch', { path: p }, err);
    return; // 保留标记，下次启动重试
  }
  log.info('settings', 'old data dir removed', { path: p });
  if (deletingDefault && preservedPointer) {
    writeFallbackPointer(preservedPointer);
  }
  try {
    unlinkSync(f);
  } catch { /* 摘不掉也无害：目录已删，标记成孤儿下次启动清 */ }
}
