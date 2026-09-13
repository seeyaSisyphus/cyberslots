/**
 * useKeyboardInset — 系统输入法（IME）对布局视口底部的遮挡高度（px，0 = 无遮挡）。
 *
 * 两层配合：
 * - Android Chromium 走 index.html viewport 的 `interactive-widget=resizes-content`：
 *   键盘弹出时布局视口（innerHeight/ICB）直接收缩，fixed 贴底元素天然落在键盘上方，
 *   此时 innerHeight === vv.height、offsetTop === 0，本 hook 恒返回 0，零补偿。
 * - iOS Safari / 不支持该声明的内核：布局视口不变、键盘悬浮遮挡，这里用
 *   visualViewport 兜底 —— 遮挡 = 布局视口高 − 可视视口高 − 可视视口顶部偏移
 *   （浏览器为露出焦点平移页面时扣除偏移量，只补剩余被盖住的部分，不重复补偿）。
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
      const next = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      setInset((prev) => (prev === next ? prev : next));
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
  return inset;
}
