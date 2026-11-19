/**
 * askForm — omp RPC 的**提问面**解析与应答构造（纯函数）。
 *
 * 两条路径（10 号探针真机实测与 18.22+/19.0.0 核验；本适配器**启用富帧路径**，见适配器 `set_ask_dialog`）：
 *   A. 富帧（`ui.askDialog` 走此路径）：`extension_ui_request{method:"ask", questions:[...]}`
 *      —— 一帧整单，`questions[].{id,question,header?,options[],multi?,recommended?}`，
 *      选项只有 `{label,description?,preview?}`（**options 永不含 Other**，宿主自备自由文本）。
 *      应答 `{type:"extension_ui_response", id, answers:[{id,selectedOptions[],customInput?}]}`
 *      —— `answers.length` 必须 === `questions.length`、`answer.id` 必须逐一对上
 *      `question.id`，否则引擎**抛错**（`rpc-mode.ts parseAskDialogResponse`）。
 *   B. 回退（未 opt-in `set_ask_dialog`，或 `omp 18.22+` HTML `<form>` `ask` 因 RPC 无 `ui.formDialog`
 *      落入逐字段回退）：逐题 `select`（选项末尾追加 `"Other (type your own)"`，选它后引擎追发
 *      `input`（18.22+）或 `editor{promptStyle:true}`（旧版））。
 *      `OmpControlPlane` 对含该项的 `select` 自由文本作答走两步接力，绝不把自由文本直接塞进 `select.value`。
 *
 * 硬语义（不得"优化"）：
 *   · `{cancelled:true}`（无 timedOut）= **abort 整个回合**（等于用户按停止）；
 *     `{cancelled:true,timedOut:true}` = 取 `recommended` 自动作答、回合继续。
 *     故「跳过该问」**不能**用 cancelled 表达 —— 必须回 `selectedOptions: []`
 *     （引擎按该问未作答收口，回合继续）。适配器因此给每张卡一个显式 `skip` 选项。
 *   · `recommended` 是 **question 级 0-based 数字**、label **无** `(Recommended)` 后缀
 *     （Paseo 的 label 后缀剥离只对回退路径成立，富帧路径不适用）。
 *   · 引擎 `multi:true` 时多选可叠加自由文本；单选下 `selectedOptions` 与 `customInput`
 *     互斥（同给即引擎抛错）。
 */


/** 引擎回退 select 路径追加的自由文本选项原文（`tools/ask.ts`）。 */
export const OTHER_OPTION = 'Other (type your own)';

const OTHER_OPTION_DISAMBIGUATED_RE = /^Other \(type your own\) \(\d+\)$/;

/** 查找 `select` 候选列表里由引擎回退层追加的自由文本触发项。
 *  常规为 `OTHER_OPTION`；若模型选项撞名，上游 `disambiguateDisplayLabels` 会生成
 *  `Other (type your own) (N)`，从尾部反向查找可精准命中引擎追加项。 */
export function findSelectOtherOption(options: readonly string[]): string | undefined {
  for (let i = options.length - 1; i >= 0; i -= 1) {
    const item = options[i]!;
    if (item === OTHER_OPTION || OTHER_OPTION_DISAMBIGUATED_RE.test(item)) return item;
  }
  return undefined;
}

/** 适配器给提问卡追加的「跳过」选项 id（提交时**不产生**该问的答案）。 */
export const SKIP_OPTION_ID = 'skip';

export interface AskOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  id: string;
  question: string;
  header?: string;
  options: AskOption[];
  multi: boolean;
  /** 0-based 推荐项索引（越界即视为无推荐 —— 引擎给的索引可能漂移）。 */
  recommended?: number;
}

export interface AskAnswer {
  id: string;
  selectedOptions: string[];
  customInput?: string;
}

export interface ParsedAskQuestions {
  questions: AskQuestion[];
  /** 帧里存在但结构不合法、被丢弃的条目数（>0 时调用方必须记账，禁静默）。 */
  dropped: number;
}

export {
  isOptionalInput,
  parseAskQuestions,
  parseGenericQuestion,
} from './dialect/wireParse';

/** 推荐项（**必须确实落在选项里** —— 引擎给的索引可能与 options 漂移）；无则 undefined。 */
export function recommendedLabel(question: AskQuestion): string | undefined {
  const index = question.recommended;
  if (index === undefined || index < 0 || index >= question.options.length) return undefined;
  return question.options[index]!.label;
}

/**
 * 无人值守（赛马角色会话）自动作答：推荐项优先（**且须在选项内**），否则首项。
 * 多选题取推荐项 / 首项的单元素数组。
 */
export function autoAnswerFor(question: AskQuestion): AskAnswer {
  const pick = recommendedLabel(question) ?? question.options[0]?.label;
  if (pick === undefined) return { id: question.id, selectedOptions: [] };
  return { id: question.id, selectedOptions: [pick] };
}

/**
 * 单问作答 → 引擎 `answers[]` 的一项。
 *   · `note`（自由文本）非空：单选 → `selectedOptions: []` + `customInput`（互斥）；
 *     多选 → 保留已选 + `customInput`（引擎允许多选叠加自由文本）。
 *   · 只有选项：`selectedOptions` 原样。
 *   · 都没有（跳过）：`selectedOptions: []` —— **引擎按未作答收口、回合继续**。
 */
export function askAnswerFor(
  question: AskQuestion,
  selection: { options?: string[]; note?: string },
): AskAnswer {
  const note = selection.note?.trim();
  const validLabels = new Set(question.options.map((option) => option.label));
  const options =
    selection.options?.filter((option) => option.length > 0 && validLabels.has(option)) ?? [];
  if (note) {
    return question.multi
      ? { id: question.id, selectedOptions: options, customInput: note }
      : { id: question.id, selectedOptions: [], customInput: note };
  }
  return { id: question.id, selectedOptions: question.multi ? options : options.slice(0, 1) };
}

// ------------------------------------------------------------------ 单值帧

export type SingleValueMethod = 'select' | 'confirm' | 'input' | 'editor';

export interface GenericQuestion {
  method: SingleValueMethod;
  title: string;
  /** select 的候选 label（可能含 `OTHER_OPTION` —— 选中它引擎会追发 `editor`）。 */
  options: string[];
  /** confirm 的补充正文。 */
  message?: string;
  /** input 的占位符。 */
  placeholder?: string;
  /** editor 的预填文本。 */
  prefill?: string;
  /** input 的 placeholder 含 optional/skip → 空作答合法（引擎不会当作必填）。 */
  optional: boolean;
}
