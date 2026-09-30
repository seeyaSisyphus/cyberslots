/**
 * BackToBottom — 「回到底部」悬浮钮（桌面唯一实现）。
 *
 * 主对话（`ChatView`）、受管浏览器动作流（`BrowserPanel`）与受管桌面动作流
 * （`ComputerPanel`）三处的胶囊此前各写一遍：同一段 `absolute bottom-3 left-1/2`
 * 定位 + 同一串 `rounded-full border border-line bg-bg-active p-2 …` 类名，
 * 连注释「与对话区同款胶囊样式」都抄了三份 —— 改一次样式要对齐三处，漏一处就是
 * 同一颗按钮在同一屏里长得不一样（AGENTS 契约 202：提取须全量收口）。
 *
 * 手机端对应件在 `mobile/src/components/BackToBottom.tsx`：形态不同（36px 圆钮 +
 * `↓` 字形 + pop-in/out 进离场），桌面这颗是 30px 图标钮、显隐即时（与同区的
 * `QuestionPin` 胶囊同款手感，不做动画），故两端各自持有组件、只有遮罩类常量共享。
 *
 * 定位由**调用方容器**承担（`absolute` 相对最近的 relative 祖先 = 各自的滚动区壳），
 * 本组件只渲染按钮本身。
 */
import { ArrowDown } from 'lucide-react';

import { useT } from '../i18n';
import { Tip } from './Tip';

export function BackToBottom({ show, onClick }: { show: boolean; onClick: () => void }): JSX.Element | null {
  const t = useT();
  if (!show) return null;
  return (
    <Tip content={t('scrollToBottom')}>
      <button
        aria-label={t('scrollToBottom')}
        onClick={onClick}
        className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-line bg-bg-active p-2 text-ink-soft shadow-md transition-colors hover:text-ink"
      >
        <ArrowDown size={14} />
      </button>
    </Tip>
  );
}
