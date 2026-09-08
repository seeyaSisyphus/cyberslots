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
export class ActingLedger {
  private total = 0;
  private readonly byKey = new Map<string, number>();
  private readonly generation = new Map<string, number>();

  constructor(private readonly onEdge: () => void) {}

  get active(): boolean {
    return this.total > 0;
  }

  /** 仍有执行中的 key → 计数视图（只读暴露内部表，byKey 只留正计数；
   *  远程 acting 投影按会话过滤与计数用）。 */
  get activeByKey(): ReadonlyMap<string, number> {
    return this.byKey;
  }

  /** 执行开始；返回当前 generation 供 end 配对。 */
  begin(key: string): number {
    if (!this.generation.has(key)) this.generation.set(key, 0);
    this.byKey.set(key, (this.byKey.get(key) ?? 0) + 1);
    if (this.total++ === 0) this.onEdge();
    return this.generation.get(key) ?? 0;
  }

  /** 执行结束；generation 不匹配 = 该执行已随回合结束被 reset，迟到结果不配平。 */
  end(key: string, generation: number): void {
    if (this.generation.get(key) !== generation) return;
    const n = (this.byKey.get(key) ?? 0) - 1;
    if (n <= 0) this.byKey.delete(key);
    else this.byKey.set(key, n);
    this.total = Math.max(0, this.total - 1);
    if (this.total === 0) this.onEdge();
  }

  /** 该会话回合结束/会话回收：清掉可能悬挂的执行计数，并作废其迟到 end。 */
  reset(key: string): void {
    const n = this.byKey.get(key) ?? 0;
    if (!n) return;
    this.generation.set(key, (this.generation.get(key) ?? 0) + 1);
    this.byKey.delete(key);
    this.total = Math.max(0, this.total - n);
    if (this.total === 0) this.onEdge();
  }

  /** 服务 stop：全部清零（状态本身会走 off 推送）。 */
  clear(): void {
    this.total = 0;
    this.byKey.clear();
    this.generation.clear();
  }
}
