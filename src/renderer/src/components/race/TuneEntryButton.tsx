/**
 * TuneEntryButton — 赛马各环节统一的「⚙ 调整角色」入口（带文案，不是纯图标）。
 *
 * 为什么抽成组件（2026-10-27 用户报障「各个环节都应该有调整角色的入口吧？
 * 现在执行就没有」）：入口此前散落在各面板里，有的只有一枚 ⚙ 图标、有的只在
 * 决策/评审关口出现 —— 执行、初审等待、出方案等待这些环节看起来「没有入口」。
 * 统一成一个带文案的按钮，父层按 `tuneableRolesForStage(stage, eliminated)`
 * 决定显隐（打断态让位给页面级横幅，契约 352）。
 */
import { Tip } from '../Tip';
import { useT } from '../../i18n';

export default function TuneEntryButton({
  onClick,
  compact = false,
  className = '',
}: {
  onClick: () => void;
  /** 紧凑档：泳道头/卡头等窄空间（11.5px / px-2.5）。 */
  compact?: boolean;
  className?: string;
}): JSX.Element {
  const t = useT();
  return (
    <Tip content={t('raceTuneRoleTitle')}>
      <button
        onClick={onClick}
        className={`shrink-0 whitespace-nowrap rounded-xl border border-line bg-bg-input font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink ${
          compact ? 'px-2.5 py-1 text-[11.5px]' : 'px-3 py-1.5 text-[12px]'
        } ${className}`}
      >
        {t('raceTuneRacers')}
      </button>
    </Tip>
  );
}
