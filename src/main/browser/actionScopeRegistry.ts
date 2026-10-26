/**
 * 动作作用域登记（S3-WA，spec §5.4 Δ7）：sessionId → 在途 ActionScope 集合。
 *
 * 叶子模块（契约 448）：零 electron / 零 playwright **运行时**依赖（ActionScope
 * 仅 type-only），只维护登记与 abort —— turnEnded/releaseSession/断连按会话收口，
 * 不用全局 Set 把其他会话的动作一起打断。dispose 幂等（scoped 的 finally 会再调）。
 */

import type { ActionAbortSource, ActionScope } from "./actionScope";

export class ActionScopeRegistry {
  private readonly bySession = new Map<string, Set<ActionScope>>();

  add(sessionId: string, scope: ActionScope): void {
    let set = this.bySession.get(sessionId);
    if (!set) this.bySession.set(sessionId, (set = new Set()));
    set.add(scope);
  }

  remove(sessionId: string, scope: ActionScope): void {
    const set = this.bySession.get(sessionId);
    if (!set) return;
    set.delete(scope);
    if (set.size === 0) this.bySession.delete(sessionId);
  }

  /** 指定会话（缺省 = 全部）在途作用域立即收口（signal 断开 → afterAction 返回）。
   *  source = 外部打断来源（回合结束/会话回收/断连）；缺省（服务 stop）只收口不注来源。 */
  abort(sessionId?: string, source?: ActionAbortSource): void {
    const sets =
      sessionId === undefined
        ? this.bySession.values()
        : [this.bySession.get(sessionId)];
    for (const set of sets)
      for (const scope of set ?? []) {
        if (source !== undefined) scope.abort(source);
        void scope.dispose();
      }
  }

  sessions(): IterableIterator<string> {
    return this.bySession.keys();
  }

  /** 只读视图（诊断/测试）。 */
  get(sessionId: string): ReadonlySet<ActionScope> | undefined {
    return this.bySession.get(sessionId);
  }
}
