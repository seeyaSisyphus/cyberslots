/**
 * TuneEntryButton — 赛马各环节统一的「调整角色」入口。
 *
 * 为什么抽成组件（2026-10-27 用户报障「各个环节都应该有调整角色的入口吧？
 * 现在执行就没有」）：入口此前散落在各面板里，有的只有一枚图标、有的只在
 * 决策/评审关口出现 —— 执行、初审等待、出方案等待这些环节看起来「没有入口」。
 * 统一成带 `<SlidersHorizontal />` 图标（与泳道头、顶栏总控、弹窗标题及移动端同款）
 * 的按钮：角色卡/泳道头使用纯图标档（`variant="icon"`，无文字），横幅与决策区
 * 面板保留图标+文案；父层按 `tuneableRolesForStage(stage, eliminated)` 决定显隐
 * （打断态让位给页面级横幅，契约 352）。
 */
import { SlidersHorizontal } from 'lucide-react';

import { Tip } from '../Tip';
import { useT, type MsgKey } from '../../i18n';

const VARIANT_CLASSES = {
  panel: 'rounded-xl border border-line bg-bg-input font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink',
  banner: 'rounded-lg border border-line px-3 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink',
  action: 'rounded-xl border border-line bg-bg-input px-3 py-2 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink',
  icon: 'rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink',
} as const;

export default function TuneEntryButton({
  onClick,
  compact = false,
  variant = 'panel',
  tipKey = 'raceTuneRoleTitle',
  labelKey = 'raceTuneRacers',
  className = '',
}: {
  onClick: () => void;
  /** 紧凑档：面板/等待卡片内窄空间（11.5px / px-2.5）；仅 panel 档生效。 */
  compact?: boolean;
  /** 样式档：panel=面板/卡片内按钮（默认）；banner=打断/错误横幅；action=裁判台底栏按钮；icon=角色卡/泳道头纯图标按钮。 */
  variant?: keyof typeof VARIANT_CLASSES;
  tipKey?: MsgKey;
  labelKey?: MsgKey;
  className?: string;
}): JSX.Element {
  const t = useT();
  if (variant === 'icon') {
    return (
      <Tip content={t(tipKey)}>
        <button
          type="button"
          onClick={onClick}
          aria-label={t(labelKey)}
          className={`flex items-center justify-center ${VARIANT_CLASSES.icon} ${className}`}
        >
          <SlidersHorizontal size={12} />
        </button>
      </Tip>
    );
  }
  const sizeClass =
    variant === 'panel' ? (compact ? 'px-2.5 py-1 text-[11.5px]' : 'px-3 py-1.5 text-[12px]') : '';
  return (
    <Tip content={t(tipKey)}>
      <button
        type="button"
        onClick={onClick}
        className={`inline-flex shrink-0 items-baseline gap-1 whitespace-nowrap ${VARIANT_CLASSES[variant]} ${sizeClass} ${className}`}
      >
        <SlidersHorizontal size={12} className="shrink-0 self-center" />
        <span>{t(labelKey)}</span>
      </button>
    </Tip>
  );
}
