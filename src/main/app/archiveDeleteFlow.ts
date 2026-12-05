/**
 * ArchiveDeleteFlowService — 归档会话批量删除的**宿主单飞执行器**（契约 188 跨端收口）。
 *
 * 为什么在主进程而不是发起端：删除循环原先跑在手机 PWA 的 store 里，PWA 一被杀掉 /
 * 页面一刷新 / 链路一断，循环与进度一起消失（剩余会话再也无人删，用户以为删完了）。
 * 现在流程只在宿主跑，任何端只发起、中止与**投影**（`archive.deleteFlow` 推送 +
 * `archive.deleteFlowStatus` 拉取），因此退出重进、换端、重连都能原样看到进度并继续中止。
 *
 * 硬规则：
 *  - **单飞**：同一时刻至多一条在途流程，第二个 `start` 直接 `busy`（全局互斥闸）；
 *  - **逐条实时对账**：每条删除前重查 live 台账，已还原 / 已不在归档态 / 赛马或分支会话一律跳过，
 *    绝不按发起时刻的快照误删；
 *  - **协作式中止**：`stop()` 只置标记，循环在两条之间安全中断，在途��一条自然收尾；
 *  - **单项失败不阻断其余**，收尾如实结算（deleted / failed / skipped / aborted）；
 *  - 传输无关（D9）：不 import remote / ipc / electron / composition，投影由订阅者自行推送。
 */

import { randomUUID } from 'node:crypto';

import {
  MAX_ARCHIVE_DELETE_FLOW_TARGETS,
  type ArchiveDeleteFlowKind,
  type ArchiveDeleteFlowSnapshot,
  type ArchiveDeleteFlowStatus,
} from '@shared/archiveDeleteFlow';
import type { SessionMeta } from '@shared/types';
import { AppCodedError } from './appResult';
import type { SessionQueryPort } from './sessionPort';
import { log } from '../log/logger';

const SCOPE = 'session.archiveDeleteFlow';

/** 进度推送的最小间隔：几百条删除时不必每条都推一帧（收尾与中止请求不受限）。 */
const DEFAULT_PROGRESS_EMIT_MIN_INTERVAL_MS = 200;

export interface ArchiveDeleteFlowDeps {
  /** live 台账查询（逐条对账的真源）。 */
  sessions: Pick<SessionQueryPort, 'list'>;
  /** 删除级联入口（与桌面 IPC / 手机 RPC 单条删除同一实现）。 */
  lifecycle: { delete(sessionId: string, opts?: { worktreeForce?: boolean }): Promise<void> };
  now?: () => number;
  newFlowId?: () => string;
  progressEmitMinIntervalMs?: number;
}

export interface ArchiveDeleteFlowStartInput {
  kind: ArchiveDeleteFlowKind;
  /** 目标会话 id；`clearAll` 缺省时由宿主按 live 台账解析全部已归档普通会话。 */
  sessionIds?: readonly string[];
  origin: 'remote' | 'desktop';
}

type FlowListener = (status: ArchiveDeleteFlowStatus) => void;

function isDeletableArchived(meta: SessionMeta | undefined): meta is SessionMeta {
  return !!meta && meta.archived === true && !meta.sidechat && !meta.raceId;
}

export class ArchiveDeleteFlowService {
  private flow: ArchiveDeleteFlowSnapshot | null = null;
  private lastOutcome: ArchiveDeleteFlowSnapshot | null = null;
  private readonly listeners = new Set<FlowListener>();
  private emitTimer: ReturnType<typeof setTimeout> | undefined;
  private lastEmitAt = 0;

  constructor(private readonly deps: ArchiveDeleteFlowDeps) {}

  /** 订阅投影变更（推送 / 桌面广播的唯一入口）；返回取消函数。 */
  onChange(listener: FlowListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 宿主权威状态（在途流程 + 最近一次收尾结果）。 */
  status(): ArchiveDeleteFlowStatus {
    return {
      flow: this.flow ? { ...this.flow } : null,
      lastOutcome: this.lastOutcome ? { ...this.lastOutcome } : null,
    };
  }

  /** 是否已有在途流程（全局互斥闸判据）。 */
  isRunning(): boolean {
    return this.flow !== null;
  }

  /**
   * 发起一次批量删除流程。已有在途流程 → `busy`（4009）；参数非法 → `invalid-params`。
   * 返回**已受理**的运行态快照；实际删除在后台逐条进行（进度经 `onChange` 投影）。
   */
  start(input: ArchiveDeleteFlowStartInput): ArchiveDeleteFlowSnapshot {
    if (this.flow) throw new AppCodedError('busy', 'archive_delete_flow_busy');
    const targets = this.resolveTargets(input);
    if (targets.length === 0) throw new AppCodedError('invalid-params', 'archive_delete_flow_empty');

    const now = (this.deps.now ?? Date.now)();
    const flow: ArchiveDeleteFlowSnapshot = {
      flowId: (this.deps.newFlowId ?? randomUUID)(),
      kind: input.kind,
      phase: 'running',
      current: 1,
      total: targets.length,
      deleted: 0,
      failed: 0,
      skipped: 0,
      stopRequested: false,
      aborted: false,
      startedAt: now,
      origin: input.origin,
    };
    this.flow = flow;
    log.info(SCOPE, 'archive delete flow started', {
      flowId: flow.flowId,
      kind: flow.kind,
      total: flow.total,
      origin: flow.origin,
    });
    this.emitNow();
    void this.run(flow, targets);
    return { ...flow };
  }

  /** 请求中止：在途那一条自然收尾后于循环边界停止。返回是否命中在途流程。 */
  stop(): boolean {
    const flow = this.flow;
    if (!flow) return false;
    if (flow.stopRequested) return true;
    flow.stopRequested = true;
    log.info(SCOPE, 'archive delete flow stop requested', { flowId: flow.flowId, current: flow.current, total: flow.total });
    this.emitNow();
    return true;
  }

  private resolveTargets(input: ArchiveDeleteFlowStartInput): string[] {
    if (input.sessionIds === undefined) {
      if (input.kind !== 'clearAll') throw new AppCodedError('invalid-params', 'archive_delete_flow_sessionIds');
      return this.deps.sessions
        .list()
        .filter(isDeletableArchived)
        .map((m) => m.id);
    }
    if (!Array.isArray(input.sessionIds)) throw new AppCodedError('invalid-params', 'archive_delete_flow_sessionIds');
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of input.sessionIds) {
      if (typeof raw !== 'string' || !raw) throw new AppCodedError('invalid-params', 'archive_delete_flow_sessionIds');
      if (seen.has(raw)) continue;
      seen.add(raw);
      out.push(raw);
      if (out.length > MAX_ARCHIVE_DELETE_FLOW_TARGETS) {
        throw new AppCodedError('invalid-params', 'archive_delete_flow_too_many');
      }
    }
    return out;
  }

  private async run(flow: ArchiveDeleteFlowSnapshot, targets: readonly string[]): Promise<void> {
    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (this.flow !== flow) return; // 已被收尾取代（防御：单飞下不会发生）
        if (flow.stopRequested) {
          flow.aborted = true;
          break;
        }
        flow.current = i + 1;
        this.emitProgress();

        // 实时对账：目标已还原 / 已删 / 非普通会话 → 跳过，绝不误删。
        const live = this.deps.sessions.list().find((m) => m.id === targets[i]);
        if (!isDeletableArchived(live)) {
          flow.skipped += 1;
          continue;
        }
        try {
          await this.deps.lifecycle.delete(targets[i]!);
          flow.deleted += 1;
        } catch (err) {
          flow.failed += 1;
          log.warn(SCOPE, 'archive delete flow item failed', { flowId: flow.flowId, sessionId: targets[i] }, err instanceof Error ? err : undefined);
        }
        this.emitProgress();
      }
      flow.aborted = flow.aborted || flow.stopRequested;
    } finally {
      if (this.flow === flow) {
        flow.phase = 'done';
        flow.current = flow.total;
        flow.endedAt = (this.deps.now ?? Date.now)();
        this.flow = null;
        this.lastOutcome = { ...flow };
        log.info(SCOPE, 'archive delete flow finished', {
          flowId: flow.flowId,
          kind: flow.kind,
          total: flow.total,
          deleted: flow.deleted,
          failed: flow.failed,
          skipped: flow.skipped,
          aborted: flow.aborted,
        });
        this.emitNow();
      }
    }
  }

  private emitNow(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = undefined;
    }
    this.lastEmitAt = (this.deps.now ?? Date.now)();
    if (this.listeners.size === 0) return;
    const status = this.status();
    for (const listener of [...this.listeners]) {
      try {
        listener(status);
      } catch (err) {
        log.warn(SCOPE, 'archive delete flow listener failed', undefined, err instanceof Error ? err : undefined);
      }
    }
  }

  /** 进度帧节流：收尾 / 中止 / 发起走 `emitNow`，逐条进度按最小间隔合并。 */
  private emitProgress(): void {
    const min = this.deps.progressEmitMinIntervalMs ?? DEFAULT_PROGRESS_EMIT_MIN_INTERVAL_MS;
    const now = (this.deps.now ?? Date.now)();
    const elapsed = now - this.lastEmitAt;
    if (elapsed >= min) {
      this.emitNow();
      return;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      this.emitNow();
    }, Math.max(0, min - elapsed));
  }
}
