/**
 * 工具执行 acting 账本 — browser/computer use 共享。
 *
 * 边缘光指示 `acting` 是「任意会话仍有工具在执行」的聚合布尔。但工具 promise
 * 可能因底层 CDP/UIA 调用不回包而永远不结束（MCP 客户端超时不会取消主进程
 * 任务），因此不能只靠 execute() 的 finally 配平计数：
 * - begin/end 按 key（sessionId）计数，并用 generation 隔离「回合结束后才返回
 *   的僵尸执行」：turnEnded/releaseSession 调 reset 后，迟到 end 不会扣到新回合。
 * - reset 只清零该会话的计数；其他会话仍在执行时聚合 active 保持 true。
 */
export interface ActingChangeEvent {
  key: string;
  active: boolean;
  /** 本次变更是否已触发全局 0↔1 `onEdge`（避免宿主重复推送）。 */
  globalEdge: boolean;
}

export class ActingLedger {
  private total = 0;
  private nextGen = 1;
  private readonly byKey = new Map<string, number>();
  private readonly generation = new Map<string, number>();

  constructor(
    private readonly onEdge: () => void,
    private readonly onChange?: (ev: ActingChangeEvent) => void,
  ) {}

  get active(): boolean {
    return this.total > 0;
  }

  /** 仍有执行中的 key → 计数视图（只读暴露内部表，byKey 只留正计数；
   *  远程 acting 投影按会话过滤与计数用）。 */
  get activeByKey(): ReadonlyMap<string, number> {
    return this.byKey;
  }

  /** 执行开始；返回单调递增的 generation 供 end 配对（跨 clear 亦不碰撞）。 */
  begin(key: string): number {
    let gen = this.generation.get(key);
    if (gen === undefined) {
      gen = this.nextGen++;
      this.generation.set(key, gen);
    }
    const prevKey = this.byKey.get(key) ?? 0;
    this.byKey.set(key, prevKey + 1);
    const globalEdge = this.total++ === 0;
    if (globalEdge) this.onEdge();
    if (prevKey === 0) this.onChange?.({ key, active: true, globalEdge });
    return gen;
  }

  /** 执行结束；generation 不匹配或 key 无在途计数 = 迟到/重复 end，安全忽略。 */
  end(key: string, generation: number): void {
    if (this.generation.get(key) !== generation) return;
    const prevKey = this.byKey.get(key) ?? 0;
    if (prevKey <= 0) return;
    const n = prevKey - 1;
    if (n <= 0) this.byKey.delete(key);
    else this.byKey.set(key, n);
    this.total = Math.max(0, this.total - 1);
    const globalEdge = this.total === 0;
    if (globalEdge) this.onEdge();
    if (n <= 0) this.onChange?.({ key, active: false, globalEdge });
  }

  /** 该会话回合结束/会话回收：清掉可能悬挂的执行计数，并作废其迟到 end。 */
  reset(key: string): void {
    const n = this.byKey.get(key) ?? 0;
    if (!n) return;
    this.generation.set(key, this.nextGen++);
    this.byKey.delete(key);
    this.total = Math.max(0, this.total - n);
    const globalEdge = this.total === 0;
    if (globalEdge) this.onEdge();
    this.onChange?.({ key, active: false, globalEdge });
  }

  /** 服务 stop：全部清零（nextGen 单调不归零，保证 stop 后重开不与旧僵尸 end 撞代）。 */
  clear(): void {
    this.total = 0;
    this.byKey.clear();
    this.generation.clear();
  }
}

/**
 * 会话级在途工具摘要跟踪器（与 ActingLedger 配合，供 ComputerService 等无独立
 * 活动投影表的服务向 ScreencastHub 实时提供当前正在执行动作的摘要）。
 */
export class InFlightSummaryTracker {
  private nextToken = 1;
  private readonly entries = new Map<string, Map<number, string>>();
  private readonly latest = new Map<string, string>();

  get summaries(): ReadonlyMap<string, string> {
    return this.latest;
  }

  begin(key: string, summary: string): number {
    const token = this.nextToken++;
    let bucket = this.entries.get(key);
    if (!bucket) {
      bucket = new Map();
      this.entries.set(key, bucket);
    }
    bucket.set(token, summary);
    this.latest.set(key, summary);
    return token;
  }

  end(key: string, token: number): void {
    const bucket = this.entries.get(key);
    if (!bucket) return;
    bucket.delete(token);
    if (bucket.size === 0) {
      this.entries.delete(key);
      this.latest.delete(key);
      return;
    }
    let last: string | undefined;
    for (const s of bucket.values()) last = s;
    if (last !== undefined) this.latest.set(key, last);
  }

  clearKey(key: string): void {
    this.entries.delete(key);
    this.latest.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.latest.clear();
  }
}
