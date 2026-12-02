import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { extname, win32 } from 'node:path';

import { pathOpsForPaths, relativePathOr } from '../util/pathFlavor';
import {
  JS_TEMPLATE_EXTENSIONS,
  type CreatedFileIdentity,
  type FileToolWindow,
  type TurnAttributionBuffer,
  type TurnFileStat,
  type TurnRecord,
} from './changeTrackerTypes';
import { applyPatchReceipt, type EditReceipt } from './fileMutationRisk';

const MAX_VERIFY_PRETEXT_BYTES = 1024 * 1024;

function computeBlobSha1Hex(buf: Buffer): string {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

/** 校验 `abs` 严格位于 `root` 之下，且 `root` 到 `dirname(abs)` 的所有已存在父目录段均不是符号链接（防父目录 symlink 逃逸写/删区外文件）。 */
export function hasSafeParentChain(root: string, abs: string): boolean {
  const ops = pathOpsForPaths(root, abs);
  const rel = ops.relative(root, abs);
  if (!rel || rel === '.' || rel === '..' || ops.isAbsolute(rel)) return false;
  const segs = ops === win32 ? rel.split(/[\\/]/) : rel.split('/');
  if (segs.includes('..') || segs.some((seg) => seg === '')) return false;
  let cur = root;
  for (let i = 0; i < segs.length - 1; i += 1) {
    cur = ops.join(cur, segs[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    }
  }
  return true;
}

/** 采集常规文件的身份签名（inode/时间戳/大小/内容 git blob sha1），用于防御删除-重建 ABA；传入 root 时同步校验父目录链不含 symlink。 */
export function captureFileIdentity(abs: string, root?: string): CreatedFileIdentity | null {
  if (root !== undefined && !hasSafeParentChain(root, abs)) return null;
  try {
    const st = lstatSync(abs);
    if (!st.isFile()) return null;
    const buf = readFileSync(abs);
    return {
      dev: st.dev,
      ino: st.ino,
      birthtimeMs: Number.isFinite(st.birthtimeMs) ? st.birthtimeMs : 0,
      ctimeMs: st.ctimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
      contentHash: computeBlobSha1Hex(buf),
    };
  } catch {
    return null;
  }
}

/** 采集写盘/复原前的现盘状态：ENOENT 返回 null（确无文件）；常规文件返回身份签名；父目录 symlink、非常规或不可读返回 undefined（fail-closed）。 */
export function capturePreOpState(abs: string, root?: string): CreatedFileIdentity | null | undefined {
  if (root !== undefined && !hasSafeParentChain(root, abs)) return undefined;
  try {
    const st = lstatSync(abs);
    if (!st.isFile()) return undefined;
    const buf = readFileSync(abs);
    return {
      dev: st.dev,
      ino: st.ino,
      birthtimeMs: Number.isFinite(st.birthtimeMs) ? st.birthtimeMs : 0,
      ctimeMs: st.ctimeMs,
      mtimeMs: st.mtimeMs,
      size: st.size,
      contentHash: computeBlobSha1Hex(buf),
    };
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : undefined;
  }
}

/** 校验写盘/复原前的现盘状态：expectedId===null 要求路径不存在（ENOENT，含防悬空符号链接），否则要求常规文件实例完全匹配；传入 root 时同步校验父目录链不含 symlink。 */
export function matchesPreOpState(abs: string, expectedId: CreatedFileIdentity | null | undefined, root?: string): boolean {
  if (expectedId === undefined) return false;
  if (root !== undefined && !hasSafeParentChain(root, abs)) return false;
  if (expectedId === null) {
    try {
      lstatSync(abs);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    }
  }
  return matchesFileIdentity(abs, expectedId, root);
}

/** 写前读取小体积 UTF-8 常规文件原文（用于完成帧即时重放 replace/patch 回执，大文件或非 UTF-8 返回 undefined）。 */
export function readSmallUtf8ForVerify(abs: string): string | undefined {
  try {
    const st = lstatSync(abs);
    if (!st.isFile() || st.size > MAX_VERIFY_PRETEXT_BYTES) return undefined;
    const buf = readFileSync(abs);
    const decoded = buf.toString('utf8');
    return Buffer.from(decoded, 'utf8').equals(buf) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** 判断回执是否携带明确新建文件语义（created:true 或 /dev/null / Add File 补丁）。 */
export function isConfirmedNewFileReceipt(receipt: EditReceipt | undefined): boolean {
  if (!receipt) return false;
  if (receipt.created === true) return true;
  return (
    receipt.kind === 'patch' &&
    typeof receipt.patch === 'string' &&
    /(?:^|\n)(?:--- \/dev\/null|\*\*\* Add File: )/.test(receipt.patch)
  );
}

/** 内部匿名写者哨兵（与 `tool:<id>` 命名空间数学不相交，任意引擎 toolCallId 均不可能碰撞）。 */
export const ANON_OWNER_KEY = 'anon';

/** 将引擎 `toolCallId` 映射到与 `ANON_OWNER_KEY` 严格不相交的内部 owner 键空间。 */
export function ownerKeyOfToolId(toolCallId?: string): string {
  return toolCallId !== undefined && toolCallId !== '' ? `tool:${toolCallId}` : ANON_OWNER_KEY;
}

export function collectTurnToolKeys(
  buf: TurnAttributionBuffer & { windows?: ReadonlyMap<string, unknown> },
): Set<string> {
  const out = new Set<string>(buf.opaqueWriterKeys);
  const addMapKeys = (map: ReadonlyMap<string, unknown> | undefined): void => {
    for (const key of map?.keys() ?? []) out.add(key);
  };
  const addOwnerSets = (map: ReadonlyMap<string, ReadonlySet<string>> | undefined): void => {
    for (const owners of map?.values() ?? []) for (const key of owners) out.add(key);
  };
  addMapKeys(buf.windows);
  addMapKeys(buf.toolPaths);
  addMapKeys(buf.toolStatus);
  addMapKeys(buf.shellNamedByTool);
  for (const key of buf.mutationTools ?? []) out.add(key);
  addOwnerSets(buf.successOwners);
  addOwnerSets(buf.completedEditOwners);
  addOwnerSets(buf.pendingCreateStampOwners);
  addOwnerSets(buf.reconfirmedCreatedOwners);
  addOwnerSets(buf.confirmedCreatedOwners);
  for (const receipts of buf.receipts?.values() ?? []) {
    for (const receipt of receipts) out.add(ownerKeyOfToolId(receipt.toolCallId));
  }
  return out;
}

export function routeOpaqueWrite(
  active: readonly TurnAttributionBuffer[],
  turns: readonly TurnRecord[],
  toolCallId?: string,
): { active: TurnAttributionBuffer[]; settled?: TurnRecord } {
  const buffers = [...new Set(active)];
  if (toolCallId !== undefined && toolCallId !== '') {
    const key = ownerKeyOfToolId(toolCallId);
    const owned = buffers.filter((buf) => collectTurnToolKeys(buf).has(key));
    if (owned.length > 0) return { active: owned };
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i]!;
      if (turn.toolKeys?.includes(key)) return { active: [], settled: turn };
    }
  }
  return { active: buffers, settled: buffers.length === 0 ? turns.at(-1) : undefined };
}

export function markOpaqueWrite(
  buf: TurnAttributionBuffer & { hasMutation?: boolean },
  toolCallId?: string,
): void {
  buf.opaqueWrites = true;
  if (toolCallId !== undefined) (buf.opaqueWriterKeys ??= new Set()).add(ownerKeyOfToolId(toolCallId));
  if ('hasMutation' in buf) buf.hasMutation = true;
}

export function markCompletedEditOwner(buf: TurnAttributionBuffer, abs: string, ownerKey: string): void {
  const owners = (buf.completedEditOwners ??= new Map()).get(abs) ?? new Set<string>();
  owners.add(ownerKey);
  buf.completedEditOwners.set(abs, owners);
}

export function hasCompletedEditOwner(buf: TurnAttributionBuffer, abs: string, ownerKey: string): boolean {
  return buf.completedEditOwners?.get(abs)?.has(ownerKey) ?? false;
}

function hasOwnerKey(map: ReadonlyMap<string, ReadonlySet<string>> | undefined, key: string): boolean {
  if (!map) return false;
  for (const set of map.values()) if (set.has(key)) return true;
  return false;
}

export function bufferOwnsTool(
  buf: TurnAttributionBuffer & { windows?: ReadonlyMap<string, FileToolWindow> },
  key: string,
  onlyAbs?: string,
  onlyRel?: string,
): boolean {
  if (onlyAbs !== undefined && key === ANON_OWNER_KEY) {
    return Boolean(
      buf.pendingCreateStampOwners?.get(onlyAbs)?.has(key) ||
        buf.reconfirmedCreatedOwners?.get(onlyAbs)?.has(key) ||
        buf.confirmedCreatedOwners?.get(onlyAbs)?.has(key) ||
        (onlyRel !== undefined && buf.successOwners?.get(onlyRel)?.has(key)),
    );
  }
  return Boolean(
    buf.windows?.has(key) ||
      buf.toolPaths?.has(key) ||
      buf.shellNamedByTool?.has(key) ||
      buf.mutationTools?.has(key) ||
      hasOwnerKey(buf.pendingCreateStampOwners, key) ||
      hasOwnerKey(buf.reconfirmedCreatedOwners, key) ||
      hasOwnerKey(buf.confirmedCreatedOwners, key),
  );
}

export function findOwnedBufferInQueue<T extends TurnAttributionBuffer & { windows?: ReadonlyMap<string, FileToolWindow> }>(
  queue: readonly T[] | undefined,
  key: string,
  onlyAbs?: string,
  onlyRel?: string,
): T | undefined {
  if (!queue) return undefined;
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    const item = queue[i]!;
    if (bufferOwnsTool(item, key, onlyAbs, onlyRel)) return item;
  }
  return undefined;
}

/** 按 owner 首次登记顺序合并回执：已有同 toolCallId 则原位替换；
 *  新回执若其 owner 登记早于链中已有回执的 owner（或已有回执 owner 不在登记序中），判为乱序 fail-closed。 */
export function mergeReceiptInOwnerOrder(
  list: readonly EditReceipt[],
  receipt: EditReceipt,
  owners?: ReadonlySet<string>,
): { receipts: EditReceipt[]; outOfOrder: boolean } {
  const id = ownerKeyOfToolId(receipt.toolCallId);
  const idx = list.findIndex((r) => ownerKeyOfToolId(r.toolCallId) === id);
  if (idx >= 0) {
    return { receipts: list.map((r, i) => (i === idx ? receipt : r)), outOfOrder: false };
  }
  if (list.length > 0) {
    const order = owners ? [...owners] : [];
    const rawPos = order.indexOf(id);
    const ownerPos = rawPos >= 0 ? rawPos : order.length;
    const outOfOrder = list.some((r) => {
      const p = order.indexOf(ownerKeyOfToolId(r.toolCallId));
      return p < 0 || p > ownerPos;
    });
    if (outOfOrder) return { receipts: [...list], outOfOrder: true };
  }
  return { receipts: [...list, receipt], outOfOrder: false };
}

/** 判定某路径上除 ownerKey 外是否已有其他处于未终态的写前新建/复核写者（并发重叠）。 */
export function hasOtherActiveCreateOwner(
  pendingCreate: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  reconfirmed: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  abs: string,
  ownerKey: string,
): boolean {
  for (const map of [pendingCreate, reconfirmed]) {
    const set = map?.get(abs);
    if (!set) continue;
    for (const id of set) if (id !== ownerKey) return true;
  }
  return false;
}

/** 校验回执链是否覆盖同路径全部已知写者（含当前写者；排除半残链/匿名写者混编）。 */
export function hasCompleteReceiptCoverage(
  receipts: readonly EditReceipt[],
  successOwners?: ReadonlySet<string>,
  createdOwners?: ReadonlySet<string>,
  currentOwner?: string,
): boolean {
  if (receipts.length === 0) return false;
  const covered = new Set<string>();
  for (const r of receipts) {
    const key = ownerKeyOfToolId(r.toolCallId);
    if (key === ANON_OWNER_KEY) return false;
    covered.add(key);
  }
  if (currentOwner !== undefined && !covered.has(currentOwner)) return false;
  for (const set of [successOwners, createdOwners]) {
    if (!set) continue;
    for (const id of set) if (!covered.has(id)) return false;
  }
  return true;
}

/** 统一校验同路径回执链是否完整、保序、无并发重叠且确定性匹配现盘：
 *  返回 `'no-receipts'`（无回执且无丢弃）、`'match'`（完整链精确匹配现盘）或 `'reject'`（含 `outOfOrder` 供写入 `receiptDropped`）。 */
export function evaluateTurnReceiptChainForAbs(
  buf: TurnAttributionBuffer | undefined,
  abs: string,
  rel: string | undefined,
  opts: {
    allowRefresh?: boolean;
    directReceipt?: EditReceipt;
    ownerKey?: string;
    checkActiveCreateOwners?: boolean;
  } = {},
): { verdict: 'no-receipts' | 'match' | 'reject'; outOfOrder?: boolean } {
  const list = rel ? (buf?.receipts?.get(rel) ?? []) : [];
  if (
    (rel !== undefined && buf?.receiptDropped?.has(rel)) ||
    list.some((r) => buf?.toolStatus?.get(ownerKeyOfToolId(r.toolCallId)) === 'failed')
  ) {
    return { verdict: 'reject' };
  }
  let receipts = list;
  if (opts.directReceipt) {
    const merged = mergeReceiptInOwnerOrder(list, opts.directReceipt, rel ? buf?.successOwners?.get(rel) : undefined);
    if (merged.outOfOrder) return { verdict: 'reject', outOfOrder: true };
    receipts = merged.receipts;
  }
  if (receipts.length === 0) return { verdict: 'no-receipts' };
  if (
    (rel !== undefined && buf?.concurrentEditPaths?.has(rel)) ||
    (opts.checkActiveCreateOwners &&
      hasOtherActiveCreateOwner(buf?.pendingCreateStampOwners, buf?.reconfirmedCreatedOwners, abs, opts.ownerKey ?? '')) ||
    !hasCompleteReceiptCoverage(
      receipts,
      rel ? buf?.successOwners?.get(rel) : undefined,
      buf?.confirmedCreatedOwners?.get(abs),
      opts.ownerKey,
    )
  ) {
    return { verdict: 'reject' };
  }
  const baseText = buf?.reconfirmedCreatedPreText?.has(abs)
    ? buf.reconfirmedCreatedPreText.get(abs)
    : opts.allowRefresh === true
      ? undefined
      : opts.allowRefresh === false || buf?.confirmedNewFiles?.has(abs) || buf?.confirmedCreatedOwners?.has(abs)
        ? ''
        : undefined;
  return verifyReceiptListAgainstDisk(receipts, abs, baseText) === 'match'
    ? { verdict: 'match' }
    : { verdict: 'reject' };
}

/** 将回执（或同回合回执链）与磁盘当前字节比对，用于在完成帧即时拦截「写盘→终态前外部替换」ABA。 */
export function verifyReceiptListAgainstDisk(
  receipts: readonly EditReceipt[],
  abs: string,
  baseText?: string,
): 'match' | 'mismatch' | 'unknown' {
  if (receipts.length === 0) return 'unknown';
  let content: string | null = null;
  let deterministic = true;
  let allowNoTrailingNewline = false;
  for (const receipt of receipts) {
    if (receipt.kind === 'full') {
      content = receipt.newText;
      allowNoTrailingNewline = !!receipt.allowNoTrailingNewline;
      continue;
    }
    if (content === null) {
      if (isConfirmedNewFileReceipt(receipt)) content = '';
      else if (typeof baseText === 'string') content = baseText;
      else return 'unknown';
    }
    if (receipt.kind === 'patch') {
      if (!receipt.patch) return 'unknown';
      const patched = applyPatchReceipt(content, receipt.patch);
      if (patched === null) return 'unknown';
      content = patched;
      if (receipt.allowNoTrailingNewline) allowNoTrailingNewline = true;
      continue;
    }
    if (!receipt.oldText) return 'unknown';
    const count = countOccurrences(content, receipt.oldText);
    if (count === 0) return 'unknown';
    if (receipt.kind === 'replaceAll') {
      content = content.split(receipt.oldText).join(receipt.newText);
    } else if (count === 1) {
      content = content.replace(receipt.oldText, () => receipt.newText);
    } else {
      deterministic = false;
      content = content.split(receipt.oldText).join(receipt.newText);
    }
  }
  if (content === null) return 'unknown';
  let actualHash: string;
  try {
    const st = lstatSync(abs);
    if (!st.isFile()) return 'unknown';
    actualHash = computeBlobSha1Hex(readFileSync(abs));
  } catch {
    return 'unknown';
  }
  const candidates = new Set(blobHashCandidates(content));
  if (allowNoTrailingNewline && content.endsWith('\n')) {
    for (const alt of blobHashCandidates(content.slice(0, -1))) candidates.add(alt);
  }
  for (const candidate of candidates) {
    if (computeBlobSha1Hex(Buffer.from(candidate, 'utf8')) === actualHash) return 'match';
  }
  return deterministic ? 'mismatch' : 'unknown';
}

/** 校验磁盘现存文件与已登记的 `CreatedFileIdentity` 是否仍为同一份未篡改/未替换的文件实例。 */
export function matchesFileIdentity(abs: string, expected: CreatedFileIdentity | undefined, root?: string): boolean {
  if (!expected) return false;
  const cur = captureFileIdentity(abs, root);
  if (!cur) return false;
  if (cur.dev !== expected.dev || cur.ino !== expected.ino) return false;
  if (expected.birthtimeMs > 0 && cur.birthtimeMs > 0 && Math.abs(cur.birthtimeMs - expected.birthtimeMs) > 0.01) {
    return false;
  }
  if (Math.abs(cur.ctimeMs - expected.ctimeMs) > 0.01 || Math.abs(cur.mtimeMs - expected.mtimeMs) > 0.01) {
    return false;
  }
  return cur.size === expected.size && cur.contentHash === expected.contentHash;
}

/** 校验磁盘现存常规文件的 git blob hash 是否与预期 hash 匹配（兼容 sha1 / sha256 与缩写 hash）。 */
export function matchesFileBlobHash(abs: string, expectedHash: string | null | undefined): boolean {
  if (!expectedHash) return false;
  try {
    const st = lstatSync(abs);
    if (!st.isFile()) return false;
    const buf = readFileSync(abs);
    const algo = expectedHash.length === 64 ? 'sha256' : 'sha1';
    const actual = createHash(algo).update(`blob ${buf.length}\0`).update(buf).digest('hex');
    return sameBlobHash(actual, expectedHash);
  } catch {
    return false;
  }
}

/** 台账载入时校验单条 `CreatedFileIdentity` 字段完整性。 */
export function normalizeCreatedFileIdentity(value: unknown): CreatedFileIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Partial<CreatedFileIdentity>;
  if (
    typeof v.dev !== 'number' ||
    typeof v.ino !== 'number' ||
    typeof v.birthtimeMs !== 'number' ||
    typeof v.ctimeMs !== 'number' ||
    typeof v.mtimeMs !== 'number' ||
    typeof v.size !== 'number' ||
    typeof v.contentHash !== 'string' ||
    !v.contentHash
  ) {
    return undefined;
  }
  return {
    dev: v.dev,
    ino: v.ino,
    birthtimeMs: v.birthtimeMs,
    ctimeMs: v.ctimeMs,
    mtimeMs: v.mtimeMs,
    size: v.size,
    contentHash: v.contentHash,
  };
}

/** blob hash 相等判定（null = 该侧不存在）。兼容旧版缩写 hash（≥7 字符前缀匹配）。 */
export function sameBlobHash(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 7 && long.startsWith(short);
}

/** 回合 stats 的载入校验：逐项丢弃坏条目（旧台账 / 手工损坏不阻断整回合）。 */
export function normalizeTurnStats(value: unknown): Record<string, TurnFileStat> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, TurnFileStat> = {};
  for (const [rel, raw] of Object.entries(value as Record<string, unknown>)) {
    const e = raw as Partial<TurnFileStat> | null;
    if (!e || typeof e !== 'object') continue;
    if (typeof e.adds !== 'number' || typeof e.dels !== 'number') continue;
    if (e.status !== 'modified' && e.status !== 'added' && e.status !== 'deleted') continue;
    if (e.afterHash !== null && typeof e.afterHash !== 'string') continue;
    if (e.tier !== 'E1' && e.tier !== 'E2' && e.tier !== 'E3' && e.tier !== 'E4') continue;
    const stat: TurnFileStat = {
      adds: e.adds,
      dels: e.dels,
      status: e.status,
      afterHash: e.afterHash,
      tier: e.tier,
    };
    if (typeof e.afterHashKnown === 'boolean') stat.afterHashKnown = e.afterHashKnown;
    if (typeof e.verified === 'boolean') stat.verified = e.verified;
    if (typeof e.fmtAdds === 'number') stat.fmtAdds = e.fmtAdds;
    if (typeof e.fmtDels === 'number') stat.fmtDels = e.fmtDels;
    if (typeof e.fmtOnly === 'boolean') stat.fmtOnly = e.fmtOnly;
    out[rel] = stat;
  }
  return out;
}

const WINDOWS_ABS_REL_RE = /^[A-Za-z]:[\\/]/;

export function normRel(root: string, abs: string): string {
  const rel = relativePathOr(root, abs);
  return pathOpsForPaths(root, abs) === win32 ? rel.split(/[\\/]/).join('/') : rel;
}

/** 判定 `normRel(root, abs)` 产出的相对路径是否落在 `root` 之外（空串、`..`、`../...`、根/UNC 绝对路径、跨盘符路径）。 */
export function isOutsideRootRel(rel: string): boolean {
  return !rel || rel === '..' || rel.startsWith('../') || rel.startsWith('/') || WINDOWS_ABS_REL_RE.test(rel);
}

export function safeRead(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** 含 NUL 即视为二进制 —— 文本三方合并不适用（merge-file 会产出乱码）。 */
export function isBinaryish(content: string): boolean {
  return content.includes('\0');
}

/** needle 在 text 中出现的次数（非重叠；空 needle 视作 0 —— 回执必须非空）。 */
export function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = text.indexOf(needle, idx);
    if (found < 0) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

/** 回执重放结果的确定性字节候选：原始 / CRLF↔LF / 去加 BOM。 */
export function blobHashCandidates(content: string): string[] {
  const out = new Set<string>();
  out.add(content);
  const lf = content.replace(/\r\n/g, '\n');
  out.add(lf);
  out.add(lf.replace(/\n/g, '\r\n'));
  for (const variant of [...out]) {
    if (variant.startsWith('\uFEFF')) out.add(variant.slice(1));
    else out.add('\uFEFF' + variant);
  }
  return [...out];
}

/** patch（-U0）里某一侧的变更行号（1-based）。 */
export function hunkChangedLines(patch: string, side: 'from' | 'to'): number[] {
  const out: number[] = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of patch.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    const start = Number(side === 'from' ? m[1] : m[3]);
    const rawCount = side === 'from' ? m[2] : m[4];
    const count = rawCount === undefined ? 1 : Number(rawCount);
    for (let i = 0; i < count; i += 1) out.push(start + i);
  }
  return out;
}

/** JS/TS（及反引号字符串语言）里「行首位于模板字面量内部」的行号。 */
function templateLiteralStartLines(text: string, expressions: boolean): Set<number> {
  type Frame = { kind: 'code'; brace: number } | { kind: 'template' };
  const out = new Set<number>();
  const stack: Frame[] = [{ kind: 'code', brace: 0 }];
  const inTemplate = (): boolean => stack.some((f) => f.kind === 'template');
  let line = 1;
  let i = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\n') {
      line += 1;
      if (inTemplate()) out.add(line);
      lineComment = false;
      i += 1;
      continue;
    }
    if (lineComment) {
      i += 1;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && text[i + 1] === '/') {
        blockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    const top = stack[stack.length - 1]!;
    if (top.kind === 'template') {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === '`') {
        stack.pop();
        i += 1;
        continue;
      }
      if (expressions && ch === '$' && text[i + 1] === '{') {
        stack.push({ kind: 'code', brace: 1 });
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      lineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      blockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      stack.push({ kind: 'template' });
      i += 1;
      continue;
    }
    if (ch === '{') {
      top.brace += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (top.brace > 0) top.brace -= 1;
      if (top.brace === 0 && stack.length > 1) stack.pop();
      i += 1;
      continue;
    }
    i += 1;
  }
  return out;
}

/** Rust raw string（`r"…"` / `r#"…"#`，可跨行）的行首内部判定。 */
function rustRawStringStartLines(text: string): Set<number> {
  const out = new Set<number>();
  const lines = text.split('\n');
  let open: number | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (open !== null) out.add(i + 1);
    const line = lines[i]!;
    let j = 0;
    while (j < line.length) {
      if (open === null) {
        const m = /^r(#*)"/.exec(line.slice(j));
        if (m) {
          open = m[1]!.length;
          j += m[0].length;
          continue;
        }
        j += 1;
        continue;
      }
      const close = `"${'#'.repeat(open)}`;
      const idx = line.indexOf(close, j);
      if (idx < 0) break;
      j = idx + close.length;
      open = null;
    }
  }
  return out;
}

/** C# verbatim string（`@"…"`，内部 `""` 为转义引号）的行首内部判定。 */
function verbatimStringStartLines(text: string): Set<number> {
  const out = new Set<number>();
  const lines = text.split('\n');
  let inside = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (inside) out.add(i + 1);
    const line = lines[i]!;
    for (let j = 0; j < line.length; j += 1) {
      if (!inside) {
        if (line[j] === '@' && line[j + 1] === '"') {
          inside = true;
          j += 1;
        }
      } else if (line[j] === '"') {
        if (line[j + 1] === '"') j += 1;
        else inside = false;
      }
    }
  }
  return out;
}

/** 原文中「行首位于跨行字面量内部」的行号（1-based）。 */
export function multilineLiteralStartLines(text: string, ext: string): Set<number> {
  if (ext === '.rs') return rustRawStringStartLines(text);
  if (ext === '.cs') return verbatimStringStartLines(text);
  return templateLiteralStartLines(text, JS_TEMPLATE_EXTENSIONS.has(ext));
}

/** 「纯格式」行级守卫（B）。 */
export function isEdgeWhitespaceOnlyPatch(
  patch: string,
  rel: string,
  fromText: string | null,
  toText: string | null,
): boolean {
  if (patch.includes('Binary files ') || patch.includes('GIT binary patch')) return false;
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  if (removed.length === 0 && added.length === 0) return false;
  const changedLines = [...removed, ...added];
  if (changedLines.some((l) => /["'`]/.test(l))) return false;
  const normalized = (lines: string[]): string[] =>
    lines
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .sort();
  const r = normalized(removed);
  const a = normalized(added);
  if (r.length !== a.length) return false;
  for (let i = 0; i < r.length; i++) {
    if (r[i] !== a[i]) return false;
  }
  if (fromText === null && toText === null) return false;
  const ext = extname(rel).toLowerCase();
  if (fromText !== null) {
    const risk = multilineLiteralStartLines(fromText, ext);
    if (hunkChangedLines(patch, 'from').some((n) => risk.has(n))) return false;
  }
  if (toText !== null) {
    const risk = multilineLiteralStartLines(toText, ext);
    if (hunkChangedLines(patch, 'to').some((n) => risk.has(n))) return false;
  }
  return true;
}

/** 文件的语义行数（B）：list() 与 accept() 共用同一口径。 */
export function semanticCounts(
  turnStats: readonly TurnFileStat[],
  fallback: { adds: number; dels: number },
): { adds: number; dels: number } {
  if (turnStats.length === 0) return { adds: fallback.adds, dels: fallback.dels };
  let adds = 0;
  let dels = 0;
  for (const x of turnStats) {
    if (x.fmtOnly === true) continue;
    adds += x.adds;
    dels += x.dels;
  }
  return { adds, dels };
}
