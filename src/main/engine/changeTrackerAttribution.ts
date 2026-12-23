/**
 * changeTrackerAttribution — ChangeTracker 的回合内工具窗口、编辑证据/回执链与跨会话归属仲裁。
 *
 * 从 `changeTracker.ts` 抽出，所有内存与持久化台账仍由 `ChangeTracker` 唯一持有，
 * 本模块只通过 `AttributionHost` 操作这些状态。
 */

import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

import type { ToolCallStatus } from '@shared/types';
import { isVirtualPath } from '@shared/virtualPath';
import { pathKeyOf, pathOpsForPaths } from '../util/pathFlavor';
import {
  isAbsInsideAnySessionRoot,
  isAnyToolPathInWorkspace,
} from './changeTrackerIsolate';
import {
  bufferOwnsTool,
  captureFileIdentity,
  evaluateTurnReceiptChainForAbs,
  findOwnedBufferInQueue,
  hasCompletedEditOwner,
  hasOtherActiveCreateOwner,
  isConfirmedNewFileReceipt,
  markCompletedEditOwner,
  matchesFileIdentity,
  matchesPreOpState,
  mergeReceiptInOwnerOrder,
  normRel,
  ownerKeyOfToolId,
  readSmallUtf8ForVerify,
  verifyReceiptListAgainstDisk,
} from './changeTrackerSemantic';
import {
  type CreatedFileIdentity,
  type EvidenceLevel,
  type FileToolWindow,
  type IndexedTurn,
  type InFlightTurnStart,
  type PathIndex,
  type PendingTurn,
  type SessionState,
  type TurnAttributionBuffer,
  type WriteIntent,
} from './changeTrackerTypes';
import { statForAttribution, type EditReceipt } from './fileMutationRisk';
import {
  findKeyByPathKey,
  findKeyByRelKey,
  hasOtherClaimInBuffers,
  isForeignHistoricalE3Path,
  lookupByPathKey,
  relKeyOf,
} from './changeTrackerHistorical';
import { isOtherChangeSession } from './changeTrackerClaimArbiter';

/** 集中回收单个路径的 `confirmedCreated` 新建豁免标记与身份签名（删盘 / 剪枝 / ABA / 失败回收共用）。 */
export function reclaimPathConfirmedCreated(
  s: Pick<SessionState, 'confirmedCreated' | 'confirmedCreatedMeta'>,
  abs: string,
): boolean {
  const had = s.confirmedCreated.delete(abs);
  const hadMeta = s.confirmedCreatedMeta.delete(abs);
  return had || hadMeta;
}

/** 集中巡检回收已从磁盘消失的 `confirmedCreated` 路径（防外部删盘后同名重建继承新建豁免，
 *  并写入 `protectedUntracked` 防止后续 force revert 误删外部重建的普通/忽略文件）；
 *  跳过仍在当前未闭合回合写前登记中的 `activeNewFiles`。 */
export function reclaimAbsentConfirmedCreated(
  s: Pick<SessionState, 'confirmedCreated' | 'confirmedCreatedMeta' | 'protectedUntracked'>,
  activeNewFiles?: ReadonlySet<string>,
): boolean {
  let dirty = false;
  for (const abs of [...s.confirmedCreated]) {
    if (activeNewFiles?.has(abs)) continue;
    if (!existsSync(abs)) {
      s.confirmedCreated.delete(abs);
      s.confirmedCreatedMeta.delete(abs);
      s.protectedUntracked.add(abs);
      dirty = true;
    }
  }
  for (const abs of [...s.confirmedCreatedMeta.keys()]) {
    if (!s.confirmedCreated.has(abs)) {
      s.confirmedCreatedMeta.delete(abs);
      dirty = true;
    }
  }
  return dirty;
}

export const FILE_TOOL_WINDOW_PAD_MS = 1000;
const MAX_WRITE_INTENTS = 4096;
let nextTurnIntentId = 1;

export interface AttributionHost {
  readonly sessions: Map<string, SessionState>;
  readonly deleted?: ReadonlySet<string>;
  readonly pendingTurns: Map<string, PendingTurn>;
  readonly closedPendings?: Map<string, PendingTurn[]>;
  readonly scanningPendings?: Map<string, PendingTurn[]>;
  readonly inFlightTurnStarts?: Map<string, InFlightTurnStart>;
  readonly closedInFlightStarts?: Map<string, InFlightTurnStart[]>;
  readonly fileToolWindows: Map<string, Map<string, FileToolWindow>>;
  readonly writeIntents: Map<string, WriteIntent>;
  readonly sessionRoots: Map<string, string>;
  sessionCwdFor?: (sessionId: string) => string | undefined;
  sessionWorkspaceRootsFor?: (sessionId: string) => readonly string[] | undefined;
  isSessionArchived?: (sessionId: string) => boolean;
  changeFamilyRootFor?: (sessionId: string) => string | undefined;
  ensureLoaded(sessionId: string): void;
  ensureCanonicalPaths(sessionId: string, root: string): void;
  state(sessionId: string): SessionState;
  canonicalAbs(root: string, rawPath: string): string;
  noteFallbackEligible(sessionId: string): void;
  markLedgerDirty(): void;
  persist(sessionId: string): void;
  pathIndexFor(root: string): PathIndex;
  turnsFor(root: string, rel: string): IndexedTurn[];
}

export function recordFileCapable(
  host: AttributionHost,
  sessionId: string,
  toolCallId?: string,
  status?: ToolCallStatus,
  kind?: 'shell' | 'edit' | 'task' | 'other',
): void {
  host.ensureLoaded(sessionId);
  const pending = host.pendingTurns.get(sessionId);
  const now = Date.now();
  const terminal = status === 'completed' || status === 'failed' || status === 'canceled';
  // 没有 toolCallId 的引擎事件：只能拿到当前这一次时间点；有终态就按
  // 单点窗口记录，否则记开放窗口（回合结束闭合）。匿名事件用**稳定键** —
  // 随机键会让 in_progress 与终态各开一条记录，开放 intent 永不关闭（长回合
  // 堆到上限后淘汰最老条目会误删别会话的在途窗口）。稳定键让终态能关闭它。
  const key = ownerKeyOfToolId(toolCallId);
  const inFlight = !pending ? host.inFlightTurnStarts?.get(sessionId) : undefined;
  const buf: TurnAttributionBuffer | undefined = pending ?? inFlight;
  if (kind === 'other') {
    if (buf) {
      (buf.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
    }
    return;
  }
  if (buf) {
    (buf.mutationTools ??= new Set()).add(key);
    if (status === 'completed') buf.anySuccessfulMutation = true;
  }
  if (inFlight) {
    if (status === 'completed' || status === undefined || status === 'in_progress') {
      inFlight.hasMutation = true;
    }
  }
  if (kind === 'edit' || kind === 'task') {
    // 路径由编辑事件直报；不建窗口、不打开「无事件归因」。
    if (buf) {
      (buf.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
    }
    host.noteFallbackEligible(sessionId);
    return;
  }
  // shell / undefined：保留窗口口径。allowUnattributed 只在「成功完成」或
  // 「在途/未知且是 shell」时打开；failed/canceled 绝不打开。
  const openAllowUnattributed =
    status === 'completed' ||
    ((status === undefined || status === 'in_progress') && (kind === 'shell' || kind === undefined));
  if (buf && openAllowUnattributed) {
    buf.allowUnattributed = true;
  }
  if (inFlight) {
    // shell 即使 failed/canceled 也不能排除部分写入（无快照窗口下必须 fail-closed）。
    inFlight.hasMutation = true;
  }
  // 窗口按**回合**登记（pending.windows / inFlight.windows）：scanTurnEnd 或 awaitRebind
  // 期间不会与旧回合/会话级窗口混清；没有 pending/inFlight（测试/回合外事件）才退到会话级 map。
  let windows: Map<string, FileToolWindow>;
  if (pending) {
    windows = pending.windows ??= new Map();
  } else if (inFlight) {
    windows = inFlight.windows ??= new Map();
  } else {
    const existing = host.fileToolWindows.get(sessionId);
    if (existing) {
      windows = existing;
    } else {
      windows = new Map();
      host.fileToolWindows.set(sessionId, windows);
    }
  }
  const win = windows.get(key);
  if (!win) {
    windows.set(key, { start: terminal ? now - FILE_TOOL_WINDOW_PAD_MS : now, end: terminal ? now : null });
  } else if (terminal && win.end === null) {
    win.end = now;
  }
  // 跨会话窗口登记：同根并行会话据此避让（见 windowOfOther）；等待窗内以 inFlight.root 为准（优先于尚未切换的旧 sessionRoots）。
  const root = inFlight?.root ?? host.sessionRoots.get(sessionId);
  if (root) {
    const turnIntentId = pending?.intentId ?? inFlight?.intentId ?? 0;
    const intentKey = `${pathKeyOf(root)}\u0000${sessionId}\u0000${key}\u0000${turnIntentId}`;
    const intent = host.writeIntents.get(intentKey);
    if (status === 'failed' || status === 'canceled') {
      // 失败 ≠ 没写过：`sed -i ... && exit 1`、构建/格式化部分成功后非零退出
      // 都真实存在。这里**闭合到失败时刻**而不是删除 —— 保留 [start, failure]
      // 的跨会话否决证据（同根别的会话在同一区间内的写入仍须避让）；又不
      // 会像 end=null 那样向未来无限外推（回合边界仍会整体清理）。
      // end 回退一个 PAD：windowOfOther 在末端又会加 PAD，净效果 = 覆盖到失败
      // 时刻为止 —— 失败之后（哪怕只差几毫秒）别的会话的合法写入不得被压制。
      // +1：文件系统 mtime 带亚毫秒小数（如 …870.025），而 Date.now() 截断为
      // 整数毫秒 —— 同一毫秒内先写后失败时，mtime 会“晚于”整数失败时刻。
      if (intent && intent.end === null) intent.end = now - FILE_TOOL_WINDOW_PAD_MS + 1;
    } else if (!intent) {
      if (host.writeIntents.size >= MAX_WRITE_INTENTS) {
        const oldest = host.writeIntents.keys().next();
        if (!oldest.done) host.writeIntents.delete(oldest.value);
      }
      host.writeIntents.set(intentKey, {
        sessionId,
        rootKey: pathKeyOf(root),
        start: terminal ? now - FILE_TOOL_WINDOW_PAD_MS : now,
        end: terminal ? now : null,
        ...(pending ? { owner: pending } : inFlight ? { inFlightOwner: inFlight } : {}),
      });
    } else if (terminal && intent.end === null) {
      intent.end = now;
    }
  }
  host.noteFallbackEligible(sessionId);
}

/** 登记某工具直报的相对路径与终态（失败路径也记，仅诊断）。 */
function noteToolPath(buf: TurnAttributionBuffer, toolCallId: string, rel: string, status: 'success' | 'failed'): void {
  const paths = (buf.toolPaths ??= new Map());
  let set = paths.get(toolCallId);
  if (!set) paths.set(toolCallId, (set = new Set()));
  set.add(rel);
  (buf.toolStatus ??= new Map()).set(toolCallId, status);
}

export function recordShellPaths(
  host: AttributionHost,
  sessionId: string,
  paths: readonly string[],
  root: string,
  opts?: { toolCallId?: string },
): void {
  if (paths.length === 0) return;
  const pending = host.pendingTurns.get(sessionId);
  const inFlight = !pending ? host.inFlightTurnStarts?.get(sessionId) : undefined;
  const buf: TurnAttributionBuffer | undefined = pending ?? inFlight;
  if (!buf) return;
  const toolKey = opts && 'toolCallId' in opts ? ownerKeyOfToolId(opts.toolCallId) : undefined;
  const named = (buf.shellNamed ??= new Set());
  let byTool: Set<string> | undefined;
  let added = false;
  for (const rawPath of paths) {
    if (!rawPath || isVirtualPath(rawPath)) continue;
    const rel = normRel(root, host.canonicalAbs(root, rawPath));
    named.add(rel);
    if (toolKey) {
      if (!byTool) {
        (buf.mutationTools ??= new Set()).add(toolKey);
        byTool = (buf.shellNamedByTool ??= new Map()).get(toolKey);
        if (!byTool) {
          byTool = new Set<string>();
          buf.shellNamedByTool.set(toolKey, byTool);
        }
      }
      byTool.add(rel);
    }
    added = true;
  }
  if (inFlight && added) {
    inFlight.hasMutation = true;
    inFlight.allowUnattributed = true;
  }
}

/** 解析工具归属目标缓冲：终态帧允许回溯已闭合待扫队列与正在异步扫描中的回合，防 turn.ended / scanTurnEnd 期间迟到终态与回执丢失。 */
function findTargetBufForTool(
  host: AttributionHost,
  sessionId: string,
  key: string,
  opts?: { allowClosed?: boolean; onlyAbs?: string; onlyRel?: string },
): { buf: TurnAttributionBuffer | undefined; pending: PendingTurn | undefined; inFlight: InFlightTurnStart | undefined } {
  const openPending = host.pendingTurns.get(sessionId);
  const openInFlight = !openPending ? host.inFlightTurnStarts?.get(sessionId) : undefined;
  const openBuf = openPending ?? openInFlight;
  if (!opts?.allowClosed || (openBuf && bufferOwnsTool(openBuf, key, opts.onlyAbs, opts.onlyRel))) {
    return { buf: openBuf, pending: openPending, inFlight: openInFlight };
  }
  const closedMatch =
    findOwnedBufferInQueue(host.closedPendings?.get(sessionId), key, opts.onlyAbs, opts.onlyRel) ??
    findOwnedBufferInQueue(host.scanningPendings?.get(sessionId), key, opts.onlyAbs, opts.onlyRel);
  if (closedMatch) return { buf: closedMatch, pending: closedMatch, inFlight: undefined };
  const closedInFlight = findOwnedBufferInQueue(host.closedInFlightStarts?.get(sessionId), key, opts.onlyAbs, opts.onlyRel);
  if (closedInFlight) return { buf: closedInFlight, pending: undefined, inFlight: closedInFlight };
  return { buf: openBuf, pending: openPending, inFlight: openInFlight };
}

export function recordToolTerminal(
  host: AttributionHost,
  sessionId: string,
  toolCallId: string | undefined,
  status: ToolCallStatus,
): void {
  if (status !== 'completed' && status !== 'failed' && status !== 'canceled') return;
  host.ensureLoaded(sessionId);
  const key = ownerKeyOfToolId(toolCallId);
  const now = Date.now();
  // ① 关闭本回合该工具的执行窗口（只在已登记时闭合，不新建）；若回合已 turn.ended
  //    进入闭合待扫队列，仍须精准匹配原回合缓冲，确保迟到终态正常消费/回收凭证。
  const { buf, pending, inFlight } = findTargetBufForTool(host, sessionId, key, { allowClosed: true });
  const win = pending?.windows?.get(key) ?? inFlight?.windows?.get(key) ?? host.fileToolWindows.get(sessionId)?.get(key);
  if (win && win.end === null) win.end = now;
  // ② 跨会话在途窗口：无论成败都**闭合到终态时刻**（只改已登记的，不新建）。
  //    失败/取消也必须闭合而不是删除：命令失败不代表没写过（部分成功后非零
  //    退出很常见），删除会把 [start, failure] 的真实执行区间从跨会话证据里
  //    抹掉，让同根并发会话把这段窗口内的写入错挂到自己清单。失败时 end 回
  //    退一个 PAD（windowOfOther 会再加回来）= 覆盖到失败时刻为止，失败之后
  //    对端会话的合法写入不受压制；+1 吸收 mtime 亚毫秒小数与 Date.now()
  //    整数截断的边界（同一毫秒内先写后失败）。
  const root = inFlight?.root ?? host.sessionRoots.get(sessionId);
  if (root) {
    const turnIntentId = pending?.intentId ?? inFlight?.intentId ?? 0;
    const intentKey = `${pathKeyOf(root)}\u0000${sessionId}\u0000${key}\u0000${turnIntentId}`;
    const intent = host.writeIntents.get(intentKey);
    if (intent && intent.end === null) {
      intent.end = status === 'completed' ? now : now - FILE_TOOL_WINDOW_PAD_MS + 1;
    }
  }
  if (!buf) return;
  (buf.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
  if (status === 'completed') {
    const hasInRootToolPath = isAnyToolPathInWorkspace(
      buf.toolPaths,
      key,
      root,
      sessionId,
      host.sessionWorkspaceRootsFor,
    );
    if (
      pending?.windows?.has(key) ||
      inFlight?.windows?.has(key) ||
      hasInRootToolPath ||
      buf.shellNamedByTool?.has(key) ||
      buf.mutationTools?.has(key) ||
      host.fileToolWindows.get(sessionId)?.has(key)
    ) {
      buf.anySuccessfulMutation = true;
      if (inFlight) inFlight.hasMutation = true;
    }
    if (root) {
      for (const rel of buf.toolPaths?.get(key) ?? []) markCompletedEditOwner(buf, host.canonicalAbs(root, rel), key);
    }
    // 写前 !existsSync 登记的新建工具或写前已通过 matchesFileIdentity 复核的工具、
    // 终态仅发通用 noteToolTerminal('completed')：一次性消费凭证并经回执核验后补采/刷新签名，
    // 已由 noteEdit('completed') 消费过的工具绝不重复重采，防终态前/终态后外部 ABA 被洗白。
    if (buf.pendingCreateStampOwners || buf.reconfirmedCreatedOwners) {
      const s = host.state(sessionId);
      let stamped = false;
      if (buf.pendingCreateStampOwners) {
        for (const [abs, owners] of [...buf.pendingCreateStampOwners]) {
          if (!owners.delete(key)) continue;
          if (owners.size === 0) buf.pendingCreateStampOwners.delete(abs);
          if (!s.confirmedCreated.has(abs)) continue;
          if (stampConfirmedCreatedChecked(s, buf, abs, root, { allowRefresh: false, ownerKey: key }) !== 'unchanged') {
            stamped = true;
          }
        }
      }
      if (buf.reconfirmedCreatedOwners) {
        for (const [abs, owners] of [...buf.reconfirmedCreatedOwners]) {
          if (!owners.delete(key)) continue;
          if (owners.size === 0) buf.reconfirmedCreatedOwners.delete(abs);
          if (!s.confirmedCreated.has(abs)) continue;
          if (stampConfirmedCreatedChecked(s, buf, abs, root, { allowRefresh: true, ownerKey: key }) !== 'unchanged') {
            stamped = true;
          }
        }
      }
      if (stamped) host.persist(sessionId);
    }
    return;
  }
  // ③ 失败/取消：先按引用计数撤销该工具点名的 shell 路径（别的工具仍持有
  //    同一 rel 时保留聚合集合），再回收它此前乐观记下的 E2 归属与 confirmedCreated。
  //    在途 onTurnStart 快照等待窗（inFlight）同样执行完整回收，防止失败工具永久残留。
  dropReceiptsForTool(buf, key);
  const named = buf.shellNamedByTool?.get(key);
  if (named) {
    buf.shellNamedByTool!.delete(key);
    for (const rel of named) {
      let heldElsewhere = false;
      for (const set of buf.shellNamedByTool!.values()) {
        if (set.has(rel)) {
          heldElsewhere = true;
          break;
        }
      }
      if (!heldElsewhere) buf.shellNamed?.delete(rel);
    }
  }
  if (root) revokeToolAttributionInTurn(host, sessionId, root, buf, key);
  if (revokeOwnerCreateClaims(host.state(sessionId), buf, key)) {
    host.markLedgerDirty();
    host.persist(sessionId);
  }
}

/** 终态补采/刷新 confirmedCreatedMeta 前严格校验同路径同回合完整回执链与既有签名：
 *  按 owner 首次登记序合并 directReceipt；存在并发重叠、乱序、半残/未覆盖写者、丢失/失败回执、
 *  `'mismatch'`/`'unknown'`、签名失配或父链/目标非常规文件时一律撤销并固化 protectedUntracked。 */
function stampConfirmedCreatedChecked(
  s: SessionState,
  buf: TurnAttributionBuffer | undefined,
  abs: string,
  root: string | undefined,
  opts: { allowRefresh: boolean; directReceipt?: EditReceipt; ownerKey?: string },
): 'stamped' | 'revoked' | 'unchanged' {
  const reject = (): 'revoked' => {
    reclaimPathConfirmedCreated(s, abs);
    s.protectedUntracked.add(abs);
    buf?.confirmedNewFiles?.delete(abs);
    buf?.confirmedCreatedOwners?.delete(abs);
    buf?.pendingCreateStampOwners?.delete(abs);
    buf?.reconfirmedCreatedOwners?.delete(abs);
    buf?.reconfirmedCreatedPreText?.delete(abs);
    return 'revoked';
  };
  const rel = root ? normRel(root, abs) : undefined;
  const check = evaluateTurnReceiptChainForAbs(buf, abs, rel, {
    allowRefresh: opts.allowRefresh,
    directReceipt: opts.directReceipt,
    ownerKey: opts.ownerKey,
    checkActiveCreateOwners: true,
  });
  if (check.outOfOrder && rel && buf) (buf.receiptDropped ??= new Set()).add(rel);
  if (check.verdict === 'reject') return reject();
  const prevMeta = s.confirmedCreatedMeta.get(abs);
  if (prevMeta && !opts.allowRefresh) {
    return matchesFileIdentity(abs, prevMeta, root) ? 'unchanged' : reject();
  }
  const id = captureFileIdentity(abs, root);
  if (!id) return matchesPreOpState(abs, null, root) ? 'unchanged' : reject();
  s.confirmedCreatedMeta.set(abs, id);
  return 'stamped';
}

/** 回收某个工具（含匿名工具）持有的写前新建/复核凭证；最后一个创建者失败时同步撤销 confirmedCreated。 */
function revokeOwnerCreateClaims(
  s: SessionState,
  buf: TurnAttributionBuffer,
  ownerKey: string,
  onlyAbs?: string,
): boolean {
  let dirty = false;
  const targets = onlyAbs
    ? [onlyAbs]
    : [
        ...new Set([
          ...(buf.pendingCreateStampOwners?.keys() ?? []),
          ...(buf.reconfirmedCreatedOwners?.keys() ?? []),
          ...(buf.confirmedCreatedOwners?.keys() ?? []),
        ]),
      ];
  for (const abs of targets) {
    if (hasCompletedEditOwner(buf, abs, ownerKey)) continue;
    const pendingStamp = buf.pendingCreateStampOwners?.get(abs);
    if (pendingStamp?.delete(ownerKey) && pendingStamp.size === 0) buf.pendingCreateStampOwners?.delete(abs);
    const reconf = buf.reconfirmedCreatedOwners?.get(abs);
    if (reconf?.delete(ownerKey) && reconf.size === 0) buf.reconfirmedCreatedOwners?.delete(abs);
    const createOwners = buf.confirmedCreatedOwners?.get(abs);
    if (createOwners?.delete(ownerKey) && createOwners.size === 0) {
      buf.confirmedCreatedOwners?.delete(abs);
      if (buf.confirmedNewFiles?.delete(abs) && reclaimPathConfirmedCreated(s, abs)) dirty = true;
    }
  }
  return dirty;
}

export function recordEdit(
  host: AttributionHost,
  sessionId: string,
  rawPath: string,
  root: string,
  opts?: { toolCallId?: string; status?: ToolCallStatus; receipt?: EditReceipt; created?: boolean },
): void {
  if (!rawPath || isVirtualPath(rawPath) || host.deleted?.has(sessionId)) return;
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  // 规范化键：Windows 上引擎可能上报正斜杠或不同大小写路径，而 join(root, rel)
  // 是反斜杠 —— 统一对齐到既有台账/缓冲键，避免出现同一文件两份键或回执链分裂。
  const rawCanonical = host.canonicalAbs(root, rawPath);
  const s = host.state(sessionId);
  const canonical =
    findKeyByPathKey(s.touched, rawCanonical, root) ??
    findKeyByPathKey(s.accepted, rawCanonical, root) ??
    findKeyByPathKey(s.confirmedCreated, rawCanonical, root) ??
    rawCanonical;
  const rawRel = normRel(root, canonical);
  const outsideRoot = !isAbsInsideAnySessionRoot(
    canonical,
    root,
    sessionId,
    host.sessionWorkspaceRootsFor,
  );
  const toolId = opts?.toolCallId || undefined;
  const ownerKey = ownerKeyOfToolId(toolId);
  const isTerminalEdit =
    opts?.status === 'completed' || opts?.status === 'failed' || opts?.status === 'canceled';
  const { buf, inFlight } = findTargetBufForTool(host, sessionId, ownerKey, {
    allowClosed: isTerminalEdit,
    onlyAbs: canonical,
    onlyRel: rawRel,
  });
  const rel = (buf ? findKeyByRelKey(buf.files, root, rawRel) : undefined) ?? rawRel;
  if (opts?.status === 'failed' || opts?.status === 'canceled') {
    // in_progress 阶段已按成功记过这份归属；工具最终失败必须回收（含 onTurnStart 等待窗），
    // 否则同回合的并发外部写入或已撤销的新建豁免会被错挂进回合/回退轨。
    if (buf) {
      // 匿名工具同样按规范路径回收；成功终态引用由 revokeToolAttributionInTurn 单独保护。
      dropReceiptsForTool(buf, ownerKey);
      revokeToolAttributionInTurn(host, sessionId, root, buf, ownerKey);
      noteToolPath(buf, ownerKey, rel, 'failed');
    }
    return;
  }
  if (buf && hasOtherActiveCreateOwner(buf.pendingCreateStampOwners, buf.reconfirmedCreatedOwners, canonical, ownerKey)) {
    (buf.concurrentEditPaths ??= new Set()).add(rel);
  }
  const isNew = !s.touched.has(canonical);
  let markedCreated = false;
  let stampedMeta = false;
  let revokedStale = false;
  const fileExistsNow = existsSync(canonical);
  // 写前（in_progress，或文件已不在盘上）校验既有 confirmedCreated：
  // - 磁盘现存但缺少旧签名（旧台账）或签名不匹配（外部 ABA）→ 立即撤销并写入 protectedUntracked，禁止在后续任何环节重采洗白；
  // - 仅当 in_progress 写前签名完全匹配时，为本工具签发一次性 reconfirmedCreatedOwners 刷新凭证，并允许多帧流式 in_progress 重放。
  if (
    s.confirmedCreated.has(canonical) &&
    (opts?.status === 'in_progress' || (opts?.status !== 'completed' && !fileExistsNow))
  ) {
    const prevMeta = s.confirmedCreatedMeta.get(canonical);
    if (fileExistsNow) {
      const sameToolInProgress = Boolean(
        opts?.status === 'in_progress' &&
          (buf?.pendingCreateStampOwners?.get(canonical)?.has(ownerKey) ||
            buf?.reconfirmedCreatedOwners?.get(canonical)?.has(ownerKey)),
      );
      if (sameToolInProgress) {
        // 同一新建或写前已复核工具在流式 in_progress 多帧里落盘后重放，待其 completed 时一次性采签名。
      } else if (!prevMeta || !matchesFileIdentity(canonical, prevMeta, root)) {
        reclaimPathConfirmedCreated(s, canonical);
        s.protectedUntracked.add(canonical);
        revokedStale = true;
      } else if (opts?.status === 'in_progress' && buf) {
        const owners = (buf.reconfirmedCreatedOwners ??= new Map()).get(canonical) ?? new Set<string>();
        owners.add(ownerKey);
        buf.reconfirmedCreatedOwners.set(canonical, owners);
        if (!buf.receipts?.get(rel)?.length) {
          const preText = readSmallUtf8ForVerify(canonical);
          if (preText !== undefined) (buf.reconfirmedCreatedPreText ??= new Map()).set(canonical, preText);
        }
      }
    } else if (prevMeta) {
      reclaimPathConfirmedCreated(s, canonical);
      revokedStale = true;
    }
  }
  const receipt = opts?.receipt;
  const receiptMatchesTarget =
    !!receipt &&
    !!toolId &&
    receipt.toolCallId === opts?.toolCallId &&
    pathKeyOf(host.canonicalAbs(root, receipt.path)) === pathKeyOf(canonical);
  const hasCreateProof =
    (opts?.status !== 'completed' && !fileExistsNow) ||
    opts?.created === true ||
    (receiptMatchesTarget && isConfirmedNewFileReceipt(receipt));
  // 仅凭确定性新建证据（写前磁盘确无此文件 / 匹配目标路径与 toolCallId 的新建补丁回执 / 显式创建语义）登记 confirmedCreated；
  // 无法区分是否预存（如写后才上报的整文件写入）一律不登记，交由保护闸 fail-closed。
  if (!s.protectedUntracked.has(canonical) && hasCreateProof) {
    if (fileExistsNow) {
      let consumedReconf = false;
      if (opts?.status === 'completed' && buf) {
        const pendingCreators = buf.pendingCreateStampOwners?.get(canonical);
        if (pendingCreators?.delete(ownerKey) && pendingCreators.size === 0) {
          buf.pendingCreateStampOwners?.delete(canonical);
        }
        const reconfOwners = buf.reconfirmedCreatedOwners?.get(canonical);
        consumedReconf = Boolean(reconfOwners?.delete(ownerKey));
        if (reconfOwners && reconfOwners.size === 0) buf.reconfirmedCreatedOwners?.delete(canonical);
      }
      const res = stampConfirmedCreatedChecked(s, buf, canonical, root, {
        allowRefresh: consumedReconf,
        directReceipt: receiptMatchesTarget ? receipt : undefined,
        ownerKey,
      });
      if (res === 'revoked') {
        revokedStale = true;
      } else {
        if (!s.confirmedCreated.has(canonical)) {
          s.confirmedCreated.add(canonical);
          markedCreated = true;
        }
        if (res === 'stamped') stampedMeta = true;
        if (buf) {
          const owners = (buf.confirmedCreatedOwners ??= new Map()).get(canonical) ?? new Set<string>();
          owners.add(ownerKey);
          buf.confirmedCreatedOwners.set(canonical, owners);
        }
      }
    } else {
      if (!s.confirmedCreated.has(canonical)) {
        s.confirmedCreated.add(canonical);
        markedCreated = true;
      }
      if (s.confirmedCreatedMeta.delete(canonical)) stampedMeta = true;
      if (buf) {
        const pendingOwners = (buf.pendingCreateStampOwners ??= new Map()).get(canonical) ?? new Set<string>();
        pendingOwners.add(ownerKey);
        buf.pendingCreateStampOwners.set(canonical, pendingOwners);
        const owners = (buf.confirmedCreatedOwners ??= new Map()).get(canonical) ?? new Set<string>();
        owners.add(ownerKey);
        buf.confirmedCreatedOwners.set(canonical, owners);
      }
    }
  } else if (opts?.status === 'completed' && s.confirmedCreated.has(canonical) && fileExistsNow) {
    if (buf) {
      // 严格一次性消费：只允许本回合写前 !existsSync 的新建者（首次落盘）或写前复核通过的工具在 completed 时经回执校验后补采/刷新签名。
      const pendingCreators = buf.pendingCreateStampOwners?.get(canonical);
      const consumedPendingCreate = Boolean(pendingCreators?.delete(ownerKey));
      if (pendingCreators && pendingCreators.size === 0) buf.pendingCreateStampOwners?.delete(canonical);
      const reconfOwners = buf.reconfirmedCreatedOwners?.get(canonical);
      const consumedReconf = Boolean(reconfOwners?.delete(ownerKey));
      if (reconfOwners && reconfOwners.size === 0) buf.reconfirmedCreatedOwners?.delete(canonical);
      if (consumedPendingCreate || consumedReconf) {
        const res = stampConfirmedCreatedChecked(s, buf, canonical, root, {
          allowRefresh: consumedReconf,
          directReceipt: receiptMatchesTarget ? receipt : undefined,
          ownerKey,
        });
        if (res === 'stamped') stampedMeta = true;
        else if (res === 'revoked') revokedStale = true;
      } else if (receiptMatchesTarget) {
        const check = evaluateTurnReceiptChainForAbs(buf, canonical, rel, { directReceipt: receipt });
        if (check.outOfOrder) (buf.receiptDropped ??= new Set()).add(rel);
        if (check.verdict === 'reject') {
          reclaimPathConfirmedCreated(s, canonical);
          s.protectedUntracked.add(canonical);
          revokedStale = true;
        }
      }
    } else if (receiptMatchesTarget && verifyReceiptListAgainstDisk([receipt], canonical) === 'mismatch') {
      reclaimPathConfirmedCreated(s, canonical);
      s.protectedUntracked.add(canonical);
      revokedStale = true;
    }
  }
  s.touched.set(canonical, Date.now());
  s.evidence.set(canonical, 'E2');
  // 编辑事件直报 = 最硬的归属证据，直接记入进行中回合（或 onTurnStart/rebind 等待窗缓冲）。
  if (buf) {
    buf.files.add(rel);
    if (!outsideRoot) (buf.mutationTools ??= new Set()).add(ownerKey);
    noteToolPath(buf, ownerKey, rel, 'success');
    if (opts?.status === 'completed') markCompletedEditOwner(buf, canonical, ownerKey);
    const owners = (buf.successOwners ??= new Map()).get(rel) ?? new Set<string>();
    owners.add(ownerKey);
    buf.successOwners.set(rel, owners);
    // 回执只能绑定本次 noteEdit 的规范路径与同一 toolCallId；location 里的
    // 其它路径（或指向别的文件的 receipt.path）一律不绑定。
    if (receiptMatchesTarget) {
      addReceipt(buf, rel, receipt);
      refreshReceiptless(buf, rel);
    } else {
      // 同一工具先在 tool_use 帧给了回执、终态帧只带 text（Claude 等）时，
      // 不能再把该 rel 标成「无回执写者」——那会让整条链永远 unknown。
      const sameToolHasReceipt =
        !!toolId && (buf.receipts?.get(rel) ?? []).some((r) => ownerKeyOfToolId(r.toolCallId) === ownerKey);
      if (!sameToolHasReceipt) (buf.receiptless ??= new Set()).add(rel);
    }
    if (isNew) (buf.newTouched ??= new Set()).add(canonical);
    if (markedCreated || (hasCreateProof && !fileExistsNow && !s.protectedUntracked.has(canonical))) {
      (buf.confirmedNewFiles ??= new Set()).add(canonical);
    }
    if (inFlight && !outsideRoot) inFlight.hasMutation = true;
  }
  if (isNew || markedCreated || stampedMeta || revokedStale) host.persist(sessionId);
}

/** 追加/替换一条内容回执：同 toolCallId 原位替换；迟到回执若与 owner 首次登记顺序冲突则标 receiptDropped（fail-closed）。 */
function addReceipt(buf: TurnAttributionBuffer, rel: string, receipt: EditReceipt): void {
  const map = (buf.receipts ??= new Map<string, EditReceipt[]>());
  const merged = mergeReceiptInOwnerOrder(map.get(rel) ?? [], receipt, buf.successOwners?.get(rel));
  if (merged.outOfOrder) {
    (buf.receiptDropped ??= new Set()).add(rel);
    return;
  }
  map.set(rel, merged.receipts);
}

/** 回执补全后重算 receiptless：该 rel 的每个成功工具都已持有回执时清除标记。 */
function refreshReceiptless(buf: TurnAttributionBuffer, rel: string): void {
  // 出现过「回执被失败工具摘除」的 rel：链已缺环，永不自动清除。
  if (buf.receiptDropped?.has(rel)) return;
  const owners = buf.successOwners?.get(rel);
  if (!owners || owners.size === 0) return;
  const withReceipt = new Set((buf.receipts?.get(rel) ?? []).map((r) => ownerKeyOfToolId(r.toolCallId)));
  for (const id of owners) if (!withReceipt.has(id)) return;
  buf.receiptless?.delete(rel);
}

/** 按归一化 toolKey 回收内容回执（工具失败/取消）。 */
function dropReceiptsForTool(buf: TurnAttributionBuffer, toolKey: string): void {
  const map = buf.receipts;
  if (!map) return;
  for (const [rel, list] of [...map]) {
    const last = list[list.length - 1];
    const next = list.filter((r) => ownerKeyOfToolId(r.toolCallId) !== toolKey);
    if (next.length === list.length) continue;
    (buf.receiptDropped ??= new Set()).add(rel);
    if (next.length === 0) map.delete(rel);
    else map.set(rel, next);
    if (next.length === 0 || (last && ownerKeyOfToolId(last.toolCallId) === toolKey)) {
      (buf.receiptless ??= new Set()).add(rel);
    }
  }
}

/** 回收失败/取消工具在 in_progress 阶段记下的 E2 归属与新建豁免。 */
export function revokeToolAttributionInTurn(
  host: AttributionHost,
  sessionId: string,
  root: string,
  buf: TurnAttributionBuffer,
  toolKey: string,
): void {
  const reported = buf.toolPaths?.get(toolKey);
  if (!reported || reported.size === 0) return;
  const s = host.state(sessionId);
  let dirty = false;
  for (const rel of reported) {
    const abs = host.canonicalAbs(root, rel);
    if (hasCompletedEditOwner(buf, abs, toolKey)) continue;
    if (revokeOwnerCreateClaims(s, buf, toolKey, abs)) dirty = true;
    const owners = buf.successOwners?.get(rel);
    owners?.delete(toolKey);
    if (owners && owners.size > 0) continue; // 还有成功工具持有该归属
    buf.files.delete(rel);
    if (buf.newTouched?.delete(abs)) {
      s.touched.delete(abs);
      s.evidence.delete(abs);
      dirty = true;
    }
    if (buf.confirmedNewFiles?.delete(abs) && reclaimPathConfirmedCreated(s, abs)) {
      dirty = true;
    }
  }
  if (dirty) {
    host.markLedgerDirty();
    host.persist(sessionId);
  }
}

function isPreservedWriteIntent(
  intent: WriteIntent,
  preserve?: {
    owners?: ReadonlySet<PendingTurn>;
    inFlightOwners?: ReadonlySet<InFlightTurnStart>;
  },
): boolean {
  return Boolean(
    (intent.owner && preserve?.owners?.has(intent.owner)) ||
      (intent.inFlightOwner && preserve?.inFlightOwners?.has(intent.inFlightOwner)),
  );
}

export function clearSessionWriteIntents(
  writeIntents: Map<string, WriteIntent>,
  sessionId: string,
  preserve?: {
    owners?: ReadonlySet<PendingTurn>;
    inFlightOwners?: ReadonlySet<InFlightTurnStart>;
  },
): void {
  for (const [key, intent] of [...writeIntents]) {
    if (intent.sessionId !== sessionId) continue;
    if (isPreservedWriteIntent(intent, preserve)) continue;
    writeIntents.delete(key);
  }
}

/** 将在途等待窗登记的跨会话写意图原子迁移到落成的 `PendingTurn`，供该回合扫描准确收口。 */
export function transferInFlightWriteIntents(
  writeIntents: Map<string, WriteIntent>,
  inFlight: InFlightTurnStart,
  pending: PendingTurn,
): void {
  for (const intent of writeIntents.values()) {
    if (intent.inFlightOwner === inFlight) {
      intent.owner = pending;
      intent.inFlightOwner = undefined;
    }
  }
}

export interface PreservedInFlightLedger {
  touched: Map<string, number>;
  evidence: Map<string, EvidenceLevel>;
  confirmedCreated: Set<string>;
  confirmedCreatedMeta: Map<string, CreatedFileIdentity>;
  protectedUntracked: Set<string>;
}

/** 创建在途回合起始快照/换根等待窗缓冲。 */
export function createInFlightTurnStart(root: string): InFlightTurnStart {
  return {
    id: Symbol('inFlightTurnStart'),
    intentId: nextTurnIntentId++,
    root,
    createdAt: Date.now(),
    allowUnattributed: false,
    opaqueWrites: false,
    anySuccessfulMutation: false,
    hasMutation: false,
    mutationTools: new Set(),
    shellNamed: new Set(),
    files: new Set(),
  };
}

/** 将在途等待窗 `InFlightTurnStart` 无损折叠进落成的 `PendingTurn`，并原子迁移跨会话写意图归属。 */
export function buildPendingFromInFlight(
  writeIntents: Map<string, WriteIntent>,
  inFlight: InFlightTurnStart,
  hash: string,
  seq: number,
  extraWindows?: Map<string, FileToolWindow>,
): PendingTurn {
  let windows: Map<string, FileToolWindow> | undefined;
  if (extraWindows && extraWindows.size > 0) {
    windows = new Map(extraWindows);
  }
  if (inFlight.windows && inFlight.windows.size > 0) {
    windows ??= new Map();
    for (const [k, v] of inFlight.windows) windows.set(k, v);
  }
  const built: PendingTurn = {
    hash,
    ts: Date.now(),
    root: inFlight.root,
    intentId: inFlight.intentId,
    files: new Set(inFlight.files),
    allowUnattributed: inFlight.allowUnattributed,
    toolPaths: inFlight.toolPaths ? new Map([...inFlight.toolPaths].map(([k, v]) => [k, new Set(v)])) : new Map(),
    toolStatus: inFlight.toolStatus ? new Map(inFlight.toolStatus) : new Map(),
    ...(inFlight.mutationTools.size > 0 ? { mutationTools: new Set(inFlight.mutationTools) } : {}),
    shellNamed: new Set(inFlight.shellNamed),
    ...(inFlight.shellNamedByTool?.size
      ? { shellNamedByTool: new Map([...inFlight.shellNamedByTool].map(([k, v]) => [k, new Set(v)])) }
      : {}),
    ...(inFlight.successOwners?.size
      ? { successOwners: new Map([...inFlight.successOwners].map(([k, v]) => [k, new Set(v)])) }
      : {}),
    ...(inFlight.completedEditOwners?.size
      ? { completedEditOwners: new Map([...inFlight.completedEditOwners].map(([k, v]) => [k, new Set(v)])) }
      : {}),
    ...(inFlight.opaqueWriterKeys?.size ? { opaqueWriterKeys: new Set(inFlight.opaqueWriterKeys) } : {}),
    ...(inFlight.auditWindows?.size
      ? { auditWindows: new Map([...inFlight.auditWindows].map(([k, v]) => [k, { ...v }])) }
      : {}),
    ...(inFlight.newTouched?.size ? { newTouched: new Set(inFlight.newTouched) } : {}),
    ...(inFlight.confirmedNewFiles?.size ? { confirmedNewFiles: new Set(inFlight.confirmedNewFiles) } : {}),
    ...(inFlight.confirmedCreatedOwners?.size
      ? {
          confirmedCreatedOwners: new Map(
            [...inFlight.confirmedCreatedOwners].map(([k, v]) => [k, new Set(v)]),
          ),
        }
      : {}),
    ...(inFlight.pendingCreateStampOwners?.size
      ? {
          pendingCreateStampOwners: new Map(
            [...inFlight.pendingCreateStampOwners].map(([k, v]) => [k, new Set(v)]),
          ),
        }
      : {}),
    ...(inFlight.reconfirmedCreatedOwners?.size
      ? {
          reconfirmedCreatedOwners: new Map(
            [...inFlight.reconfirmedCreatedOwners].map(([k, v]) => [k, new Set(v)]),
          ),
        }
      : {}),
    ...(inFlight.reconfirmedCreatedPreText?.size
      ? { reconfirmedCreatedPreText: new Map(inFlight.reconfirmedCreatedPreText) }
      : {}),
    anySuccessfulMutation: inFlight.anySuccessfulMutation,
    ...(inFlight.receipts?.size
      ? { receipts: new Map([...inFlight.receipts].map(([k, v]) => [k, [...v]])) }
      : {}),
    ...(inFlight.receiptless?.size ? { receiptless: new Set(inFlight.receiptless) } : {}),
    ...(inFlight.receiptDropped?.size ? { receiptDropped: new Set(inFlight.receiptDropped) } : {}),
    ...(inFlight.concurrentEditPaths?.size ? { concurrentEditPaths: new Set(inFlight.concurrentEditPaths) } : {}),
    ...(inFlight.opaqueWrites ? { opaqueWrites: true } : {}),
    ...(windows && windows.size > 0 ? { windows } : {}),
    seq,
  };
  transferInFlightWriteIntents(writeIntents, inFlight, built);
  return built;
}

/** 提取在途新根缓冲在 clearState 前写入 SessionState 的最小集合，供清账后无损还原。 */
export function snapshotPreservedInFlightLedger(
  prev: SessionState | undefined,
  root: string,
  inFlights: readonly InFlightTurnStart[],
  canonicalAbs: (r: string, p: string) => string,
): PreservedInFlightLedger | null {
  if (!prev || inFlights.length === 0) return null;
  const paths = new Set<string>();
  for (const inf of inFlights) {
    for (const rel of inf.files) paths.add(canonicalAbs(root, rel));
    if (inf.newTouched) for (const abs of inf.newTouched) paths.add(abs);
    if (inf.confirmedNewFiles) for (const abs of inf.confirmedNewFiles) paths.add(abs);
    if (inf.confirmedCreatedOwners) for (const abs of inf.confirmedCreatedOwners.keys()) paths.add(abs);
  }
  if (paths.size === 0) return null;
  const touched = new Map<string, number>();
  const evidence = new Map<string, EvidenceLevel>();
  const confirmedCreated = new Set<string>();
  const confirmedCreatedMeta = new Map<string, CreatedFileIdentity>();
  const protectedUntracked = new Set<string>();
  for (const abs of paths) {
    const ts = prev.touched.get(abs);
    if (ts !== undefined) touched.set(abs, ts);
    const ev = prev.evidence.get(abs);
    if (ev !== undefined) evidence.set(abs, ev);
    if (prev.protectedUntracked.has(abs)) {
      protectedUntracked.add(abs);
    } else if (prev.confirmedCreated.has(abs)) {
      confirmedCreated.add(abs);
      const meta = prev.confirmedCreatedMeta.get(abs);
      if (meta) confirmedCreatedMeta.set(abs, meta);
    }
  }
  return touched.size > 0 || evidence.size > 0 || confirmedCreated.size > 0 || protectedUntracked.size > 0
    ? { touched, evidence, confirmedCreated, confirmedCreatedMeta, protectedUntracked }
    : null;
}

/** 将 `snapshotPreservedInFlightLedger` 提取的新根在途条目还原进新 `SessionState`。 */
export function restorePreservedInFlightLedger(target: SessionState, snap: PreservedInFlightLedger): void {
  for (const [abs, ts] of snap.touched) target.touched.set(abs, ts);
  for (const [abs, ev] of snap.evidence) target.evidence.set(abs, ev);
  for (const abs of snap.protectedUntracked) target.protectedUntracked.add(abs);
  for (const abs of snap.confirmedCreated) {
    if (!target.protectedUntracked.has(abs)) target.confirmedCreated.add(abs);
  }
  for (const [abs, meta] of snap.confirmedCreatedMeta) {
    if (!target.protectedUntracked.has(abs)) target.confirmedCreatedMeta.set(abs, meta);
  }
}

/** 释放某个失败/废弃在途等待窗遗留的跨会话写意图。 */
export function releaseInFlightWriteIntents(
  writeIntents: Map<string, WriteIntent>,
  inFlight: InFlightTurnStart,
): void {
  for (const [key, intent] of [...writeIntents]) {
    if (intent.inFlightOwner === inFlight) writeIntents.delete(key);
  }
}

export function takeSessionWriteIntents(
  writeIntents: Map<string, WriteIntent>,
  sessionId: string,
  pending?: PendingTurn,
  preserve?: {
    owners?: ReadonlySet<PendingTurn>;
    inFlightOwners?: ReadonlySet<InFlightTurnStart>;
  },
): Array<[string, WriteIntent]> {
  const out: Array<[string, WriteIntent]> = [];
  for (const [key, intent] of writeIntents) {
    if (intent.sessionId !== sessionId) continue;
    // 给了 pending = 只收属于这个回合的窗口；无 pending（失败 start 或基线兜底）
    // 仍必须保留仍归属在途/待扫/扫描中回合的 intent，严禁抢清并发回合的跨会话窗口。
    if (pending ? intent.owner !== pending : isPreservedWriteIntent(intent, preserve)) continue;
    out.push([key, intent]);
  }
  return out;
}

export function releaseSessionWriteIntents(
  writeIntents: Map<string, WriteIntent>,
  entries: Array<[string, WriteIntent]>,
): void {
  for (const [key, intent] of entries) {
    if (writeIntents.get(key) === intent) writeIntents.delete(key);
  }
}

export function collectSessionFileToolWindows(
  fileToolWindows: Map<string, Map<string, FileToolWindow>>,
  sessionId: string,
): Array<{ start: number; end: number }> {
  const windows = fileToolWindows.get(sessionId);
  if (!windows) return [];
  const now = Date.now();
  return [...windows.values()].map((w) => ({ start: w.start, end: w.end ?? now }));
}

export function isRepoBookkeepingRel(rel: string, root?: string): boolean {
  const isWin = root !== undefined ? pathOpsForPaths(root) === win32 : process.platform === 'win32';
  const segments = isWin ? rel.split(/[\\/]/) : rel.split('/');
  const base = segments[segments.length - 1]?.toLowerCase() ?? '';
  return (
    segments[0] === '.git' ||
    base === '.gitattributes' ||
    base === '.gitignore' ||
    base === '.gitmodules'
  );
}

export function statChangedInFileToolWindow(
  root: string,
  rel: string,
  windows: Array<{ start: number; end: number }>,
): { mtimeMs: number; ctimeMs: number } | null {
  if (windows.length === 0) return null;
  const st = statForAttribution(root, rel);
  if (!st) return null;
  // mtime 与 ctime 任一落入窗口即视为「本回合工具窗口内被写」：某些编辑器
  // /工具只推进其中一个（保留 mtime 的原地改写、或 chmod/rename 抬 ctime）。
  const inWindow = (t: number): boolean =>
    windows.some((w) => t >= w.start - FILE_TOOL_WINDOW_PAD_MS && t <= w.end + FILE_TOOL_WINDOW_PAD_MS);
  if (!inWindow(st.mtimeMs) && !inWindow(st.ctimeMs)) return null;
  return { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
}

export function hasWindowOfOtherSession(
  writeIntents: Map<string, WriteIntent>,
  sessionId: string,
  root: string,
  times: { mtimeMs: number; ctimeMs: number },
  changeFamilyRootFor?: (sessionId: string) => string | undefined,
  isSessionArchived?: (sessionId: string) => boolean,
): boolean {
  const rootKey = pathKeyOf(root);
  const now = Date.now();
  for (const intent of writeIntents.values()) {
    if (intent.rootKey !== rootKey || !isOtherChangeSession(sessionId, intent.sessionId, changeFamilyRootFor, isSessionArchived)) continue;
    const end = intent.end ?? now;
    const covered = (t: number): boolean =>
      t >= intent.start - FILE_TOOL_WINDOW_PAD_MS && t <= end + FILE_TOOL_WINDOW_PAD_MS;
    if (covered(times.mtimeMs) || covered(times.ctimeMs)) return true;
  }
  return false;
}

export function isLedgeredByOther(
  sessionId: string,
  index: PathIndex,
  rel: string,
  isSessionArchived?: (sessionId: string) => boolean,
  changeFamilyRootFor?: (sessionId: string) => string | undefined,
): boolean {
  const key = relKeyOf(index.root, rel);
  const other = (id: string): boolean =>
    isOtherChangeSession(sessionId, id, changeFamilyRootFor, isSessionArchived);
  for (const id of index.touched.get(key) ?? []) if (other(id)) return true;
  for (const id of index.accepted.get(key) ?? []) if (other(id)) return true;
  for (const t of index.turns.get(key) ?? []) if (other(t.sid)) return true;
  return false;
}

export function isClaimedByOther(
  pendingTurns: Map<string, PendingTurn>,
  turnsFor: (root: string, rel: string) => IndexedTurn[],
  sessionId: string,
  root: string,
  rel: string,
  sinceTs: number,
  extra?: {
    closedPendings?: Map<string, PendingTurn[]>;
    scanningPendings?: Map<string, PendingTurn[]>;
    inFlightTurnStarts?: Map<string, InFlightTurnStart>;
    closedInFlightStarts?: Map<string, InFlightTurnStart[]>;
    sessionRoots?: ReadonlyMap<string, string>;
    sessionCwdFor?: (sessionId: string) => string | undefined;
    isSessionArchived?: (sessionId: string) => boolean;
    changeFamilyRootFor?: (sessionId: string) => string | undefined;
  },
): boolean {
  if (hasOtherClaimInBuffers(sessionId, root, rel, pendingTurns, extra ?? {})) return true;
  for (const t of turnsFor(root, rel)) {
    if (t.ts >= sinceTs && isOtherChangeSession(sessionId, t.sid, extra?.changeFamilyRootFor, extra?.isSessionArchived)) return true;
  }
  return false;
}

export function isForeignPath(
  host: AttributionHost,
  pendingTurns: Map<string, PendingTurn>,
  sessionId: string,
  root: string,
  rel: string,
  abs: string,
): boolean {
  const evidence = lookupByPathKey(host.state(sessionId).evidence, abs, root);
  if (evidence === 'E2') return false;
  if (evidence === 'E3') {
    return isForeignHistoricalE3Path(host, pendingTurns, sessionId, root, rel, abs);
  }
  if (host.turnsFor(root, rel).some((t) => t.sid === sessionId)) return false;
  return isClaimedByOther(pendingTurns, (r, p) => host.turnsFor(r, p), sessionId, root, rel, 0, {
    closedPendings: host.closedPendings,
    scanningPendings: host.scanningPendings,
    inFlightTurnStarts: host.inFlightTurnStarts,
    closedInFlightStarts: host.closedInFlightStarts,
    sessionRoots: host.sessionRoots,
    sessionCwdFor: host.sessionCwdFor,
    isSessionArchived: host.isSessionArchived,
    changeFamilyRootFor: host.changeFamilyRootFor,
  });
}
