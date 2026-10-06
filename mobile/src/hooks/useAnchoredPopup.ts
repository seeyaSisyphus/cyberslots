/**
 * useAnchoredPopup — 测量式锚定浮层（契约 101 / 175）的「跟手」定位。
 *
 * 为什么需要逐帧跟随（2026-10-05 真机事故）：Plan/Goal Tip 与引擎选择浮层在**渲染期**
 * 调用 `planPopupStyle()` 实测触发钮几何。但软键盘收起时，会话页**一次都不会重渲染** ——
 * 键盘避让垫高由 `KeyboardInsetSpacer` 自己订阅 `useKeyboardInset()` 并只重渲染它自己，
 * 输入区（连同触发钮）随垫高缓动下沉，React 侧却没有任何状态变化。于是浮层停在
 * 「键盘弹起时」算出的 `bottom` 上不动，真机观感就是「点 Plan 后弹框留在屏幕中央」。
 *
 * 契约 175 要求这类浮层统一走 `anchorPoint()`（折掉按压回弹中间态），本 hook 沿用**同一
 * 几何真源**，只把「渲染期一次性采样」换成「打开期间逐帧跟随」：
 *   1. 每帧读一次几何函数（内部仍是 `anchorPoint`，不引入受 `active:scale` 污染的矩形）；
 *   2. 位置**直接写 DOM style**，不触发 React 重渲染 —— 会话页在流式期本就 ~25Hz 重渲染，
 *      键盘动画期间再叠一层整页重渲染会把「跟手」变成「卡顿」；
 *   3. 值未变则不写：静止态每帧只有一次布局盒读取，零样式抖动。
 *
 * 安全兜底（契约 101）：几何缺失（锚点未挂载 / 尚未布局 → 返回 `{}`）时**保持上一次
 * 位置**，绝不写空值 —— 清空会让卡片掉回遮罩左上角（即契约里点名的「跑顶」）。
 */
import { useCallback, useLayoutEffect, useRef, type CSSProperties } from 'react';

/** 数值型 CSS 值**不补 px**的属性（同 React unitless 口径，只列本 hook 会遇到的）。 */
const UNITLESS = new Set([
  'zindex',
  'opacity',
  'order',
  'zoom',
  'flex',
  'flexgrow',
  'flexshrink',
  'lineheight',
  'fontweight',
]);

function toKebab(key: string): string {
  return key.replace(/[A-Z]/gu, (ch) => `-${ch.toLowerCase()}`);
}

/** React 的 `style` 数值语义（长度补 px、无单位属性原样）在命令式写入路径上的等价实现。 */
function toCssValue(cssKey: string, value: string | number): string {
  if (typeof value !== 'number') return value;
  return UNITLESS.has(cssKey.replace(/-/gu, '')) ? String(value) : `${value}px`;
}

/**
 * @param open 浮层是否打开（离场动画期间也应保持 true，跟随不中断）。
 * @param computeStyle 返回完整定位声明的几何函数（即原有的 `*PopupStyle()`）。
 * @returns 挂到浮层卡片根节点上的 ref。
 */
export function useAnchoredPopup(
  open: boolean,
  computeStyle: () => CSSProperties,
): (el: HTMLElement | null) => void {
  const elRef = useRef<HTMLElement | null>(null);
  const computeRef = useRef(computeStyle);
  const appliedRef = useRef<Record<string, string>>({});

  // 每次渲染后刷新几何函数（闭包可能捕获新的 props/state）。声明在最前：同一提交里
  // 先落账再进下面的跟随 effect，首帧用的就是本次渲染的几何函数。
  useLayoutEffect(() => {
    computeRef.current = computeStyle;
  });

  const sync = useCallback((): void => {
    const el = elRef.current;
    if (!el) return;
    const next = computeRef.current();
    // 几何缺失（锚点未挂载）时保持上一次位置，绝不写空值（契约 101「跑顶」防线）。
    if (!next || next.position === undefined) return;
    const applied = appliedRef.current;
    for (const [key, raw] of Object.entries(next)) {
      if (raw === undefined || raw === null) continue;
      const cssKey = toKebab(key);
      const cssValue = toCssValue(cssKey, raw as string | number);
      if (applied[cssKey] === cssValue) continue;
      applied[cssKey] = cssValue;
      el.style.setProperty(cssKey, cssValue);
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      appliedRef.current = {};
      return;
    }
    // 首帧在布局阶段写入（先于绘制）：杜绝「先按静态流跑顶、下一帧才归位」的闪烁。
    sync();
    let raf = requestAnimationFrame(function follow(): void {
      sync();
      raf = requestAnimationFrame(follow);
    });
    return () => cancelAnimationFrame(raf);
  }, [open, sync]);

  return useCallback((el: HTMLElement | null): void => {
    elRef.current = el;
    // 重挂载必须清缓存：新节点上还没有任何定位声明。
    appliedRef.current = {};
  }, []);
}
