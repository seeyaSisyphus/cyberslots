/**
 * cronFmt — 手机端定时任务「可视化 cron」纯函数（桌面 cron/cronFmt.ts 的精简同构）。
 * 只保留手机新建/编辑需要的解析、序列化、人话摘要与本地校验；文案固定中文。
 */

export type SchedulePreset = 'daily' | 'weekday' | 'weekly' | 'monthly' | 'hourly' | 'interval' | 'custom';

export interface ScheduleBuilderState {
  preset: SchedulePreset;
  times: string[];
  weekdays: number[];
  dayOfMonth: number;
  minuteOfHour: number;
  intervalMin: number;
  customRaw: string;
}

export const DEFAULT_SCHEDULE: ScheduleBuilderState = {
  preset: 'daily',
  times: ['09:00'],
  weekdays: [1, 3, 5],
  dayOfMonth: 1,
  minuteOfHour: 0,
  intervalMin: 30,
  customRaw: '',
};

const WD_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const WD_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.round(n)));
const two = (n: number): string => String(n).padStart(2, '0');

function splitTime(time: string): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return [9, 0];
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return [h >= 0 && h <= 23 ? h : 9, mi >= 0 && mi <= 59 ? mi : 0];
}

function fmtTime(time: string): string {
  const [h, m] = splitTime(time);
  return `${two(h)}:${two(m)}`;
}

export function sortUniqTimes(times: string[]): string[] {
  return [...new Set(times.map(fmtTime))].sort();
}

export function parseCronToState(expr: string): ScheduleBuilderState {
  const s: ScheduleBuilderState = { ...DEFAULT_SCHEDULE, times: ['09:00'] };
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    s.preset = 'custom';
    s.customRaw = expr;
    return s;
  }
  const [mi, h, dom, mon, dow] = parts as [string, string, string, string, string];
  const isNum = (x: string): boolean => /^\d+$/.test(x);
  const inRange = (x: string, lo: number, hi: number): boolean => {
    const n = Number(x);
    return isNum(x) && n >= lo && n <= hi;
  };
  const domMonStar = dom === '*' && mon === '*';
  const fullDow = dow === '*' || dow === '0-6' || dow === '0,1,2,3,4,5,6' || dow === '1-7';

  if (domMonStar && inRange(mi, 0, 59) && inRange(h, 0, 23)) {
    const time = `${two(Number(h))}:${two(Number(mi))}`;
    if (fullDow) {
      s.preset = 'daily';
      s.times = [time];
      return s;
    }
    if (dow === '1-5' || dow === '1,2,3,4,5') {
      s.preset = 'weekday';
      s.times = [time];
      return s;
    }
    if (/^(\d+,)*\d+$/.test(dow) && dow !== '*') {
      const days = [...new Set(dow.split(',').map((d) => (Number(d) === 7 ? 0 : Number(d))))]
        .filter((d) => d >= 0 && d <= 6)
        .sort((a, b) => a - b);
      if (days.length) {
        s.weekdays = days;
        s.preset = 'weekly';
        s.times = [time];
        return s;
      }
    }
  }
  if (mon === '*' && dom !== '*' && inRange(dom, 1, 31) && inRange(mi, 0, 59) && inRange(h, 0, 23) && fullDow) {
    s.dayOfMonth = Number(dom);
    s.preset = 'monthly';
    s.times = [`${two(Number(h))}:${two(Number(mi))}`];
    return s;
  }
  if (h === '*' && domMonStar && fullDow && inRange(mi, 0, 59)) {
    s.minuteOfHour = Number(mi);
    s.preset = 'hourly';
    return s;
  }
  const inv = /^\*\/(\d+)$/.exec(mi);
  if (inv && h === '*' && domMonStar && fullDow) {
    const n = Number(inv[1]);
    if (n >= 1 && n <= 59) {
      s.intervalMin = n;
      s.preset = 'interval';
      return s;
    }
  }
  s.preset = 'custom';
  s.customRaw = expr;
  return s;
}

function sameDayTemplate(a: ScheduleBuilderState, b: ScheduleBuilderState): boolean {
  if (a.preset !== b.preset) return false;
  if (a.preset === 'weekly') return a.weekdays.join(',') === b.weekdays.join(',');
  if (a.preset === 'monthly') return a.dayOfMonth === b.dayOfMonth;
  return true;
}

export function parseCronsToState(crons: string[]): ScheduleBuilderState {
  const list = crons.map((c) => c.trim()).filter(Boolean);
  if (!list.length) return { ...DEFAULT_SCHEDULE, preset: 'custom', customRaw: '' };
  const singles = list.map(parseCronToState);
  const first = singles[0]!;
  const mergeable =
    singles.length > 1 &&
    singles.every((s) => {
      if (s.preset === 'custom') return false;
      if (s.preset === 'hourly' || s.preset === 'interval') return false;
      return sameDayTemplate(first, s);
    });
  if (mergeable) {
    first.times = sortUniqTimes(singles.flatMap((s) => (s.preset === first.preset ? s.times : [])));
    return first;
  }
  if (singles.length === 1) return first;
  return { ...DEFAULT_SCHEDULE, preset: 'custom', customRaw: list.join('\n') };
}

export function cronsFromState(s: ScheduleBuilderState): string[] {
  const times = sortUniqTimes(s.times).map((time) => {
    const [hh, mm] = splitTime(time);
    return `${mm} ${hh}`;
  });
  switch (s.preset) {
    case 'daily':
      return times.map((hm) => `${hm} * * *`);
    case 'weekday':
      return times.map((hm) => `${hm} * * 1-5`);
    case 'weekly': {
      const days = [...new Set(s.weekdays.map((d) => (d === 7 ? 0 : d)))]
        .filter((d) => d >= 0 && d <= 6)
        .sort((a, b) => a - b)
        .join(',') || '1';
      return times.map((hm) => `${hm} * * ${days}`);
    }
    case 'monthly':
      return times.map((hm) => `${hm} ${clamp(s.dayOfMonth, 1, 31)} * *`);
    case 'hourly':
      return [`${clamp(s.minuteOfHour, 0, 59)} * * * *`];
    case 'interval':
      return [`*/${clamp(s.intervalMin, 1, 59)} * * * *`];
    case 'custom':
      return s.customRaw.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).length
        ? s.customRaw.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        : ['0 9 * * *'];
  }
}

export function describeState(s: ScheduleBuilderState, _lang: 'zh' | 'en' = 'zh'): string {
  const times = sortUniqTimes(s.times);
  const timeStr = times.join('、');
  switch (s.preset) {
    case 'daily':
      return `每天 ${timeStr}`;
    case 'weekday':
      return `每工作日（一~五）${timeStr}`;
    case 'weekly': {
      const names = s.weekdays
        .map((d) => (d === 7 ? 0 : d))
        .filter((d) => d >= 0 && d <= 6)
        .sort((a, b) => a - b)
        .map((d) => `周${WD_ZH[d]}`);
      return `每周 ${names.join('、')} ${timeStr}`;
    }
    case 'monthly':
      return `每月 ${clamp(s.dayOfMonth, 1, 31)} 日 ${timeStr}`;
    case 'hourly':
      return `每小时第 ${clamp(s.minuteOfHour, 0, 59)} 分`;
    case 'interval':
      return `每 ${clamp(s.intervalMin, 1, 59)} 分钟`;
    case 'custom':
      return s.customRaw.trim() || '（未配置）';
  }
}

export function describeCrons(crons: string[], _lang: 'zh' | 'en' = 'zh'): string {
  const s = parseCronsToState(crons);
  if (s.preset === 'custom') return s.customRaw.replace(/\n/g, '；');
  return describeState(s, 'zh');
}

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

const MON_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function describeOnce(onceAt: number, lang: 'zh' | 'en' = 'zh', now = Date.now()): string {
  const d = new Date(onceAt);
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const dayDiff = Math.round((startOfDay(d.getTime()) - startOfDay(now)) / 86_400_000);
  const wd = lang === 'zh' ? WD_ZH[d.getDay()] : WD_EN[d.getDay()];
  let day: string;
  if (dayDiff === 0) {
    day = lang === 'zh' ? '今天' : 'today';
  } else if (dayDiff === 1) {
    day = lang === 'zh' ? '明天' : 'tomorrow';
  } else if (d.getFullYear() === new Date(now).getFullYear()) {
    day =
      lang === 'zh'
        ? `${d.getMonth() + 1}月${d.getDate()}日（周${wd}）`
        : `${MON_EN[d.getMonth()]} ${d.getDate()} (${wd})`;
  } else {
    day =
      lang === 'zh'
        ? `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
        : `${MON_EN[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
  }
  return lang === 'zh' ? `一次性 · ${day} ${time}` : `Once · ${day} ${time}`;
}

/** 相对时间「人话档」（3分钟 / 2小时 / 1天）。
 *  **刻意分叉**：桌面端同位置用紧凑款（src/renderer/src/components/mission/cronNext.ts），
 *  两端表款不同属产品决定，已在 scripts/check-reuse.mjs 的 divergence allowlist 登记，勿顺手统一。 */
export function fmtEta(ts: number, now = Date.now(), isZh = true): string {
  const diff = Math.max(0, ts - now);
  const m = Math.ceil(diff / 60_000);
  if (m < 60) return isZh ? `${m}分钟` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 24) return isZh ? (remM ? `${h}小时${remM}分` : `${h}小时`) : (remM ? `${h}h${remM}m` : `${h}h`);
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return isZh ? (remH ? `${d}天${remH}小时` : `${d}天`) : (remH ? `${d}d${remH}h` : `${d}d`);
}

export function validateCronExpr(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const ranges: Array<[number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ];
  for (let i = 0; i < 5; i++) {
    const field = parts[i]!;
    for (const part of field.split(',')) {
      if (!/^(\*|\d+(-\d+)?)(\/\d+)?$/.test(part)) return false;
      const [range] = part.split('/');
      if (range !== '*') {
        const nums = range!.split('-').map(Number);
        const [lo, hi] = ranges[i]!;
        for (const n of nums) {
          if (n < lo || n > hi) return false;
        }
      }
    }
  }
  return true;
}

/** 仅用于移动端展示绑定的英文星期缩写（保留与桌面同构）。 */
export function weekdayEn(d: number): string {
  return WD_EN[d];
}
