/**
 * useKeyboardInset — 系统输入法（IME）对布局视口底部的遮挡高度（px，0 = 无遮挡）。
 *
 * 两层配合：
 * - Android Chromium 走 index.html viewport 的 `interactive-widget=resizes-content`：
 *   键盘弹出时布局视口（ICB / body 盒）真实收缩，fixed 贴底元素与根高度 100% 链
 *   天然落在键盘上方，此时本 hook 返回 0，零补偿。
 * - iOS Safari / resizes-visual / 不支持该声明的内核：布局视口不变、键盘悬浮遮挡，
 *   这里用 visualViewport 兜底 — 遮挡 = 真实布局盒底 − 可视视口底。
 *   （浏览器为露出焦点平移页面时扣除 offsetTop，只补剩余被盖住的部分，不重复补偿）
 *
 * 关键：不要用 `window.innerHeight` / `documentElement.clientHeight` 当被减数——
 * 部分 Android Chrome / WebAPK 会让它们一起跟随 visualViewport 缩小，差值被算成 0，
 * 输入框就悬在键盘下面不动。这里直接量 `document.body.getBoundingClientRect().bottom`：
 * 布局盒没有真实重排时它保持全高，重排（resizes-content / 浏览器滚动露出焦点）时
 * 它同步上移，天然区分「已避让」与「仍被遮挡」，与各内核的视口上报口径无关。
 * 非布局环境（jsdom 等 body rect 为 0）回退 clientHeight / innerHeight。
 *
 * 消费方式：SessionPage 输入区底部用 KeyboardInsetSpacer 按返回值垫高 `height`，把输入条
 * 与消息区一起抬到键盘上方；底部弹层（Sheet / ModelSheet / FolderBrowser /
 * WorkspaceSheet）把返回值加到卡片 marginBottom 上，把输入框与按钮完整抬到键盘上方。
 */
import { useLayoutEffect, useState } from 'react';

export function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = (): void => {
      const bodyBottom = document.body ? document.body.getBoundingClientRect().bottom : 0;
      const layoutBottom = bodyBottom > 0 ? bodyBottom : document.documentElement.clientHeight || window.innerHeight;
      const next = Math.max(0, Math.round(layoutBottom - vv.height - vv.offsetTop));
      setInset((prev) => (prev === next ? prev : next));
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    // 兜底信号源：部分 Android 内核在键盘几何变化时只上报 window.resize，不派发
    // visualViewport.resize；旋转屏同理。多监听一个源只做重算，不改变算法口径。
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    // 安卓 IME 几何常在键盘动画尾段才稳定（首帧上报的是中间值），且焦点切换期间可能漏派发
    // 事件：聚焦/失焦后按 0/60/160/320/600ms 补拍几帧，只重算不改变语义，消除「量早了」的
    // 陈旧遮挡值（幂等，值与上次相同则 setState 短路不触发重渲染）。
    let settleTimers: number[] = [];
    const scheduleSettle = (): void => {
      settleTimers.forEach((t) => window.clearTimeout(t));
      settleTimers = [0, 60, 160, 320, 600].map((delay) => window.setTimeout(update, delay));
    };
    document.addEventListener('focusin', scheduleSettle);
    document.addEventListener('focusout', scheduleSettle);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
      document.removeEventListener('focusin', scheduleSettle);
      document.removeEventListener('focusout', scheduleSettle);
      settleTimers.forEach((t) => window.clearTimeout(t));
    };
  }, []);
  return inset;
}
