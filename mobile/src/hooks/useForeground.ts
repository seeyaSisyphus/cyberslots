/**
 * useForeground — 回前台三通道对账的唯一实现（visibilitychange / pageshow(bfcache) / online）。
 *
 * 为什么集中：契约见 `rpc/client.ts` 的 `ensureForegroundConnection`（三通道各覆盖一种
 * 恢复路径：切后台再切回、bfcache 还原、飞行模式恢复）。此前 5 处各自接线，**通道集已漂移**：
 * remoteStore / RacePage 接全三个，SessionPage 少 `online`，HomePage / WorkspaceFilesSheet
 * 只接了 `visibilitychange`。缺失通道的后果是真实缺口 —— 只触发 online 的恢复场景下
 * 列表停在旧数据，用户以为「桌面没反应」，只能手动点刷新。
 *
 * 语义：仅在**回到前台**时回调（`visibilitychange` 只在 `document.visibilityState === 'visible'`
 * 时触发；`pageshow` 直接触发；`online` 直接触发但**经尾部去抖**，见 `ONLINE_DEBOUNCE_MS`）。
 * 解绑彻底，不泄漏监听（含在途的去抖计时器）。
 *
 * 注意与「用途不同的 visibilitychange」区分：MdHtmlPreview 的暂停渲染循环、useAutoUpdate
 * 的更新检查各有自己的语义，**不要**并入本 hook。
 */

import { useEffect, useRef } from 'react';

/**
 * `online` 通道尾部去抖窗口：网络抖动（Wi-Fi 漫游 / 代理重建 / 弱网反复掉线）会在数秒内
 * 连发多次 `online`，而订阅者回调都是**整轮 refreshAll**（6+ 个请求）—— 不合并就把刚回填的
 * 限流令牌立刻抽干，反过来拖长恢复时间（2026-10-07 真机：单分钟 222 个 RPC、单窗 145 次被限流）。
 * 顺带纠正语义：`online` 只代表网卡报「有网」，此刻立刻打整轮请求多半打了也白打，等网络坐稳再对账更准。
 */
const ONLINE_DEBOUNCE_MS = 1500;

/**
 * 订阅回前台三通道。返回解绑函数。
 * 非组件场景（store / 全局初始化）直接用这个；组件用 `useForeground`。
 */
export function subscribeForeground(cb: () => void): () => void {
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') cb();
  };
  // `visibilitychange` 与 `pageshow` **不去抖** —— 它们是用户可见的恢复点，延迟对账会
  // 让人以为「桌面没反应」；只有 `online` 会成串自激，故只对它去抖。
  let onlineTimer: ReturnType<typeof setTimeout> | undefined;
  const onOnline = (): void => {
    if (onlineTimer) clearTimeout(onlineTimer);
    onlineTimer = setTimeout(() => {
      onlineTimer = undefined;
      cb();
    }, ONLINE_DEBOUNCE_MS);
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pageshow', cb);
  window.addEventListener('online', onOnline);
  return () => {
    if (onlineTimer) clearTimeout(onlineTimer);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pageshow', cb);
    window.removeEventListener('online', onOnline);
  };
}

/**
 * React 版：挂载期订阅。`enabled` 为 false 时不订阅（抽屉未打开 / 无数据等）。
 * 回调经 ref 取最新值 —— 订阅本身不随回调身份变化重建（避免每次渲染重订阅）。
 *
 * `onHidden`（可选，**仅 visibilitychange**）用于「切后台即取消在途对账」这类收尾动作：
 * 它不是三通道语义的一部分（pageshow/online 没有「离开」的对应事件），故与 onVisible 分列。
 */
export function useForeground(
  onVisible: () => void,
  opts: { onHidden?: () => void; enabled?: boolean } = {},
): void {
  const { onHidden, enabled = true } = opts;
  const visibleRef = useRef(onVisible);
  const hiddenRef = useRef(onHidden);
  visibleRef.current = onVisible;
  hiddenRef.current = onHidden;
  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = subscribeForeground(() => visibleRef.current());
    const onHiddenEvent = (): void => {
      if (document.visibilityState === 'visible') return;
      hiddenRef.current?.();
    };
    // 无条件挂 onHidden 监听：体内 `hiddenRef.current?.()` 已做空判，而这里若按
    // **挂载时**的快照判一次，调用方「首渲染不传 onHidden、之后才传」就永远补不上
    // 监听 —— effect 依赖只有 enabled，不会因为它出现而重跑。
    document.addEventListener('visibilitychange', onHiddenEvent);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onHiddenEvent);
    };
    // enabled 变化才会重建订阅；回调走 ref，身份变化不重订阅。
  }, [enabled]);
}
