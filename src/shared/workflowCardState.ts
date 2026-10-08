/**
 * workflowCardState — 动态工作流卡展开态的跨组件生命周期快照。
 *
 * 必须放在组件之外。键按会话与消息 id 隔离，再用 phase 标题与 agent id 标识子项；流式新增阶段/step 不会挪动
 * 既有选择，新成员使用默认态。卡级折叠只收起 step 列表，阶段标题与 N/M 永远可见。
 *
 * 此模块不依赖 React / zustand；两端用 `useSyncExternalStore` 订阅同一份逻辑（规则 R2）。
 */
export interface WorkflowCardExpansion {
  /** true = 阶段下的 step 列表可见；阶段摘要行恒可见。 */
  open: boolean;
  /** 阶段折叠表，键 = phase 标题；缺省为展开。 */
  phaseCollapsed: Record<string, boolean>;
  /** step 明细折叠表，键 = agent id；缺省为折叠。 */
  agentOpen: Record<string, boolean>;
}

const EMPTY: WorkflowCardExpansion = { open: true, phaseCollapsed: {}, agentOpen: {} };
/** 记录上限：展开态只在用户操作时写入，按 LRU 淘汰最久未动的卡，防长会话无界增长。 */
const MAX_CARDS = 500;
const state = new Map<string, WorkflowCardExpansion>();
const listeners = new Map<string, Set<() => void>>();

/** 组合会话与消息身份，避免不同会话中的消息 id 撞键。 */
export function workflowCardKey(sessionId: string, msgId: string): string {
  return `${sessionId}\u0000${msgId}`;
}

/** 订阅单张卡展开态变化（React `useSyncExternalStore` 适配器使用）。 */
export function subscribeWorkflowCardState(key: string, listener: () => void): () => void {
  let cardListeners = listeners.get(key);
  if (!cardListeners) {
    cardListeners = new Set();
    listeners.set(key, cardListeners);
  }
  cardListeners.add(listener);
  return () => {
    cardListeners?.delete(listener);
    if (cardListeners?.size === 0) listeners.delete(key);
  };
}

/** 取卡展开态；无记录时返回引用稳定的默认快照。 */
export function getWorkflowCardState(key: string): WorkflowCardExpansion {
  return state.get(key) ?? EMPTY;
}

function writeCard(key: string, next: WorkflowCardExpansion): void {
  state.delete(key);
  state.set(key, next);
  if (state.size > MAX_CARDS) {
    const oldest = state.keys().next().value;
    if (oldest !== undefined) state.delete(oldest);
  }
}

function notifyCard(key: string): void {
  for (const listener of listeners.get(key) ?? []) listener();
}

/** 设置卡级 step 列表可见性；阶段摘要始终保留。 */
export function setWorkflowCardOpen(key: string, open: boolean): void {
  const previous = getWorkflowCardState(key);
  if (previous.open === open) return;
  writeCard(key, { ...previous, open });
  notifyCard(key);
}

/** 设置阶段折叠状态（按稳定标题寻址）。 */
export function setWorkflowPhaseCollapsed(key: string, phaseTitle: string, collapsed: boolean): void {
  const previous = getWorkflowCardState(key);
  if (previous.phaseCollapsed[phaseTitle] === collapsed) return;
  writeCard(key, {
    ...previous,
    phaseCollapsed: { ...previous.phaseCollapsed, [phaseTitle]: collapsed },
  });
  notifyCard(key);
}

/** 设置单个 step 的明细展开状态（按稳定 agent id 寻址）。 */
export function setWorkflowAgentOpen(key: string, agentId: string, open: boolean): void {
  const previous = getWorkflowCardState(key);
  if (previous.agentOpen[agentId] === open) return;
  writeCard(key, { ...previous, agentOpen: { ...previous.agentOpen, [agentId]: open } });
  notifyCard(key);
}

/** 阶段是否展开：默认展开。 */
export function isWorkflowPhaseOpen(key: string, phaseTitle: string): boolean {
  return getWorkflowCardState(key).phaseCollapsed[phaseTitle] !== true;
}

/** 单个 step 明细是否展开：默认折叠。 */
export function isWorkflowAgentOpen(key: string, agentId: string): boolean {
  return getWorkflowCardState(key).agentOpen[agentId] === true;
}

/** 清空所有记录（隔离测试使用，不参与产品逻辑）。 */
export function clearWorkflowCardState(): void {
  for (const key of state.keys()) {
    state.delete(key);
    notifyCard(key);
  }
}
