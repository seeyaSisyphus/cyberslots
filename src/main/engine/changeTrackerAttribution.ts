/**
 * changeTrackerAttribution — ChangeTracker 的回合内工具窗口、编辑证据/回执链与跨会话归属仲裁。
 *
 * 从 `changeTracker.ts` 抽出，所有内存与持久化台账仍由 `ChangeTracker` 唯一持有，
 * 本模块只通过 `AttributionHost` 操作这些状态。
 */

import { join } from 'node:path';

import type { ToolCallStatus } from '@shared/types';
import { isVirtualPath } from '@shared/virtualPath';
import { pathKeyOf } from '../util/pathFlavor';
import { normRel } from './changeTrackerSemantic';
import {
  type FileToolWindow,
  type IndexedTurn,
  type InFlightTurnStart,
  type PathIndex,
  type PendingTurn,
  type SessionState,
  type WriteIntent,
} from './changeTrackerTypes';
import { statForAttribution, type EditReceipt } from './fileMutationRisk';

export const FILE_TOOL_WINDOW_PAD_MS = 1000;
const MAX_WRITE_INTENTS = 4096;

export interface AttributionHost {
  readonly sessions: Map<string, SessionState>;
  readonly pendingTurns: Map<string, PendingTurn>;
  readonly inFlightTurnStarts?: Map<string, InFlightTurnStart>;
  readonly fileToolWindows: Map<string, Map<string, FileToolWindow>>;
  readonly writeIntents: Map<string, WriteIntent>;
  readonly sessionRoots: Map<string, string>;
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
  const key = toolCallId?.trim() || 'anonymous';
  if (kind === 'other') {
    if (pending) {
      (pending.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
    }
    return;
  }
  const inFlight = !pending ? host.inFlightTurnStarts?.get(sessionId) : undefined;
  if (pending) {
    (pending.mutationTools ??= new Set()).add(key);
    if (status === 'completed') pending.anySuccessfulMutation = true;
  } else if (inFlight) {
    inFlight.mutationTools.add(key);
    if (status === 'completed') {
      inFlight.anySuccessfulMutation = true;
      inFlight.hasMutation = true;
    } else if (status === undefined || status === 'in_progress') {
      inFlight.hasMutation = true;
    }
  }
  if (kind === 'edit' || kind === 'task') {
    // 路径由编辑事件直报；不建窗口、不打开「无事件归因」。
    if (pending) {
      (pending.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
    }
    host.noteFallbackEligible(sessionId);
    return;
  }
  // shell / undefined：保留窗口口径。allowUnattributed 只在「成功完成」或
  // 「在途/未知且是 shell」时打开；failed/canceled 绝不打开。
  const openAllowUnattributed =
    status === 'completed' ||
    ((status === undefined || status === 'in_progress') && (kind === 'shell' || kind === undefined));
  if (pending) {
    if (openAllowUnattributed) pending.allowUnattributed = true;
  } else if (inFlight) {
    if (openAllowUnattributed) inFlight.allowUnattributed = true;
    // shell 即使 failed/canceled 也不能排除部分写入（无快照窗口下必须 fail-closed）。
    inFlight.hasMutation = true;
  }
  // 窗口按**回合**登记（pending.windows）：scanTurnEnd 可能排队数秒，期间
  // 下一回合已开始；会话级 map 会让上一回合的扫描读走下一回合的窗口。
  // 没有 pending（测试/回合外工具事件）时仍退到会话级 map。
  let windows: Map<string, FileToolWindow>;
  if (pending) {
    windows = pending.windows ??= new Map();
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
  // 跨会话窗口登记：同根并行会话据此避让（见 windowOfOther）。
  const root = host.sessionRoots.get(sessionId);
  if (root) {
    const intentKey = `${pathKeyOf(root)}\u0000${sessionId}\u0000${key}`;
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
        owner: pending,
      });
    } else if (terminal && intent.end === null) {
      intent.end = now;
    }
  }
  host.noteFallbackEligible(sessionId);
}

/** 登记某工具直报的相对路径与终态（失败路径也记，仅诊断）。 */
function noteToolPath(pending: PendingTurn, toolCallId: string, rel: string, status: 'success' | 'failed'): void {
  const paths = (pending.toolPaths ??= new Map());
  let set = paths.get(toolCallId);
  if (!set) paths.set(toolCallId, (set = new Set()));
  set.add(rel);
  (pending.toolStatus ??= new Map()).set(toolCallId, status);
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
  const toolKey = opts?.toolCallId?.trim();
  if (!pending) {
    const inFlight = host.inFlightTurnStarts?.get(sessionId);
    if (!inFlight) return;
    let added = false;
    for (const rawPath of paths) {
      if (!rawPath || isVirtualPath(rawPath)) continue;
      inFlight.shellNamed.add(normRel(root, host.canonicalAbs(root, rawPath)));
      added = true;
    }
    if (added) {
      inFlight.hasMutation = true;
      inFlight.allowUnattributed = true;
      if (toolKey) inFlight.mutationTools.add(toolKey);
    }
    return;
  }
  const named = (pending.shellNamed ??= new Set());
  let byTool: Set<string> | undefined;
  if (toolKey) {
    (pending.mutationTools ??= new Set()).add(toolKey);
    byTool = (pending.shellNamedByTool ??= new Map()).get(toolKey);
    if (!byTool) {
      byTool = new Set<string>();
      pending.shellNamedByTool.set(toolKey, byTool);
    }
  }
  for (const rawPath of paths) {
    if (!rawPath || isVirtualPath(rawPath)) continue;
    const rel = normRel(root, host.canonicalAbs(root, rawPath));
    named.add(rel);
    byTool?.add(rel);
  }
}

export function recordToolTerminal(
  host: AttributionHost,
  sessionId: string,
  toolCallId: string | undefined,
  status: ToolCallStatus,
): void {
  if (status !== 'completed' && status !== 'failed' && status !== 'canceled') return;
  host.ensureLoaded(sessionId);
  const key = toolCallId?.trim() || 'anonymous';
  const now = Date.now();
  // ① 关闭本回合该工具的执行窗口（只在已登记时闭合，不新建）。窗口可能登记在
  //    pending.windows（回合内）或会话级 map（回合外/旧路径），两处都查。
  const pendingForWindow = host.pendingTurns.get(sessionId);
  const win = pendingForWindow?.windows?.get(key) ?? host.fileToolWindows.get(sessionId)?.get(key);
  if (win && win.end === null) win.end = now;
  // ② 跨会话在途窗口：无论成败都**闭合到终态时刻**（只改已登记的，不新建）。
  //    失败/取消也必须闭合而不是删除：命令失败不代表没写过（部分成功后非零
  //    退出很常见），删除会把 [start, failure] 的真实执行区间从跨会话证据里
  //    抹掉，让同根并发会话把这段窗口内的写入错挂到自己清单。失败时 end 回
  //    退一个 PAD（windowOfOther 会再加回来）= 覆盖到失败时刻为止，失败之后
  //    对端会话的合法写入不受压制；+1 吸收 mtime 亚毫秒小数与 Date.now()
  //    整数截断的边界（同一毫秒内先写后失败）。
  const root = host.sessionRoots.get(sessionId);
  if (root) {
    const intentKey = `${pathKeyOf(root)}\u0000${sessionId}\u0000${key}`;
    const intent = host.writeIntents.get(intentKey);
    if (intent && intent.end === null) {
      intent.end = status === 'completed' ? now : now - FILE_TOOL_WINDOW_PAD_MS + 1;
    }
  }
  const pending = host.pendingTurns.get(sessionId);
  if (!pending) {
    if (status === 'completed') {
      const inFlight = host.inFlightTurnStarts?.get(sessionId);
      if (inFlight && (inFlight.mutationTools.has(key) || host.fileToolWindows.get(sessionId)?.has(key))) {
        inFlight.anySuccessfulMutation = true;
        inFlight.hasMutation = true;
      }
    }
    return;
  }
  (pending.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
  if (status === 'completed') {
    if (
      pending.windows?.has(key) ||
      pending.toolPaths?.has(key) ||
      pending.shellNamedByTool?.has(key) ||
      pending.mutationTools?.has(key) ||
      host.fileToolWindows.get(sessionId)?.has(key)
    ) {
      pending.anySuccessfulMutation = true;
    }
    return;
  }
  // ③ 失败/取消：先按引用计数撤销该工具点名的 shell 路径（别的工具仍持有
  //    同一 rel 时保留聚合集合），再回收它此前乐观记下的 E2 归属。
  //    内容回执同样按工具回收（失败工具可能在成功后写过盘 → 链尾删除即
  //    receiptless，校验退化为 unknown 而不是拿残缺链判 mismatch）。
  dropReceiptsForTool(pending, key);
  const named = pending.shellNamedByTool?.get(key);
  if (named) {
    pending.shellNamedByTool!.delete(key);
    for (const rel of named) {
      let heldElsewhere = false;
      for (const set of pending.shellNamedByTool!.values()) {
        if (set.has(rel)) {
          heldElsewhere = true;
          break;
        }
      }
      if (!heldElsewhere) pending.shellNamed?.delete(rel);
    }
  }
  if (root) revokeToolAttributionInTurn(host, sessionId, root, pending, key);
}

export function recordEdit(
  host: AttributionHost,
  sessionId: string,
  rawPath: string,
  root: string,
  opts?: { toolCallId?: string; status?: ToolCallStatus; receipt?: EditReceipt },
): void {
  if (!rawPath || isVirtualPath(rawPath)) return;
  host.ensureLoaded(sessionId);
  host.ensureCanonicalPaths(sessionId, root);
  // 规范化键：Windows 上引擎可能上报正斜杠绝对路径，而 join(root, rel)
  // 是反斜杠 —— 不归一会出现同一文件两份键（变更清单双行/证据丢一份）。
  const canonical = host.canonicalAbs(root, rawPath);
  const rel = normRel(root, canonical);
  const pending = host.pendingTurns.get(sessionId);
  if (opts?.status === 'failed' || opts?.status === 'canceled') {
    // in_progress 阶段已按成功记过这份归属；工具最终失败必须回收，否则同
    // 回合的并发外部写入会被 pending.files 的「铁证」错挂进回合/回退轨。
    if (pending && opts.toolCallId) {
      // 回执也要按工具回收：失败工具可能**成功写过盘后才失败**，因此删到
      // 链尾时必须标 receiptless（未知），绝不能留下一条不完整的链去判 mismatch。
      dropReceiptsForTool(pending, opts.toolCallId);
      revokeToolAttributionInTurn(host, sessionId, root, pending, opts.toolCallId);
      noteToolPath(pending, opts.toolCallId, rel, 'failed');
    }
    return;
  }
  const s = host.state(sessionId);
  const isNew = !s.touched.has(canonical);
  s.touched.set(canonical, Date.now());
  s.evidence.set(canonical, 'E2');
  // 编辑事件直报 = 最硬的归属证据，直接记入进行中回合。
  if (pending) {
    pending.files.add(rel);
    const toolKey = opts?.toolCallId?.trim();
    if (toolKey) {
      (pending.mutationTools ??= new Set()).add(toolKey);
    }
    if (opts?.toolCallId) {
      noteToolPath(pending, opts.toolCallId, rel, 'success');
      const owners = (pending.successOwners ??= new Map()).get(rel) ?? new Set<string>();
      owners.add(opts.toolCallId);
      pending.successOwners.set(rel, owners);
    }
    // 回执只能绑定本次 noteEdit 的规范路径与同一 toolCallId；location 里的
    // 其它路径（或指向别的文件的 receipt.path）一律不绑定。
    const receipt = opts?.receipt;
    const bindable =
      !!receipt &&
      !!opts?.toolCallId &&
      receipt.toolCallId === opts.toolCallId &&
      host.canonicalAbs(root, receipt.path) === canonical;
    if (bindable) {
      addReceipt(pending, rel, receipt);
      refreshReceiptless(pending, rel);
    } else {
      // 同一工具先在 tool_use 帧给了回执、终态帧只带 text（Claude 等）时，
      // 不能再把该 rel 标成「无回执写者」——那会让整条链永远 unknown。
      const sameToolHasReceipt =
        !!opts?.toolCallId && (pending.receipts?.get(rel) ?? []).some((r) => r.toolCallId === opts.toolCallId);
      if (!sameToolHasReceipt) (pending.receiptless ??= new Set()).add(rel);
    }
    if (isNew) (pending.newTouched ??= new Set()).add(canonical);
  } else {
    const inFlight = host.inFlightTurnStarts?.get(sessionId);
    if (inFlight) {
      inFlight.files.add(rel);
      inFlight.hasMutation = true;
      const toolKey = opts?.toolCallId?.trim();
      if (toolKey) inFlight.mutationTools.add(toolKey);
    }
  }
  if (isNew) host.persist(sessionId);
}

/** 追加/替换一条内容回执：同一 toolCallId 对同一文件重复上报时**原位**替换。 */
function addReceipt(pending: PendingTurn, rel: string, receipt: EditReceipt): void {
  const map = (pending.receipts ??= new Map<string, EditReceipt[]>());
  let list = map.get(rel);
  if (!list) map.set(rel, (list = []));
  const idx = list.findIndex((r) => r.toolCallId === receipt.toolCallId);
  if (idx >= 0) list[idx] = receipt;
  else list.push(receipt);
}

/** 回执补全后重算 receiptless：该 rel 的每个成功工具都已持有回执时清除标记。 */
function refreshReceiptless(pending: PendingTurn, rel: string): void {
  // 出现过「回执被失败工具摘除」的 rel：链已缺环，永不自动清除。
  if (pending.receiptDropped?.has(rel)) return;
  const owners = pending.successOwners?.get(rel);
  if (!owners || owners.size === 0) return;
  const withReceipt = new Set((pending.receipts?.get(rel) ?? []).map((r) => r.toolCallId));
  for (const id of owners) if (!withReceipt.has(id)) return;
  pending.receiptless?.delete(rel);
}

/** 按 toolCallId 回收内容回执（工具失败/取消）。 */
function dropReceiptsForTool(pending: PendingTurn, toolCallId: string): void {
  const map = pending.receipts;
  if (!map) return;
  for (const [rel, list] of [...map]) {
    const last = list[list.length - 1];
    const next = list.filter((r) => r.toolCallId !== toolCallId);
    if (next.length === list.length) continue;
    (pending.receiptDropped ??= new Set()).add(rel);
    if (next.length === 0) map.delete(rel);
    else map.set(rel, next);
    if (next.length === 0 || last?.toolCallId === toolCallId) {
      (pending.receiptless ??= new Set()).add(rel);
    }
  }
}

/** 回收失败/取消工具在 in_progress 阶段记下的 E2 归属。 */
export function revokeToolAttributionInTurn(
  host: AttributionHost,
  sessionId: string,
  root: string,
  pending: PendingTurn,
  toolCallId: string,
): void {
  const reported = pending.toolPaths?.get(toolCallId);
  if (!reported || reported.size === 0) return;
  const s = host.state(sessionId);
  let dirty = false;
  for (const rel of reported) {
    const owners = pending.successOwners?.get(rel);
    owners?.delete(toolCallId);
    if (owners && owners.size > 0) continue; // 还有成功工具持有该归属
    pending.files.delete(rel);
    const abs = join(root, rel);
    if (pending.newTouched?.delete(abs)) {
      s.touched.delete(abs);
      s.evidence.delete(abs);
      dirty = true;
    }
  }
  if (dirty) {
    host.markLedgerDirty();
    host.persist(sessionId);
  }
}

export function clearSessionWriteIntents(writeIntents: Map<string, WriteIntent>, sessionId: string): void {
  for (const [key, intent] of [...writeIntents]) {
    if (intent.sessionId === sessionId) writeIntents.delete(key);
  }
}

export function takeSessionWriteIntents(
  writeIntents: Map<string, WriteIntent>,
  sessionId: string,
  pending?: PendingTurn,
): Array<[string, WriteIntent]> {
  const out: Array<[string, WriteIntent]> = [];
  for (const [key, intent] of writeIntents) {
    if (intent.sessionId !== sessionId) continue;
    // 给了 pending = 只收属于这个回合的窗口：排队期间下一回合已登记的
    // intent 不能被上一回合的 settle 提前清掉（同根并发会话会因此失去
    // 避让证据）。无 pending（基线兜底扫描）沿用旧的「全会话」口径。
    if (pending && intent.owner !== pending) continue;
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

export function isRepoBookkeepingRel(rel: string): boolean {
  const segments = rel.split(/[\\/]/);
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
): boolean {
  const rootKey = pathKeyOf(root);
  const now = Date.now();
  for (const intent of writeIntents.values()) {
    if (intent.sessionId === sessionId || intent.rootKey !== rootKey) continue;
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
): boolean {
  for (const id of index.touched.get(rel) ?? []) if (id !== sessionId) return true;
  for (const id of index.accepted.get(rel) ?? []) if (id !== sessionId) return true;
  for (const t of index.turns.get(rel) ?? []) if (t.sid !== sessionId) return true;
  return false;
}

export function isClaimedByOther(
  pendingTurns: Map<string, PendingTurn>,
  turnsFor: (root: string, rel: string) => IndexedTurn[],
  sessionId: string,
  root: string,
  rel: string,
  sinceTs: number,
): boolean {
  for (const [id, p] of pendingTurns) {
    if (id !== sessionId && p.files.has(rel)) return true;
  }
  for (const t of turnsFor(root, rel)) {
    if (t.sid !== sessionId && t.ts >= sinceTs) return true;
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
  const evidence = host.state(sessionId).evidence.get(abs);
  if (evidence === 'E2' || evidence === 'E3') return false;
  if (host.turnsFor(root, rel).some((t) => t.sid === sessionId)) return false;
  return isClaimedByOther(pendingTurns, (r, p) => host.turnsFor(r, p), sessionId, root, rel, 0);
}
