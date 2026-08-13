/**
 * 屏幕边缘发光指示 — browser/computer use 工具执行期间，屏幕四周浮现品牌主题色
 * 脉冲阴影，提示用户「程序正在自动控制浏览器/桌面」。pointer-events-none 不挡
 * 交互；固定全屏 inset-0 盖在所有内容之上（z-index 低于启动蒙层/弹层）。
 */
import { useChatStore } from '../store/chatStore';

export default function ControlGlow(): JSX.Element | null {
  const browserActing = useChatStore((s) => s.browser.acting ?? false);
  const computerActing = useChatStore((s) => s.computer.acting ?? false);
  const active = browserActing || computerActing;
  if (!active) return null;
  // 两种控制源颜色略有区分：computer 用品牌金，browser 略偏蓝金混色。实际统一
  // 走 --brand-star 主题色（深浅两色都有定义），视觉一致且品牌辨识度高。
  return <div className="control-glow-overlay" aria-hidden />;
}
