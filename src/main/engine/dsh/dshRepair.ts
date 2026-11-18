/**
 * dshRepair — 存量 dsh 会话日志的「受保护系统头」一次性自愈。
 *
 * 背景（契约 461）：dsh 的 surface 只允许在**空 surface**或**已有 `system/message`
 * 头**时准入系统节点。旧版交接产物没有写这个头，引擎恢复后的首个 live step 会把
 * 系统提示追加到已非空的 surface 上 → 日志永久 corrupt，冷读恒
 * `gateway/internal: Session projection read failed`，会话再也起不来。
 *
 * 本模块只处理这一种**确定的**损坏形态：surface 非空、尚无 `system/message` 头，
 * 但日志里已经出现了一条 `system/message`。修法 = 在该 surface 的首个节点前插入
 * 恰好一条空 `system/message` 头（turn/step 取该节点所在的回合/步），后续 seq 全部
 * +1，并同步所有已知 seq 引用。其它损坏形态一律不动（交给引擎/用户），绝不猜。
 *
 * 安全边界：
 * - 只在 `session/projections` 冷读失败后调用（此时引擎侧没有 live 会话，改写
 *   文件不会与 append 竞态）；
 * - 写前备份、临时文件 + rename 原子替换；修复后重试仍失败时由调用方恢复备份；
 * - 不新建会话、不改 header、不碰 v3/v4 之外的版本。
 */

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { join } from 'node:path';

import { dshEncodeSegment, dshSessionDir, decodeDshFrame, scanDshFrames } from '../codec/dshCodec';
import { zstdCompressFrame } from '../codec/zstdFrames';
import { parseDshJsonUnknown } from './dialect/wireParse';

/** 修复结果。`not-applicable` = 不是本模块认识的损坏形态（文件未动）。 */
export type DshHeadRepairStatus = 'repaired' | 'not-applicable' | 'unsupported' | 'failed';

export interface DshHeadRepairResult {
  status: DshHeadRepairStatus;
  /** 被检查/修复的日志文件（绝对路径）。 */
  file?: string;
  /** 修复前备份（绝对路径）；`repaired` 或写失败时存在（写失败时可能是唯一副本）。 */
  backup?: string;
  /** 插入的头在修复后日志里的 seq。 */
  headSeq?: number;
  /** 被 +1 的原事件数。 */
  shifted?: number;
  /** `not-applicable` / `unsupported` / `failed` 的原因（排障用，不面向用户）。 */
  reason?: string;
}

type JsonObject = Record<string, unknown>;

const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);
const LOG_PATTERN = /^session\.v(\d+)\.jsonl(\.zstd)?$/;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function seqOf(event: JsonObject): number | undefined {
  return isSeq(event['seq']) ? event['seq'] : undefined;
}

interface LogFile {
  file: string;
  version: number;
  compressed: boolean;
}

interface LogSkip {
  reason: string;
  /** 目录里有本模块不认识的更高代格式（不是“没有可修的日志”）。 */
  unsupported?: boolean;
}

/** 取目录里最高代的 v3/v4 日志；更高版本（未来格式）不猜、不修。 */
function findLog(dir: string): LogFile | LogSkip {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { reason: 'session directory is absent' };
  }
  let best: LogFile | undefined;
  let highest: number | undefined;
  for (const name of names) {
    const match = LOG_PATTERN.exec(name);
    if (!match) continue;
    const version = Number(match[1]);
    if (highest === undefined || version > highest) highest = version;
    if (version !== 3 && version !== 4) continue;
    if (best === undefined || version > best.version) {
      best = { file: join(dir, name), version, compressed: match[2] === '.zstd' };
    }
  }
  if (highest !== undefined && highest > 4) return { reason: `unsupported session format v${highest}`, unsupported: true };
  return best ?? { reason: 'no v3/v4 session log' };
}

/** 目录里是否有**正式代次**日志（与引擎 `resolveGenerationInDirectory` 同口径；
 *  空目录 / 只有 `session.lock` / 只有备份的目录不算，不能参与 duplicate 判定）。 */
function hasCanonicalLog(dir: string): boolean {
  try {
    return readdirSync(dir).some((name) => LOG_PATTERN.test(name));
  } catch {
    return false;
  }
}

/** 按引擎的 by-id 查找方式扫全部 project 目录（`sessions/<projectKey>/<encodeSegment(id)>`）。 */
function sessionDirs(home: string, sessionId: string): string[] {
  const root = join(home, 'sessions');
  let entries: Dirent[];
  try {
    // withFileTypes：project 目录是 symlink 时 isDirectory() 为 false（不跟随），
    // 与引擎 listProjectDirs 的过滤一致。
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const segment = dshEncodeSegment(sessionId);
  const dirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name, segment);
    if (!hasCanonicalLog(dir)) continue;
    dirs.push(dir);
  }
  return dirs;
}

/**
 * 定位日志：镜像引擎 `sessionPersistence.findLog` 的 by-id 全项目扫描。
 *
 * 为什么不能只看 `dshSessionDir(home, cwd, id)`：引擎按 id 扫全部 projectKey
 * 目录（项目目录被移动/重命名、软链路径、大小写差异时 cwd 派生的路径会落空，
 * 但引擎仍能找到日志）。修复器必须与引擎同口径，否则探针报冷读失败、修复器却
 * 静默 not-applicable，会话继续起不来。多命中 = 引擎会报 duplicate，本模块不猜。
 */
function locateLog(opts: { home: string; cwd: string; sessionId: string }): LogFile | LogSkip {
  const dirs = sessionDirs(opts.home, opts.sessionId);
  if (dirs.length === 0) {
    // `sessions` 根不可读 / 目录结构异常时回落到 cwd 派生路径（尽力而为）。
    return findLog(dshSessionDir(opts.home, opts.cwd, opts.sessionId));
  }
  // 多命中 = 引擎会报 duplicate（只计含正式代次文件的目录；空目录/锁文件/备份不算）。
  // 本模块不猜该修哪一个。
  if (dirs.length > 1) {
    return { reason: 'multiple project directories contain the same session id', unsupported: true };
  }
  return findLog(dirs[0]!);
}

interface ParsedLog {
  header: JsonObject;
  events: JsonObject[];
}

/** 解出 header + events。torn tail / 非法帧 / 非法 JSON 一律不修（返回原因）。 */
function readLog(log: LogFile): ParsedLog | { reason: string } {
  let packed: Buffer;
  try {
    packed = readFileSync(log.file);
  } catch (err) {
    return { reason: `read failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const lines: string[] = [];
  try {
    if (log.compressed) {
      const scan = scanDshFrames(packed);
      // 撕裂尾是引擎自己的 crash-recovery 领域：不要在同一文件上做第二种手术。
      if (scan.tornStart !== undefined) return { reason: 'session log has a torn tail' };
      for (const frame of scan.frames) lines.push(...decodeDshFrame(frame).split('\n'));
    } else {
      lines.push(...packed.toString('utf8').split('\n'));
    }
  } catch (err) {
    return { reason: `decode failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const rows = lines.filter((line) => line.length > 0);
  if (rows.length === 0) return { reason: 'session log is empty' };
  let header: unknown;
  try {
    header = parseDshJsonUnknown(rows[0]!);
  } catch (err) {
    return { reason: `header is not JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!isObject(header)) return { reason: 'header is not an object' };
  const events: JsonObject[] = [];
  for (const row of rows.slice(1)) {
    let event: unknown;
    try {
      event = parseDshJsonUnknown(row);
    } catch (err) {
      return { reason: `event is not JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!isObject(event)) return { reason: 'event is not an object' };
    events.push(event);
  }
  return { header, events };
}

interface HeadScan {
  /** 命中「surface 非空且无头时追加 system/message」的确定损坏。 */
  violation: boolean;
  /** 首个 surface 事件在 events 里的下标（插入头的位置）。 */
  firstSurfaceIndex?: number;
  /** **首个 surface 事件**所属回合/步（不是违规事件所在的回合/步）。 */
  firstTurn?: number;
  firstStep?: number;
  /** 非本模块处理的损坏（格式不熟 / 面范围不成立等）。 */
  reason?: string;
}

/**
 * 复刻格式校验器的 protectedHead 折叠（只保留判定头所需的量）：
 * - append 的 system/message 在空 surface 上建立受保护头；
 * - surface 非空且无头时再来 system/message → 正是本模块要修的形态；
 * - 替换掉受保护头必须仍是 system/message 且只替换该一个节点。
 */
function scanHead(events: readonly JsonObject[]): HeadScan {
  const surface: number[] = [];
  let protectedHead: number | undefined;
  let firstSurfaceIndex: number | undefined;
  let firstTurn: number | undefined;
  let firstStep: number | undefined;
  let turn: number | undefined;
  let step: number | undefined;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const seq = seqOf(event);
    if (seq !== index) return { violation: false, reason: 'event seqs are not dense' };
    const type = typeof event['type'] === 'string' ? event['type'] : '';
    const data = isObject(event['data']) ? event['data'] : undefined;
    if (type === 'turn/start') {
      if (isSeq(data?.['turn'])) {
        turn = data['turn'];
        step = undefined;
      }
      continue;
    }
    if (type === 'turn/end') {
      turn = undefined;
      step = undefined;
      continue;
    }
    if (type === 'step/start') {
      if (isSeq(data?.['step'])) step = data['step'];
      continue;
    }
    if (type === 'step/end') {
      step = undefined;
      continue;
    }
    if (!SURFACE_TYPES.has(type) || event['surfaceOp'] === undefined) continue;
    if (firstSurfaceIndex === undefined) {
      firstSurfaceIndex = index;
      firstTurn = turn;
      firstStep = step;
    }
    // 与引擎 `Relationships.foldSurface` 的首个判断逐字同义：surface 非空且尚无
    // 受保护头时，**任何** system/message（append 或 replacement）都非法。
    if (type === 'system/message' && surface.length > 0 && protectedHead === undefined) {
      return { violation: true, firstSurfaceIndex, firstTurn, firstStep };
    }
    const op = event['surfaceOp'];
    if (op === 'append') {
      if (type === 'system/message' && surface.length === 0) protectedHead = seq;
      surface.push(seq);
      continue;
    }
    if (!isObject(op) || op['op'] !== 'replace' || !isSeq(op['startSeq']) || !isSeq(op['endSeq'])) {
      return { violation: false, reason: 'unrecognized surfaceOp' };
    }
    const first = surface.indexOf(op['startSeq']);
    const last = surface.indexOf(op['endSeq']);
    if (first < 0 || last < first) return { violation: false, reason: 'surface replacement range is not on the surface' };
    const removed = surface.slice(first, last + 1);
    if (protectedHead !== undefined && removed.includes(protectedHead)) {
      if (type !== 'system/message' || removed.length !== 1) {
        return { violation: false, reason: 'protected system head was shadowed' };
      }
      protectedHead = seq;
    }
    surface.splice(first, removed.length, seq);
  }
  return { violation: false };
}

function mapSeq(value: unknown, shiftFrom: number): unknown {
  return isSeq(value) && value >= shiftFrom ? value + 1 : value;
}

function mapSeqList(value: unknown, shiftFrom: number): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => Array.isArray(entry) ? entry.map((item) => mapSeq(item, shiftFrom)) : mapSeq(entry, shiftFrom));
}

/** `forked-tool-result-<callId>-<seq>` 的 `<seq>` 是引擎校验的硬事实：
 *  append 形态必须等于事件 seq，replacement 形态必须等于 `sourceEventSeqs[0]`。
 *  两种情况下原值都指向同一个旧 seq，故与其它引用用同一 `mapSeq` 平移即可。 */
function mapForkedResultId(value: unknown, shiftFrom: number): unknown {
  if (typeof value !== 'string' || !value.startsWith('forked-tool-result-')) return value;
  const dash = value.lastIndexOf('-');
  if (dash < 'forked-tool-result-'.length) return value;
  const suffix = value.slice(dash + 1);
  if (!/^(0|[1-9]\d*)$/.test(suffix)) return value;
  const sequence = Number(suffix);
  if (!Number.isSafeInteger(sequence)) return value;
  return `${value.slice(0, dash + 1)}${String(mapSeq(sequence, shiftFrom))}`;
}

/** 引擎只在 `error.code === TOOL_NOT_STARTED` 时约束 forked id 形态；
 *  普通 tool result 即使 id 恰好以该前缀开头也不该被改写。 */
function isForkedNotStarted(data: JsonObject): boolean {
  const error = data['error'];
  return isObject(error) && error['code'] === 'TOOL_NOT_STARTED';
}

/**
 * 把一条事件里的**所有已知 seq 引用**按 `shiftFrom` 平移。
 * 未知/未来字段不猜（引擎重试是最终裁判；失败会恢复备份）。
 */
function remapReferences(event: JsonObject, shiftFrom: number): JsonObject {
  const out: JsonObject = { ...event };
  if (Array.isArray(out['sourceEventSeqs'])) out['sourceEventSeqs'] = mapSeqList(out['sourceEventSeqs'], shiftFrom);
  if (isObject(out['surfaceOp'])) {
    out['surfaceOp'] = {
      ...out['surfaceOp'],
      startSeq: mapSeq(out['surfaceOp']['startSeq'], shiftFrom),
      endSeq: mapSeq(out['surfaceOp']['endSeq'], shiftFrom),
    };
  }
  const data = out['data'];
  if (!isObject(data)) return out;
  const next: JsonObject = { ...data };
  switch (out['type']) {
    case 'tool/result': {
      const message = next['message'];
      if (isObject(message) && isForkedNotStarted(next)) {
        next['message'] = { ...message, id: mapForkedResultId(message['id'], shiftFrom) };
      }
      break;
    }
    case 'command/done':
      if (next['sourceEventSeq'] !== undefined) next['sourceEventSeq'] = mapSeq(next['sourceEventSeq'], shiftFrom);
      break;
    case 'developer/message':
      if (next['headerSeq'] !== undefined) next['headerSeq'] = mapSeq(next['headerSeq'], shiftFrom);
      break;
    case 'session/title':
    case 'session/title-llm-request':
      if (Array.isArray(next['messageSeqs'])) next['messageSeqs'] = next['messageSeqs'].map((seq) => mapSeq(seq, shiftFrom));
      break;
    case 'compaction/summary':
    case 'compaction/prune': {
      if (isObject(next['shadowedRange'])) {
        next['shadowedRange'] = {
          ...next['shadowedRange'],
          start: mapSeq(next['shadowedRange']['start'], shiftFrom),
          end: mapSeq(next['shadowedRange']['end'], shiftFrom),
        };
      }
      if (Array.isArray(next['shadowedSeqs'])) next['shadowedSeqs'] = next['shadowedSeqs'].map((seq) => mapSeq(seq, shiftFrom));
      break;
    }
    case 'image/offload':
      if (Array.isArray(next['targets'])) {
        next['targets'] = next['targets'].map((target) => isObject(target) ? { ...target, seq: mapSeq(target['seq'], shiftFrom) } : target);
      }
      break;
    case 'session-log-deepseek/delivery-accepted':
      if (next['throughSeq'] !== undefined) next['throughSeq'] = mapSeq(next['throughSeq'], shiftFrom);
      break;
    default:
      break;
  }
  out['data'] = next;
  return out;
}

function makeHead(version: number, seq: number, time: number, turn: number, step: number): JsonObject {
  return {
    type: 'system/message',
    seq,
    time,
    data: {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'system',
        source: version === 3
          ? { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' }
          : { kind: 'system-prompt' },
        content: [],
      },
    },
    surfaceOp: 'append',
  };
}

/** 修复后的结构自检：dense seq + 头仍在 + 无本模块已知的头违规。 */
function validateRepaired(events: readonly JsonObject[]): string | undefined {
  for (let index = 0; index < events.length; index += 1) {
    if (seqOf(events[index]!) !== index) return 'repaired event seqs are not dense';
  }
  const scan = scanHead(events);
  if (scan.reason !== undefined) return scan.reason;
  if (scan.violation) return 'protected system head violation remains';
  return undefined;
}

function encodeLog(header: JsonObject, events: readonly JsonObject[], compressed: boolean): Buffer {
  const rows = [header, ...events];
  if (!compressed) return Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return Buffer.concat(rows.map((row) => zstdCompressFrame(Buffer.from(`${JSON.stringify(row)}\n`, 'utf8'))));
}

function atomicWrite(file: string, packed: Buffer): void {
  const tmp = `${file}.tmp-head-repair-${process.pid}-${randomUUID().slice(0, 8)}`;
  // 会话日志可能是 0600；rename 换成新 inode 时必须保留原权限，别把私有日志放宽。
  const mode = statSync(file).mode & 0o777;
  try {
    const fd = openSync(tmp, 'w', mode);
    try {
      try {
        fchmodSync(fd, mode);
      } catch {
        /* Windows 只支持只读位；保留默认权限即可 */
      }
      writeFileSync(fd, packed);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理尽力而为：原错才是要抛的那个 */
    }
    throw err;
  }
}

/**
 * 尝试修复一份缺少受保护系统头的 dsh v3/v4 会话日志。
 *
 * 只在**确定命中**「surface 非空 + 无头 + 已出现 system/message」时改文件；
 * 其它情况返回 `not-applicable` / `unsupported`，文件保持原样。
 */
export function repairDshSessionHead(opts: { home: string; cwd: string; sessionId: string }): DshHeadRepairResult {
  const found = locateLog(opts);
  if ('reason' in found) {
    return { status: found.unsupported === true ? 'unsupported' : 'not-applicable', reason: found.reason };
  }
  const parsed = readLog(found);
  if ('reason' in parsed) return { status: 'unsupported', file: found.file, reason: parsed.reason };
  const { header, events } = parsed;
  if (header['version'] !== found.version) {
    return { status: 'unsupported', file: found.file, reason: `header version ${String(header['version'])} does not match v${found.version}` };
  }
  if (header['id'] !== opts.sessionId) {
    return { status: 'unsupported', file: found.file, reason: 'header id does not match the session id' };
  }
  const scan = scanHead(events);
  if (scan.reason !== undefined) return { status: 'unsupported', file: found.file, reason: scan.reason };
  if (!scan.violation) return { status: 'not-applicable', file: found.file, reason: 'protected system head is not missing' };
  const insertAt = scan.firstSurfaceIndex;
  const turn = scan.firstTurn;
  const step = scan.firstStep;
  if (insertAt === undefined || turn === undefined || step === undefined) {
    return { status: 'unsupported', file: found.file, reason: 'cannot locate the first surface event turn/step' };
  }
  const first = events[insertAt]!;
  const headSeq = seqOf(first);
  if (headSeq === undefined) return { status: 'unsupported', file: found.file, reason: 'first surface event has no seq' };
  const time = typeof first['time'] === 'number' ? first['time'] : typeof header['createdAt'] === 'number' ? header['createdAt'] : 0;
  const head = makeHead(found.version, headSeq, time, turn, step);
  const repaired = [
    ...events.slice(0, insertAt).map((event) => remapReferences(event, headSeq)),
    head,
    ...events.slice(insertAt).map((event) => {
      const seq = seqOf(event);
      if (seq === undefined) return remapReferences(event, headSeq);
      return remapReferences({ ...event, seq: seq + 1 }, headSeq);
    }),
  ];
  const invalid = validateRepaired(repaired);
  if (invalid !== undefined) return { status: 'unsupported', file: found.file, reason: invalid };
  const backup = `${found.file}.pre-head-repair-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    copyFileSync(found.file, backup);
    try {
      chmodSync(backup, statSync(found.file).mode & 0o777);
    } catch {
      /* 权限复制尽力而为（Windows 只支持只读位） */
    }
  } catch (err) {
    return { status: 'failed', file: found.file, reason: `backup failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    atomicWrite(found.file, encodeLog(header, repaired, found.compressed));
  } catch (err) {
    // 写失败时**保留备份**：`atomicWrite` 开头的 stat 可能因原文件被并发删除/
    // 改名而失败，此时备份是唯一副本；不能按「原件未变」的前提删掉它。
    return {
      status: 'failed',
      file: found.file,
      backup,
      reason: `write failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { status: 'repaired', file: found.file, backup, headSeq, shifted: events.length - insertAt };
}

/** 修复后重试仍失败时恢复修复前字节（调用方在确认仍是同一损坏时使用）。 */
export function restoreDshSessionHeadRepair(result: DshHeadRepairResult): boolean {
  if (result.status !== 'repaired' || result.file === undefined || result.backup === undefined) return false;
  if (!existsSync(result.backup)) return false;
  const tmp = `${result.file}.tmp-head-restore-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    const mode = statSync(result.file).mode & 0o777;
    copyFileSync(result.backup, tmp);
    try {
      chmodSync(tmp, mode);
    } catch {
      /* 权限复制尽力而为（Windows 只支持只读位） */
    }
    renameSync(tmp, result.file);
    // 原文件已恢复，备份与它逐字节相同；删掉以免反复失败时堆积。
    try {
      rmSync(result.backup, { force: true });
    } catch {
      /* 清理尽力而为 */
    }
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 尽力而为 */
    }
    return false;
  }
}
