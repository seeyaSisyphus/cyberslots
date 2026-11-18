/**
 * useQueueDrag — 手机端等待发送队列的触屏拖拽排序状态机（桌面 moveQueued 同语义）。
 *
 * 手柄 touchstart 记锚点；容器 move 中手指落在某行范围内即实时本地换位（锚点随
 * 触点重置，防位移累计漂移）；松手时若移动的是 synced 项，按 synced 相对下标转发
 * `session.moveQueued`，桌面快照随后广播回来做最终对账。
 *
 * 红线（契约 452：状态机整段收在 hook，SessionPage 只接线）：
 * - 离场期（leavingIds 非空）整列禁拖，避免与 queue-row-out 收起动画抢行；
 * - 桌面只拥有 synced 段：起点/终点都换算成 synced 子序列下标，本机未委托项
 *   不参与远端重排；
 * - 未连接（connState !== 'ready'）或本机无会话时只保留本地乐观序，不发 RPC；
 * - 远端重排失败回拉权威快照（不靠乐观残留硬撑）；
 * - touchcancel 是手势中止：清态且**不**提交远端；若中途已本地换位，回拉快照复位。
 */
import { useRef, useState, type MutableRefObject, type TouchEvent } from 'react';
import { translate } from '../i18n';
import { haptics } from '../services/haptics';
import type { QueuedMessage } from '../store/remoteStore';

/** 连接态（与 remoteStore.connState 同一集合；只有 ready 允许转发远端重排）。 */
export type QueueConnState = 'disconnected' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting';

/** 拖拽锚点：index 是展示列表下标（随换位重置），from 是 synced 子序列起点。 */
interface DragAnchor {
  index: number;
  startY: number;
  id: string;
  from: number;
  /** 手势期间是否发生过本地换位（touchcancel 据此决定是否回拉快照复位）。 */
  moved: boolean;
}

export interface QueueDragOptions {
  sessionId: string;
  /** 展示列表（含离场行）；下标必须与渲染出的 rowRefs 一一对应。 */
  displayQueue: readonly QueuedMessage[];
  /** 正在离场的队列项：离场期整列禁拖。 */
  leavingIds: ReadonlySet<string>;
  /** 当前会话权威队列（含本机未委托项）；每次读取最新快照。 */
  getQueue: () => readonly QueuedMessage[];
  /** 本机是否存在会话对象；加载中/404 时不发远端重排。 */
  hasSession: boolean;
  connState: QueueConnState;
  moveQueued: (sessionId: string, from: number, to: number) => void;
  /**
   * 已绑定的 RPC 调用（hook 不依赖 this）。
   *
   * 接线方必须交 `client.call.bind(client)`，**不要**再包一层
   * `(method, ...) => client.call(method, ...)`：动态 method 的转发会让
   * rpc-wire 门禁无法静态解析调用面（记成 unresolved），而真正的调用点
   * （下面的 `call('session.moveQueued', …)`）本来就是可解析的字面量。
   */
  call: (
    method: string,
    params: { sessionId: string; id: string; to: number },
    timeoutMs?: number,
  ) => Promise<unknown>;
  showToast: (message: string) => void;
  refreshQueuedSnapshot: () => void | Promise<void>;
}

export interface QueueDragState {
  /** 正在拖拽的展示列表下标；null = 未拖拽。 */
  dragIndex: number | null;
  /** 拖动行相对锚点的实时位移（px）。 */
  dragDy: number;
  /** 行容器引用（下标与 displayQueue 对齐，供触点命中检测）。 */
  rowRefs: MutableRefObject<Array<HTMLDivElement | null>>;
  onGripTouchStart: (e: TouchEvent, index: number) => void;
  onQueueTouchMove: (e: TouchEvent) => void;
  onQueueTouchEnd: () => void;
  onQueueTouchCancel: () => void;
}

export function useQueueDrag({
  sessionId,
  displayQueue,
  leavingIds,
  getQueue,
  hasSession,
  connState,
  moveQueued,
  call,
  showToast,
  refreshQueuedSnapshot,
}: QueueDragOptions): QueueDragState {
  const dragRef = useRef<DragAnchor | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragDy, setDragDy] = useState(0);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);

  const resetDrag = (): void => {
    dragRef.current = null;
    setDragIndex(null);
    setDragDy(0);
  };

  const onGripTouchStart = (e: TouchEvent, index: number): void => {
    const t = e.touches[0];
    const q = displayQueue[index];
    if (!t || !q || leavingIds.has(q.id) || leavingIds.size > 0) return;
    haptics.selection();
    const fromList = q.synced ? getQueue().filter((x) => x.synced) : [];
    const from = q.synced ? Math.max(0, fromList.findIndex((x) => x.id === q.id)) : index;
    dragRef.current = { index, startY: t.clientY, id: q.id, from, moved: false };
    setDragIndex(index);
    setDragDy(0);
  };

  const onQueueTouchMove = (e: TouchEvent): void => {
    const d = dragRef.current;
    const t = e.touches[0];
    if (!d || !t) return;
    setDragDy(t.clientY - d.startY);
    let target = d.index;
    for (let i = 0; i < rowRefs.current.length; i++) {
      const rect = rowRefs.current[i]?.getBoundingClientRect();
      if (rect && t.clientY >= rect.top && t.clientY <= rect.bottom) {
        target = i;
        break;
      }
    }
    if (target === d.index) return;
    haptics.selection();
    moveQueued(sessionId, d.index, target);
    dragRef.current = { ...d, index: target, startY: t.clientY, moved: true };
    setDragIndex(target);
    setDragDy(0);
  };

  const onQueueTouchEnd = (): void => {
    const d = dragRef.current;
    resetDrag();
    if (!d || !hasSession) return;
    // 桌面只拥有 synced 段：换算成 synced 相对下标，本机未委托条目不参与远端重排。
    const syncedList = getQueue().filter((q) => q.synced);
    const finalIndex = syncedList.findIndex((q) => q.id === d.id);
    const item = finalIndex >= 0 ? syncedList[finalIndex] : undefined;
    if (!item || connState !== 'ready' || finalIndex === d.from) return;
    void call('session.moveQueued', { sessionId, id: item.id, to: finalIndex }).catch(() => {
      showToast(translate('queueReorderUnsynced'));
      void refreshQueuedSnapshot();
    });
  };

  const onQueueTouchCancel = (): void => {
    const moved = dragRef.current?.moved === true;
    resetDrag();
    // 手势被系统中止：不把中途的乐观顺序提交给桌面；已换位则回拉权威快照复位。
    if (moved) void refreshQueuedSnapshot();
  };

  return {
    dragIndex,
    dragDy,
    rowRefs,
    onGripTouchStart,
    onQueueTouchMove,
    onQueueTouchEnd,
    onQueueTouchCancel,
  };
}
