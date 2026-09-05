/**
 * OncePicker — 移动端一次性定时任务时间选择器。
 *
 * 彻底消除移动端浏览器原生 <input type="datetime-local"> 调起的白色系统滚轮弹窗，
 * 采用快捷 chips（1小时后 / 3小时后 / 明早9:00 / 今晚20:00）+
 * CyberSlots 统一风格的 DatePickerSheet 与 TimePickerSheet +
 * 执行后去向选择 + 实时人话摘要与倒计时。
 */

import { useMemo, useState } from 'react';
import { CalendarClock, CalendarDays, Clock } from 'lucide-react';

import { useI18nStore, useT } from '../../i18n';
import { haptics } from '../../services/haptics';
import { MobileSelect } from '../SelectSheet';
import { DatePickerSheet } from './DatePickerSheet';
import { TimePickerSheet } from './TimePickerSheet';
import { describeOnce, fmtEta } from './cronFmt';

const two = (n: number): string => String(n).padStart(2, '0');
const HOUR = 3_600_000;

export function defaultOnceAt(now = Date.now()): number {
  const d = new Date(now + HOUR);
  d.setSeconds(0, 0);
  return d.getTime();
}

export interface OncePickerProps {
  value: number | undefined;
  after: 'disable' | 'delete';
  onChange: (ts: number) => void;
  onAfterChange: (after: 'disable' | 'delete') => void;
  warnPast?: boolean;
}

export function OncePicker({
  value,
  after,
  onChange,
  onAfterChange,
  warnPast = true,
}: OncePickerProps): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const isZh = locale === 'zh';

  const [dateOpen, setDateOpen] = useState(false);
  const [timeOpen, setTimeOpen] = useState(false);

  const now = Date.now();
  const cur = value ?? defaultOnceAt(now);
  const curDate = new Date(cur);
  const past = cur <= now;

  // 保持当前时分，替换日期
  const handlePickDay = (dayTs: number): void => {
    const d = new Date(dayTs);
    d.setHours(curDate.getHours(), curDate.getMinutes(), 0, 0);
    onChange(d.getTime());
  };

  // 保持当前日期，替换时分
  const handlePickTime = (hm: string): void => {
    const [h, m] = hm.split(':').map(Number);
    const d = new Date(cur);
    d.setHours(h ?? 9, m ?? 0, 0, 0);
    onChange(d.getTime());
  };

  // 快捷选项动作
  const pickQuick1h = (): void => {
    haptics.impact('light');
    onChange(defaultOnceAt(Date.now()));
  };

  const pickQuick3h = (): void => {
    haptics.impact('light');
    onChange(defaultOnceAt(Date.now() + 2 * HOUR));
  };

  const pickTomorrow9 = (): void => {
    haptics.impact('light');
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    onChange(d.getTime());
  };

  const pickTonight20 = (): void => {
    haptics.impact('light');
    const d = new Date();
    if (d.getHours() >= 20) {
      d.setDate(d.getDate() + 1);
    }
    d.setHours(20, 0, 0, 0);
    onChange(d.getTime());
  };

  const curDateLabel = useMemo(() => {
    const y = curDate.getFullYear();
    const mo = curDate.getMonth() + 1;
    const d = curDate.getDate();
    return isZh ? `${y}年${mo}月${d}日` : `${y}-${two(mo)}-${two(d)}`;
  }, [curDate, isZh]);

  const curTimeLabel = useMemo(() => {
    return `${two(curDate.getHours())}:${two(curDate.getMinutes())}`;
  }, [curDate]);

  const scheduleSummary = useMemo(() => {
    return describeOnce(cur, isZh ? 'zh' : 'en', now);
  }, [cur, isZh, now]);

  const etaLabel = useMemo(() => {
    return fmtEta(cur, now, isZh);
  }, [cur, now, isZh]);

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-bg p-3 shadow-xs">
      {/* 快捷预设 chips */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={pickQuick1h}
          className="rounded-lg bg-bg-panel px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          {isZh ? '1小时后' : 'In 1h'}
        </button>
        <button
          type="button"
          onClick={pickQuick3h}
          className="rounded-lg bg-bg-panel px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          {isZh ? '3小时后' : 'In 3h'}
        </button>
        <button
          type="button"
          onClick={pickTomorrow9}
          className="rounded-lg bg-bg-panel px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          {isZh ? '明早 9:00' : 'Tomorrow 9:00'}
        </button>
        <button
          type="button"
          onClick={pickTonight20}
          className="rounded-lg bg-bg-panel px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          {isZh ? '今晚 20:00' : 'Tonight 20:00'}
        </button>
      </div>

      {/* 日期与时间选择按钮组 */}
      <div className="flex items-center gap-2">
        {/* 日期卡片 */}
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setDateOpen(true);
          }}
          className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-xl border border-line bg-bg-input px-3 py-2.5 transition active:scale-[0.98] hover:border-accent"
        >
          <div className="flex min-w-0 items-center gap-2">
            <CalendarDays size={14} className="shrink-0 text-accent" />
            <span className="truncate font-mono text-[13px] font-medium text-ink">
              {curDateLabel}
            </span>
          </div>
          <span className="text-[11px] text-ink-faint">{isZh ? '修改' : 'Edit'}</span>
        </button>

        {/* 时间卡片 */}
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setTimeOpen(true);
          }}
          className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-xl border border-line bg-bg-input px-3 py-2.5 transition active:scale-[0.98] hover:border-accent"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Clock size={14} className="shrink-0 text-accent" />
            <span className="truncate font-mono text-[13px] font-medium text-ink">
              {curTimeLabel}
            </span>
          </div>
          <span className="text-[11px] text-ink-faint">{isZh ? '修改' : 'Edit'}</span>
        </button>
      </div>

      {/* 执行后操作 */}
      <MobileSelect
        title={isZh ? '执行后操作' : 'After Execution'}
        value={after}
        options={[
          {
            value: 'disable',
            label: isZh ? '执行后自动停用（保留记录）' : 'Auto-disable after run (keep record)',
          },
          {
            value: 'delete',
            label: isZh ? '执行后自动删除' : 'Auto-delete after run',
          },
        ]}
        onChange={(val) => onAfterChange(val === 'delete' ? 'delete' : 'disable')}
        className="w-full"
      />

      {/* 底部实时摘要 + 倒计时 / 过期警示 */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg bg-bg-panel/70 px-2.5 py-1.5 text-[11.5px]">
        <span className="flex items-center gap-1.5 text-ink font-medium">
          <CalendarClock size={12} className="shrink-0 text-accent" />
          {scheduleSummary}
        </span>
        {past ? (
          warnPast ? (
            <span className="font-medium text-err">
              {isZh ? '已过执行时间，请选择未来时刻' : 'Past time, please select future'}
            </span>
          ) : null
        ) : (
          <span className="font-mono text-ink-faint">
            {isZh ? `约 ${etaLabel}后执行` : `In ~${etaLabel}`}
          </span>
        )}
      </div>

      {/* 统一风格日期抽屉 */}
      <DatePickerSheet
        open={dateOpen}
        onClose={() => setDateOpen(false)}
        value={cur}
        onConfirm={handlePickDay}
      />

      {/* 统一风格时间抽屉 */}
      <TimePickerSheet
        open={timeOpen}
        onClose={() => setTimeOpen(false)}
        initial={curTimeLabel}
        onConfirm={handlePickTime}
      />
    </div>
  );
}
