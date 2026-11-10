/** KAP Tower 的 spawned / background.task 双通道配对：spawned 当场入账，
 *  task.started 按本次执行 key 去重，终态只结算同代任务；失败回执可正逆序到达。
 *  alive/pending 仍由 BackgroundLedger 独占，成员 Map 只表达 Tower 展示计数。 */
import type { BackgroundLedger } from '../backgroundLedger';
import { TOWER_WORKER_PROFILE } from '@shared/towerRail';

export { TOWER_WORKER_PROFILE };
export { assertKimiResumeAllowed, retainTowerInstanceForEngineSession } from '../../tower/towerMigration';

type Json = Record<string, unknown>;

interface TowerBackgroundRun {
  key: string;
  parentToolCallId?: string;
  taskId?: string;
  spawned: boolean;
  settled: boolean;
}

interface TowerBackgroundHost {
  readonly bg: BackgroundLedger;
  readonly members: Map<string, boolean>;
  readonly emitMembers: (running: number, total: number) => void;
  readonly cancel: (agentId: string) => void;
}

export class TowerBackground {
  private readonly runs = new Map<string, TowerBackgroundRun>();
  private readonly failedParents = new Set<string>();
  private lastMembers: { running: number; total: number } | undefined;
  private seq = 0;
  /** 逻辑代次：换代后旧 tombstone / 旧 run 不再挡住新塔任务；key 一律带代次前缀。 */
  private generation = 0;

  constructor(private readonly host: TowerBackgroundHost) {}

  counts(): { running: number; total: number } {
    let running = 0;
    for (const alive of this.host.members.values()) if (alive) running += 1;
    return { running, total: this.host.members.size };
  }

  spawn(input: {
    agentId: string;
    profile: string;
    parentToolCallId: string;
    runInBackground: boolean;
    title: string;
  }): 'accepted' | 'duplicate' | 'failed' {
    const { agentId, profile, parentToolCallId, runInBackground, title } = input;
    if (profile !== TOWER_WORKER_PROFILE) return 'accepted';
    if (this.failedParents.has(`g${this.generation}:${parentToolCallId}`)) return 'failed';
    const previous = this.runs.get(agentId);
    if (previous?.spawned && (previous.parentToolCallId ?? '') === parentToolCallId) return 'duplicate';
    if (runInBackground && previous && !previous.spawned) {
      if (previous.settled) return 'duplicate';
      previous.spawned = true;
      if (!previous.parentToolCallId) previous.parentToolCallId = parentToolCallId || undefined;
      this.host.members.set(agentId, true);
      this.emitMembers();
      return 'accepted';
    }
    const alreadyRunning = this.host.members.get(agentId) === true;
    if (runInBackground && !alreadyRunning) {
      const key = `g${this.generation}:tower:${agentId}:${parentToolCallId || `spawn-${++this.seq}`}`;
      if (this.host.bg.isAlive(key)) return 'duplicate';
      const run: TowerBackgroundRun = {
        key,
        parentToolCallId: parentToolCallId || undefined,
        spawned: true,
        settled: false,
      };
      if (!this.host.bg.register(key, { title })) return 'duplicate';
      this.runs.set(agentId, run);
    } else if (runInBackground && previous) {
      if (!previous.parentToolCallId) previous.parentToolCallId = parentToolCallId || undefined;
      previous.spawned = true;
    }
    this.host.members.set(agentId, true);
    this.emitMembers();
    return 'accepted';
  }

  settleMember(agentId: string): void {
    if (!this.host.members.has(agentId)) return;
    this.host.members.set(agentId, false);
    this.emitMembers();
  }

  clearMembers(): void {
    this.host.members.clear();
    this.emitMembers();
  }

  refreshMembers(): void {
    this.lastMembers = undefined;
    this.emitMembers();
  }

  handleTask(type: string, info: Json, title: string | undefined): boolean {
    const taskId = info.taskId == null ? '' : String(info.taskId);
    const agentId = info.agentId == null ? '' : String(info.agentId);
    const isTower =
      info.kind === 'agent' &&
      agentId !== '' &&
      (info.subagentType === TOWER_WORKER_PROFILE ||
        this.runs.has(agentId) ||
        this.host.members.has(agentId));
    if (!isTower) return false;
    if (type === 'background.task.started') {
      let run = this.runs.get(agentId);
      const sameRun = run && (!run.taskId || !taskId || run.taskId === taskId);
      if (!run || !sameRun) {
        run = {
          key: `g${this.generation}:tower:${agentId}:task:${taskId || `spawn-${++this.seq}`}`,
          parentToolCallId: info.parentToolCallId == null ? undefined : String(info.parentToolCallId),
          taskId: taskId || undefined,
          spawned: false,
          settled: false,
        };
        this.runs.set(agentId, run);
      }
      if (!run.settled) {
        if (!run.taskId && taskId) run.taskId = taskId;
        const registered = this.host.bg.isAlive(run.key) || this.host.bg.register(run.key, { title });
        if (!registered) {
          run.settled = true;
          this.settleMember(agentId);
          return true;
        }
        this.host.members.set(agentId, true);
        this.emitMembers();
      }
      return true;
    }
    const run = this.runs.get(agentId);
    if (!run) {
      if (this.host.members.has(agentId)) this.settleMember(agentId);
      else this.host.bg.settle({ title, onUnderflow: 'compensate' });
      return true;
    }
    const sameRun = !run.taskId || !taskId || run.taskId === taskId;
    if (sameRun) {
      if (!run.settled) {
        run.settled = true;
        if (!run.taskId && taskId) run.taskId = taskId;
        this.host.bg.settle({ key: run.key, title, onUnderflow: 'compensate' });
      }
      this.settleMember(agentId);
    }
    return true;
  }

  revoke(parentToolCallId: string, isError: boolean): void {
    if (!isError) return;
    this.rememberFailedParent(parentToolCallId);
    for (const [agentId, run] of this.runs) {
      if (run.parentToolCallId !== parentToolCallId || run.settled) continue;
      run.settled = true;
      this.host.bg.revoke(run.key);
      this.settleMember(agentId);
      this.host.cancel(agentId);
    }
  }

  /** 换代复位：只清本代 run/failed/members，**不** rollback 共享账本（由调用方 drain）。 */
  resetGeneration(): void {
    this.generation += 1;
    this.runs.clear();
    this.failedParents.clear();
    if (this.host.members.size > 0) {
      this.host.members.clear();
      this.lastMembers = undefined;
      this.emitMembers();
    }
  }

  reset(): void {
    this.host.bg.rollback();
    this.runs.clear();
    this.failedParents.clear();
    if (this.host.members.size > 0) {
      this.host.members.clear();
      this.lastMembers = undefined;
      this.emitMembers();
    }
  }

  private rememberFailedParent(parentToolCallId: string): void {
    if (!parentToolCallId) return;
    this.failedParents.delete(parentToolCallId);
    if (this.failedParents.size >= 64) {
      const oldest = this.failedParents.values().next().value;
      if (oldest !== undefined) this.failedParents.delete(oldest);
    }
    this.failedParents.add(`g${this.generation}:${parentToolCallId}`);
  }

  private emitMembers(): void {
    const { running, total } = this.counts();
    if (this.lastMembers?.running === running && this.lastMembers.total === total) return;
    this.lastMembers = { running, total };
    this.host.emitMembers(running, total);
  }
}
