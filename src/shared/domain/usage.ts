/** 用量统计、按模型分账、费率表、错峰与供应商配额类型。 */

import type { EngineId } from './engine';

/**
 * 单回合用量的**按模型分账**段（一个模型一段）。
 *
 * 存在理由（2026-09-20 真机实测坐实）：一个回合可能对**多个模型**发生 API 调用 ——
 * 子代理（Task/Agent）默认跑子代理模型、引擎内部还有次级模型调用。而回合统计行
 * 只有**一个** `model` 字段（turn_end 快照的会话模型），于是「谁烧的 token」
 * 在统计里必定被记到主模型名下（claude：`result.usage` 只含主线程调用，
 * 子代理用量在 `result.modelUsage` 的**另一模型条目**里 —— 实测 2 次主调用
 * 39321 tokens 与 3 次子代理调用 38646 tokens 分列两条，`result.usage` 恒等于
 * 前者）。段就是把这笔账带上模型名，让统计侧按真模型归集与计费。
 *
 * 契约：
 *   · **各段之和 ≡ 所属回合的总量**（不含段的行 = 老数据，按整行归主模型）；
 *   · `model` 是**引擎自报**的原始模型名（可能带 provider 前缀/变体后缀/大小写
 *     差异），统计侧读时归一合桶 —— 与 `UsageRow.model` 同一口径，不许在此归一；
 *   · `calls` 缺省 = 引擎未给逐模型调用信号（不臆造，统计侧该段请求数按缺省处理）。
 */
export interface UsageModelSegment {
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** 命中 provider 缓存的上行子集（`inputTokens` 的子集）。 */
  cachedInputTokens?: number;
  /** 该模型在本回合内的 API 调用次数（引擎逐调用信号；缺省 = 未上报）。 */
  calls?: number;
}

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Tokens served from provider prompt cache (subset of inputTokens). */
  cachedInputTokens?: number;
  /** 本回合内实际发生的 API 调用次数（工具循环逐次计数）。缺省 = 引擎
   *  无逐调用信号（omp / 老数据），统计侧按 1 回合兜底。 */
  apiCalls?: number;
  /** true = apiCalls 是工具循环估算值（omp ACP 无逐 API 调用信号，按
   *  1 + 回合内去重工具调用数估算），统计侧照常计入但标 estimatedCalls。 */
  apiCallsEstimated?: boolean;
  contextUsed?: number;
  contextMax?: number;
  /** 按模型分账（多模型回合才有；各段之和 ≡ 本回合总量）。缺省 = 该回合只对
   *  一个模型发生调用，整行即该模型（老数据同款）。 */
  byModel?: UsageModelSegment[];
  /** 字符数估算值（kimi ACP 不推 usage 时的兜底），UI 带 ~ 标注。 */
  approx?: boolean;
  /** 本批次用量对应的模型流生成时长（ms；主线 `per-call` 累计、异步子代理转写实测 /
   *  workflow 成员步长 / background 批次等）。仅用于内存快照、结算返回值与后台批次落账
   * （→ `UsageRow.genMs`）；正常回合的派生流时长走 `turn_end.subagentDurationMs`
   *  消息字段 —— 双通道按收尾形态互斥，不双计（契约 412）。缺省 = 无真值。 */
  genMs?: number;
  /** 本回合主线模型流实测生成时长（ms；仅结算返回值供适配器透传 `apiDurationMs`）。 */
  mainGenMs?: number;
  /** 本回合派生模型流（子代理等）实测生成时长（ms；仅结算/快照返回值透传 `subagentDurationMs`）。 */
  subagentGenMs?: number;
  /** 本回合/本批次未计时的下行 token 总量（主线 + 派生流/后台；> 0 时随 `turn_end.usage` 落盘）。 */
  untimedOutputTokens?: number;
  /** 本回合未计时下行 token 中属于派生流/后台的子集（<= `untimedOutputTokens`；
   *  > 0 时随 `turn_end.usage` 落盘，供 `usageSummary` 在 `wall - toolUnion`
   *  已补测主线耗时时只扣除仍未计时的派生流部分）。 */
  untimedSubagentOutputTokens?: number;
  /** 本回合/本批次内**子会话**发生的工具调用次数（dsh 子代理/workflow 成员补读：
   *  父侧无对应帧，只能从子会话 `sessionStats.toolCalls` 取）。只作统计列，
   *  不参与 token 与费用算术；缺省 = 引擎未提供（不填 0 冒充「测到了」）。 */
  toolCalls?: number;
}

/** 用量统计查询（渲染层 → 主进程；时间为毫秒时间戳）。 */
export interface UsageStatsQuery {
  startTs: number;
  endTs: number;
  /** 省略 = 全部引擎。 */
  engine?: EngineId;
}

/** 单个时间桶的用量聚合（跨度 ≤24h 按小时桶，否则按本地日历天）。 */
export interface UsageBucket {
  /** 桶起始时刻（ms）。 */
  ts: number;
  /** 该桶内发起的提问次数（按提问消息 createdAt 聚合；旧台账无提问时刻时
   *  按 turn_end 时刻兜底）。 */
  questions: number;
  requests: number;
  /** 上行 token 总量（含缓存命中部分，语义同 UsageInfo.inputTokens）。 */
  inputTokens: number;
  outputTokens: number;
  /** 命中 provider 缓存的上行子集。 */
  cachedTokens: number;
  /** 估算费用（USD，官方 pay-as-you-go 名义价；未匹配费率的模型不计）。 */
  costUsd: number;
}

/** 单个模型名的聚合用量（跨引擎合并：不同引擎同名模型归到同一行）。 */
export interface ModelUsageRow {
  /** 模型名（turn_end 快照 modelId；空串 = 引擎默认模型）。 */
  model: string;
  requests: number;
  /** 上行 token 总量（含缓存命中子集，语义同 UsageInfo.inputTokens）。 */
  inputTokens: number;
  outputTokens: number;
  /** 命中 provider 缓存的上行子集。 */
  cachedTokens: number;
  /** 估算费用（USD，官方 pay-as-you-go 名义价）。 */
  costUsd: number;
  /** 费用计算实际命中的费率条目（按模型聚合行；用于悬浮展示费率详情。
   *  未匹配费率 = undefined，此时该行费用未计入。 */
  pricing?: PricingEntry;
  /** 「自动合并」开启时才写：整组没有任何命中费率的段 → 金额显示「—」
   *  （不是 ¥0，后者读成免费）。关闭时该字段缺省，渲染层回退 `!pricing` 判据。 */
  unpriced?: boolean;
  /** 「自动合并」开启时才写：组内「有价 + 有 token 的无价」混存 → 金额为下限，
   *  渲染层加 `≥` 前缀。零 token 段不参与（与 usageStats 既有守卫同口径）。 */
  costPartial?: boolean;
}

/** 单个引擎的聚合用量（用量统计按引擎分类消耗）。 */
export interface EngineUsageRow {
  engine: EngineId;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** 估算费用（USD）。 */
  costUsd: number;
}

export interface UsageStatsResult {
  bucketMs: number;
  buckets: UsageBucket[];
  totals: {
    /** 选中时间段内发起的提问次数（按提问消息 createdAt 聚合）。 */
    questions: number;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    /** 估算费用合计（USD，官方 pay-as-you-go 名义价折算，含高峰/错峰分段）。 */
    costUsd: number;
    /** true = 范围内有实际 token 用量但未匹配到费率的模型（费用为下限）。 */
    costPartial: boolean;
  };
  /** 按模型名聚合（跨引擎同名合并，按总 token 降序）。 */
  byModel: ModelUsageRow[];
  /** 按引擎聚合（按总 token 降序；engine 筛选时只含该引擎）。 */
  byEngine: EngineUsageRow[];
}

/** 单个会话的累计估算费用（会话顶栏「本对话累计用量」用）。
 *  主进程按该会话消息文件里的全部 turn_end 行计算 —— fork / 切引擎会把
 *  完整历史复制进新会话消息文件，因此历史费用随消息历史自然保留。
 *  台账兜底回合（中断/在途检查点、已回退回合）无 turn_end 行，消息文件
 *  口径看不到，但费用已并入 costUsd —— 它们同样是本对话内真实发生的消耗。
 *  赛马角色会话的消耗按宿主对话展示层归并（race 字段），全局统计不受影响。 */
export interface SessionUsageCost {
  /** 累计估算费用（USD；CNY 原价条目已按 settings.cnyRate 折算）。 */
  costUsd: number;
  /** true = 历史里有实际 token 用量但未匹配到费率的模型（费用为下限）。 */
  costPartial: boolean;
  /** 按模型聚合的费用明细（costUsd > 0 的模型）。 */
  byModel: SessionModelCost[];
  /** 台账兜底回合的用量合计（费用已含在 costUsd / byModel 内，勿重复计价）。
   *  渲染层把它并进请求次数 / token 合计，面板口径即与全局统计对齐。
   *  `genMs` = 台账行携带的模型流生成时长合计；`rateMs` / `rateOutput` 是
   *  有可信输出时长的速率样本；`wallMs` = 台账行墙钟合计（跨端旧缓存缺省按 0）。 */
  ledger: { calls: number; input: number; output: number; cached: number; genMs: number; toolCalls: number; rateMs?: number; rateOutput?: number; wallMs?: number };
  /** 赛马归并：本对话作为宿主发起的全部赛马的角色会话消耗合计（展示层归并，
   *  全局用量统计按会话各自聚合、不受影响）。其 costUsd 已并入上方总额与
   *  byModel；渲染层把 calls/token 并进面板合计，并把 costUsd 拆行展示。
   *  `genMs` = 角色会话 LLM 耗时；`rateMs` / `rateOutput` 是已计时输出速率样本。 */
  race: { sessions: number; calls: number; input: number; output: number; cached: number; costUsd: number; costPartial: boolean; genMs: number; rateMs?: number; rateOutput?: number };
}

/** 单个模型在该会话中的累计费用。 */
export interface SessionModelCost {
  model: string;
  costUsd: number;
  input: number;
  output: number;
  cached: number;
  /** true = 该模型未匹配到费率（有实际用量但算不出价）。渲染层据此显示
   *  「—」而不是 `¥0` —— 后者会被读成「这个模型免费」，而事实是价目未知。
   *  面板整体的 `costPartial` 是这些行的汇总提示。 */
  unpriced?: boolean;
  /** true = 该行「有价 + 无价」混存（自动合并把多个来源并进一行时才可能）：
   *  金额是下限，渲染层加 `≥` 前缀。关闭自动合并时缺省。 */
  costPartial?: boolean;
}

/** 用量统计「按渠道自动合并模型」（设置 → 费率）。
 *
 *  v1 只落总开关：渠道/家族规则是 `main/usage/usageGrouping` 的内置常量。
 *  自定义规则与编辑器在后续批次落（届时需要 sanitize + 正则预算）。
 *  默认关 —— 关闭时 `usageStats` / `sessionUsageCost` 的输出与历史逐字段一致。 */
export interface UsageGroupingSettings {
  enabled: boolean;
}

/** 单条回答（turn_end 统计行）的费用计算请求。渲染层把当前消息里的
 *  回合快照交给主进程，按当前生效费率表计算，避免依赖消息文件落盘时序。 */
export interface TurnUsageCostRequest {
  /** turn_end 消息 id（结果按它回填）。 */
  messageId: string;
  /** 回合结束时刻（错峰计费按该时刻判断窗口）。 */
  createdAt: number;
  usage?: UsageInfo;
  /** turn_end 上的引擎/模型快照；缺省由主进程用会话当前模型兜底。 */
  modelId?: string;
  resolvedModel?: string;
}

/** 单条回答的估算费用（按命中费率条目的原币返回：¥ = CNY，$ = USD）。 */
export interface TurnUsageCost {
  messageId: string;
  /** 原币金额（单位与 currency 一致）。 */
  cost: number;
  /** 费率条目原币。 */
  currency: PricingCurrency;
}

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

export type QuotaProviderId = 'kimi' | 'minimax' | 'deepseek';

/** Token Plan 单个时间窗（kimi / minimax coding plan）。 */
export interface QuotaTierInfo {
  name: 'five_hour' | 'weekly' | 'monthly';
  /** 已用百分比 0–100。 */
  utilization: number;
  /** 窗口重置时刻（ms）；缺省 = 接口未给。 */
  resetsAt?: number;
}

/** 单个供应商的余量/余额查询结果。只返回本地引擎配置里探测到
 *  apiKey 的供应商；key 本身只在主进程使用，从不跨进 renderer。 */
export interface ProviderQuotaInfo {
  provider: QuotaProviderId;
  ok: boolean;
  error?: string;
  /** kimi/minimax token plan 时间窗。 */
  tiers?: QuotaTierInfo[];
  /** deepseek 账户余额（按币种）。 */
  balances?: Array<{ currency: string; amount: number }>;
  queriedAt: number;
}

