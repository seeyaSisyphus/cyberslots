/**
 * workflowCardState — 动态工作流卡展开态的跨组件生命周期快照。
 *
 * 必须放在组件之外。键按会话与消息 id 隔离，再用 phase 标题与 agent id 标识子项；流式新增阶段/step 不会挪动
 * 既有选择，新成员使用默认态。卡级折叠只收起 step 列表，阶段标题与 N/M 永远可见。
 *
 * 此模块不依赖 React / zustand；两端用 `useSyncExternalStore` 订阅同一份逻辑（规则 R2）。
 * **交互语义（阶段行点击 / 卡头点击 / 阶段可见性判据）也只在这里实现一次** —— 双端各写
 * 一份 `open ? 翻转 : 开卡` 正是「要点两下」那类分叉的温床；卡头点击若各写一份
 * 「翻原因还是翻列表」的分支，箭头与 `aria-expanded` 迟早有一端对不上生效可见性。
 */

import type { WorkflowHeaderIntent } from './workflowFailure';

export interface WorkflowCardExpansion {
  /** true = 阶段下的 step 列表可见；阶段摘要行恒可见。 */
  open: boolean;
  /** 阶段折叠表，键 = phase 标题；缺省为展开。 */
  phaseCollapsed: Record<string, boolean>;
  /** step 明细折叠表，键 = agent id；缺省为折叠。 */
  agentOpen: Record<string, boolean>;
  /**
   * 失败原因全文是否展开；缺省为 false（收起两行）。
   * 与卡级 `open` 同语义放在这里：卡片随回合折叠会被卸载，本地 state 会把用户展开的
   * 全文重置掉，与卡级开合的跨卸载生命周期不一致。
   */
  reasonOpen: boolean;
}

const EMPTY: WorkflowCardExpansion = { open: true, phaseCollapsed: {}, agentOpen: {}, reasonOpen: false };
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

/**
 * 卡头 / 行尾箭头点击的**唯一**状态迁移（双端共用）。
 *
 * 三态意图来自共享失败视图模型：`reason` 只翻失败原因全文，`card` 只翻 step 列表与底部
 * 摘要，`none` 表示没有可兑现的内容 —— 此时不写、不通知，端内据此把卡头渲染成禁用态。
 * 旧实现两个按钮都直接 `setWorkflowCardOpen`，于是 0 成员失败卡在没有摘要时点击零可见
 * 变化（死操作），箭头也永远跟 `open` 而非「此刻真正生效的展开态」。
 */
export function toggleWorkflowCardHeader(key: string, intent: WorkflowHeaderIntent): void {
  if (intent === 'none') return;
  if (intent === 'card') {
    setWorkflowCardOpen(key, !getWorkflowCardState(key).open);
    return;
  }
  const previous = getWorkflowCardState(key);
  writeCard(key, { ...previous, reasonOpen: !previous.reasonOpen });
  notifyCard(key);
}

/** 「此刻真正生效的展开态」：`reason` 看原因全文，`card` 看 step 列表，`none` 恒收起。 */
export function isWorkflowHeaderExpanded(
  state: WorkflowCardExpansion,
  intent: WorkflowHeaderIntent,
): boolean {
  if (intent === 'reason') return state.reasonOpen;
  if (intent === 'card') return state.open;
  return false;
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

/** 阶段名下的 step 列表此刻是否真的可见 —— 卡级折叠与阶段折叠**同时**成立才可见。
 *
 *  为什么必须单独有这个谓词：卡级折叠只收起 step 列表、阶段摘要行恒可见，于是
 *  「阶段自身的开合偏好」与「用户此刻看得见什么」是两件事。箭头与 `aria-expanded`
 *  必须反映**后者** —— 否则卡折叠时所有阶段一律画 `>`，连上一击把哪个阶段展开了都看不出来，
 *  下一次点击会发生什么完全不可预判（用户 2026-10-09 报障的同一处根因）。 */
export function isWorkflowPhaseVisible(key: string, phaseTitle: string): boolean {
  const state = getWorkflowCardState(key);
  return state.open && state.phaseCollapsed[phaseTitle] !== true;
}

/**
 * 点击阶段行的**唯一**状态迁移（双端共用，端内严禁再写一遍 `open ? 翻转 : 开卡`）。
 *
 * 「折叠态下点阶段」必须**一次点击兑现一个意图**：开卡 + 展开该阶段。旧实现在卡折叠时
 * 只开卡、不碰该阶段自己的偏好，于是「此前收起过的阶段」要**点两下**才展开
 * （第一下只开卡，此时该阶段因自身偏好仍是收起的），且第二下之前毫无提示。
 *
 * 卡已展开时保持纯翻转（一次点击 = 一次开合）。
 */
export function toggleWorkflowPhase(key: string, phaseTitle: string): void {
  const state = getWorkflowCardState(key);
  if (!state.open) {
    writeCard(key, {
      ...state,
      open: true,
      phaseCollapsed: { ...state.phaseCollapsed, [phaseTitle]: false },
    });
    notifyCard(key);
    return;
  }
  setWorkflowPhaseCollapsed(key, phaseTitle, state.phaseCollapsed[phaseTitle] !== true);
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
