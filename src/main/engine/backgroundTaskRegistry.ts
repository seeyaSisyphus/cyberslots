/**
 * BackgroundTaskRegistry — 会话级后台任务台账（跨引擎统一模型的唯一写入口）。
 *
 * 职责边界：
 *   · **收**：引擎适配层把原生事件折成 `BackgroundTaskView` 后 `upsert` / `settle`；
 *   · **并**：同 id 的后续帧按「首次值优先 + 占位标题可升级 + 计数取 max +
 *     输出尾巴有界」合并，终态粘滞（终态后迟到的非终态帧整帧忽略）；
 *   · **发**：结构变化（新增 / 状态变化 / lost / reset）立即 emit；纯进度
 *     （progressText / outputTail / eventCount / lastEvent …）200ms 合并后 emit。
 *
 * 为什么要节流：omp RPC 的 job 进度帧可以每秒几十条，而 rail 只需要「还在跑」
 * 与一行摘要；把每条进度都推给渲染层会让双端 store 无谓重渲染。结构签名
 * （`backgroundTaskSignature`）刻意不含进度字段，消费端可据此跳过整树更新。
 *
 * 定时器 `unref()`：会话关闭/进程退出时不得因为一个 200ms 的节流定时器吊住
 * 事件循环。`dispose()` 负责清定时器并丢弃台账（会话销毁路径调用）。
 */
import {
  isActiveBackgroundTask,
  isTerminalBackgroundTaskStatus,
  type BackgroundTaskSnapshot,
  type BackgroundTaskStatus,
  type BackgroundTaskView,
} from '@shared/backgroundTask';
import type { EngineEvent } from '@shared/types';

export type BackgroundTaskEngineEvent = Extract<
  EngineEvent,
  { type: 'background.task.upsert' | 'background.task.settled' | 'background.task.lost' | 'background.task.reset' }
>;

export function isBackgroundTaskEvent(event: EngineEvent): event is BackgroundTaskEngineEvent {
  return (
    event.type === 'background.task.upsert' ||
    event.type === 'background.task.settled' ||
    event.type === 'background.task.lost' ||
    event.type === 'background.task.reset'
  );
}

/** 纯进度帧的合并窗口（ms）。 */
export const BACKGROUND_TASK_PROGRESS_EMIT_MS = 200;

/** outputTail 上限（行）。 */
export const BACKGROUND_TASK_OUTPUT_TAIL_LIMIT = 20;

/** 终态任务在台账中的保留窗（ms，与 rail 可见窗口同口径）。
 *  超出即从快照剔除：否则 `tasks` 会随会话时长无界增长（每个子代理/作业都留一条，
 *  而 `snapshot()` 每次全量深拷贝并广播到 IPC / 远程 WebSocket）。 */
export const BACKGROUND_TASK_TERMINAL_RETENTION_MS = 5000;

/** 注册表实例代次（进程内单调）。快照带出去，消费端按 (generation, revision) 比较。 */
let nextRegistryGeneration = 1;

export interface BackgroundTaskSettleOutcome {
  status: BackgroundTaskStatus;
  exitCode?: number;
  error?: string;
  timedOut?: boolean;
  endedAt?: number;
}

function cloneTask(task: BackgroundTaskView): BackgroundTaskView {
  return {
    ...task,
    outputTail: task.outputTail
      ? task.outputTail.slice(-BACKGROUND_TASK_OUTPUT_TAIL_LIMIT)
      : undefined,
    link: task.link ? { ...task.link } : undefined,
    detail: task.detail ? { ...task.detail } : undefined,
  };
}

/**
 * 占位标题：空串或直接用 id 顶替。只有这种标题允许被后续权威标题覆盖；
 * 权威标题一旦落定，后续帧不得再改（防进度帧把用户可读标题刷成命令原文）。
 */
function isPlaceholderTitle(title: string | undefined, id: string): boolean {
  const text = (title ?? '').trim();
  return text.length === 0 || text === id;
}

function compareTaskOrder(a: BackgroundTaskView, b: BackgroundTaskView): number {
  const byStart = (a.startedAt ?? 0) - (b.startedAt ?? 0);
  if (byStart !== 0) return byStart;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export class BackgroundTaskRegistry {
  private readonly tasks = new Map<string, BackgroundTaskView>();
  private readonly generation = nextRegistryGeneration++;
  private revision = 0;
  private structuralRevision = 0;
  private engineStructuralRevision = 0;
  private progressTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly sessionId: string,
    private readonly emit: (snapshot: BackgroundTaskSnapshot) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** 引擎上报一帧任务状态（新任务或增量合并）。 */
  upsert(task: BackgroundTaskView): void {
    if (this.disposed) return;
    const existing = this.tasks.get(task.id);
    if (!existing) {
      this.tasks.set(task.id, { ...cloneTask(task), updatedAt: this.now() });
      this.revision += 1;
      this.structuralRevision += 1;
      if (task.owner !== 'host') this.engineStructuralRevision += 1;
      this.emitNow();
      return;
    }

    const wasTerminal = isTerminalBackgroundTaskStatus(existing.status);
    // 终态粘滞：迟到的非终态帧整帧忽略，绝不把已结算任务「复活」。
    if (wasTerminal && !isTerminalBackgroundTaskStatus(task.status)) return;

    // 终态之间也不改状态（completed 不会被迟到的 failed 翻案）；只合并非状态字段。
    const statusChanged = !wasTerminal && existing.status !== task.status;
    this.mergeTask(existing, task, statusChanged);
    this.revision += 1;
    if (statusChanged) {
      this.structuralRevision += 1;
      if (existing.owner !== 'host') this.engineStructuralRevision += 1;
      this.emitNow();
    } else {
      this.scheduleProgressEmit();
    }
  }

  /** 结算一个任务（终态）。不存在或已终态 → 幂等忽略。 */
  settle(id: string, outcome: BackgroundTaskSettleOutcome): void {
    if (this.disposed) return;
    const task = this.tasks.get(id);
    if (!task || isTerminalBackgroundTaskStatus(task.status)) return;
    const at = this.now();
    task.status = outcome.status;
    task.endedAt = outcome.endedAt ?? at;
    task.updatedAt = at;
    if (outcome.exitCode !== undefined) task.exitCode = outcome.exitCode;
    if (outcome.error !== undefined) task.error = outcome.error;
    if (outcome.timedOut !== undefined) task.timedOut = outcome.timedOut;
    else if (outcome.status === 'timed_out') task.timedOut = true;
    this.revision += 1;
    this.structuralRevision += 1;
    if (task.owner !== 'host') this.engineStructuralRevision += 1;
    this.emitNow();
  }

  /** 引擎连接丢失：全部引擎侧活跃任务标 lost（终态与 host 归属任务保持原状）。 */
  markLost(reason?: string): void {
    if (this.disposed) return;
    const at = this.now();
    let changed = false;
    for (const task of this.tasks.values()) {
      if (!isActiveBackgroundTask(task) || task.owner === 'host') continue;
      task.status = 'lost';
      task.endedAt = at;
      task.updatedAt = at;
      if (reason !== undefined && task.error === undefined) task.error = reason;
      changed = true;
    }
    if (!changed) return;
    this.revision += 1;
    this.structuralRevision += 1;
    this.engineStructuralRevision += 1;
    this.emitNow();
  }

  /** 是否存在由宿主（main 进程，如跨引擎子代理）持有的任务。 */
  hasHostTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.owner === 'host') return true;
    }
    return false;
  }

  /** 清空台账（会话重置 / 引擎重启）。keepHost=true 时仅清引擎任务、保留 host 任务。 */
  reset(opts?: { keepHost?: boolean }): void {
    if (this.disposed) return;
    let removedEngine = false;
    if (opts?.keepHost) {
      let removed = false;
      for (const [id, task] of this.tasks) {
        if (task.owner === 'host') continue;
        this.tasks.delete(id);
        removed = true;
        removedEngine = true;
      }
      if (!removed) return;
    } else {
      for (const task of this.tasks.values()) {
        if (task.owner !== 'host') {
          removedEngine = true;
          break;
        }
      }
      this.tasks.clear();
    }
    this.revision += 1;
    this.structuralRevision += 1;
    if (removedEngine) this.engineStructuralRevision += 1;
    this.emitNow();
  }

  /** 应用一条后台任务事件到当前台账。 */
  applyEvent(event: BackgroundTaskEngineEvent): void {
    if (event.type === 'background.task.upsert') {
      this.upsert(event.task);
    } else if (event.type === 'background.task.settled') {
      this.settle(event.taskId, {
        status: event.status,
        exitCode: event.exitCode,
        error: event.error,
        timedOut: event.timedOut,
        endedAt: event.endedAt,
      });
    } else if (event.type === 'background.task.lost') {
      this.markLost(event.reason);
    } else {
      this.reset({ keepHost: true });
    }
  }

  /** 当前快照（深拷贝；tasks 按 startedAt 再 id 排序）。
   *  读路径顺带惰性剪枝：终态任务超过保留窗即剔除，台账不随会话时长无界增长。 */
  snapshot(): BackgroundTaskSnapshot {
    const now = this.now();
    this.pruneTerminal(now);
    const tasks = [...this.tasks.values()]
      .sort(compareTaskOrder)
      .map((task) => {
        const copy = cloneTask(task);
        // 活跃任务没有引擎自报耗时时，用主进程同一口时钟现算 —— 桌面 rail
        // 与远端投影都消费这个值，避免「只设 startedAt 的异步作业永远不显示
        // 耗时」；终态任务不补（duration 由 endedAt-startedAt 或引擎终态帧给）。
        if (copy.elapsedMs === undefined && copy.startedAt !== undefined && isActiveBackgroundTask(copy)) {
          copy.elapsedMs = Math.max(0, now - copy.startedAt);
        }
        return copy;
      });
    return {
      sessionId: this.sessionId,
      revision: this.revision,
      structuralRevision: this.structuralRevision,
      engineStructuralRevision: this.engineStructuralRevision,
      generation: this.generation,
      tasks,
      activeCount: tasks.filter((task) => isActiveBackgroundTask(task)).length,
      updatedAt: now,
    };
  }

  /** 立即冲刷尚未发出的进度帧（测试与收尾路径用）。 */
  flush(): void {
    if (this.disposed || !this.progressTimer) return;
    clearTimeout(this.progressTimer);
    this.progressTimer = null;
    this.emit(this.snapshot());
  }

  /** 会话销毁：清定时器并丢弃台账；之后的调用一律 no-op。 */
  dispose(): void {
    this.disposed = true;
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = null;
    }
    this.tasks.clear();
  }

  /** 惰性剪枝：终态任务超过保留窗即从台账移除（不触发额外 emit —— 调用方本身
   *  就在生成快照；纯进度定时器路径的 emit 也会经过 snapshot()）。 */
  private pruneTerminal(now: number): void {
    for (const [id, task] of this.tasks) {
      if (!isTerminalBackgroundTaskStatus(task.status)) continue;
      const settledAt = task.endedAt ?? task.updatedAt;
      if (now - settledAt > BACKGROUND_TASK_TERMINAL_RETENTION_MS) this.tasks.delete(id);
    }
  }

  private mergeTask(
    existing: BackgroundTaskView,
    incoming: BackgroundTaskView,
    statusChanged: boolean,
  ): void {
    if (statusChanged) existing.status = incoming.status;
    if (isPlaceholderTitle(existing.title, existing.id) && !isPlaceholderTitle(incoming.title, incoming.id)) {
      existing.title = incoming.title;
    }
    if (incoming.subtitle !== undefined) existing.subtitle = incoming.subtitle;
    if (existing.startedAt === undefined && incoming.startedAt !== undefined) {
      existing.startedAt = incoming.startedAt;
    }
    if (existing.endedAt === undefined && incoming.endedAt !== undefined) {
      existing.endedAt = incoming.endedAt;
    }
    if (incoming.elapsedMs !== undefined) existing.elapsedMs = incoming.elapsedMs;
    if (incoming.progressText !== undefined) existing.progressText = incoming.progressText;
    if (incoming.eventCount !== undefined) {
      existing.eventCount = Math.max(existing.eventCount ?? 0, incoming.eventCount);
    }
    if (incoming.lastEvent !== undefined) existing.lastEvent = incoming.lastEvent;
    if (incoming.outputTail !== undefined) {
      existing.outputTail = incoming.outputTail.slice(-BACKGROUND_TASK_OUTPUT_TAIL_LIMIT);
    }
    if (incoming.exitCode !== undefined) existing.exitCode = incoming.exitCode;
    if (incoming.error !== undefined) existing.error = incoming.error;
    if (incoming.timedOut !== undefined) existing.timedOut = incoming.timedOut;
    existing.cancellable = incoming.cancellable;
    existing.tracking = incoming.tracking;
    if (incoming.link !== undefined) existing.link = { ...existing.link, ...incoming.link };
    if (incoming.parentId !== undefined) existing.parentId = incoming.parentId;
    if (incoming.detail !== undefined) existing.detail = { ...existing.detail, ...incoming.detail };
    existing.updatedAt = this.now();
  }

  private scheduleProgressEmit(): void {
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      if (!this.disposed) this.emit(this.snapshot());
    }, BACKGROUND_TASK_PROGRESS_EMIT_MS);
    (this.progressTimer as unknown as { unref?: () => void }).unref?.();
  }

  private emitNow(): void {
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = null;
    }
    this.emit(this.snapshot());
  }
}
