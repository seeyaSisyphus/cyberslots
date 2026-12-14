/**
 * jumpLockSignal — 定位事务（jump lock）的**跨组件**只读信号。
 *
 * 为什么单独成模块而不是留在 SessionPage：滚动容器的程序化写入方不止 SessionPage
 * 一处，消息流里的子组件（如 MdMermaid 图表异步渲染完成后按高度差补偿视口）也会直接
 * 写 `.session-scroll` 的 scrollTop。Chromium 下任何 scrollTop 赋值都会取消在途
 * smooth scroll —— 定位飞行中被这类写入腰斩，正是「只滑一半」的根因。
 *
 * 若把该标志放在 SessionPage 内导出，MdMermaid 就要反向 import 页面模块：
 * SessionPage → TurnParts/StreamItems → MdBody → MdCodeBlock → MdMermaid，
 * 形成循环依赖。故抽成叶子模块（零依赖），由 SessionPage 单向写入、子组件只读。
 *
 * 约定：只有定位事务的建立/释放能改这个值；任何读取方在 true 期间都不得写 scrollTop。
 */
export type JumpLockOwner = string | symbol;

const activeLocks = new Map<JumpLockOwner, string>();

/** 定位事务是否进行中（飞行 / 抗漂移 hold 均算）。 */
export function isJumpLockActive(): boolean {
  return activeLocks.size > 0;
}

/** 查询指定会话当前是否被定位事务锁住（空串锁代表未绑会话的兼容调用；空串查询退回任意锁）。 */
export function isJumpLockActiveForSession(sessionId: string): boolean {
  if (!sessionId) return activeLocks.size > 0;
  for (const lockedSessionId of activeLocks.values()) {
    if (lockedSessionId === '' || lockedSessionId === sessionId) return true;
  }
  return false;
}

/** 由各端定位事务（SessionPage / SideChatOverlay）按各自 owner 标记启停，避免多事务并发互相踩踏。 */
export function setJumpLockActive(
  active: boolean,
  owner: JumpLockOwner = 'default',
  sessionId = '',
): void {
  if (active) {
    activeLocks.set(owner, sessionId);
  } else {
    activeLocks.delete(owner);
  }
}

export interface JumpTarget {
  messageId: string;
  nonce: number;
}

interface ScopedTargetEntry {
  sessionId: string;
  target: JumpTarget;
}

const activeTargets = new Map<JumpLockOwner, ScopedTargetEntry>();
let cachedJumpTarget: JumpTarget | null = null;
let jumpTargetNonce = 0;
const targetListeners = new Set<() => void>();

function selectLatestTarget(sessionId?: string): JumpTarget | null {
  let latest: JumpTarget | null = null;
  for (const entry of activeTargets.values()) {
    if (sessionId && entry.sessionId !== '' && entry.sessionId !== sessionId) continue;
    if (!latest || entry.target.nonce > latest.nonce) latest = entry.target;
  }
  return latest;
}

/** 当前定位事务的目标消息（含单调 nonce 以区分同目标重复点击；多事务共存时取最新发起者）。 */
export function getJumpTarget(): JumpTarget | null {
  return cachedJumpTarget;
}

/** 按 sessionId 查询当前定位目标（保留各自稳定 JumpTarget 引用供 useSyncExternalStore 消费）。 */
export function getJumpTargetForSession(sessionId: string): JumpTarget | null {
  if (!sessionId) return cachedJumpTarget;
  return selectLatestTarget(sessionId);
}

/** 由定位事务在起步与收尾时按 owner + sessionId 更新，驱动 WorkedForRow 等折叠容器按需自动展开。 */
export function setJumpTarget(
  messageId: string | null,
  owner: JumpLockOwner = 'default',
  sessionId = '',
): void {
  if (messageId === null) {
    if (!activeTargets.delete(owner)) return;
  } else {
    activeTargets.set(owner, { sessionId, target: { messageId, nonce: ++jumpTargetNonce } });
  }
  cachedJumpTarget = selectLatestTarget();
  for (const listener of targetListeners) listener();
}

/** 订阅定位目标变化（`useSyncExternalStore` 消费，常态 null 下零重渲染）。 */
export function subscribeJumpTarget(listener: () => void): () => void {
  targetListeners.add(listener);
  return () => targetListeners.delete(listener);
}
