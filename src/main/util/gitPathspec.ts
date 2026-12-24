/**
 * gitPathspec — Git pathspec 分批与 `status --porcelain -z` 解析工具（全仓唯一实现）。
 *
 * 设计约束：
 *  - `chunkPathspecs` 按数量与字符预算双闸分片，每条参数预留 `+ 3`（双引号 + 分隔符）
 *    转义余量以适配 Windows 32767 命令行上限；绝不对 pathspec 做 `.toLowerCase()`；
 *    单条超限（或叠固定前缀超预算）显式抛 `PathspecTooLongError`，由调用方回落
 *    `--pathspec-from-file` 或全树扫描，绝不静默产出超长分片。
 *  - `parsePorcelainV1Z` 严格保留 `rec.slice(3)` 原貌（不做 `.trim()`），并正确消费
 *    R/C 重命名/复制记录紧随其后的源路径字段，避免把 origPath 误解析成独立记录。
 */

export const DEFAULT_PATHSPEC_MAX_PATHS = 100;
export const DEFAULT_PATHSPEC_MAX_CHARS = 12_000;
export const DEFAULT_SINGLE_PATHSPEC_MAX_CHARS = 4_096;

export interface ChunkPathspecsOptions {
  /** 单批最多携带的路径数量（默认 100）。 */
  maxPaths?: number;
  /** 单批字符总预算（含固定 argv 前缀与每条路径 `+ 3` 余量，默认 12000）。 */
  maxChars?: number;
  /** 单条路径自身长度上限（默认 4096；超出即抛 `PathspecTooLongError`）。 */
  maxSinglePathChars?: number;
  /** 固定 argv 前缀参数（每项按 `arg.length + 3` 计入每批字符预算）。 */
  prefixArgs?: readonly string[];
  /** 额外预计算的固定 argv 前缀字符开销（默认 0）。 */
  prefixChars?: number;
}

export class PathspecTooLongError extends Error {
  readonly pathLength: number;
  readonly maxLength: number;

  constructor(message: string, pathLength: number, maxLength: number) {
    super(message);
    this.name = 'PathspecTooLongError';
    this.pathLength = pathLength;
    this.maxLength = maxLength;
  }
}

/** 判定单条 pathspec 是否不超过单路径长度上限（默认 4096）。 */
export function fitsSinglePathspec(
  path: string,
  maxSinglePathChars = DEFAULT_SINGLE_PATHSPEC_MAX_CHARS,
): boolean {
  return path.length <= maxSinglePathChars;
}

function assertPositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || !Number.isFinite(value) || value < 1) {
    throw new RangeError(`${name} must be a finite integer >= 1, received ${value}`);
  }
}

/** 将 pathspec 列表按数量闸 ∧ 字符预算闸切分为多批（保留原大小写与空白）。 */
export function chunkPathspecs(
  paths: readonly string[],
  opts: ChunkPathspecsOptions = {},
): string[][] {
  const maxPaths = opts.maxPaths ?? DEFAULT_PATHSPEC_MAX_PATHS;
  const maxChars = opts.maxChars ?? DEFAULT_PATHSPEC_MAX_CHARS;
  const maxSinglePathChars = opts.maxSinglePathChars ?? DEFAULT_SINGLE_PATHSPEC_MAX_CHARS;
  const prefixChars = opts.prefixChars ?? 0;

  assertPositiveInt('maxPaths', maxPaths);
  assertPositiveInt('maxChars', maxChars);
  assertPositiveInt('maxSinglePathChars', maxSinglePathChars);
  if (!Number.isFinite(prefixChars) || prefixChars < 0) {
    throw new RangeError(`prefixChars must be a finite number >= 0, received ${prefixChars}`);
  }

  let prefixCost = prefixChars;
  if (opts.prefixArgs) {
    for (const arg of opts.prefixArgs) {
      prefixCost += arg.length + 3;
    }
  }

  const chunks: string[][] = [];
  let cur: string[] = [];
  let curChars = prefixCost;

  for (const p of paths) {
    if (!fitsSinglePathspec(p, maxSinglePathChars)) {
      throw new PathspecTooLongError(
        `Pathspec length ${p.length} exceeds single-path limit ${maxSinglePathChars}; fall back to --pathspec-from-file or full-tree scan`,
        p.length,
        maxSinglePathChars,
      );
    }
    const itemCost = p.length + 3;
    if (prefixCost + itemCost > maxChars) {
      throw new PathspecTooLongError(
        `Pathspec cost ${itemCost} with prefix ${prefixCost} exceeds maxChars budget ${maxChars}; fall back to --pathspec-from-file or full-tree scan`,
        p.length,
        maxChars,
      );
    }
    if (cur.length > 0 && (cur.length >= maxPaths || curChars + itemCost > maxChars)) {
      chunks.push(cur);
      cur = [];
      curChars = prefixCost;
    }
    cur.push(p);
    curChars += itemCost;
  }

  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

export interface PorcelainV1ZRecord {
  /** 两字符 XY 状态码。 */
  readonly xy: string;
  /** 目标路径（严格保留 `rec.slice(3)` 原貌，不做 `.trim()`）。 */
  readonly path: string;
  /** R/C 重命名或复制记录的源路径（来自紧随其后的下一个 NUL 分段）。 */
  readonly origPath?: string;
}

export interface ParsePorcelainV1ZOptions {
  /** 配合 `--no-renames` 使用：遇到 R/C 记录立即抛错，拒绝不符合契约的输出。 */
  rejectRenames?: boolean;
}

/** 解析 `git status --porcelain=v1 -z` 输出。 */
export function parsePorcelainV1Z(
  out: string,
  opts: ParsePorcelainV1ZOptions = {},
): PorcelainV1ZRecord[] {
  if (!out) return [];
  const records: PorcelainV1ZRecord[] = [];
  const parts = out.split('\0');

  for (let i = 0; i < parts.length; i += 1) {
    const rec = parts[i]!;
    if (rec.length < 4 || rec[2] !== ' ') continue;
    const xy = rec.slice(0, 2);
    const path = rec.slice(3);
    const isRenameOrCopy = xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    if (isRenameOrCopy) {
      if (opts.rejectRenames) {
        throw new Error(`Unexpected rename/copy porcelain record (${xy}): expected --no-renames output`);
      }
      const origPath = i + 1 < parts.length ? parts[i + 1] : undefined;
      i += 1;
      if (origPath !== undefined && origPath.length > 0) {
        records.push({ xy, path, origPath });
      } else {
        records.push({ xy, path });
      }
      continue;
    }
    records.push({ xy, path });
  }

  return records;
}
