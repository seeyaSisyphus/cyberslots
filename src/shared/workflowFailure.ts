/**
 * workflowFailure — 动态工作流卡的**失败视图模型**（双端共用纯逻辑）。
 *
 * 为什么清洗放在显示层而不是适配层（契约 225 / 202）：
 *   `WorkflowRunView.error` 的原文来自 `extractResultText`，它**不剥** Claude tool_result
 *   的 `<tool_use_error> … </tool_use_error>` 包裹；引擎在拿不到原文时还会写入内部兜底串
 *   `'workflow failed'`。若在入库前清洗，排查「引擎到底发了什么」就不可逆；若各端显示层
 *   各写一份正则，新增一种错误形态要改 2~4 处且没有编译期提醒，正是移动端把 failed 显示成
 *   「已完成」那类分叉的温床。
 *
 * 为什么兜底串必须转成「未提供」：`workflow failed` 是适配层写给日志的英文内部串，直接
 * 甩到卡片上既不可读也不告诉用户任何信息；清洗后若只剩它，就当归入「引擎未提供失败原因」，
 * 由渲染层用 `WORKFLOW_FAILURE_MISSING_KEY` 的本地化兜底句呈现。
 *
 * 为什么 `summaryText` 是摘要的唯一出口：失败时引擎常把 summary 写成与 error 同值
 * （`ClaudeAdapter` 的 `summary || error`），原因块上线后会同屏出现两遍；纯空白 summary
 * 还会渲染出只有标题的空块。摘要必须走与原因同一套清洗 + 去重，**对所有状态生效**
 * （完成/取消态也走同一处渲染路径，不能失败态一套判据、完成态另一套），端内不得再直接读
 * `wf.summary`。
 *
 * 为什么 `headerIntent` 看 `memberCount` 而不是 `phases.length`：Claude 会为内嵌
 * `workflow_phase` 预建 `{ title, agents: [] }` 的空阶段，`phases.length > 0` 完全可能对应
 * 「0 个成员」。用阶段数代理成员存在性会让 0 成员失败卡既不接原因、也不显示空态句，
 * 反而多出一个「点了没变化」的死操作。
 *
 * 本模块不截断正文（契约 225：数据层/共享层不裁文本，只做空白归一），限高与省略由显示层做。
 */

/** 卡头点击应兑现的唯一意图。 */
export type WorkflowHeaderIntent =
  /** 0 成员失败且确有原因文本 → 展开/收起失败原因全文。 */
  | 'reason'
  /** 其余情形 → 照旧收放 step 列表 / 底部摘要。 */
  | 'card'
  /** 0 成员失败且没有任何原因文本 → 无可兑现内容，卡头禁用。 */
  | 'none';

export interface WorkflowFailureInput {
  readonly status: string;
  readonly error?: string | null;
  readonly summary?: string | null;
  /**
   * 卡内成员总数。必须由 `@shared/workflowMembers` 的 `workflowMemberTally` 归一
   * （投影 `agentsTotal` 与阶段内 agent 求和取较大者）；端内不得各自再算一遍。
   * 绝不能用 phases.length 代理：Claude 会预建 agents: [] 的空阶段。
   */
  readonly memberCount: number;
}

export interface WorkflowFailureView {
  /** status === 'failed' 才为 true（其余生命周期不渲染失败原因块）。 */
  readonly show: boolean;
  /** 清洗后的完整原因；'' = 引擎未提供（渲染层用 WORKFLOW_FAILURE_MISSING_KEY 兜底）。 */
  readonly text: string;
  /** 底部结论摘要的唯一渲染文本；'' = 不渲染。**所有状态**都经同一套清洗与去重：
   *  纯空白摘要清空后不再留下「只有标题」的空块，failed 态还会与原因文本去重。 */
  readonly summaryText: string;
  /** 卡头点击意图（含 'none' 禁用态）。 */
  readonly headerIntent: WorkflowHeaderIntent;
}

/** 各端字典同名键：引擎未提供失败原因。 */
export const WORKFLOW_FAILURE_MISSING_KEY = 'workflowFailureUnknown' as const;

/**
 * 引擎内部兜底串（适配层在拿不到原文时写入）：`workflow failed` / `workflow rejected`，
 * 允许尾随句点、中文句号与感叹号。
 */
const ENGINE_SENTINEL_RE = /^workflow\s+(failed|rejected)[\s.。!！]*$/i;

/** Claude tool_result 错误正文的包裹形态（大小写不敏感、跨行）。 */
const TOOL_USE_ERROR_BLOCK_RE = /<tool_use_error>([\s\S]*?)<\/tool_use_error>/gi;

/** 流式截断时可能只剩开标签或闭标签 —— 半截标签也不得漏到用户面前。 */
const TOOL_USE_ERROR_TAG_RE = /<\/?tool_use_error>/gi;

const CRLF_RE = /\r\n?/g;

/** 行尾空白（含制表符）：行首缩进必须保留，错误正文里的代码/行列号靠它对齐。 */
const TRAILING_WHITESPACE_RE = /[ \t]+$/;

/** 空行收敛：连续 3 个以上换行折成一个空行（保留段落分隔，不压成密排）。 */
const BLANK_LINE_RUN_RE = /\n{3,}/g;

/**
 * 归一失败正文：剥标签 → 统一换行 → 逐行去行尾空白 → 空行收敛 → 整体 trim。
 * 不做任何长度截断（契约 225）。
 */
export function cleanWorkflowFailureText(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';

  const withoutTags = raw
    .replace(TOOL_USE_ERROR_BLOCK_RE, '$1')
    .replace(TOOL_USE_ERROR_TAG_RE, '')
    .replace(CRLF_RE, '\n');

  // 逐行去行尾空白：纯空白行因此变成空行，交给下一步统一收敛。
  const trimmedLines = withoutTags.split('\n').map((line) => line.replace(TRAILING_WHITESPACE_RE, ''));

  return trimmedLines.join('\n').replace(BLANK_LINE_RUN_RE, '\n\n').trim();
}

/** 是否为引擎内部兜底串（非全局正则，避免 lastIndex 残留导致漏判）。 */
function isEngineSentinel(text: string): boolean {
  return ENGINE_SENTINEL_RE.test(text);
}

/**
 * 失败视图的唯一判据：清洗 → 兜底串转「未提供」→ error 优先并回落 summary → 摘要去重
 * → 卡头意图。端内只消费返回值，不得再读 `wf.error` / `wf.summary`。
 */
export function workflowFailureView(input: WorkflowFailureInput): WorkflowFailureView {
  // 摘要与原因共用同一套清洗：纯空白 / 只有标签的摘要清洗后为空，底部摘要块整块不渲染
  //（旧实现直接 `wf.summary` 判真，`"  "` 会留下一个只有「结果」标题的空块）。
  const summaryClean = cleanWorkflowFailureText(input.summary);

  if (input.status !== 'failed') {
    // 卡头点击必须能兑现内容：有成员或有摘要才翻卡级列表，否则禁用 —— 与失败卡
    // 「0 成员且无原因不接卡头」同一条纪律，不能只修一半。
    const hasBody = input.memberCount > 0 || summaryClean !== '';
    return {
      show: false,
      text: '',
      summaryText: summaryClean,
      headerIntent: hasBody ? 'card' : 'none',
    };
  }

  const errorClean = cleanWorkflowFailureText(input.error);
  const usableError = isEngineSentinel(errorClean) ? '' : errorClean;
  const usableSummary = isEngineSentinel(summaryClean) ? '' : summaryClean;

  // error 优先，空则回落 summary：引擎常只填其中一个。
  const text = usableError || usableSummary;
  // 摘要只在「真实存在且与原因不同」时渲染：同文重复出现没有信息增量。
  const summaryText = usableSummary !== '' && usableSummary !== text ? usableSummary : '';
  const headerIntent: WorkflowHeaderIntent =
    input.memberCount > 0 || summaryText !== '' ? 'card' : text !== '' ? 'reason' : 'none';

  return { show: true, text, summaryText, headerIntent };
}
