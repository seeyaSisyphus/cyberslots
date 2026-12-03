/**
 * webLru — 内置浏览器 tab 回收判据（纯函数，可单测，不依赖 electron）。
 *
 * 抽出的原因：**默认保活**（`keepAlive` 缺省 true）后，「哪些 tab 可被自动回收」
 * 的判据变成一条关键安全线 —— 判错会静默销毁用户正挂着的页面（丢消息、丢登录态）。
 * 判据必须与副作用（destroyView/destroyGroup）分离，才能被穷举测试。
 *
 * 两条判据：
 *  1. `pickLruVictim` —— 组内 tab 级 LRU：存活 user tab 超限时挑最久未活动者冻结；
 *     **keepAlive 永不被选**（默认保活即「不自动冻」），活动 tab 与 agent tab 也排除。
 *  2. `shouldEvictGroup` —— 组级 LRU：含任一 keepAlive tab 的组**整组受保护**
 *     （否则切到别的会话就把挂着的页面连组销毁了）。
 */

/** LRU 判据所需的最小 tab 面（避免把 WebTab 整个拖进纯模块）。 */
export interface LruTab {
  id: string;
  frozen: boolean;
  owner: 'user' | 'agent';
  keepAlive: boolean;
  lastActiveAt: number;
}

/**
 * 组内 LRU 受害 tab：存活（非冻结）user tab 数 > limit 时，返回最久未活动的
 * 非活动 tab；无合格受害返回 null。
 *
 * 排除项（任一命中即不可作受害）：
 *  - 活动 tab（永不冻正在看的）
 *  - `keepAlive`（默认保活语义 = 不被自动回收；用户手动冻会把 keepAlive 置回 false）
 *  - agent tab（其生命周期归会话，不参与用户 tab 的 LRU）
 *  - 已冻结的（不重复处理）
 */
export function pickLruVictim<T extends LruTab>(tabs: readonly T[], limit: number, activeTabId: string): T | null {
  const alive = tabs.filter((t) => !t.frozen && t.owner === 'user');
  if (alive.length <= limit) return null;
  const candidates = alive.filter((t) => t.id !== activeTabId && !t.keepAlive);
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0] ?? null;
}

/**
 * 组级 LRU 是否可销毁该组：**含任一 keepAlive tab 或存活（非冻结）agent tab 即受保护**（返回 false）。
 *
 * 语义：
 * - keepAlive 表达「用户要这个页面一直活着」，跨会话切换不连组销毁；
 * - 存活 agent tab 表达「当前会话正处于自动化测试回合中」，跨会话切换绝不能连组销毁导致
 *   agent 标签页与测试态中途丢失（agent tab 生命周期归会话回合，turnEnded/releaseSession 会主动回收）。
 */
export function shouldEvictGroup(tabs: readonly LruTab[]): boolean {
  return !tabs.some((t) => t.keepAlive || (!t.frozen && t.owner === 'agent'));
}
