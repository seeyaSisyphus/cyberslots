// -------------------------------------------------------- model pricing

/** 费率币种：国际模型官网标价 USD；国内模型官网标价 CNY（人民币）。 */
export type PricingCurrency = 'usd' | 'cny';

/** 单档费率（数值单位由所在 PricingEntry.currency 决定；1M tokens）。 */
export interface PricingTier {
  input: number;
  output: number;
  /** 缓存命中价；未知 = 0（该部分不计费，估算略偏低）。 */
  cacheRead: number;
}

/** 按上下文长度分档的费率（如 MiniMax-M3 ≤512K / 512K~1M 不同价）。
 *  max = 上下文上限（tokens，含）；缺省 = 无上限。
 *  多档按 max 升序排列，上一档 max 自动成为下一档下限。 */
export interface PricingContextTier extends PricingTier {
  max?: number;
}

/** 错峰时段窗口：UTC 小时 [start, end)；start > end = 跨午夜环绕（如 22→6）。 */
export interface OffpeakWindow {
  start: number;
  end: number;
}

/** 错峰窗口的编辑/展示时区。数值存储恒为 UTC；timezone 决定设置页
 *  编辑框与悬浮提示按哪个时区显示（beijing = 北京时间 UTC+8）。
 *  **同时决定「哪一天」的判定口径** —— 非工作日日历按该时区的本地日切分
 *  （见 @shared/offpeakWindow 的 isNonWorkday）：窗口小时恒为 UTC 绝对时刻，
 *  但「今天是周几 / 是不是节假日」必须按用户所在时区算。
 *
 *  **因此 timezone 是计费语义输入而非纯展示项**，必须参与费率指纹
 *  （见 pricingFingerprint），否则「仅时区不同」的两条费率会被判成同一费率、
 *  「官方值 vs 用户值」冲突提示随之失明。 */
export type OffpeakTimezone = 'utc' | 'beijing';

/** 法定节假日日历：DeepSeek 等「非工作日全天谷价」费率的判定依据。
 *
 *  `days` 只收录**与周末规则不同**的例外日（'YYYY-MM-DD' → 是否休息）：
 *   - `true`  = 法定放假日（落在周一~周五的那些，如国庆 10-01~10-07 里的工作日）；
 *   - `false` = 调休补班日（落在周六/周日的那些，如 2026-10-10 周六上班）；
 *  未收录的日期按周末规则判（周六/周日休，其余上班）。
 *  数据来自国务院办公厅年度通知的开放镜像，**缺失年份按「只认周末」降级**。 */
export interface HolidayCalendar {
  days: Record<string, boolean>;
}

/** 非工作日日历的获取状态（设置页费率面板展示 + 降级提示）。
 *  数据源为第三方开放镜像而非官方 API，故「拿不到」是常态分支，
 *  必须显式告知用户当前判定依据，不得静默按高峰计费。 */
export interface HolidayCalendarStatus {
  /** 已收录的年份 → 该年例外日计数（offDays = 法定放假、workDays = 调休补班）。
   *  只列**确实有例外日数据**的年份（空年份不入册，防「years 在册但 days 为空」
   *  的谎报 —— 那会让 UI 显示「已收录」而实际已降级）。 */
  years: Array<{ year: number; offDays: number; workDays: number }>;
  /** 最近一次成功落盘时刻（ms）；0 = 从未成功（全程降级为周末规则）。 */
  updatedAt: number;
  /** 数据来源：holiday-cn 主源 / timor 备用源 / cache 仅缓存 / mixed 混源 / none 无数据。 */
  source: 'holiday-cn' | 'timor' | 'cache' | 'mixed' | 'none';
  /** 当前年份是否已有数据（false = 降级为只认周末，UI 必须出提示）。
   *  **判定 = 该年确有 ≥1 条例外日**，不是「years 里有这个年份」。 */
  currentYearReady: boolean;
  /** 计费实际会用到的历史年份是否齐全（缺口年份数组，升序）。
   *  非空 = 这些年的法定节假日会被按高峰计价（历史回合重算会偏高），
   *  UI 应提示并可一键补齐。 */
  missingYears: number[];
  /** 最近一次失败摘要（已脱敏，仅状态码/错误类型）。 */
  lastError?: string;
  /** 是否正在刷新。 */
  refreshing: boolean;
}

/** 单个模型的费率条目。数值按官方计价币种存储：国际模型 USD，
 *  国内官网人民币模型 CNY（设置页原币展示/编辑，估算时统一折算 USD）。 */
export interface PricingEntry extends PricingTier {
  /** 匹配键：归一后模型名（小写、无 provider 前缀、无方括号后缀）。 */
  model: string;
  /** 本条目数值币种；缺省/undefined = usd（兼容旧 settings 与 models.dev 缓存）。 */
  currency?: PricingCurrency;
  /** 按上下文长度分档：请求 contextUsed 已知且命中某档时优先于本层基准价；
   *  未知/未命中时回退本层基准三值。与基准同币种。 */
  contextTiers?: PricingContextTier[];
  /** 错峰档（多窗口单档）：当前 UTC 时刻命中任一窗口时用此价，
   *  其余时间用本层基准价（本层三值 = 高峰价）。与基准同币种。
   *  windows 数值恒为 UTC；timezone 仅影响编辑/展示时区。
   *  模型同时有 contextTiers 与 offpeak 时，contextTiers 优先。
   *
   *  workdaysOnly = 「非工作日全天谷价」（DeepSeek 官方口径：北京时间周一至周五
   *  09:00–12:00、14:00–18:00 为高峰，其余时段含周末与法定节假日全天为谷价）。
   *  开启后 windows 语义收窄为「工作日内的谷价时段」，非工作日不受窗口约束；
   *  关闭时 windows 覆盖一周七天（旧行为，存量条目不带该字段即走此分支）。
   *  非工作日 = 法定节假日或周末，**按法定工作日口径**（调休补班的周六/周日
   *  算工作日，故高峰照常生效），日期按 timezone 的本地日切分。 */
  offpeak?: PricingTier & { windows: OffpeakWindow[]; timezone?: OffpeakTimezone; workdaysOnly?: boolean };
  /** 用户「忽略同步」指纹：与官方当前值指纹一致时不提示更新
   *  （官方值再变 → 指纹不同 → 重新提示）。 */
  ignoredSyncFp?: string;
}

/** 官方最新值（内置 ← 在线合成）：供设置页冲突提示 / 一键同步。
 *  数值币种以 currency 为准（原币）。 */
export interface PricingOfficial {
  input: number;
  output: number;
  cacheRead: number;
  contextTiers?: PricingContextTier[];
  offpeak?: PricingTier & { windows: OffpeakWindow[]; timezone?: OffpeakTimezone; workdaysOnly?: boolean };
  /** 官方原币。 */
  currency: PricingCurrency;
  /** 该官方值的来源。 */
  origin: 'builtin' | 'online';
  /** 官方值指纹（与用户值/忽略指纹比对）。 */
  fp: string;
}

/** 设置页费率表行：生效条目 + 来源标记（user > online > builtin）。
 *  source=user 时附带官方最新值与用户值指纹，冲突时渲染层出黄标提示。 */
export type PricingSourceEntry = PricingEntry & {
  source: 'builtin' | 'online' | 'user';
  official?: PricingOfficial;
  /** 用户当前值指纹（仅 source=user；与 official.fp 不等 = 有差异）。 */
  userFp?: string;
};
