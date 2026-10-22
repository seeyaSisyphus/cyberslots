/**
 * askForm — omp RPC 的**提问面**解析与应答构造（纯函数）。
 *
 * 两条路径（10 号探针真机实测；本适配器**启用富帧路径**，见适配器 `set_ask_dialog`）：
 *   A. 富帧（推荐，本适配器采用）：`extension_ui_request{method:"ask", questions:[...]}`
 *      —— 一帧整单，`questions[].{id,question,header?,options[],multi?,recommended?}`，
 *      选项只有 `{label,description?,preview?}`（**options 永不含 Other**，宿主自备自由文本）。
 *      应答 `{type:"extension_ui_response", id, answers:[{id,selectedOptions[],customInput?}]}`
 *      —— `answers.length` 必须 === `questions.length`、`answer.id` 必须逐一对上
 *      `question.id`，否则引擎**抛错**（`rpc-mode.ts parseAskDialogResponse`）。
 *   B. 回退（未 opt-in `set_ask_dialog` 时）：逐题 `select`（选项末尾追加
 *      `"Other (type your own)"`，选它才发 `editor{promptStyle:true}`）。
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

/** 引擎回退 select 路径追加的自由文本选项原文（`tools/ask.ts:51`）。 */
export const OTHER_OPTION = 'Other (type your own)';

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 解析富 `ask` 帧的 `questions[]`（逐字段校验；不合法条目计入 `dropped`）。 */
export function parseAskQuestions(frame: Record<string, unknown>): ParsedAskQuestions {
  const raw = Array.isArray(frame.questions) ? frame.questions : [];
  const questions: AskQuestion[] = [];
  let dropped = 0;
  for (const item of raw) {
    if (!isRecord(item)) {
      dropped += 1;
      continue;
    }
    const id = str(item.id);
    const question = str(item.question);
    const optionsRaw = Array.isArray(item.options) ? item.options : undefined;
    if (!id || !question || !optionsRaw) {
      dropped += 1;
      continue;
    }
    const options: AskOption[] = [];
    for (const optionValue of optionsRaw) {
      if (!isRecord(optionValue)) {
        dropped += 1;
        continue;
      }
      const label = str(optionValue.label);
      if (!label) {
        dropped += 1;
        continue;
      }
      const description = str(optionValue.description);
      options.push(description ? { label, description } : { label });
    }
    const header = str(item.header);
    const recommended =
      typeof item.recommended === 'number' && Number.isInteger(item.recommended) && item.recommended >= 0
        ? item.recommended
        : undefined;
    questions.push({
      id,
      question,
      ...(header ? { header } : {}),
      options,
      multi: item.multi === true,
      ...(recommended !== undefined ? { recommended } : {}),
    });
  }
  return { questions, dropped };
}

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
  const options = selection.options?.filter((option) => option.length > 0) ?? [];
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

/** `input` 的 placeholder 是否声明「可留空」（Paseo 同口径）。 */
export function isOptionalInput(placeholder: string | undefined): boolean {
  return /\boptional\b|\bskip\b/i.test(placeholder ?? '');
}

/**
 * 解析**单值** UI 帧（select/confirm/input/editor）—— 提问两路径之外的通用交互面。
 * 与审批的区别由调用方先判（审批 = 恰 `["Approve","Deny"]` 的 select）。
 * 返回 undefined = 不认识的形态（调用方记账后显式取消，绝不静默悬挂）。
 */
export function parseGenericQuestion(frame: Record<string, unknown>): GenericQuestion | undefined {
  const method = str(frame.method);
  const title = str(frame.title) ?? '';
  switch (method) {
    case 'select': {
      const raw = Array.isArray(frame.options) ? frame.options : [];
      const options = raw.filter((option): option is string => typeof option === 'string' && option.length > 0);
      if (options.length === 0) return undefined;
      return { method: 'select', title, options, optional: false };
    }
    case 'confirm': {
      const message = str(frame.message);
      return { method: 'confirm', title, options: [], ...(message ? { message } : {}), optional: false };
    }
    case 'input': {
      const placeholder = str(frame.placeholder);
      return {
        method: 'input',
        title,
        options: [],
        ...(placeholder ? { placeholder } : {}),
        optional: isOptionalInput(placeholder),
      };
    }
    case 'editor': {
      const prefill = str(frame.prefill);
      return { method: 'editor', title, options: [], ...(prefill ? { prefill } : {}), optional: false };
    }
    default:
      return undefined;
  }
}
