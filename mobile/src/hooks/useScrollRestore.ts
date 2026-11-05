/**
 * useScrollRestore — 列表滚动位置跨重挂载恢复（契约 220）。
 *
 * 适用面：路由切换会把整页卸载的移动端列表（归档页、设置页分类等）。
 * 调用方负责把位置记在模块级（运行期记忆，刷新不复活），本 hook 只负责：
 *  - onScroll 里实时记账；与上次程序化写入等值的 scroll 不记账（区分回贴与用户滚动）；
 *  - 挂载/依赖变化时在 layout effect 里与 DOM 同拍写回目标，避免先闪一帧顶部；
 *  - 用 MutationObserver + ResizeObserver 等内容长高后继续重贴，直到目标被接受；
 *  - 不自行钳制（`Math.min(target, maxScroll)` 会引入「高度不可测」依赖，钳是浏览器的事）；
 *  - 用户主动滚动（当前 scrollTop 偏离上次程序化落点）立即撤销待定回贴。
 *
 * `deps` 是「重新取一次目标」的键（如设置页分类）；默认只在挂载时恢复一次。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  type DependencyList,
  type RefObject,
  type UIEvent,
} from 'react';

export function useScrollRestore<T extends HTMLElement>(
  scrollerRef: RefObject<T | null>,
  target: number,
  onSave: (top: number) => void,
  deps: DependencyList = [],
): (e: UIEvent<T>) => void {
  /** 尚未被接受的回贴目标；null = 已完成/已放弃。 */
  const pendingRef = useRef<number | null>(target);
  /** 最近一次程序化写入后的实际落点；onScroll 靠它识别「我们的回贴」。 */
  const lastWrittenRef = useRef<number | null>(null);

  // 与 DOM 提交同拍写回目标（layout effect，避免先闪一帧顶部）。
  useLayoutEffect(() => {
    pendingRef.current = target;
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTop = target;
    lastWrittenRef.current = el.scrollTop;
    // 目标被完整接受 → 回贴完成；内容不够高时保留 pending，等内容长高再重贴。
    if (el.scrollTop >= target) pendingRef.current = null;
    // deps 由调用方声明（目标键变化才重新起算），target/scrollerRef 刻意不参与。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  // 异步内容长高（首页数据到达、归档分页展开、目录 RPC 返回）时持续重贴。
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const reapply = (): void => {
      const pending = pendingRef.current;
      if (pending === null) return;
      // 值对账必须先于任何写入：当前值已偏离我们上次写入的落点 → 用户动过了，
      // 立即放弃待定（只靠 onScroll 事件会晚于 MutationObserver/ResizeObserver）。
      if (el.scrollTop !== lastWrittenRef.current) {
        pendingRef.current = null;
        return;
      }
      if (el.scrollTop !== pending) el.scrollTop = pending;
      lastWrittenRef.current = el.scrollTop;
      if (el.scrollTop >= pending) pendingRef.current = null;
    };
    const mo = new MutationObserver(reapply);
    mo.observe(el, { childList: true, subtree: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(reapply) : null;
    ro?.observe(el);
    reapply();
    return () => {
      mo.disconnect();
      ro?.disconnect();
    };
    // deps 变化时重新挂 observer（与 layout effect 同一组键）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  /** 滚动实时记账：与 lastWritten 相等 = 程序化回贴，跳过；否则是用户真滚。 */
  return (e: UIEvent<T>): void => {
    const top = e.currentTarget.scrollTop;
    if (top === lastWrittenRef.current) return;
    lastWrittenRef.current = null;
    pendingRef.current = null;
    onSave(top);
  };
}
