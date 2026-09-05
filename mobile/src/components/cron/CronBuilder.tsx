/**
 * CronBuilder — 手机端定时任务「可视化 cron」配置器
 */
import { useMemo, useState } from 'react';
import { CalendarClock, ChevronDown, Clock, Plus, X } from 'lucide-react';
import { TimePickerSheet } from './TimePickerSheet';
import { haptics } from '../../services/haptics';

import {
  cronsFromState,
  describeState,
  parseCronsToState,
  sortUniqTimes,
  validateCronExpr,
  type ScheduleBuilderState,
  type SchedulePreset,
} from './cronFmt';
import { useT, useI18nStore } from '../../i18n';

const PRESET_LABELS: Record<SchedulePreset, { zh: string; en: string }> = {
  daily: { zh: '每天', en: 'Daily' },
  weekday: { zh: '工作日', en: 'Weekdays' },
  weekly: { zh: '每周', en: 'Weekly' },
  monthly: { zh: '每月', en: 'Monthly' },
  hourly: { zh: '每小时', en: 'Hourly' },
  interval: { zh: '每N分钟', en: 'Every N min' },
  custom: { zh: '自定义', en: 'Custom' },
};

const WD_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const WD_EN = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

export function CronBuilder({ crons, onChange }: { crons: string[]; onChange: (crons: string[]) => void }): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const isZh = locale === 'zh';
  const init = (): ScheduleBuilderState => parseCronsToState(crons);
  const [state, setState] = useState<ScheduleBuilderState>(init);
  const [rawTab, setRawTab] = useState<boolean>(() => init().preset === 'custom');
  const [editingTimeIdx, setEditingTimeIdx] = useState<number | null>(null);
  const patch = (p: Partial<ScheduleBuilderState>): void => {
    const next = { ...state, ...p };
    setState(next);
    onChange(cronsFromState(next));
  };

  const backToVisual = (): void => {
    const s = parseCronsToState(crons);
    setState(s);
    setRawTab(s.preset === 'custom');
  };

  const scheduleText = useMemo(() => describeState(rawTab ? { ...state, preset: 'custom', customRaw: crons.join('\n') } : state, isZh ? 'zh' : 'en'), [crons, rawTab, state, isZh]);
  const allOk = useMemo(() => {
    const lines = (rawTab ? crons : cronsFromState(state)).map((c) => c.trim()).filter(Boolean);
    return lines.length > 0 && lines.every(validateCronExpr);
  }, [crons, rawTab, state]);

  const toggleWeekday = (d: number): void => {
    const on = state.weekdays.includes(d);
    patch({ weekdays: on ? state.weekdays.filter((x) => x !== d) : [...state.weekdays, d] });
  };

  const updateTime = (i: number, v: string): void => {
    const next = [...state.times];
    next[i] = v;
    patch({ times: sortUniqTimes(next) });
  };
  const addTime = (): void => {
    const base = state.times[0] ?? '09:00';
    const next = sortUniqTimes([...state.times, base]);
    patch({ times: next });
  };
  const removeTime = (time: string): void => {
    const next = state.times.filter((x) => x !== time);
    patch({ times: next.length ? next : ['09:00'] });
  };

  const presetsList: SchedulePreset[] = ['daily', 'weekday', 'weekly', 'monthly', 'hourly', 'interval'];

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-bg p-3 shadow-sm">
      {rawTab ? (
        <div className="space-y-2">
          <textarea
            value={crons.join('\n')}
            onChange={(e) => onChange(e.target.value.split(/\r?\n/))}
            rows={Math.max(2, Math.min(6, crons.length))}
            spellCheck={false}
            placeholder={isZh ? '分 时 日 月 周（例如 0 9 * * *）' : 'min hour day month weekday (e.g. 0 9 * * *)'}
            className="w-full resize-y rounded-lg border border-line bg-bg-input px-2.5 py-2 font-mono text-[12px] text-ink outline-none"
          />
          <div className="flex items-center gap-2">
            <span className={`text-[11px] font-medium ${allOk ? 'text-ok' : 'text-err'}`}>
              {allOk ? (isZh ? '表达式合法' : 'Valid Expression') : (isZh ? '表达式有误' : 'Invalid Expression')}
            </span>
            <button
              onClick={backToVisual}
              className="ml-auto rounded-lg border border-line px-2 py-1 text-[11px] text-ink-soft hover:bg-bg-hover"
            >
              {isZh ? '可视化配置' : 'Visual Builder'}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1">
            {presetsList.map((id) => (
              <button
                key={id}
                onClick={() => patch({ preset: id })}
                className="rounded-lg px-2.5 py-1 text-[12px] transition active:scale-95"
                style={{
                  background: state.preset === id ? 'var(--accent-soft)' : 'var(--bg-panel)',
                  color: state.preset === id ? 'var(--accent)' : 'var(--ink-soft)',
                  fontWeight: state.preset === id ? 500 : 400,
                }}
              >
                {PRESET_LABELS[id][isZh ? 'zh' : 'en']}
              </button>
            ))}
            <button
              onClick={() => setRawTab(true)}
              className="ml-auto flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-ink-faint hover:text-ink-soft"
            >
              <code className="font-mono">{isZh ? '高级' : 'Raw'}</code>
              <ChevronDown size={11} className="-rotate-90 self-center" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1">
            {(state.preset === 'daily' || state.preset === 'weekday' || state.preset === 'weekly' || state.preset === 'monthly') && (
              <>
                <div className="flex flex-wrap items-center gap-1">
                  <span className="mr-1 text-[12px] text-ink-faint">
                    {isZh ? '时间' : 'Time'}
                  </span>
                  {state.times.map((tm, i) => (
                    <span key={`${tm}-${i}`} className="flex items-center gap-0.5 rounded-md border border-line bg-bg-input shadow-xs">
                      <button
                        type="button"
                        onClick={() => {
                          haptics.impact('light');
                          setEditingTimeIdx(i);
                        }}
                        className="flex items-center gap-1 px-2 py-0.5 font-mono text-[12px] text-ink transition active:scale-95 hover:text-accent"
                      >
                        <Clock size={11} className="text-accent" />
                        {tm}
                      </button>
                      <button
                        type="button"
                        onClick={() => removeTime(tm)}
                        className="rounded p-0.5 pr-1 text-ink-faint transition hover:text-err active:scale-90"
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    onClick={addTime}
                    className="flex items-center gap-1 rounded-md border border-dashed border-line px-1.5 py-0.5 text-[11.5px] text-ink-faint hover:text-ink-soft"
                  >
                    <Plus size={10} /> {isZh ? '添加' : 'Add'}
                  </button>
                </div>
                {state.preset === 'weekly' && (
                  <div className="flex items-center gap-1.5 text-[12px] text-ink-faint">
                    <span>{isZh ? '星期' : 'Day'}</span>
                    <div className="flex flex-wrap gap-1">
                      {[0, 1, 2, 3, 4, 5, 6].map((d) => {
                        const on = state.weekdays.includes(d);
                        return (
                          <button
                            key={d}
                            onClick={() => toggleWeekday(d)}
                            className="h-6 w-6 rounded-md text-[11px] font-medium transition active:scale-95"
                            style={{
                              background: on ? 'var(--accent)' : 'var(--bg-panel)',
                              color: on ? '#fff' : 'var(--ink-soft)',
                            }}
                          >
                            {isZh ? WD_ZH[d] : WD_EN[d]}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                {state.preset === 'monthly' && (
                  <label className="flex items-baseline gap-2 text-[12px] text-ink-faint">
                    <span>{isZh ? '每月' : 'Day'}</span>
                    <input
                      type="number"
                      min={1}
                      max={31}
                      value={state.dayOfMonth}
                      onChange={(e) => patch({ dayOfMonth: Number(e.target.value) })}
                      className="h-6 w-14 rounded-md border border-line bg-bg-input px-1 text-center font-mono text-[12px] text-ink outline-none"
                    />
                    <span>{isZh ? '日' : 'of month'}</span>
                  </label>
                )}
              </>
            )}
            {state.preset === 'hourly' && (
              <label className="flex items-baseline gap-2 text-[12px] text-ink-faint">
                <span>{isZh ? '每小时第' : 'Minute'}</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  value={state.minuteOfHour}
                  onChange={(e) => patch({ minuteOfHour: Number(e.target.value) })}
                  className="h-6 w-14 rounded-md border border-line bg-bg-input px-1 text-center font-mono text-[12px] text-ink outline-none"
                />
                <span>{isZh ? '分' : 'past hour'}</span>
              </label>
            )}
            {state.preset === 'interval' && (
              <label className="flex items-baseline gap-2 text-[12px] text-ink-faint">
                <span>{isZh ? '每' : 'Every'}</span>
                <input
                  type="number"
                  min={1}
                  max={59}
                  value={state.intervalMin}
                  onChange={(e) => patch({ intervalMin: Number(e.target.value) })}
                  className="h-6 w-14 rounded-md border border-line bg-bg-input px-1 text-center font-mono text-[12px] text-ink outline-none"
                />
                <span>{isZh ? '分钟' : 'minutes'}</span>
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-bg-panel px-2.5 py-1.5 text-[11.5px]">
            <span className="flex items-center gap-1.5 text-ink">
              <CalendarClock size={12} className="self-center text-ink-faint" />
              {scheduleText}
            </span>
          </div>

          <TimePickerSheet
            open={editingTimeIdx !== null}
            onClose={() => setEditingTimeIdx(null)}
            initial={editingTimeIdx !== null ? state.times[editingTimeIdx] : '09:00'}
            onConfirm={(nextTime) => {
              if (editingTimeIdx !== null) {
                updateTime(editingTimeIdx, nextTime);
              }
            }}
          />
        </>
      )}
    </div>
  );
}
