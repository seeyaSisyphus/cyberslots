/**
 * raceExternalTarget — 工作区外交付目标的机械化快照采集与核验（契约 483 加固）。
 *
 * 原则：
 * - 路径只从**可信需求文本**（`finalPlan` / `supplement` / 提炼稿，最多 16 个）抽取，绝不采信审计员自由文本；
 * - 全部磁盘访问走异步 `fsp` + 超时保护（防 UNC/网络盘阻塞主进程）；
 * - 经 `realpath`（不存在的文件取父目录 `realpath`）排除软链绕回 `cwd` 内部的路径；
 * - 小文件（≤ 4MB）比对 SHA-256（防 `touch` 伪造 `mtime`），目录按一层浅列表（≤ 2000 条）哈希；
 * - 任一语义模糊（写意图 vs 参考意图不清、glob、UNC、目录超限、混合项目路径且 diff 为空）一律转人工裁决（`needs_human`）；
 * - 原始外部路径与哈希仅存主进程 `RaceGroup.externalTargetBaseline`，绝不进入远端投影。
 */

import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { RaceExternalTargetBaseline, RaceExternalTargetEntry } from '@shared/race';
import { extractExternalTargetPaths, textMentionsProjectFile } from '@shared/raceAuditParser';

const MAX_EXTERNAL_TARGETS = 16;
const MAX_HASH_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DIR_ENTRIES = 2000;
const FS_OP_TIMEOUT_MS = 1500;
const TOTAL_SNAPSHOT_DEADLINE_MS = 2000;
const VOLATILE_SYSTEM_PREFIX_RE = /^(?:\/var\/log(?:\/|$)|\/proc(?:\/|$)|\/sys(?:\/|$))/i;

function isUncOrNetworkPath(p: string): boolean {
  return /^\\\\|^\/\//.test(p);
}

function isVolatileSystemPath(p: string): boolean {
  return VOLATILE_SYSTEM_PREFIX_RE.test(p.replace(/\\/g, '/'));
}

function expandHome(raw: string): string {
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return join(homedir(), raw.slice(2));
  }
  return raw;
}

function normalizeCmp(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
}

function isWithinDir(rootReal: string, candidateReal: string): boolean {
  const r = normalizeCmp(rootReal);
  const c = normalizeCmp(candidateReal);
  return c === r || c.startsWith(`${r}/`);
}

function withTimeout<T>(promise: Promise<T>, ms = FS_OP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((res, rej) => {
    const timer = setTimeout(() => rej(new Error('fs_timeout')), ms);
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        res(v);
      },
      (e) => {
        clearTimeout(timer);
        rej(e);
      },
    );
  });
}

async function resolveRealForCheck(absPath: string): Promise<{ real: string; exists: boolean } | null> {
  try {
    const real = await withTimeout(fsp.realpath(absPath));
    return { real, exists: true };
  } catch {
    // 目标尚不存在：对最近存在的父目录做 realpath，防父目录软链绕回 cwd 内。
    let cur = absPath;
    const tail: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const parent = dirname(cur);
      if (parent === cur) return null;
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ''));
      cur = parent;
      try {
        const realParent = await withTimeout(fsp.realpath(cur));
        return { real: join(realParent, ...tail), exists: false };
      } catch {
        // continue climbing
      }
    }
    return null;
  }
}

async function hashFileSha256(absPath: string): Promise<string> {
  const buf = await withTimeout(fsp.readFile(absPath));
  return createHash('sha256').update(buf).digest('hex');
}

async function hashShallowDir(absPath: string, deadlineMs: number): Promise<{ hash?: string; tooLarge?: boolean; timedOut?: boolean }> {
  const entries = await withTimeout(fsp.readdir(absPath, { withFileTypes: true }));
  if (entries.length > MAX_DIR_ENTRIES) return { tooLarge: true };
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const h = createHash('sha256');
  for (const ent of sorted) {
    if (Date.now() > deadlineMs) return { timedOut: true };
    const childPath = join(absPath, ent.name);
    let st: Awaited<ReturnType<typeof fsp.lstat>> | undefined;
    try {
      st = await withTimeout(fsp.lstat(childPath));
    } catch {
      st = undefined;
    }
    const kind = ent.isDirectory() ? 'd' : ent.isSymbolicLink() ? 'l' : 'f';
    h.update(`${ent.name}|${kind}|${st?.size ?? -1}|${Math.floor(st?.mtimeMs ?? -1)}\n`);
  }
  return { hash: h.digest('hex') };
}

async function snapshotSinglePath(absPath: string, deadlineMs: number): Promise<RaceExternalTargetEntry> {
  if (Date.now() > deadlineMs || isUncOrNetworkPath(absPath) || isVolatileSystemPath(absPath)) {
    return { path: absPath, exists: false, kind: 'other', status: 'unverifiable' };
  }
  let st: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    st = await withTimeout(fsp.lstat(absPath));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { path: absPath, exists: false, kind: 'missing', status: 'ok' };
    }
    return { path: absPath, exists: false, kind: 'other', status: 'unverifiable' };
  }
  if (st.isSymbolicLink()) {
    return { path: absPath, exists: true, kind: 'symlink', status: 'unverifiable' };
  }
  if (st.isFile()) {
    if (st.size > MAX_HASH_FILE_BYTES) {
      return { path: absPath, exists: true, kind: 'file', size: st.size, mtimeMs: Math.floor(st.mtimeMs), status: 'unverifiable' };
    }
    try {
      const sha256 = await hashFileSha256(absPath);
      return { path: absPath, exists: true, kind: 'file', size: st.size, mtimeMs: Math.floor(st.mtimeMs), sha256, status: 'ok' };
    } catch {
      return { path: absPath, exists: true, kind: 'file', size: st.size, mtimeMs: Math.floor(st.mtimeMs), status: 'unverifiable' };
    }
  }
  if (st.isDirectory()) {
    try {
      const res = await hashShallowDir(absPath, deadlineMs);
      if (res.tooLarge || res.timedOut || !res.hash) {
        return { path: absPath, exists: true, kind: 'dir', status: 'unverifiable' };
      }
      return { path: absPath, exists: true, kind: 'dir', sha256: res.hash, status: 'ok' };
    } catch {
      return { path: absPath, exists: true, kind: 'dir', status: 'unverifiable' };
    }
  }
  return { path: absPath, exists: true, kind: 'other', status: 'unverifiable' };
}

/**
 * 在首次非 resuming `building` 或 `audit_repair` 建场时从可信需求文本采集工作区外目标基线快照。
 * 返回 `undefined` 表示需求里未检测到明确外部路径（常规仓内任务，零开销）。
 */
export async function captureExternalTargetBaseline(
  cwd: string,
  reqSpecText: string,
  nowMs = Date.now(),
): Promise<RaceExternalTargetBaseline | undefined> {
  const deadlineMs = Date.now() + TOTAL_SNAPSHOT_DEADLINE_MS;
  const extracted = extractExternalTargetPaths(reqSpecText, {
    maxPaths: MAX_EXTERNAL_TARGETS,
    isWin32: process.platform === 'win32',
  });
  if (extracted.paths.length === 0 && !extracted.ambiguous && !extracted.hasGlob && !extracted.hasUnc) {
    return undefined;
  }
  let cwdReal: string;
  try {
    cwdReal = cwd ? await withTimeout(fsp.realpath(cwd)) : '';
  } catch {
    cwdReal = cwd ? resolve(cwd) : '';
  }

  const targets: RaceExternalTargetEntry[] = [];
  let ambiguous = extracted.ambiguous || extracted.hasGlob || extracted.hasUnc;
  let insideProjectPathFound = false;

  for (const item of extracted.paths) {
    const expanded = expandHome(item.path);
    if (!isAbsolute(expanded)) {
      if (item.intent === 'write') ambiguous = true;
      continue;
    }
    if (isUncOrNetworkPath(expanded)) {
      if (item.intent === 'write') {
        targets.push({ path: expanded, exists: false, kind: 'other', status: 'unverifiable' });
        ambiguous = true;
      }
      continue;
    }
    const resolved = await resolveRealForCheck(expanded);
    if (!resolved) {
      if (item.intent === 'write') {
        targets.push({ path: expanded, exists: false, kind: 'other', status: 'unverifiable' });
        ambiguous = true;
      }
      continue;
    }
    if (cwdReal && isWithinDir(cwdReal, resolved.real)) {
      if (item.intent === 'write') insideProjectPathFound = true;
      continue;
    }
    if (item.intent === 'reference') {
      continue;
    }
    if (item.intent === 'ambiguous') {
      ambiguous = true;
      continue;
    }
    if (targets.length < MAX_EXTERNAL_TARGETS) {
      targets.push(await snapshotSinglePath(expanded, deadlineMs));
    } else {
      ambiguous = true;
    }
  }

  const hasProjectPathMention = insideProjectPathFound || textMentionsProjectFile(reqSpecText);
  if (targets.length === 0 && !ambiguous) {
    return undefined;
  }
  return {
    capturedAt: nowMs,
    targets,
    ...(ambiguous ? { ambiguous: true } : {}),
    ...(hasProjectPathMention ? { hasProjectPathMention: true } : {}),
  };
}

export type ExternalTargetVerifyOutcome = 'verified' | 'not_changed' | 'needs_human';

export interface ExternalTargetVerifyResult {
  readonly outcome: ExternalTargetVerifyOutcome;
  readonly reason: string;
}

function entryChanged(before: RaceExternalTargetEntry, after: RaceExternalTargetEntry): boolean {
  if (before.status !== 'ok' || after.status !== 'ok') return false;
  if (before.exists !== after.exists) return true;
  if (!before.exists && !after.exists) return false;
  if (before.kind !== after.kind) return true;
  // 文件与目录统一比对内容/列表哈希，防止仅 `touch` 改 mtime 伪造交付。
  if (before.sha256 && after.sha256) return before.sha256 !== after.sha256;
  return false;
}

/**
 * 审计空工作区 diff + 审计员真 PASS 时校验外部目标基线对比。
 * - 全部写意图目标均经快照确认实质变更且无模糊/项目内路径混合 → `verified`
 * - 全部写意图目标均未变化（且无模糊） → `not_changed`
 * - 部分变化 / 模糊 / 不可核验 / 混合项目路径 / 仅审计员口头声称非文件外部终态 → `needs_human`
 */
export async function verifyExternalTargetBaseline(
  baseline: RaceExternalTargetBaseline | undefined,
  opts?: {
    auditorClaimedExternal?: boolean;
    verifiedExternalPaths?: readonly string[];
  },
): Promise<ExternalTargetVerifyResult> {
  if (!baseline || baseline.targets.length === 0) {
    if (baseline?.ambiguous || opts?.auditorClaimedExternal) {
      return { outcome: 'needs_human', reason: 'external_target_unverifiable' };
    }
    return { outcome: 'not_changed', reason: 'no_external_targets' };
  }
  if (baseline.ambiguous || baseline.hasProjectPathMention) {
    return { outcome: 'needs_human', reason: 'external_target_ambiguous_or_mixed' };
  }
  if (baseline.targets.some((t) => t.status !== 'ok')) {
    return { outcome: 'needs_human', reason: 'external_target_unverifiable' };
  }

  const deadlineMs = Date.now() + TOTAL_SNAPSHOT_DEADLINE_MS;
  let changedCount = 0;
  const changedPaths = new Set<string>();
  for (const before of baseline.targets) {
    if (Date.now() > deadlineMs) {
      return { outcome: 'needs_human', reason: 'external_target_unverifiable' };
    }
    const after = await snapshotSinglePath(before.path, deadlineMs);
    if (after.status !== 'ok') {
      return { outcome: 'needs_human', reason: 'external_target_unverifiable' };
    }
    if (entryChanged(before, after)) {
      changedCount += 1;
      changedPaths.add(normalizeCmp(before.path));
    }
  }

  if (changedCount === 0) {
    return { outcome: 'not_changed', reason: 'external_target_unchanged' };
  }
  if (changedCount < baseline.targets.length) {
    return { outcome: 'needs_human', reason: 'external_target_partial_change' };
  }
  if (opts?.verifiedExternalPaths !== undefined) {
    const claimed = new Set(opts.verifiedExternalPaths.map((p) => normalizeCmp(expandHome(p))));
    const allCovered = [...changedPaths].every((p) => claimed.has(p));
    if (!allCovered) {
      return { outcome: 'needs_human', reason: 'external_target_mismatch' };
    }
  }
  return { outcome: 'verified', reason: 'external_target_changed' };
}
