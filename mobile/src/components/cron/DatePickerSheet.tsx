/**
 * DatePickerSheet — 移动端统一风格的高质感日期选择抽屉。
 *
 * 彻底消除移动端浏览器原生的白底系统日期选择框（<input type="date"> / <input type="datetime-local">），
 * 采用 CyberSlots 统一的主题色板、通透底衬、月历网格与触觉反馈。
 */

import { useEffect, useMemo, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';

import { useBackIntercept } from '../../hooks/useBackIntercept';
import { useI18nStore, useT } from '../../i18n';
import { haptics } from '../../services/haptics';
import { Sheet } from '../Sheet';

const WD_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const WD_EN = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function sameDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

export interface DatePickerSheetProps {
  open: boolean;
  onClose: () => void;
  value: number;
  title?: string;
  onConfirm: (dayTs: number) => void;
  minDate?: number | null;
  portal?: boolean;
}

export function DatePickerSheet({
  open,
  onClose,
  value,
  title,
  onConfirm,
  minDate = startOfDay(Date.now()),
  portal = true,
}: DatePickerSheetProps): JSX.Element | null {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const isZh = locale === 'zh';

  const [selectedTs, setSelectedTs] = useState<number>(value);
  const [vy, setVy] = useState(() => new Date(value).getFullYear());
  const [vm, setVm] = useState(() => new Date(value).getMonth());

  const todayTs = useMemo(() => startOfDay(Date.now()), []);

  useEffect(() => {
    if (open) {
      setSelectedTs(value);
      const d = new Date(value);
      setVy(d.getFullYear());
      setVm(d.getMonth());
    }
  }, [open, value]);

  useBackIntercept(open, onClose, { modal: 'date-picker-sheet' });

  const shiftMonth = (delta: number): void => {
    haptics.impact('light');
    const d = new Date(vy, vm + delta, 1);
    setVy(d.getFullYear());
    setVm(d.getMonth());
  };

  const jumpToToday = (): void => {
    haptics.impact('light');
    const now = new Date();
    setVy(now.getFullYear());
    setVm(now.getMonth());
    setSelectedTs(now.getTime());
  };

  const handlePickDay = (ts: number): void => {
    haptics.impact('light');
    setSelectedTs(ts);
  };

  const handleConfirm = (): void => {
    haptics.impact('medium');
    onConfirm(selectedTs);
    onClose();
  };

  // 月历网格计算
  const firstDow = new Date(vy, vm, 1).getDay();
  const daysInMonth = new Date(vy, vm + 1, 0).getDate();
  const wd = isZh ? WD_ZH : WD_EN;

  const curSelectedDate = new Date(selectedTs);
  const selectedLabel = isZh
    ? `${curSelectedDate.getFullYear()}年${curSelectedDate.getMonth() + 1}月${curSelectedDate.getDate()}日`
    : curSelectedDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

  const isSelectedToday = sameDay(selectedTs, todayTs);

  const defaultTitle = isZh ? '选择日期' : 'Select Date';

  return (
    <Sheet open={open} onClose={onClose} dock portal={portal} dismissable cardClassName="p-4">
      {/* 头部标题与关闭按钮 */}
      <div className="mb-3 flex items-center justify-between border-b border-line pb-2.5">
        <span className="flex items-center gap-1.5 text-[14px] font-semibold text-ink">
          <CalendarDays size={15} className="text-accent" />
          {title || defaultTitle}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label={t('close')}
        >
          <X size={16} />
        </button>
      </div>

      {/* 选中日期大字预览卡片 */}
      <div className="mb-3 flex items-center justify-between rounded-2xl bg-bg-panel/50 px-3.5 py-2.5">
        <div>
          <div className="text-[11px] font-medium text-ink-faint">
            {isZh ? '已选日期' : 'Selected Date'}
          </div>
          <div className="flex items-baseline gap-1.5 font-mono text-[16px] font-bold text-ink">
            {selectedLabel}
            {isSelectedToday && (
              <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium text-accent">
                {isZh ? '今天' : 'Today'}
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={jumpToToday}
          className="rounded-lg border border-line bg-bg px-2.5 py-1 text-[11.5px] font-medium text-ink-soft transition active:scale-95 hover:text-ink"
        >
          {isZh ? '回今天' : 'Today'}
        </button>
      </div>

      {/* 月份导航 */}
      <div className="mb-2 flex items-center justify-between px-1">
        <button
          type="button"
          onClick={() => shiftMonth(-1)}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
        >
          <ChevronLeft size={16} />
        </button>
        <span className="text-[14px] font-semibold text-ink">
          {isZh ? `${vy}年 ${vm + 1}月` : `${new Date(vy, vm, 1).toLocaleString('en-US', { month: 'short' })} ${vy}`}
        </span>
        <button
          type="button"
          onClick={() => shiftMonth(1)}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
        >
          <ChevronRight size={16} />
        </button>
      </div>

      {/* 星期表头 */}
      <div className="mb-1 grid grid-cols-7 text-center">
        {wd.map((w, idx) => (
          <span
            key={w}
            className={`py-1 text-[11px] font-medium ${idx === 0 || idx === 6 ? 'text-ink-faint/60' : 'text-ink-faint'}`}
          >
            {w}
          </span>
        ))}
      </div>

      {/* 日历网格 */}
      <div className="mb-4 grid grid-cols-7 gap-1">
        {Array.from({ length: firstDow }).map((_, i) => (
          <span key={`blank-${i}`} className="h-10" />
        ))}
        {Array.from({ length: daysInMonth }).map((_, i) => {
          const day = i + 1;
          const ts = new Date(vy, vm, day).getTime();
          const disabled = minDate != null && ts < minDate;
          const selected = sameDay(ts, selectedTs);
          const isToday = sameDay(ts, todayTs);

          return (
            <button
              key={`day-${day}`}
              type="button"
              disabled={disabled}
              onClick={() => handlePickDay(ts)}
              className={`flex h-10 w-full items-center justify-center rounded-xl font-mono text-[13px] transition ${
                selected
                  ? 'bg-accent font-bold text-white shadow-xs'
                  : disabled
                    ? 'cursor-not-allowed text-ink-faint/25'
                    : `text-ink hover:bg-bg-hover active:scale-95 ${
                        isToday ? 'ring-1 ring-accent font-semibold text-accent' : ''
                      }`
              }`}
            >
              {day}
            </button>
          );
        })}
      </div>

      {/* 底部确定大按钮 */}
      <button
        type="button"
        onClick={handleConfirm}
        className="flex h-10 w-full items-center justify-center rounded-xl bg-accent text-[13px] font-semibold text-white shadow-sm transition hover:opacity-95 active:scale-[0.98]"
      >
        {t('confirm')}
      </button>
    </Sheet>
  );
}
