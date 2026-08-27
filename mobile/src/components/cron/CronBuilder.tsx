/**
 * CronBuilder — 手机端定时任务「可视化 cron」配置器（桌面 CronBuilder 的移动端同构）。
 * 预设 chips（每天/工作日/每周/每月/每小时/每N分钟）+ 多时间点编辑 + 高级手写 cron。
 * 时间输入使用系统原生 time（移动端体验优先），其余布局/配色对齐桌面面板。
 */
import { useMemo, useState } from 'react';
import { CalendarClock, ChevronDown, Plus, X } from 'lucide-react';

import {
  cronsFromState,
  describeState,
  parseCronsToState,
  sortUniqTimes,
  validateCronExpr,
  type ScheduleBuilderState,
  type SchedulePreset,
} from './cronFmt';

const PRESETS: Array<{ id: SchedulePreset; label: string }> = [
  { id: 'daily', label: '每天' },
  { id: 'weekday', label: '工作日' },
  { id: 'weekly', label: '每周' },
  { id: 'monthly', label: '每月' },
  { id: 'hourly', label: '每小时' },
  { id: 'interval', label: '每N分钟' },
];

const WD = ['日', '一', '二', '三', '四', '五', '六'];

export function CronBuilder({ crons, onChange }: { crons: string[]; onChange: (crons: string[]) => void }): JSX.Element {
  const init = (): ScheduleBuilderState => parseCronsToState(crons);
  const [state, setState] = useState<ScheduleBuilderState>(init);
  const [rawTab, setRawTab] = useState<boolean>(() => init().preset === 'custom');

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

  const scheduleText = useMemo(() => describeState(rawTab ? { ...state, preset: 'custom', customRaw: crons.join('\n') } : state, 'zh'), [crons, rawTab, state]);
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

  return (
    <div className="space-y-2 rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
      {rawTab ? (
        <div className="space-y-2">
          <textarea
            value={crons.join('\n')}
            onChange={(e) => onChange(e.target.value.split(/\r?\n/))}
            rows={Math.max(2, Math.min(6, crons.length))}
            spellCheck={false}
            placeholder={'分 时 日 月 周（一行一条，例如 0 9 * * *）'}
            className="w-full resize-y rounded-lg border px-2.5 py-2 font-mono text-[12px] outline-none"
            style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
          />
          <div className="flex items-center gap-2">
            <span className={`text-[11px] ${allOk ? 'text-ok' : 'text-err'}`}>{allOk ? '表达式合法' : '表达式有误'}</span>
            <button
              onClick={backToVisual}
              className="ml-auto rounded-lg border px-2 py-1 text-[11px]"
              style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
            >
              可视化
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1">
            {PRESETS.map(({ id, label }) => (
              <button
                key={id}
                onClick={() => patch({ preset: id })}
                className="rounded-lg px-2.5 py-1 text-[12px] transition"
                style={{
                  background: state.preset === id ? 'var(--accent-soft)' : 'var(--bg-active)',
                  color: state.preset === id ? 'var(--accent)' : 'var(--ink-soft)',
                }}
              >
                {label}
              </button>
            ))}
            <button
              onClick={() => setRawTab(true)}
              className="ml-auto flex items-center gap-1 rounded-lg px-2 py-1 text-[11px]"
              style={{ color: 'var(--ink-faint)' }}
            >
              <code className="font-mono">高级</code>
              <ChevronDown size={11} className="-rotate-90 self-center" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {(state.preset === 'daily' || state.preset === 'weekday' || state.preset === 'weekly' || state.preset === 'monthly') && (
              <>
                <div className="flex flex-wrap items-center gap-1">
                  <span className="mr-1 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                    时间
                  </span>
                  {state.times.map((tm, i) => (
                    <span key={`${tm}-${i}`} className="flex items-center gap-0.5 rounded-md border" style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}>
                      <input
                        type="time"
                        value={tm}
                        onChange={(e) => updateTime(i, e.target.value)}
                        className="w-[74px] bg-transparent px-1.5 py-0.5 font-mono text-[12px] outline-none"
                        style={{ color: 'var(--ink)' }}
                      />
                      <button onClick={() => removeTime(tm)} className="rounded p-0.5 pr-1" style={{ color: 'var(--ink-faint)' }}>
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                  <button
                    onClick={addTime}
                    className="flex items-center gap-1 rounded-md border border-dashed px-1.5 py-0.5 text-[11.5px]"
                    style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}
                  >
                    <Plus size={10} /> 添加
                  </button>
                </div>
                {state.preset === 'weekly' && (
                  <div className="flex items-center gap-1.5 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                    <span>星期</span>
                    <div className="flex flex-wrap gap-1">
                      {[0, 1, 2, 3, 4, 5, 6].map((d) => {
                        const on = state.weekdays.includes(d);
                        return (
                          <button
                            key={d}
                            onClick={() => toggleWeekday(d)}
                            className="h-6 w-6 rounded-md text-[11px] transition"
                            style={{
                              background: on ? 'var(--accent)' : 'var(--bg-active)',
                              color: on ? '#fff' : 'var(--ink-soft)',
                            }}
                          >
                            {WD[d]}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                {state.preset === 'monthly' && (
                  <label className="flex items-baseline gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                    <span>每月</span>
                    <input
                      type="number"
                      min={1}
                      max={31}
                      value={state.dayOfMonth}
                      onChange={(e) => patch({ dayOfMonth: Number(e.target.value) })}
                      className="h-6 w-14 rounded-md border px-1 text-center font-mono text-[12px] outline-none"
                      style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                    />
                    <span>日</span>
                  </label>
                )}
              </>
            )}
            {state.preset === 'hourly' && (
              <label className="flex items-baseline gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                <span>每小时第</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  value={state.minuteOfHour}
                  onChange={(e) => patch({ minuteOfHour: Number(e.target.value) })}
                  className="h-6 w-14 rounded-md border px-1 text-center font-mono text-[12px] outline-none"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                />
                <span>分</span>
              </label>
            )}
            {state.preset === 'interval' && (
              <label className="flex items-baseline gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                <span>每</span>
                <input
                  type="number"
                  min={1}
                  max={59}
                  value={state.intervalMin}
                  onChange={(e) => patch({ intervalMin: Number(e.target.value) })}
                  className="h-6 w-14 rounded-md border px-1 text-center font-mono text-[12px] outline-none"
                  style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                />
                <span>分钟</span>
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-2.5 py-1.5 text-[11.5px]" style={{ background: 'var(--bg-active)' }}>
            <span className="flex items-center gap-1.5" style={{ color: 'var(--ink)' }}>
              <CalendarClock size={12} className="self-center" style={{ color: 'var(--ink-faint)' }} />
              {scheduleText}
            </span>
          </div>
        </>
      )}
    </div>
  );
}
