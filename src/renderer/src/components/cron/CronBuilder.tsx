/**
 * CronBuilder — 定时任务「可视化 cron」配置器（替代手填 cron 表达式）。
 * 预设 chips（每天/工作日/每周/每月/每小时/每N分钟）+ 场景化控件。
 * 每天/工作日/每周/每月 可配置「多个时间点」（各时间点生成一条 cron，
 * 任一命中触发）；时间点用主题化 TimePanel 选择，不再用原生 time 弹层。
 * 底部实时显示「计划摘要 + 下次运行」；「高级 · 手写 cron」切到多行原文
 * （一行一条）编辑。
 *
 * 受控组件：crons 为外部真源（存于 CronTask.crons，旧任务回落 cron），
 * 本组件把用户操作实时转成 5 段 cron 列表经 onChange 回写。
 * 解析/序列化/摘要纯函数见 ./cronFmt。
 */

import { useMemo, useState } from 'react';
import { CalendarClock, ChevronDown, Minus, Plus, X } from 'lucide-react';

import { useT, type MsgKey } from '../../i18n';
import { nextRunAtAny } from '../mission/cronNext';
import { TimePanel } from './TimePicker';
import { Tip } from '../Tip';
import {
  cronsFromState,
  describeState,
  parseCronsToState,
  sortUniqTimes,
  validateCronExpr,
  type ScheduleBuilderState,
} from './cronFmt';

const PRESET_KEYS: Array<{ id: ScheduleBuilderState['preset']; key: MsgKey }> = [
  { id: 'daily', key: 'cronPresetDaily' },
  { id: 'weekday', key: 'cronPresetWeekday' },
  { id: 'weekly', key: 'cronPresetWeekly' },
  { id: 'monthly', key: 'cronPresetMonthly' },
  { id: 'hourly', key: 'cronPresetHourly' },
  { id: 'interval', key: 'cronPresetInterval' },
];

const WD_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const WD_EN = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

function NumberInput({
  value,
  min,
  max,
  onChange,
  title,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
  title: string;
}): JSX.Element {
  return (
    <div className="flex items-center gap-0.5">
      <Tip content={`${title} -`}>
        <button
          onClick={() => onChange(Math.max(min, value - 1))}
          className="flex h-6 w-6 items-center justify-center rounded-md border border-line bg-bg-hover text-ink-soft hover:text-ink"
        >
          <Minus size={11} />
        </button>
      </Tip>
      <Tip content={title}>
        <input
          type="number"
          value={value}
          min={min}
          max={max}
          onChange={(e) => onChange(Number(e.target.value))}
          onBlur={(e) => {
            const n = Number(e.target.value);
            onChange(Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : min);
          }}
          className="h-6 w-14 rounded-md border border-line bg-bg-input text-center font-mono text-[12px] outline-none focus:border-accent"
        />
      </Tip>
      <Tip content={`${title} +`}>
        <button
          onClick={() => onChange(Math.min(max, value + 1))}
          className="flex h-6 w-6 items-center justify-center rounded-md border border-line bg-bg-hover text-ink-soft hover:text-ink"
        >
          <Plus size={11} />
        </button>
      </Tip>
    </div>
  );
}

export function CronBuilder({
  crons,
  onChange,
  lang,
}: {
  crons: string[];
  onChange: (crons: string[]) => void;
  lang: 'zh' | 'en';
}): JSX.Element {
  const t = useT();
  // 挂载时把已有 crons 尽力分类回可视化态；无法识别（custom）默认进手写模式。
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

  // 下次运行（与主进程同一匹配逻辑，mission/cronNext.ts；多时间点任取其最早）。
  const next = useMemo(
    () => nextRunAtAny(rawTab ? crons : cronsFromState(state), Date.now()),
    [crons, state, rawTab],
  );
  const nextLabel = useMemo(() => {
    if (next === null) return t('cronNeverRuns');
    return new Date(next).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  }, [next, t, lang]);

  const toggleWeekday = (d: number): void => {
    const on = state.weekdays.includes(d);
    patch({ weekdays: on ? state.weekdays.filter((x) => x !== d) : [...state.weekdays, d] });
  };

  /** 多时间点：时间点 chips（点击可改）+ 主题化添加面板。 */
  const atTimeControls = (): JSX.Element => (
    <TimeChips times={state.times} onChange={(times) => patch({ times })} />
  );

  return (
    <div className="space-y-2 rounded-xl border border-line bg-bg-panel/50 p-3">
      {rawTab ? (
        <RawEditor crons={crons} onChange={onChange} onBack={backToVisual} />
      ) : (
        <>
          {/* 预设 chips */}
          <div className="flex flex-wrap items-center gap-1">
            {PRESET_KEYS.map(({ id, key }) => (
              <button
                key={id}
                onClick={() => patch({ preset: id })}
                className={`rounded-lg px-2.5 py-1 text-[12px] transition ${
                  state.preset === id ? 'bg-accent-soft font-medium text-accent' : 'bg-bg-hover text-ink-soft hover:text-ink'
                }`}
              >
                {t(key)}
              </button>
            ))}
            <Tip content={t('cronAdvancedToggle')}>
              <button
                onClick={() => setRawTab(true)}
                className="ml-auto flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <code className="font-mono">{t('cronAdvancedToggle')}</code>
                <ChevronDown size={11} className="-rotate-90 self-center" />
              </button>
            </Tip>
          </div>

          {/* 场景化控件 */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {(state.preset === 'daily' || state.preset === 'weekday' || state.preset === 'weekly' || state.preset === 'monthly') && (
              <>
                {atTimeControls()}
                {state.preset === 'weekly' && (
                  <label className="flex items-center gap-1.5 text-[12px] text-ink-faint">
                    <span className="shrink-0">{t('cronPickWeekdays')}</span>
                    <div className="flex flex-wrap gap-1">
                      {[0, 1, 2, 3, 4, 5, 6].map((d) => {
                        const on = state.weekdays.includes(d);
                        return (
                          <Tip content={lang === 'zh' ? '周' + WD_ZH[d] : WD_EN[d]}>
                            <button
                              key={d}
                              onClick={() => toggleWeekday(d)}
                              className={`h-6 w-6 rounded-md text-[11px] transition ${
                                on ? 'bg-accent font-medium text-white' : 'bg-bg-hover text-ink-soft hover:text-ink'
                              }`}
                            >
                              {lang === 'zh' ? WD_ZH[d] : WD_EN[d]}
                            </button>
                          </Tip>
                        );
                      })}
                    </div>
                  </label>
                )}
                {state.preset === 'monthly' && (
                  <label className="flex items-baseline gap-2 text-[12px] text-ink-faint">
                    <span className="shrink-0">{t('cronDayOfMonth')}</span>
                    <NumberInput value={state.dayOfMonth} min={1} max={31} onChange={(n) => patch({ dayOfMonth: n })} title={t('cronDayOfMonth')} />
                  </label>
                )}
              </>
            )}
            {state.preset === 'hourly' && (
              <label className="flex items-baseline gap-2 text-[12px] text-ink-faint">
                <span className="shrink-0">{t('cronMinuteOfHour')}</span>
                <NumberInput value={state.minuteOfHour} min={0} max={59} onChange={(n) => patch({ minuteOfHour: n })} title={t('cronMinuteOfHour')} />
              </label>
            )}
            {state.preset === 'interval' && (
              <label className="flex items-baseline gap-2 text-[12px] text-ink-faint">
                <span className="shrink-0">{t('cronEveryMinutes')}</span>
                <NumberInput value={state.intervalMin} min={1} max={59} onChange={(n) => patch({ intervalMin: n })} title={t('cronEveryMinutes')} />
              </label>
            )}
          </div>

          {/* 摘要 + 下次运行 */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-bg-hover/50 px-2.5 py-1.5 text-[11.5px]">
            <span className="flex items-center gap-1.5 text-ink">
              <CalendarClock size={12} className="self-center text-ink-faint" />
              {describeState(state, lang)}
            </span>
            <span className={`flex items-center gap-1 ${next === null ? 'text-warn' : 'text-ink-faint'}`}>
              <span>{t('cronNextRun')}</span>
              <span className={`font-medium ${next === null ? '' : 'text-ink-soft'}`}>{nextLabel}</span>
            </span>
          </div>
        </>
      )}
    </div>
  );
}

/** 时间点 chips 行：「HH:MM（点击可改）· ×」列表 + 「+ 添加时间点」。
 *  点时间本身打开主题化 TimePanel 原地修改；× 移除。 */
function TimeChips({
  times,
  onChange,
}: {
  times: string[];
  onChange: (times: string[]) => void;
}): JSX.Element {
  const t = useT();
  // panel: null=关闭；-1=新增；>=0=编辑对应下标时间点。
  const [panel, setPanel] = useState<number | null>(null);
  const remove = (time: string): void => {
    const next = times.filter((x) => x !== time);
    onChange(next.length ? next : ['09:00']);
  };
  const confirm = (time: string): void => {
    if (panel === null) return;
    const next =
      panel === -1
        ? sortUniqTimes([...times, time])
        : sortUniqTimes(times.map((x, i) => (i === panel ? time : x)));
    onChange(next);
    setPanel(null);
  };
  const prefill = panel === null ? '09:00' : panel === -1 ? times[0] ?? '09:00' : times[panel] ?? '09:00';
  return (
    <div className="relative">
      <span className="mr-1.5 align-middle text-[12px] text-ink-faint">{t('cronAtTime')}</span>
      <span className="inline-flex flex-wrap items-center gap-1">
        {times.map((tm, i) => (
          <span
            key={tm}
            className="flex items-center gap-0.5 rounded-md border border-line bg-bg-input"
          >
            <Tip content={t('cronEditTime')}>
              <button
                onClick={() => setPanel(i)}
                className="px-1.5 py-0.5 font-mono text-[12px] text-ink transition hover:text-accent"
              >
                {tm}
              </button>
            </Tip>
            <Tip content={t('removeTime')}>
              <button
                onClick={() => remove(tm)}
                className="rounded p-0.5 pr-1 text-ink-faint transition hover:text-err"
              >
                <X size={10} />
              </button>
            </Tip>
          </span>
        ))}
        <button
          onClick={() => setPanel(-1)}
          className="flex items-center gap-1 rounded-md border border-dashed border-line px-1.5 py-0.5 text-[11.5px] text-ink-faint transition hover:border-accent hover:text-ink"
        >
          <Plus size={10} className="translate-y-[0.5px] self-center" />
          {t('cronAddTime')}
        </button>
      </span>
      {panel !== null && (
        <TimePanel
          initial={prefill}
          onConfirm={confirm}
          onClose={() => setPanel(null)}
        />
      )}
    </div>
  );
}

/** 手写 cron 原文编辑（多行，一行一条；旧任务无法分类的表达式自动落到此模式）。 */
function RawEditor({
  crons,
  onChange,
  onBack,
}: {
  crons: string[];
  onChange: (crons: string[]) => void;
  onBack: () => void;
}): JSX.Element {
  const t = useT();
  const lines = crons.length ? crons : [''];
  const nonEmpty = lines.filter((c) => c.trim());
  const allOk = nonEmpty.length > 0 && nonEmpty.every(validateCronExpr);
  return (
    <div className="space-y-2">
      <textarea
        value={lines.join('\n')}
        onChange={(e) => onChange(e.target.value.split(/\r?\n/))}
        rows={Math.max(2, Math.min(6, lines.length))}
        spellCheck={false}
        placeholder={t('cronCustomPlaceholder')}
        className="w-full resize-y rounded-md border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] outline-none focus:border-accent"
      />
      <div className="flex items-center gap-2">
        <span className={`text-[11px] ${allOk ? 'text-ok' : 'text-err'}`}>
          {allOk ? t('cronRawOk') : t('cronInvalidCron')}
        </span>
        <Tip content={t('cronBasicToggle')}>
          <button
            onClick={onBack}
            className="ml-auto rounded-md border border-line px-2 py-1 text-[11px] text-ink-soft hover:bg-bg-hover"
          >
            {t('cronBasicToggle')}
          </button>
        </Tip>
      </div>
    </div>
  );
}
