/**
 * 屏幕边缘发光指示 — browser/computer use 工具执行期间，屏幕四周浮现品牌主题色
 * 脉冲阴影，提示用户「程序正在自动控制浏览器/桌面」。pointer-events-none 不挡
 * 交互；固定全屏 inset-0 盖在所有内容之上（z-index 低于启动蒙层/弹层）。
 * 点亮范围由 settings.controlGlow 控制（computer 默认 / browser / both / off）：
 * 两种控制源可各自关闭，颜色仍固定取主题品牌色 --brand-star。
 */
import { useEffect, useState } from 'react';

import { useChatStore } from '../store/chatStore';

/** acting 连续为 true 的最长展示时间。正常工具执行会被 execute() 的 finally
 *  在结束时置回 false；若主进程任务意外挂起（历史 builtin CDP 桥竞态），状态
 *  推送永远不来，光晕会一直闪。这里只做 UI 兜底：到点先隐藏，主进程恢复后
 *  下一次 acting 边沿会正常重新点亮。审批最长 120s + 工具执行 30s，
 *  180s 与 MCP 脚本调用预算一致，不会误伤正常长任务。 */
const CONTROL_GLOW_STUCK_HIDE_MS = 180_000;

export default function ControlGlow(): JSX.Element | null {
  // 设置尚未回流（启动首帧）时按默认 computer 走，与 settings 默认档一致。
  const scope = useChatStore((s) => s.settings?.controlGlow ?? 'computer');
  const browserActing = useChatStore((s) => s.browser.acting ?? false);
  const computerActing = useChatStore((s) => s.computer.acting ?? false);
  const browserOn = scope === 'both' || scope === 'browser';
  const computerOn = scope === 'both' || scope === 'computer';
  const active = (browserOn && browserActing) || (computerOn && computerActing);
  const [stuckHidden, setStuckHidden] = useState(false);

  useEffect(() => {
    if (!active) {
      setStuckHidden(false);
      return;
    }
    setStuckHidden(false);
    const timer = setTimeout(() => setStuckHidden(true), CONTROL_GLOW_STUCK_HIDE_MS);
    return () => clearTimeout(timer);
  }, [active]);

  if (!active || stuckHidden) return null;
  // 两种控制源颜色略有区分：computer 用品牌金，browser 略偏蓝金混色。实际统一
  // 走 --brand-star 主题色（深浅两色都有定义），视觉一致且品牌辨识度高。
  return <div className="control-glow-overlay" aria-hidden />;
}
