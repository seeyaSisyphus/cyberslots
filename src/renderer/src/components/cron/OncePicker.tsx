/**
 * OncePicker — 一次性任务的「执行时间」选择器：快捷 chips（1 小时后 /
 * 3 小时后 / 明早 9:00）+ 主题化迷你月历（过去日期禁用，替代原生
 * <input type="date"> 的 OS 绘制弹层）+ 复用 TimePanel 选时分 +
 * 「执行后」去向（自动停用留档 / 自动删除）。底部实时摘要
 * （describeOnce + 倒计时 / 过期警示）。
 *
 * 受控组件：value 为毫秒时间戳（外部真源 CronTask.onceAt），本组件把
 * 用户操作实时转成新时间戳经 onChange 回写。
 */

import { useState } from 'react';
import { CalendarClock, CalendarDays, ChevronLeft, ChevronRight, Clock } from 'lucide-react';

import { useT } from '../../i18n';
import { fmtEta } from '../mission/cronNext';
import { TimePanel } from './TimePicker';
import { describeOnce } from './cronFmt';
import { Tip } from '../Tip';

const two = (n: number): string => String(n).padStart(2, '0');

const WD_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const WD_EN = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

const HOUR = 3_600_000;

/** 默认执行时间：当前 +1 小时（秒/毫秒归零对齐整分）。 */
export function defaultOnceAt(now = Date.now()): number {
  const d = new Date(now + HOUR);
  d.setSeconds(0, 0);
  return d.getTime();
}

function sameDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

export function OncePicker({
  value,
  after,
  onChange,
  onAfterChange,
  lang,
  warnPast = true,
}: {
  value: number | undefined;
  after: 'disable' | 'delete';
  onChange: (ts: number) => void;
  onAfterChange: (a: 'disable' | 'delete') => void;
  lang: 'zh' | 'en';
  /** 过期时间是否给警示（编辑已触发的停用任务时是历史时刻，不算误配）。 */
  warnPast?: boolean;
}): JSX.Element {
  const t = useT();
  const now = Date.now();
  const cur = value ?? defaultOnceAt(now);
  const curDate = new Date(cur);
  const [panel, setPanel] = useState<'date' | 'time' | null>(null);
  const past = cur <= now;

  /** 保持当前时/分，替换日期部分。 */
  const setDay = (dayTs: number): void => {
    const d = new Date(dayTs);
    d.setHours(curDate.getHours(), curDate.getMinutes(), 0, 0);
    onChange(d.getTime());
  };
  /** 保持当前日期，替换时/分。 */
  const setTime = (hm: string): void => {
    const [h, m] = hm.split(':').map(Number);
    const d = new Date(cur);
    d.setHours(h ?? 9, m ?? 0, 0, 0);
    onChange(d.getTime());
  };
  const tomorrow9 = (): void => {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    onChange(d.getTime());
  };

  return (
    <div className="space-y-2 rounded-xl border border-line bg-bg-panel/50 p-3">
      {/* 快捷 chips */}
      <div className="flex flex-wrap items-center gap-1">
        <button
          onClick={() => onChange(defaultOnceAt(now))}
          className="rounded-lg bg-bg-hover px-2.5 py-1 text-[12px] text-ink-soft transition hover:text-ink"
        >
          {t('cronOnceQuick1h')}
        </button>
        <button
          onClick={() => onChange(defaultOnceAt(now + 2 * HOUR))}
          className="rounded-lg bg-bg-hover px-2.5 py-1 text-[12px] text-ink-soft transition hover:text-ink"
        >
          {t('cronOnceQuick3h')}
        </button>
        <button
          onClick={tomorrow9}
          className="rounded-lg bg-bg-hover px-2.5 py-1 text-[12px] text-ink-soft transition hover:text-ink"
        >
          {t('cronOnceTmr9')}
        </button>
      </div>

      {/* 日期 + 时间选择 */}
      <div className="relative flex flex-wrap items-center gap-2">
        <Tip content={t('cronOncePickDate')}>
          <button
            onClick={() => setPanel(panel === 'date' ? null : 'date')}
            className="flex items-center gap-1.5 rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] text-ink transition hover:border-accent hover:text-ink"
          >
            <CalendarDays size={11} className="text-ink-faint" />
            {curDate.getFullYear()}-{two(curDate.getMonth() + 1)}-{two(curDate.getDate())}
          </button>
        </Tip>
        <Tip content={t('cronOncePickTime')}>
          <button
            onClick={() => setPanel(panel === 'time' ? null : 'time')}
            className="flex items-center gap-1.5 rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] text-ink transition hover:border-accent hover:text-ink"
          >
            <Clock size={11} className="text-ink-faint" />
            {two(curDate.getHours())}:{two(curDate.getMinutes())}
          </button>
        </Tip>
        <label className="ml-auto flex items-center gap-1.5 text-[12px] text-ink-faint">
          <span className="shrink-0">{t('cronOnceAfter')}</span>
          <select
            value={after}
            onChange={(e) => onAfterChange(e.target.value === 'delete' ? 'delete' : 'disable')}
            className="rounded-lg border border-line bg-bg-input px-1.5 py-1 text-[12px] text-ink outline-none focus:border-accent"
          >
            <option value="disable">{t('cronOnceAfterDisable')}</option>
            <option value="delete">{t('cronOnceAfterDelete')}</option>
          </select>
        </label>
        {panel === 'date' && (
          <DatePanel value={cur} lang={lang} onPick={(ts) => { setDay(ts); setPanel(null); }} onClose={() => setPanel(null)} />
        )}
        {panel === 'time' && (
          <TimePanel initial={`${two(curDate.getHours())}:${two(curDate.getMinutes())}`} onConfirm={(hm) => { setTime(hm); setPanel(null); }} onClose={() => setPanel(null)} />
        )}
      </div>

      {/* 摘要 + 倒计时 / 过期警示 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-bg-hover/50 px-2.5 py-1.5 text-[11.5px]">
        <span className="flex items-center gap-1.5 text-ink">
          <CalendarClock size={12} className="self-center text-ink-faint" />
          {describeOnce(cur, lang, now)}
        </span>
        {past ? (
          warnPast ? <span className="text-warn">{t('cronOncePast')}</span> : null
        ) : (
          <span className="text-ink-faint">{t('cronOnceEta', { eta: fmtEta(cur, now) })}</span>
        )}
      </div>
    </div>
  );
}

/** 主题化迷你月历：月导航 + 周日格，过去日期禁用，今日高亮圈。 */
function DatePanel({
  value,
  lang,
  onPick,
  onClose,
}: {
  value: number;
  lang: 'zh' | 'en';
  onPick: (dayTs: number) => void;
  onClose: () => void;
}): JSX.Element {
  const init = new Date(value);
  const [vy, setVy] = useState(init.getFullYear());
  const [vm, setVm] = useState(init.getMonth());
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayTs = today.getTime();

  const shiftMonth = (delta: number): void => {
    const d = new Date(vy, vm + delta, 1);
    setVy(d.getFullYear());
    setVm(d.getMonth());
  };

  // 月历格：当月 1 号的星期偏移（周日=0）+ 当月天数。
  const firstDow = new Date(vy, vm, 1).getDay();
  const daysInMonth = new Date(vy, vm + 1, 0).getDate();
  const wd = lang === 'zh' ? WD_ZH : WD_EN;

  return (
    <>
      <div className="fixed inset-0 z-10" onClick={onClose} />
      <div className="absolute bottom-8 left-0 z-20 w-60 rounded-xl border border-line bg-bg-panel p-2.5 shadow-lg">
        <div className="mb-1.5 flex items-center justify-between">
          <button
            onClick={() => shiftMonth(-1)}
            className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <ChevronLeft size={13} />
          </button>
          <span className="text-[12.5px] font-medium text-ink">
            {lang === 'zh' ? `${vy}年${vm + 1}月` : `${new Date(vy, vm, 1).toLocaleString('en-US', { month: 'short' })} ${vy}`}
          </span>
          <button
            onClick={() => shiftMonth(1)}
            className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <ChevronRight size={13} />
          </button>
        </div>
        <div className="grid grid-cols-7 gap-0.5 text-center">
          {wd.map((w) => (
            <span key={w} className="py-0.5 text-[10px] text-ink-faint">
              {w}
            </span>
          ))}
          {Array.from({ length: firstDow }).map((_, i) => (
            <span key={`b${i}`} />
          ))}
          {Array.from({ length: daysInMonth }).map((_, i) => {
            const day = i + 1;
            const ts = new Date(vy, vm, day).getTime();
            const disabled = ts < todayTs;
            const selected = sameDay(ts, value);
            const isToday = ts === todayTs;
            return (
              <button
                key={day}
                disabled={disabled}
                onClick={() => onPick(ts)}
                className={`flex h-7 items-center justify-center rounded-md text-[12px] transition ${
                  selected
                    ? 'bg-accent font-semibold text-white'
                    : disabled
                      ? 'cursor-not-allowed text-ink-faint/40'
                      : `text-ink-soft hover:bg-bg-hover hover:text-ink ${isToday ? 'ring-1 ring-accent' : ''}`
                }`}
              >
                {day}
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
