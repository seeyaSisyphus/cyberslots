/**
 * dates — 日期 / 时间的小口径纯函数与标签（双端唯一真源）。
 *
 * 这些 helper 此前散在两端 cron 组件里逐字重复：`two` ×5（另在 UsageView 里叫 `pad2`）、
 * `startOfDay` ×2、`sameDay` ×2、`defaultOnceAt` ×2、`rangeMinTs` ×2、短星期标签 ×3。
 * 「改一处漏一处」会让两端的**日期边界**（自然日切分、默认执行时间、范围预设起点）
 * 出现静默偏差 —— 这类偏差不会报错，只会让同一任务在两端落在不同时刻。
 *
 * 口径恒定：一切按**宿主本地时区**（`new Date` 的本地语义），不做 UTC 归一。
 *
 * 后续又收口了 cron 之外的同类副本：`planDoc` 与手机端 `SettingsPage` 各有一个本地
 * `pad`（逐字等于 `two`）；桌面 `UsageView.fmtTipHour` 与 `SettingsView.fmtHour`
 * 是**同一实现的两份拷贝**，已并为本文件的 `hourLabel`。
 *
 * **口径边界（别扩错）**：本文件是「日期 / 时间标签」的真源，**不含时长**。
 * `1m30s` / `04:12` 这类时长格式化（ChatView / RaceView / GoalStatusPill）是另一套
 * 语义 —— 不涉及时区与自然日切分，那里的 `padStart(2,'0')` 是**时长**补零而非日期
 * 补零，刻意不并入本文件。
 */

/** 两位补零（9 → '09'）。 */
export function two(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * 小时标签（半小时粒度）：8 → `08:00`、8.5 → `08:30`。
 * 此前桌面两个组件各持一份**逐字相同**的实现（UsageView.fmtTipHour /
 * SettingsView.fmtHour），都用于渲染「08:00–12:30」这类时间范围。
 */
export function hourLabel(h: number): string {
  return `${two(Math.floor(h) % 24)}:${h % 1 ? '30' : '00'}`;
}

/** 该时间戳所在自然日的 00:00（本地时区）。 */
export function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 两个时间戳是否落在同一自然日（本地时区）。 */
export function sameDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

/**
 * 精确时间点标签：当日 `HH:MM`，跨日 `MM-DD HH:MM`（本地时区）。
 *
 * 用于「最后同步 / 消息发出时刻」这类**读数是何时产生的**标注。刻意不用相对时间
 * （`10m 30s 前`）：相对时间没有主语，用户会读成「任务跑了 10 分钟」；而且它每秒
 * 都在变，会把整块面板拖着每秒重渲染。时间点只表达事实，且跨日才换形态。
 *
 * `now` 可注入（测试用）；生产默认取当前时刻，跨过零点后下一次重渲染自动切形态。
 */
export function stampLabel(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return sameDay(ts, now) ? hm : `${two(d.getMonth() + 1)}-${two(d.getDate())} ${hm}`;
}

/** 一次性任务的默认执行时间：当前 +1 小时，秒 / 毫秒归零对齐整分。 */
export function defaultOnceAt(now = Date.now()): number {
  const d = new Date(now + 3_600_000);
  d.setSeconds(0, 0);
  return d.getTime();
}

/** 会话时间范围预设（cron 会话选择器两端共用）。 */
export type TimeRange = 'all' | 'today' | 'd3' | 'd7' | 'd30';

/** 范围预设的起始时间戳：今天 = 自然日 00:00 起；近 N 天 = now − N×86400_000；全部 = 0。 */
export function rangeMinTs(range: TimeRange): number {
  switch (range) {
    case 'today':
      return startOfDay(Date.now());
    case 'd3':
      return Date.now() - 3 * 86_400_000;
    case 'd7':
      return Date.now() - 7 * 86_400_000;
    case 'd30':
      return Date.now() - 30 * 86_400_000;
    default:
      return 0;
  }
}

/** 窄选择器用的星期短标签（中文单字 / 英文两字母；与 cronFmt 的三字母表**不同款**，勿混用）。 */
export const WEEKDAY_ZH_SHORT = ['日', '一', '二', '三', '四', '五', '六'];
export const WEEKDAY_EN_SHORT = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

/**
 * 用量趋势图 X 轴刻度标签格式化（双端单一真源）：
 * - hourly 且跨度落在同一自然日内（如「今日」模式）：精简去除冗余的 MM/DD 前缀，仅输出等宽 5 字符 'HH:mm'（如 '05:00'）；
 * - hourly 但跨天：输出 'MM/DD HH:mm' 保障日期准确性；
 * - daily（日分桶）：输出 'MM/DD'。
 */
export function formatTrendTickLabel(ts: number, hourly: boolean, allSameDay = false): string {
  const d = new Date(ts);
  const m = two(d.getMonth() + 1);
  const date = two(d.getDate());
  const h = two(d.getHours());
  if (hourly) {
    return allSameDay ? `${h}:00` : `${m}/${date} ${h}:00`;
  }
  return `${m}/${date}`;
}

/**
 * 构建时间本地时区格式化（双端单一真源，契约 52）：
 * 按运行设备宿主本地时区输出 `YYYY-MM-DD HH:mm:ss`；空串返回空串，非法值原样透传。
 */
export function formatBuildTime(raw: string): string {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
