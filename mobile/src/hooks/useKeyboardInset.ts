/**
 * useKeyboardInset — 系统输入法（IME）对布局视口底部的遮挡高度（px，0 = 无遮挡）。
 *
 * 三路信号取最大值：
 * 1) Android Chromium 走 index.html viewport 的 `interactive-widget=resizes-content`：
 *    键盘弹出时布局视口（ICB / body 盒）真实收缩，贴底输入区与根高度 100% 链天然落在
 *    键盘上方，此时本 hook 返回 0，零补偿；
 * 2) iOS Safari / resizes-visual / 不支持该声明的内核：布局视口不变、键盘悬浮遮挡，
 *    用 visualViewport 兜底 —— 遮挡 = 真实布局盒底 − 可视视口底；
 * 3) edge-to-edge（WebAPK 开 chrome://flags/#web-app-short-edges-cutout-mode，或 Android 15
 *    边到边）：部分 Chrome 版本键盘弹出时**既不缩布局视口也不缩可视视口**，前两路恒为 0，
 *    输入框就被键盘盖住（实测：关掉该 flag 恢复正常）。这一路只能靠 VirtualKeyboard API：
 *    主动接管（overlaysContent = true）并监听 geometrychange 拿真实键盘高度。
 *    仅在「页面确实绘制到系统栏之下」（env(safe-area-inset-top) > 0）时接管，
 *    普通模式不介入，保持 Chrome 原生 resizes-content 的零回归。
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

import { statusBarOverlayInset } from '../theme';

/** VirtualKeyboard API（未进 TS 标准库，按规范最小声明）。 */
interface VirtualKeyboardLike extends EventTarget {
  overlaysContent: boolean;
  readonly boundingRect: DOMRectReadOnly;
}

// ── VirtualKeyboard 订阅单例：多组件共用一份接管与监听，最后一位订阅者释放时归还控制权 ──
const vkListeners = new Set<(height: number) => void>();
let vkTeardown: (() => void) | null = null;
let vkCurrentHeight = 0;

function virtualKeyboardHandle(): VirtualKeyboardLike | null {
  const vk = (navigator as Navigator & { virtualKeyboard?: VirtualKeyboardLike }).virtualKeyboard;
  return vk && typeof vk.overlaysContent === 'boolean' && typeof vk.addEventListener === 'function' ? vk : null;
}

function readVirtualKeyboardHeight(vk: VirtualKeyboardLike): number {
  const height = vk.boundingRect ? vk.boundingRect.height : 0;
  if (!Number.isFinite(height)) return readKeyboardInsetEnv();
  const rounded = Math.max(0, Math.round(height));
  // 键盘几何按帧推送，这里绝不能每帧都做 env 探测（getComputedStyle 会强制样式重算，
  // 正是键盘动画卡顿的来源）：只有在「内核把键盘报成 0」时才用 env(keyboard-inset-height)
  // 兜底校正，收起/初值那两拍各测一次，代价可忽略。
  return rounded > 0 ? rounded : readKeyboardInsetEnv();
}

/** `env(keyboard-inset-height)` 第二信号：接管 overlaysContent 后内核会暴露该环境变量，
 *  与 boundingRect 互为冗余（任一缺失时仍能拿到键盘高度）。 */
function readKeyboardInsetEnv(): number {
  if (typeof document === 'undefined' || !document.body) return 0;
  const probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText =
    'position:fixed;top:0;left:0;width:0;visibility:hidden;pointer-events:none;height:env(keyboard-inset-height,0px)';
  document.body.appendChild(probe);
  const height = Number.parseFloat(getComputedStyle(probe).height);
  probe.remove();
  return Number.isFinite(height) ? Math.max(0, Math.round(height)) : 0;
}

/** 订阅键盘几何；返回退订函数（无 API / 非 edge-to-edge 时为 no-op）。 */
function subscribeVirtualKeyboard(listener: (height: number) => void): () => void {
  if (!virtualKeyboardHandle()) return () => {};
  // 只有页面绘制到系统栏之下（edge-to-edge）才接管：普通模式 Chrome 的 resizes-content
  // 本来就正确，强行接管会把布局改成「永不收缩」，反而制造遮挡。
  if (statusBarOverlayInset() <= 0) return () => {};

  const vk = virtualKeyboardHandle();
  if (!vk) return () => {};
  vkListeners.add(listener);

  if (!vkTeardown) {
    const onGeometry = (): void => {
      vkCurrentHeight = Math.max(readVirtualKeyboardHeight(vk), readKeyboardInsetEnv());
      vkListeners.forEach((cb) => cb(vkCurrentHeight));
    };
    try {
      vk.overlaysContent = true;
      // 标记接管模式：CSS 据此关掉键盘垫高的缓动（内核按帧推送几何，须直接跟随）
      document.documentElement.dataset.kbTakeover = '1';
    } catch {
      vkListeners.delete(listener);
      return () => {};
    }
    vk.addEventListener('geometrychange', onGeometry);
    onGeometry();
    vkTeardown = () => {
      vk.removeEventListener('geometrychange', onGeometry);
      try {
        vk.overlaysContent = false;
      } catch {
        /* 归还控制权失败无副作用：下次订阅会重新接管 */
      }
      vkCurrentHeight = 0;
      delete document.documentElement.dataset.kbTakeover;
      vkTeardown = null;
    };
  } else {
    listener(vkCurrentHeight);
  }

  return () => {
    vkListeners.delete(listener);
    if (vkListeners.size === 0 && vkTeardown) vkTeardown();
  };
}

export function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    let disposed = false;
    let visualInset = 0;
    let vkInset = 0;
    const commit = (): void => {
      if (disposed) return;
      const next = Math.max(visualInset, vkInset);
      setInset((prev) => (prev === next ? prev : next));
    };

    const vv = window.visualViewport;
    const update = (): void => {
      if (!vv) {
        visualInset = 0;
        commit();
        return;
      }
      const bodyBottom = document.body ? document.body.getBoundingClientRect().bottom : 0;
      const layoutBottom = bodyBottom > 0 ? bodyBottom : document.documentElement.clientHeight || window.innerHeight;
      visualInset = Math.max(0, Math.round(layoutBottom - vv.height - vv.offsetTop));
      commit();
    };
    update();
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    // 兜底信号源：部分 Android 内核在键盘几何变化时只上报 window.resize，不派发
    // visualViewport.resize；旋转屏同理。多监听一个源只做重算，不改变算法口径。
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);

    // edge-to-edge 下键盘既不缩布局视口也不缩可视视口时的唯一可靠信号
    const releaseVirtualKeyboard = subscribeVirtualKeyboard((height) => {
      vkInset = height;
      commit();
    });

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
      disposed = true;
      releaseVirtualKeyboard();
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
      document.removeEventListener('focusin', scheduleSettle);
      document.removeEventListener('focusout', scheduleSettle);
      settleTimers.forEach((t) => window.clearTimeout(t));
    };
  }, []);
  return inset;
}
