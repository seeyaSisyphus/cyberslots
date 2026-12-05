/**
 * archiveBatchActions — 归档会话批量删除（宿主执行 + 投影）/ 批量还原（端内执行）的 store 级动作。
 *
 * 批量删除（契约 188 跨端收口）：
 * - **循环只在宿主主进程跑**（`archive.deleteFlowStart` / `Stop` / `Status`）。手机端只发起、
 *   中止并把宿主投影（`archive.deleteFlow` 推送 + 状态拉取）画出来 —— PWA 被杀掉、页面刷新、
 *   断线重连后，进度横幅与「停止」能力都能原样恢复，不再出现「退出重进进度就没了」。
 * - 旧桌面（无 `archive.deleteFlow*` 方法，回 `-32601`）自动回落到端内循环，保证不硬回归。
 * - 收尾提示按 `flowId` 去重，且只补弹保鲜窗内（60s）的结果，避免旧结果突然冒出来。
 *
 * 批量还原仍由端内逐条执行（还原可撤销、不涉及不可逆销毁，暂不收归宿主）。
 */

import {
  isFreshArchiveDeleteOutcome,
  normalizeArchiveDeleteFlowSnapshot,
  normalizeArchiveDeleteFlowStatus,
  type ArchiveDeleteFlowKind,
  type ArchiveDeleteFlowSnapshot,
  type ArchiveDeleteFlowStatus,
} from '@shared/archiveDeleteFlow';

import { translate } from '../i18n';
import { RpcError } from '../rpc/client';
import type { SessionSummary } from '../rpc/protocol';

export type { ArchiveDeleteFlowKind, ArchiveDeleteFlowSnapshot };

export interface ArchivedSessionActionOptions {
  /** 是否弹出单条操作结果 Toast（默认 true；批量流程传 false，收尾统一汇总）。 */
  toast?: boolean;
  /** 操作或失败后是否触发列表刷新（默认 true；批量流程传 false，收尾按需统一对账）。 */
  refresh?: boolean;
}

export interface ArchiveBatchDeps {
  getArchivedSessions: () => SessionSummary[];
  getDeleteFlow: () => ArchiveDeleteFlowSnapshot | null;
  setDeleteFlow: (flow: ArchiveDeleteFlowSnapshot | null) => void;
  isBatchRestoring: () => boolean;
  setBatchRestoring: (restoring: boolean) => void;
  clearActiveSwipe: () => void;
  deleteOne: (sessionId: string, opts?: ArchivedSessionActionOptions) => Promise<boolean>;
  restoreOne: (sessionId: string, opts?: ArchivedSessionActionOptions) => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  refreshArchivedSessions: () => Promise<void>;
  showToast: (message: string) => void;
  /** 宿主控制面：发起 / 中止 / 拉取权威状态（缺省 = 单测直接注入）。 */
  startHostDeleteFlow: (input: { kind: ArchiveDeleteFlowKind; sessionIds?: readonly string[] }) => Promise<unknown>;
  stopHostDeleteFlow: () => Promise<unknown>;
  fetchHostDeleteFlowStatus: () => Promise<unknown>;
}

let archiveBatchEpoch = 0;

/** 推进批量任务代次，使任何仍在 await 中的旧主机端内循环安全退出。 */
export function bumpArchiveBatchEpoch(): number {
  return ++archiveBatchEpoch;
}

/** 已弹过收尾提示的 flowId（同一流程只弹一次；仅内存，进程内保留最近若干条）。 */
const toastedFlowIds = new Set<string>();

function markOutcomeToasted(flowId: string): void {
  toastedFlowIds.add(flowId);
  if (toastedFlowIds.size > 64) {
    const oldest = toastedFlowIds.values().next().value;
    if (typeof oldest === 'string') toastedFlowIds.delete(oldest);
  }
}

/** 测试用：清空收尾提示去重账本。 */
export function resetArchiveDeleteOutcomeToastsForTest(): void {
  toastedFlowIds.clear();
}

/** 收尾结果 → 单条汇总提示（中止 / 部分失败 / 清空全部 / 普通清理）。 */
export function summarizeArchiveDeleteOutcome(outcome: ArchiveDeleteFlowSnapshot): string | null {
  const kept = Math.max(0, outcome.total - outcome.deleted);
  if (outcome.aborted) return translate('archivedDeleteStoppedToast', { deleted: outcome.deleted, kept });
  if (outcome.failed > 0) return translate('archivedCleanupFailedPartial', { deleted: outcome.deleted, failed: outcome.failed });
  if (outcome.kind === 'clearAll') return outcome.deleted > 0 ? translate('archivedClearAllDoneToast') : null;
  return translate('archivedCleanupDoneToast', { n: outcome.deleted });
}

/**
 * 落地宿主投影（推送帧或 `archive.deleteFlowStatus` 回包）：进度横幅与停止钮的唯一真源。
 * 收尾结果按 `flowId` 去重后补弹一次汇总，并触发一次归档列表对账。
 */
export function applyArchiveDeleteFlowStatusAction(deps: ArchiveBatchDeps, raw: unknown): void {
  const status: ArchiveDeleteFlowStatus = normalizeArchiveDeleteFlowStatus(raw);
  deps.setDeleteFlow(status.flow);

  const outcome = status.lastOutcome;
  if (!outcome || toastedFlowIds.has(outcome.flowId)) return;
  markOutcomeToasted(outcome.flowId);
  if (!isFreshArchiveDeleteOutcome(outcome, Date.now())) return;
  const message = summarizeArchiveDeleteOutcome(outcome);
  if (message) deps.showToast(message);
  void deps.refreshArchivedSessions();
}

/** 拉取宿主权威状态（重连 / 回前台 / 归档页挂载 / 退出重进后恢复进度与停止钮）。 */
export async function refreshArchiveDeleteFlowAction(deps: ArchiveBatchDeps): Promise<void> {
  try {
    applyArchiveDeleteFlowStatusAction(deps, await deps.fetchHostDeleteFlowStatus());
  } catch {
    // 旧桌面无此方法或链路抖动：静默（发起路径自带回落）。
  }
}

/** 发起批量删除：优先宿主执行；旧桌面（-32601）回落到端内循环。 */
export async function runArchiveDeleteFlowAction(
  deps: ArchiveBatchDeps,
  targets: readonly SessionSummary[],
  kind: ArchiveDeleteFlowKind,
): Promise<void> {
  if (deps.getDeleteFlow() || deps.isBatchRestoring() || targets.length === 0) return;
  deps.clearActiveSwipe();

  let accepted: unknown;
  try {
    accepted = await deps.startHostDeleteFlow({
      kind,
      // clearAll 由宿主按 live 台账解析全部已归档普通会话（手机快照可能已过期）；
      // 其余类别按用户勾选 / 清理范围显式下发目标。
      ...(kind === 'clearAll' ? {} : { sessionIds: targets.map((t) => t.id) }),
    });
  } catch (err) {
    if (isMethodNotFound(err)) {
      await runLegacyLocalDeleteFlow(deps, targets, kind);
      return;
    }
    deps.showToast(err instanceof RpcError && err.code === 4009 ? translate('archivedDeleteBusy') : translate('archivedDeleteFailed'));
    void deps.refreshArchivedSessions();
    return;
  }
  const snapshot = normalizeArchiveDeleteFlowSnapshot(accepted);
  if (snapshot && snapshot.phase === 'running') deps.setDeleteFlow(snapshot);
}

/** 请求中止在途批量删除：乐观置灰防连点，真正的中断由宿主在循环边界执行。 */
export function stopArchiveDeleteFlowAction(deps: ArchiveBatchDeps): void {
  const cur = deps.getDeleteFlow();
  if (!cur || cur.stopRequested) return;
  deps.setDeleteFlow({ ...cur, stopRequested: true });
  void Promise.resolve(deps.stopHostDeleteFlow()).catch(() => {
    // 中止请求失败：宿主仍在跑，下一帧投影会�� stopRequested 纠正回来。
  });
}

function isMethodNotFound(err: unknown): boolean {
  return err instanceof RpcError && (err.code === -32601 || /method_not_found/i.test(err.message));
}

/**
 * 旧桌面回落：端内逐条删除循环（宿主无 `archive.deleteFlow*` 时才走）。
 * 语义与宿主执行器一致 —— 单飞、逐条实时对账、可中止、收尾统一汇总。
 */
async function runLegacyLocalDeleteFlow(
  deps: ArchiveBatchDeps,
  targets: readonly SessionSummary[],
  kind: ArchiveDeleteFlowKind,
): Promise<void> {
  const epoch = ++archiveBatchEpoch;
  const total = targets.length;
  const flowId = `local-${epoch}`;
  deps.setDeleteFlow({
    flowId,
    kind,
    phase: 'running',
    current: 1,
    total,
    deleted: 0,
    failed: 0,
    skipped: 0,
    stopRequested: false,
    aborted: false,
    startedAt: Date.now(),
    origin: 'remote',
  });

  let deleted = 0;
  let failed = 0;
  let aborted = false;

  try {
    for (const target of targets) {
      const curFlow = deps.getDeleteFlow();
      if (epoch !== archiveBatchEpoch || !curFlow) return;
      if (curFlow.stopRequested) {
        aborted = true;
        break;
      }
      const live = deps.getArchivedSessions();
      const stillArchived = (Array.isArray(live) ? live : []).some((s) => s.id === target.id);
      if (!stillArchived) continue; // 已在别处还原/删除：跳过，绝不误删

      deps.setDeleteFlow({ ...curFlow, current: Math.min(deleted + failed + 1, total) });
      let ok = false;
      try {
        ok = await deps.deleteOne(target.id, { toast: false, refresh: false });
      } catch {
        ok = false;
      }
      if (epoch !== archiveBatchEpoch || !deps.getDeleteFlow()) return;
      if (ok) deleted += 1;
      else failed += 1;
    }
    aborted = aborted || deps.getDeleteFlow()?.stopRequested === true;
  } finally {
    const curFlow = deps.getDeleteFlow();
    if (epoch === archiveBatchEpoch && curFlow) {
      deps.setDeleteFlow(null);
      const message = summarizeArchiveDeleteOutcome({
        flowId,
        kind,
        phase: 'done',
        current: total,
        total,
        deleted,
        failed,
        skipped: 0,
        stopRequested: false,
        aborted,
        startedAt: curFlow.startedAt,
        endedAt: Date.now(),
        origin: 'remote',
      });
      if (message) deps.showToast(message);
      void deps.refreshArchivedSessions();
    }
  }
}

/** 批量还原归档会话（静默逐条执行，收尾统一提示并刷新一次列表）。 */
export async function runArchiveBatchRestoreAction(
  deps: ArchiveBatchDeps,
  sessionIds: readonly string[],
): Promise<number> {
  if (deps.getDeleteFlow() || deps.isBatchRestoring() || sessionIds.length === 0) return 0;

  const epoch = ++archiveBatchEpoch;
  deps.clearActiveSwipe();
  deps.setBatchRestoring(true);

  let restored = 0;
  let active = true;

  try {
    for (const id of sessionIds) {
      if (epoch !== archiveBatchEpoch || !deps.isBatchRestoring()) {
        active = false;
        return restored;
      }
      let ok = false;
      try {
        ok = await deps.restoreOne(id, { toast: false, refresh: false });
      } catch {
        ok = false;
      }
      if (epoch !== archiveBatchEpoch || !deps.isBatchRestoring()) {
        active = false;
        return restored;
      }
      if (ok) restored += 1;
    }
    return restored;
  } finally {
    if (active && epoch === archiveBatchEpoch && deps.isBatchRestoring()) {
      deps.setBatchRestoring(false);
      if (restored > 0) {
        deps.showToast(translate('archivedRestoreToast'));
        void deps.refreshSessions();
      } else {
        deps.showToast(translate('archivedRestoreFailed'));
      }
      void deps.refreshArchivedSessions();
    }
  }
}
