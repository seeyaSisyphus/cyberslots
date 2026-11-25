/**
 * RaceStopButton — 赛马环节/单角色停止的二段原地确认按钮（EliminateButton 同款 3s 武装自动复位）：
 * 首次点击仅进入原地确认态（变红显示「确认停止？」），3 秒内再次点击才真正中止当前回合；
 * 超时、切换目标或进入停止在途态自动复位，避免误触一次直接终止执行者/审计/选手/裁判。
 */

import { Square } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useT } from '../../i18n';
import { BrandSpinner } from '../brand';
import { IconButton } from '../IconButton';

export default function RaceStopButton({
  title,
  idleLabel,
  busy = false,
  disabled = false,
  resetKey,
  onConfirm,
}: {
  /** 未武装态悬浮提示与无障碍名称。 */
  title: string;
  /** 面板等待卡等带常驻文案场景的未武装标签（缺省为纯图标按钮）。 */
  idleLabel?: string;
  /** 停止请求在途：显示 BrandSpinner 并自动禁用与复位武装态。 */
  busy?: boolean;
  disabled?: boolean;
  /** 目标标识变化（如切换角色会话）时自动复位武装态。 */
  resetKey?: string;
  onConfirm: () => void;
}): JSX.Element {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const inert = busy || disabled;

  useEffect(() => {
    setArmed(false);
  }, [resetKey, inert]);

  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [armed]);

  const tipLabel = busy ? t('stopping') : armed ? t('raceStopRoleArmedTitle') : title;
  const isPill = armed || Boolean(idleLabel);
  const cls = armed
    ? `flex self-center items-center gap-1 ${idleLabel ? 'rounded-lg px-2.5 py-1 text-[12px]' : 'rounded-md px-1.5 py-0.5 text-[11px]'} border border-err bg-err/10 font-medium text-err transition disabled:opacity-40`
    : idleLabel
      ? 'flex items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[12px] text-ink-faint transition hover:border-err hover:text-err disabled:opacity-40'
      : 'flex items-center justify-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-err disabled:opacity-40';

  return (
    <IconButton
      bare
      label={tipLabel}
      disabled={inert}
      onClick={(e) => {
        e.stopPropagation();
        if (inert) return;
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
      className={cls}
    >
      {busy ? <BrandSpinner size={11} color="var(--accent)" /> : <Square size={10} fill="currentColor" />}
      {isPill && <span>{armed ? t('raceStopRoleArmed') : idleLabel}</span>}
    </IconButton>
  );
}
