/**
 * raceResultReport — 赛马结果汇报**文本**的唯一真源（纯字符串，零平台依赖）。
 *
 * 为什么必须单列一个模块：这段汇报文本此前只存在于渲染层
 *（`chatStore.sendRaceResult` 内联拼接），于是**同一份事实有两个载体**——
 * 卡片上的 `raceResult`（结构化字段）与正文里的「【执行结果】…」一行（散文）。
 * 人工放行后只改写结构化字段，正文那一行就留在「未交付」上，导出 / 全局搜索 /
 * 换引擎的历史种子（`historySeed` 序列化 `m.text`）全部读到自相矛盾的内容。
 * 故：构造与**局部改写**都必须走本模块，双端与主进程共用同一实现。
 *
 * 边界：本模块只做字符串拼装，不认识 `UnifiedMessage` / `RaceGroup`（消费方
 * 自行投影出 {@link RaceResultReportInput}），以免把任一端协议类型带进 shared。
 */

/** 汇报文本的输入（`UnifiedMessage.raceResult` 与赛马交付态的交集子集）。 */
export interface RaceResultReportInput {
  prompt: string;
  finalPlan: string;
  version: number;
  delivered: boolean;
  /** 审计未通过但用户人工放行交付。 */
  overridden?: boolean;
  /** 从未交付显式追加轮数重新进入修复回环中。 */
  reopened?: boolean;
  auditPassed: boolean;
  repairRound: number;
}

export type RaceResultReportLang = 'zh' | 'en';

/** 首行固定语（中英各一）—— 既是汇报开头，也是**语言自识别**的判据。 */
const REPORT_HEAD_ZH = '以下是刚完成的方案赛马结果，请阅读了解，后续我会就方案提问：';
const REPORT_HEAD_EN =
  'The following is the result of a just-completed plan race. Please read and understand it; I will ask questions about the plan next.';

/**
 * 交付段起始标签。**中英双语下都是这一串中文硬编码**（历史如此，勿"顺手国际化"：
 * 改它会同时让所有已落盘的历史卡无法被 {@link rewriteRaceResultReportDelivery}
 * 定位，静默退化成"改不动"）。
 */
const DELIVERY_MARK = '【执行结果】';

/** 从正文自识别语言（首行固定语判定）；非本模块产出的文本返回 undefined。 */
export function detectRaceResultReportLang(text: string): RaceResultReportLang | undefined {
  if (text.startsWith(REPORT_HEAD_ZH)) return 'zh';
  if (text.startsWith(REPORT_HEAD_EN)) return 'en';
  return undefined;
}

/** 交付摘要（「审计未通过 · 修复 3 轮 · 已交付（人工放行）」那一段，不含标签）。 */
export function raceResultDeliveryLine(r: RaceResultReportInput, lang: RaceResultReportLang): string {
  const auditSummary = r.auditPassed
    ? lang === 'zh'
      ? '审计通过'
      : 'Audit passed'
    : lang === 'zh'
      ? '审计未通过'
      : 'Audit failed';
  // 审计未通过 + 已交付 = 用户人工放行：必须与普通「已交付」区分，
  // 否则下游会把流程放行误读成「问题已解决/代码已实施」。
  const overridden = isRaceResultOverridden(r);
  const deliverySummary = overridden
    ? lang === 'zh'
      ? '已交付（人工放行）'
      : 'Delivered (manual override)'
    : r.delivered
      ? lang === 'zh'
        ? '已交付'
        : 'Delivered'
      : r.reopened
        ? lang === 'zh'
          ? '继续修复中'
          : 'Resumed repairing'
        : lang === 'zh'
          ? '未交付'
          : 'Not delivered';
  const repairSummary =
    r.repairRound > 0 ? ` · ${lang === 'zh' ? `修复 ${r.repairRound} 轮` : `${r.repairRound} repair round(s)`}` : '';
  return `${auditSummary}${repairSummary} · ${deliverySummary}`;
}

/** 「人工放行」判据（**唯一真源**）：显式标记，或「已交付但审计未通过」这一组合。 */
export function isRaceResultOverridden(r: Pick<RaceResultReportInput, 'delivered' | 'overridden' | 'auditPassed'>): boolean {
  return !!r.overridden || (r.delivered && !r.auditPassed);
}

/** 完整汇报文本（发给引擎 = 落库正文，同一份）。 */
export function buildRaceResultReport(r: RaceResultReportInput, lang: RaceResultReportLang): string {
  return [
    lang === 'zh' ? REPORT_HEAD_ZH : REPORT_HEAD_EN,
    '',
    `【任务】\n${r.prompt}`,
    '',
    `【最终方案 v${r.version}】\n${r.finalPlan}`,
    '',
    `${DELIVERY_MARK}${raceResultDeliveryLine(r, lang)}`,
    ...(isRaceResultOverridden(r)
      ? [
          lang === 'zh'
            ? '注意：审计未通过，交付为人工放行，不代表问题已解决或代码已实施。'
            : 'Note: audit failed; delivered via manual override. This does not mean the issue is fixed or the code was implemented.',
        ]
      : []),
  ].join('\n');
}

/**
 * 只重写正文尾部的**交付段**（从 `【执行结果】` 到文末，含可选的「注意：…」行），
 * 其余部分（任务书、最终方案、以及模型自己写的任何内容）**逐字节保留**。
 *
 * 定位用 `lastIndexOf`：交付段恒在最后，而最终方案正文里完全可能自己出现
 * `【执行结果】` 字样（模型自由发挥），取最后一个才是真的那一段。
 *
 * 语言：**优先从正文自识别**（首行固定语），识别不出才用 `fallbackLang` ——
 * 加载期收敛时正文是历史上某个时刻按当时语言写下的，用「当前设置语言」重写会
 * 造出一张中英混排的卡。识别不出（非本模块产出的文本）时按 fallback 写。
 *
 * 定位不到交付段（旧格式 / 异常文本）→ 原样返回：宁可不动，也不猜着改。
 * 幂等：`rewrite(rewrite(x)) === rewrite(x)`。
 */
export function rewriteRaceResultReportDelivery(
  text: string,
  r: RaceResultReportInput,
  fallbackLang: RaceResultReportLang = 'zh',
): string {
  const idx = text.lastIndexOf(DELIVERY_MARK);
  if (idx < 0) return text;
  const lang = detectRaceResultReportLang(text) ?? fallbackLang;
  const note = isRaceResultOverridden(r)
    ? [
        '',
        lang === 'zh'
          ? '注意：审计未通过，交付为人工放行，不代表问题已解决或代码已实施。'
          : 'Note: audit failed; delivered via manual override. This does not mean the issue is fixed or the code was implemented.',
      ].join('\n')
    : '';
  return `${text.slice(0, idx)}${DELIVERY_MARK}${raceResultDeliveryLine(r, lang)}${note}`;
}
