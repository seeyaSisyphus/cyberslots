import {
  acpSwarmAction,
  acpSwarmTasksSignature,
  acpSwarmWorkerName,
  antigravityArg,
} from './antigravityAcp';
import { acpRecordProp } from './dialect';

export interface AntigravitySubagentDispatchEvidence {
  resultStepIndex: number;
  rawInput: Record<string, unknown>;
  childIds: readonly string[];
}

export interface AntigravitySubagentCall {
  callId: string;
  title: string;
  rawInput: Record<string, unknown>;
}

export interface AntigravitySubagentCompletion extends AntigravitySubagentCall {
  done: boolean;
  text: string;
  transcriptIds: readonly string[];
}

/** 中断时交还给适配器的调用快照；`tracked` 是仍在账本里的成员。 */
export interface AntigravitySubagentInterruptedCall {
  callId: string;
  title: string;
  rawInput: Record<string, unknown>;
  transcriptIds: string[];
  tracked: string[];
}

export interface AntigravitySubagentDetachedCall extends AntigravitySubagentCall {
  transcriptIds: string[];
  detached: boolean;
}

export interface AntigravitySubagentInterrupt {
  active: AntigravitySubagentInterruptedCall[];
  unbound: AntigravitySubagentInterruptedCall[];
}

interface ActiveCall extends AntigravitySubagentCall {
  transcriptIds: string[];
  remaining: Set<string>;
  results: Map<string, string>;
}

function normalizeSwarmField(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return String(val).trim();
  }
  return JSON.stringify(val);
}

export function sameSwarmAddInput(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (acpSwarmAction(a) !== 'add' || acpSwarmAction(b) !== 'add') return false;
  const briefA = antigravityArg(a, 'brief') ?? '';
  const briefB = antigravityArg(b, 'brief') ?? '';
  const tasksA = acpSwarmTasksSignature(a) ?? '';
  const tasksB = acpSwarmTasksSignature(b) ?? '';
  if (!briefA && !tasksA) return false;
  return (
    briefA === briefB &&
    tasksA === tasksB &&
    acpSwarmWorkerName(a) === acpSwarmWorkerName(b) &&
    normalizeSwarmField(acpRecordProp(a, 'model')) === normalizeSwarmField(acpRecordProp(b, 'model')) &&
    normalizeSwarmField(acpRecordProp(a, 'workspace', 'workspace_mode')) ===
      normalizeSwarmField(acpRecordProp(b, 'workspace', 'workspace_mode')) &&
    normalizeSwarmField(acpRecordProp(a, 'role')) === normalizeSwarmField(acpRecordProp(b, 'role')) &&
    normalizeSwarmField(acpRecordProp(a, 'n')) === normalizeSwarmField(acpRecordProp(b, 'n')) &&
    normalizeSwarmField(acpRecordProp(a, 'channels')) ===
      normalizeSwarmField(acpRecordProp(b, 'channels'))
  );
}

function sameBrief(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const swarmA = acpSwarmAction(a);
  const swarmB = acpSwarmAction(b);
  if (swarmA === 'add' || swarmB === 'add') {
    return sameSwarmAddInput(a, b);
  }
  const prompt = antigravityArg(a, 'prompt');
  if (!prompt || prompt !== antigravityArg(b, 'prompt')) return false;
  return antigravityArg(a, 'role') === antigravityArg(b, 'role')
    && antigravityArg(a, 'typename') === antigravityArg(b, 'typename');
}

/** ACP 工具回执与 agy 子会话消息之间的关联；不持有任何 UI 状态。 */
export class AntigravitySubagentLifecycle {
  private readonly active = new Map<string, ActiveCall>();
  private readonly childOwners = new Map<string, string>();
  private readonly claimedChildren = new Set<string>();
  private readonly unbound = new Map<string, AntigravitySubagentCall>();
  private readonly settled = new Set<string>();
  private readonly detached = new Set<string>();

  get bindingPendingCount(): number {
    return this.unbound.size;
  }

  get activeCallCount(): number {
    return this.active.size;
  }

  hasActiveMatching(predicate: (rawInput: Record<string, unknown>) => boolean): boolean {
    for (const call of this.active.values()) {
      if (predicate(call.rawInput)) return true;
    }
    return false;
  }

  hasUnboundMatching(predicate: (rawInput: Record<string, unknown>) => boolean): boolean {
    for (const call of this.unbound.values()) {
      if (predicate(call.rawInput)) return true;
    }
    return false;
  }

  track(call: AntigravitySubagentCall, childIds: readonly string[]): string[] {
    if (this.settled.has(call.callId) || this.detached.has(call.callId)) return [];
    const active = this.active.get(call.callId);
    if (childIds.length === 0) {
      if (!active) this.unbound.set(call.callId, { ...call, rawInput: { ...call.rawInput } });
      return [];
    }
    // 同一 call 已持有的成员（含已完成的）不重复进入 remaining；已被其它 call
    // 认领的 child 也不抢 —— 否则重复帧会把已结算成员重新挂成永久 pending。
    const owned = [...new Set(childIds)].filter((childId) =>
      !active?.transcriptIds.includes(childId) && !this.claimedByOther(childId, call.callId));
    if (owned.length === 0) {
      if (!active) this.unbound.set(call.callId, { ...call, rawInput: { ...call.rawInput } });
      return [];
    }
    this.unbound.delete(call.callId);
    const target: ActiveCall = active ?? {
      ...call,
      rawInput: { ...call.rawInput },
      transcriptIds: [],
      remaining: new Set<string>(),
      results: new Map<string, string>(),
    };
    if (!active) this.active.set(call.callId, target);
    for (const childId of owned) {
      target.remaining.add(childId);
      target.transcriptIds.push(childId);
      this.childOwners.set(childId, call.callId);
      this.remember(this.claimedChildren, childId, 512);
    }
    return owned;
  }

  bind(evidence: AntigravitySubagentDispatchEvidence): (AntigravitySubagentCall & { childIds: string[] }) | undefined {
    // 已归属或历史曾绑定/结算的 child 不得再作为候选：防止同任务书多波次/跨回合把新调用劫持到已死旧子会话。
    const childIds = [...new Set(evidence.childIds)].filter((childId) => !this.wasChildClaimed(childId));
    if (childIds.length === 0) return undefined;
    const candidates = [...this.unbound.values()].filter((call) => sameBrief(call.rawInput, evidence.rawInput));
    if (candidates.length !== 1) return undefined;
    const call = candidates[0]!;
    return { ...call, rawInput: { ...call.rawInput, ...evidence.rawInput }, childIds };
  }

  complete(childId: string, text: string): AntigravitySubagentCompletion | undefined {
    const callId = this.childOwners.get(childId);
    const call = callId ? this.active.get(callId) : undefined;
    if (!callId || !call?.remaining.delete(childId)) return undefined;
    this.childOwners.delete(childId);
    call.results.set(childId, text);
    const done = call.remaining.size === 0;
    const result = {
      callId: call.callId,
      title: call.title,
      rawInput: call.rawInput,
      done,
      // 只聚合真正到达的成员结果；空段不产生分隔符，空结果保持空正文。
      text: call.transcriptIds.flatMap((id) => {
        const value = call.results.get(id);
        return value === undefined || value.length === 0 ? [] : [value];
      }).join('\n\n'),
      transcriptIds: [...call.transcriptIds],
    };
    if (done) {
      this.active.delete(callId);
      this.remember(this.settled, callId);
    }
    return result;
  }

  detachUnbound(): AntigravitySubagentCall[] {
    const calls = [...this.unbound.values()];
    this.unbound.clear();
    for (const call of calls) this.remember(this.detached, call.callId);
    return calls;
  }

  /** 失败清理：返回该 call 已绑定的全部 child（不能只看失败帧携带的 ids）。 */
  forget(callId: string): string[] {
    const active = this.active.get(callId);
    const children = active ? [...active.transcriptIds] : [];
    this.unbound.delete(callId);
    this.active.delete(callId);
    for (const childId of children) {
      if (this.childOwners.get(childId) === callId) this.childOwners.delete(childId);
    }
    return children;
  }

  hasChild(childId: string): boolean {
    return this.isClaimed(childId);
  }

  wasChildClaimed(childId: string): boolean {
    return this.isClaimed(childId) || this.claimedChildren.has(childId);
  }

  isBindingPending(callId: string): boolean {
    return this.unbound.has(callId);
  }

  isCallTracked(callId: string): boolean {
    return this.active.has(callId);
  }

  /** 将未收到终态交付的单个子成员从运行账移除；若调用下已无未结清成员，则整体收为 detached 回执。 */
  detachChild(childId: string): AntigravitySubagentDetachedCall | undefined {
    const callId = this.childOwners.get(childId);
    const call = callId ? this.active.get(callId) : undefined;
    if (!callId || !call?.remaining.delete(childId)) return undefined;
    this.childOwners.delete(childId);
    const detached = call.remaining.size === 0;
    if (detached) {
      this.active.delete(callId);
      this.remember(this.detached, callId);
    }
    return {
      callId: call.callId,
      title: call.title,
      rawInput: call.rawInput,
      transcriptIds: [...call.transcriptIds],
      detached,
    };
  }

  /** 进程重签/异常退出/终态失败：吐出待结算的卡并复位归属账；失败调用留墓碑防止迟到帧复活。 */
  interrupt(opts?: { rememberSettled?: boolean }): AntigravitySubagentInterrupt {
    const active = [...this.active.values()].map((call) => ({
      callId: call.callId,
      title: call.title,
      rawInput: { ...call.rawInput },
      transcriptIds: [...call.transcriptIds],
      tracked: [...call.remaining],
    }));
    const unbound = [...this.unbound.values()].map((call) => ({
      callId: call.callId,
      title: call.title,
      rawInput: { ...call.rawInput },
      transcriptIds: [],
      tracked: [],
    }));
    this.clear();
    if (opts?.rememberSettled) {
      for (const call of [...active, ...unbound]) this.remember(this.settled, call.callId);
    }
    return { active, unbound };
  }

  clear(): void {
    this.active.clear();
    this.childOwners.clear();
    this.claimedChildren.clear();
    this.unbound.clear();
    this.settled.clear();
    this.detached.clear();
  }

  private isClaimed(childId: string): boolean {
    if (this.childOwners.has(childId)) return true;
    for (const call of this.active.values()) {
      if (call.transcriptIds.includes(childId)) return true;
    }
    return false;
  }

  private claimedByOther(childId: string, callId: string): boolean {
    const owner = this.childOwners.get(childId);
    if (owner !== undefined) return owner !== callId;
    for (const [id, call] of this.active) {
      if (id !== callId && call.transcriptIds.includes(childId)) return true;
    }
    return false;
  }

  private remember(set: Set<string>, id: string, limit = 128): void {
    set.add(id);
    if (set.size <= limit) return;
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}
