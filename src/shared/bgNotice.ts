/**
 * bgNotice — 后台任务完成公告（notice.type='bgDone'）的文案选择规则（纯函数）。
 *
 * 三处消费同一套规则，避免文案分叉：
 *   ① 桌面 chatStore 合成系统消息时（写定型 text，供旧端/旧记录回退）；
 *   ② 桌面 MessageItem 渲染 system 消息时（有 notice 就按当前语言重渲染）；
 *   ③ 手机 MessageBubble 同理（手机 locale 独立于桌面，落盘 text 的语言可能不是
 *      手机的语言 —— 这正是 notice 结构化的原因）。
 *
 * i18n 键由各端自己的字典实现（desktop: src/renderer/src/i18n/domains/shell.ts，
 * mobile: mobile/src/i18n/*.ts），本模块只决定「用哪个键、填什么参数」。
 */

/** 公告里最多列几个任务名（超出只计数，避免长标题刷屏）。 */
export const BG_NOTICE_MAX_NAMES = 3;

/** 结构化公告载荷（与 UnifiedMessage system 变体的 notice 字段同构）。 */
export interface BgDoneNotice {
  type: 'bgDone';
  /** 引擎给的任务名（适配器登记，可为空 —— 缺席的条目只计数不占位）。 */
  names: string[];
  /** 窗口内累计的任务数（含无名的）。 */
  count: number;
}

export interface BgNoticeRender {
  /** i18n 键（各端字典里的同名键）。 */
  key: 'bgNoticeDone' | 'bgNoticeDoneUnnamed' | 'bgNoticeDoneMany' | 'bgNoticeDoneManyUnnamed';
  params: Record<string, string | number>;
}

/** 选键 + 填参。`sep` 由调用方按自己的语言给（zh '、' / en ', '）—— 本模块不读语言。 */
export function bgNoticeRender(notice: Pick<BgDoneNotice, 'names' | 'count'>, sep: string): BgNoticeRender {
  const names = notice.names.slice(0, BG_NOTICE_MAX_NAMES);
  if (notice.count <= 1) {
    return names.length ? { key: 'bgNoticeDone', params: { name: names[0]! } } : { key: 'bgNoticeDoneUnnamed', params: {} };
  }
  return names.length
    ? { key: 'bgNoticeDoneMany', params: { names: names.join(sep), count: notice.count } }
    : { key: 'bgNoticeDoneManyUnnamed', params: { count: notice.count } };
}

/** 语言 → 任务名分隔符（中文顿号 / 英文逗号）。 */
export function bgNoticeSeparator(lang: string): string {
  return lang === 'zh' ? '、' : ', ';
}
