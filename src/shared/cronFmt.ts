/**
 * cronFmt — 定时任务「可视化 cron」纯函数：schedule 构建态 ↔ 5 段 cron
 * 表达式列表互转 + 人话描述 + 自定义模式下的本地校验镜像。仅依赖 i18n 的
 * 语言标记（字面量已硬编码中/英两版），供 CronBuilder 与任务列表行共用。
 *
 * 一个任务可配置「多个时间点」（daily/weekday/weekly/monthly 预设下 = 多条
 * 5 段 cron，任一命中即触发）。表达式格式与主进程 src/main/cron/cronMatch.ts
 * 一致：min hour dom month dow，支持 * , - /。可视化预设覆盖绝大多数日常
 * 场景，其余走「自定义」手写（多行，一行一条 cron）。
 *
 * 双端共用真源：桌面渲染层与手机端经 `@shared` 别名消费同一份源码（契约 24）。
 * 手机端此前另持一份「文案固定中文」的精简同构副本（已删除）——那份把
 * describeState/describeCrons 的 lang 参数写死为 zh，英文界面下会显示中文
 * 排期描述，是本次下沉要修掉的真实缺陷。
 */

/** 可视化预设（除 custom 外都能无损互转回 5 段 cron 列表）。 */
import { startOfDay, two } from './dates';

export type SchedulePreset = 'daily' | 'weekday' | 'weekly' | 'monthly' | 'hourly' | 'interval' | 'custom';

/** 可视化构建态。times 为 'HH:MM' 列表（升序去重）；weekdays 0=周日 … 6=周六。 */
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

/** 'HH:MM' → [hour, minute]，非法时回落 09:00。 */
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

/** 时间点列表升序去重（'HH:MM' 字符串排序即时间序）。 */
export function sortUniqTimes(times: string[]): string[] {
  return [...new Set(times.map(fmtTime))].sort();
}

// ------------------------------------------------------------ 分类解析

/**
 * 把单条 cron 表达式分类回可视化构建态（times=[该时间]）。无法无损识别
 * 的表达式一律落 preset='custom'，原文存 customRaw。
 */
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

  // 每天 / 工作日 / 每周：M H * * <dow>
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
      const days = [...new Set(dow.split(',').map((d) => Number(d) === 7 ? 0 : Number(d)))]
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
  // 每月：M H D * *
  if (mon === '*' && domMonStar === false && inRange(dom, 1, 31) && inRange(mi, 0, 59) && inRange(h, 0, 23) && fullDow) {
    s.dayOfMonth = Number(dom);
    s.preset = 'monthly';
    s.times = [`${two(Number(h))}:${two(Number(mi))}`];
    return s;
  }
  // 每小时：M * * * *
  if (h === '*' && domMonStar && fullDow && inRange(mi, 0, 59)) {
    s.minuteOfHour = Number(mi);
    s.preset = 'hourly';
    return s;
  }
  // 每 N 分钟：*/N * * * *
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

/** 两条可视化态是否共享同一天模板（可合并 times）。 */
function sameDayTemplate(a: ScheduleBuilderState, b: ScheduleBuilderState): boolean {
  if (a.preset !== b.preset) return false;
  if (a.preset === 'weekly') return a.weekdays.join(',') === b.weekdays.join(',');
  if (a.preset === 'monthly') return a.dayOfMonth === b.dayOfMonth;
  return true; // daily / weekday 天模板恒定
}

/**
 * 把任务的全部 cron 分类回可视化构建态：多条 cron 共享同一天模板且仅
 * 时间点不同 → 合并成一个带多时间点的可视化预设；否则（含混合模板）
 * 落 custom 多行原文。hourly/interval 为单表达式预设，多条直接归 custom。
 */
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
    // 取首条的同构参数，时间点合并去重升序。
    first.times = sortUniqTimes(singles.flatMap((s) => (s.preset === first.preset ? s.times : [])));
    return first;
  }
  if (singles.length === 1) return first;
  return { ...DEFAULT_SCHEDULE, preset: 'custom', customRaw: list.join('\n') };
}

// ------------------------------------------------------------ 序列化

/** 可视化构建态 → 规范化 5 段 cron 列表（custom 为多行（行间 '\n'），非法时回落每天 09:00）。 */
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

/** 便于增量迁移的单条导出（取列表首个；空列表回落每天 09:00）。 */
export function cronFromState(s: ScheduleBuilderState): string {
  return cronsFromState(s)[0] ?? '0 9 * * *';
}

// ------------------------------------------------------------ 人话摘要

/** 构建态的「人话」摘要（zh/en 双语，字面量本地化与 describeCrons 共用）。 */
export function describeState(s: ScheduleBuilderState, lang: 'zh' | 'en'): string {
  const times = sortUniqTimes(s.times);
  const timeStr = times.join(lang === 'zh' ? '、' : ', ');
  switch (s.preset) {
    case 'daily':
      return lang === 'zh' ? `每天 ${timeStr}` : `Every day at ${timeStr}`;
    case 'weekday':
      return lang === 'zh' ? `每工作日（一~五）${timeStr}` : `Weekdays (Mon–Fri) at ${timeStr}`;
    case 'weekly': {
      const names = s.weekdays
        .map((d) => (d === 7 ? 0 : d))
        .filter((d) => d >= 0 && d <= 6)
        .sort((a, b) => a - b)
        .map((d) => (lang === 'zh' ? `周${WD_ZH[d]}` : WD_EN[d]));
      return lang === 'zh' ? `每周 ${names.join('、')} ${timeStr}` : `Weekly on ${names.join(', ')} at ${timeStr}`;
    }
    case 'monthly':
      return lang === 'zh' ? `每月 ${clamp(s.dayOfMonth, 1, 31)} 日 ${timeStr}` : `Monthly on the ${clamp(s.dayOfMonth, 1, 31)} at ${timeStr}`;
    case 'hourly':
      return lang === 'zh' ? `每小时第 ${clamp(s.minuteOfHour, 0, 59)} 分` : `Hourly at minute ${clamp(s.minuteOfHour, 0, 59)}`;
    case 'interval':
      return lang === 'zh' ? `每 ${clamp(s.intervalMin, 1, 59)} 分钟` : `Every ${clamp(s.intervalMin, 1, 59)} minutes`;
    case 'custom':
      return s.customRaw.trim() || (lang === 'zh' ? '（未配置）' : '(not set)');
  }
}

const MON_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * 一次性任务的人话摘要：「一次性 · 今天 15:00 / 明天 09:00 /
 * 8月14日（周五）15:00 / 2027年1月2日 09:00」（en 对应 Once · …）。
 * 非同年的日期补全年份；now 可注入便于测试。
 */
export function describeOnce(onceAt: number, lang: 'zh' | 'en', now = Date.now()): string {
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

/** 任意 cron 列表 → 人话摘要（用于任务列表行；无法识别时回退原文）。 */
export function describeCrons(crons: string[], lang: 'zh' | 'en'): string {
  const s = parseCronsToState(crons);
  if (s.preset === 'custom') return s.customRaw.replace(/\n/g, lang === 'zh' ? '；' : '; ');
  return describeState(s, lang);
}

/** 单条 cron 的人话摘要（后向兼容别名）。 */
export function describeCron(expr: string, lang: 'zh' | 'en'): string {
  return describeCrons([expr], lang);
}

/**
 * 本地镜像校验（自定义/多行模式即时反馈）：返回 true = 每行都合法。
 * 判定逻辑与主进程 cronMatch.validateCron 对齐。
 */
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

/** 任务是否「没有触发计划」= 纯手动任务（无一次性时刻、无任何非空 cron 时间点）。
 *
 *  这类任务只经「立即运行」触发：主进程 `tick()` 对它永不命中（CronService
 *  的 `effectiveCrons(...).filter(Boolean).length === 0` 分支直接 continue），
 *  故 `enabled` 启停开关对它**没有任何作用**——把它读成「总闸」会让用户以为
 *  「关了就不会再跑」，而手动执行照旧（真实困惑来源）。
 *
 *  双端 UI 据此隐藏这个无意义的开关、改用「无计划」标识；开关本身的语义
 *  收敛为「自动调度」：关掉只停按计划触发，「立即运行」始终可用（唯一例外
 *  是绑定会话全部归档时的调度绝对锁死，那由主进程另行硬拦）。
 */
export function cronTaskHasNoSchedule(task: { onceAt?: number | null; crons?: string[]; cron?: string }): boolean {
  if (task.onceAt != null) return false;
  const crons = task.crons?.length ? task.crons : [task.cron ?? ""];
  return !crons.some((c) => c.trim());
}
