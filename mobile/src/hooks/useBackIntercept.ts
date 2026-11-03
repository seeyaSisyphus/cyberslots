/**
 * useBackIntercept — 移动端系统返回键/浏览器后退拦截共享 hook。
 *
 * 弹层打开时压入一条 history 记录，用户按系统返回（Android 物理返回/手势/
 * 浏览器后退）时只关闭当前最上层弹层，而不是直接离开当前页面/对话。
 * 多个弹层可叠加（例如外层抽屉里再打开目录浏览/文件预览），后打开的先关。
 *
 * 同一帧内发生“弹层 A 关闭、弹层 B 打开”的切换时（如标题菜单 → 重命名），
 * 会用 replaceState 把当前虚拟历史原地换成 B，避免 back()/pushState() 的异步
 * 竞态把历史栈弄乱。
 *
 * 用法：
 *   useBackIntercept(open, onClose);
 *   useBackIntercept(!!detail, () => setDetail(null), { modal: 'file-preview' });
 */
import { useEffect, useRef } from 'react';

interface BackEntry {
  id: number;
  onClose: () => void;
  state?: unknown;
  /** 弹层已在 UI 层关闭，但历史栈里可能还留有对应的虚拟记录（下方还有更上层弹层时）。 */
  closed: boolean;
}

let nextEntryId = 1;
const entries: BackEntry[] = [];
let prevEntries: BackEntry[] = [];
let listenerAttached = false;
let suppressPopCount = 0;
let reconcileScheduled = false;

function snapshot(): BackEntry[] {
  return entries.map((e) => ({ ...e }));
}

/** 当前 history 条目是否仍是某个 back-intercept 虚拟条目。
 *  pushState 存进去的 state 会以结构化克隆返回，不能只比较引用。 */
function sameHistoryState(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  const bk = Object.keys(bo);
  return ak.length === bk.length && ak.every((key) => ao[key] === bo[key]);
}

function reconcile(): void {
  // 栈顶若已是“已关闭”的幽灵记录，说明它不再对应任何可见弹层，直接trim掉，
  // 并在下面按差值回退 history，让用户不会为已关闭的弹层多按一次返回。
  while (entries.length > 0 && entries[entries.length - 1].closed) {
    entries.pop();
  }

  const cur = snapshot();
  const prevLen = prevEntries.length;
  const curLen = cur.length;
  const delta = curLen - prevLen;

  if (delta > 0) {
    // 新增了弹层：从旧栈顶之上逐个 pushState。
    for (let i = prevLen; i < curLen; i++) {
      const state = cur[i]?.state ?? { modalBack: true };
      history.pushState(state, '', location.href);
    }
  } else if (delta < 0) {
    // 程序化关闭前 history 可能已经离开该弹层压入的条目（例如点击搜索结果
    // 先 location.hash 跳转、再关闭抽屉）：此时再 back()/go() 会把刚完成的
    // 跳转退回去。直接同步虚拟栈，残留的虚拟条目 URL 与底页相同，后续返回
    // 不会造成可见跳变。
    const prevTop = prevEntries[prevLen - 1];
    if (prevTop && !sameHistoryState(history.state, prevTop.state ?? { modalBack: true })) {
      prevEntries = cur;
      return;
    }
    // 关掉了弹层：回退多余的虚拟历史。单个用 back()（既有测试/行为依赖），
    // 多个同帧关闭时用 go() 一次到位，避免连续 back() 被浏览器合并/竞态。
    suppressPopCount += 1;
    if (delta === -1) history.back();
    else history.go(delta);
  } else if (curLen > 0) {
    // 数量没变但栈顶换了（A→B 同帧切换）：原地替换当前虚拟历史。
    const prevTop = prevEntries[prevLen - 1];
    const curTop = cur[curLen - 1];
    if (!prevTop || prevTop.id !== curTop.id) {
      history.replaceState(curTop?.state ?? { modalBack: true }, '');
    }
  }

  prevEntries = cur;
}

function scheduleReconcile(): void {
  if (reconcileScheduled) return;
  reconcileScheduled = true;
  queueMicrotask(() => {
    reconcileScheduled = false;
    reconcile();
  });
}

function handlePopState(): void {
  // 自己调用 history.back() 清理虚拟历史时也会触发 popstate；这些事件只用于
  // 回到上一级弹层/页面，不应再误关下一层弹层。
  if (suppressPopCount > 0) {
    suppressPopCount -= 1;
    // 如果回退后栈顶是已关闭的幽灵记录，继续交给 reconcile 自动跳过。
    if (entries.length > 0 && entries[entries.length - 1].closed) scheduleReconcile();
    return;
  }

  const top = entries[entries.length - 1];
  if (!top) {
    window.dispatchEvent(new Event('cyberslots:page-back'));
    return;
  }
  if (top.closed) {
    // 落在幽灵记录上（理论上 reconcile 会提前清理，这里兜底）：交给 reconcile
    // 继续回退，不触发任何 onClose。
    scheduleReconcile();
    return;
  }

  entries.pop();
  // 浏览器已经完成了这次后退，栈快照与当前 history 保持一致，无需再 back。
  prevEntries = snapshot();
  top.onClose();
  // 若下面露出已关闭的幽灵记录，自动继续回退跳过。
  if (entries.length > 0 && entries[entries.length - 1].closed) scheduleReconcile();
}

function ensureListener(): void {
  if (listenerAttached) return;
  window.addEventListener('popstate', handlePopState);
  listenerAttached = true;
}

/**
 * @param active 弹层是否打开。
 * @param onClose 系统返回时应执行的关闭动作。
 * @param state pushState 携带的标识（便于调试/测试；默认带 modalBack）。
 */
/** 页面本身消费系统返回；只在无可见弹层时触发，弹层返回仍由原栈优先处理。 */
export function usePageBack(active: boolean, onBack: () => void): void {
  const ref = useRef(onBack);
  ref.current = onBack;
  useEffect(() => {
    if (!active) return;
    ensureListener();
    const handler = (): void => ref.current();
    window.addEventListener('cyberslots:page-back', handler);
    return () => window.removeEventListener('cyberslots:page-back', handler);
  }, [active]);
}

export function useBackIntercept(active: boolean, onClose: () => void, state?: unknown, adoptCurrent = false): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const stateRef = useRef(state);
  stateRef.current = state;
  const adoptCurrentRef = useRef(adoptCurrent);
  adoptCurrentRef.current = adoptCurrent;

  useEffect(() => {
    if (!active) return;

    const id = nextEntryId++;
    // 搜索返场落回点击结果前留下的虚拟帧：接管它，不能再压一条新历史。
    const adopting = adoptCurrentRef.current && sameHistoryState(history.state, stateRef.current ?? { modalBack: true });
    const entry: BackEntry = { id, onClose: () => onCloseRef.current(), state: adopting ? history.state : stateRef.current, closed: false };
    if (adopting) prevEntries = [...prevEntries, entry];
    entries.push(entry);
    ensureListener();
    scheduleReconcile();

    return () => {
      const found = entries.find((e) => e.id === id);
      if (!found) return; // 已被系统返回消费/被 reconcile 清理，无需再处理
      found.closed = true;
      // 如果它上面没有仍打开的弹层，可以直接从历史栈摘掉（同帧切换时下面新弹层
      // 会用 replaceState 接管当前位置；否则 reconcile 会 back 掉这个虚拟记录）。
      const idx = entries.indexOf(found);
      const hasActiveAbove = entries.slice(idx + 1).some((e) => !e.closed);
      if (!hasActiveAbove) entries.splice(idx, 1);
      scheduleReconcile();
    };
  }, [active]);
}
