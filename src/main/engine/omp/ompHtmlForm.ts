/**
 * ompHtmlForm — omp 19.1.0 HTML `<form>` 提问帧（`extension_ui_request{method:"form",html}`）的
 * **结构解析**与作答值组装（纯函数）。
 *
 * 为什么需要它：`omp 19.1.0` 起 RPC 宿主无条件提供 `ui.formDialog`（`rpc-mode.ts` 的
 * `get formDialog()` 无开关），`tools/ask.ts` 因此**不再**走 18.22+ 的逐字段回退
 * （`select` + `Other (type your own)` + `input`/`editor`），而是一次性下发整张 HTML 表单。
 * 未登记的 `method:"form"` 会被方言目录判成 `unknown` 并立即回 `{cancelled:true}`，
 * 提问被取消、回合收不了尾（真机证据：`question` / `question-multi` /
 * `question-choice-free-text` 三个场景录制全部 `last=cancelled`）。
 *
 * 本模块把整张表单**按字段**降维成提问卡所需的形状，仍由既有逐问流承载
 * （与 19.1.0 之前的回退路径同样的用户观感，不引入新的渲染层）。
 *
 * 解析口径以引擎 `packages/tui/src/html-form/parse.ts` 为唯一权威，只复刻与本程序卡面
 * 有关的语义（字段名/类型/选项值/默认选中/必填/分组），**不做**富版式还原
 * （`<img>`/`<svg>`、表格矩阵归属、章节排版一律不计入字段）。
 *
 * 硬语义（不得"优化"）：
 *   · 提交值语义与引擎 `choiceValue`/`textValue` 一致：单选/单选下拉 → 单个字符串；
 *     复选组（`type=checkbox` 共享 name）或多选下拉 → 字符串数组；文本 → 文本。
 *   · 自由文本"Other"只在引擎侧 `other` 为真时可用（`parseFormChoice` 对未匹配值会
 *     **抛错**，凭空多给一个 Other 会让整次作答失败）；`other` 必须等整组收集完再定
 *     （≥2 项、且没有任何一项自称 Other），不能在收到第一项时就下结论。
 *   · 引擎对 `required` 是**硬校验**（`fieldError` 抛错）：必填项无值时本端必须拦住，
 *     不能把空值递上去（否则提问工具整卡失败）。
 *   · 选项/题干文本可能写在控件**之后**（`<label><input …> 文案</label>`），
 *     故一律在 `</label>` 收尾时回填，不能按"控件处已拿到的文本"定格。
 */

/** 一个选项：`value` 是提交值，`label` 是卡面文案。 */
export interface OmpFormOption {
  value: string;
  label: string;
  checked: boolean;
  disabled: boolean;
}

/** 表单提交值：`text`/`choice` 为字符串、数字或数组；`<booldeck>` 卡片为布尔值。 */
export type OmpFormValue = string | number | boolean | string[];

interface OmpFormFieldBase {
  /** 控件 `name`（提交 `data` 的键）。 */
  name: string;
  /** 卡片标题：`<legend>` → 包裹 `<label>` → 字段名兜底。 */
  question: string;
  /** 同章节里字段之前的上下文块（`<p>` / `<ul>` / `<pre>` / `<table>` 文本）。 */
  context: string[];
  required: boolean;
}

/** `<booldeck>` 的单张二元判断卡：选是（`true`）、选否（`false`）或跳过（省略该键）。 */
export interface OmpFormCardField extends OmpFormFieldBase {
  kind: 'card';
  /** 右滑/确认侧文案（`<card yes>` → `<booldeck yes>` → `"Yes"`）。 */
  yes: string;
  /** 左滑/否定侧文案（`<card no>` → `<booldeck no>` → `"No"`）。 */
  no: string;
}

/** 选择类字段：单选/复选组，或 `<select>`（含 `multiple`）。 */
export interface OmpFormChoiceField extends OmpFormFieldBase {
  kind: 'choice';
  /** 复选组 / 多选下拉 → 提交数组。 */
  multi: boolean;
  /** 来自 `<select>`（单选下拉）。 */
  select: boolean;
  options: OmpFormOption[];
  /** 引擎自动追加的"Other"自由文本项（与上游同规则：非 select、≥2 项、无自带 Other）。 */
  other: boolean;
}

/** 文本类字段：`<input type=…>` 或 `<textarea>`。 */
export interface OmpFormTextField extends OmpFormFieldBase {
  kind: 'text';
  /** `<input type>`（`text`/`number`/…）或 `textarea`。 */
  type: string;
  multiline: boolean;
  value: string;
  placeholder: string;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  rows: number;
}

export type OmpFormField = OmpFormChoiceField | OmpFormTextField | OmpFormCardField;

/** 一次解析的结果：可作答字段 + `<booldeck>` 卡片 + 隐藏项 + 未渲染块计数。 */
export interface ParsedOmpForm {
  fields: OmpFormField[];
  /** `<booldeck>` 里的 `<card>`，按文档顺序展开（无名卡片只计 `droppedControls`）。 */
  cards: OmpFormCardField[];
  /** `<input type=hidden>`：引擎自己会把它并进 `data`，本端只需原样保留以便诊断。 */
  hidden: Array<[string, string]>;
  /** `<img>` / `<svg>` 等无法在卡面渲染的块数（>0 时调用方**必须**记账并提示用户）。 */
  droppedBlocks: number;
  /**
   * 无 `name` 的控件数：引擎的提交语义里它们**不产生键**（上游 `requestRpcFormDialog`
   * 只认 named 字段），本端因此不出卡、不提交；单独计数以便如实告知用户被跳过。
   */
  droppedControls: number;
}

/** 用户对一张字段卡的选择（与 `QuestionAnswerInput` 同形，保持纯函数边界）。 */
export interface OmpFormSelection {
  options?: readonly string[];
  note?: string;
}


/** 整体跳过正文的容器（模型被明令禁止写 `<script>`/`<style>`，防御性跳过）。 */
const SKIPPED_CONTENT_TAGS = new Set(['script', 'style', 'template', 'noscript', 'head', 'title']);

/** 不产生可作答字段的 input 类型（提交/按钮类由宿主提供，文件类本端没有通道）。 */
const NON_FIELD_INPUT_TYPES = new Set(['submit', 'button', 'reset', 'image', 'file', 'hidden']);

/** 自成一块的容器：进出时把文字收进上下文，避免把整张表单粘成一行。 */
const BLOCK_TAGS = new Set([
  'p',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'pre',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'blockquote',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

interface RawTag {
  name: string;
  attrs: Record<string, string>;
  selfClosing: boolean;
}

type RawToken = { kind: 'tag'; close: boolean; tag: RawTag } | { kind: 'text'; text: string };

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** 解码常见实体；解析不了的保持原文（绝不抛错）。 */
export function decodeOmpFormEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    const named = ENTITIES[body.toLowerCase()];
    if (named !== undefined) return named;
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return whole;
  });
}

const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(source)) !== null) {
    const rawName = match[1];
    if (!rawName) continue;
    const name = rawName.toLowerCase();
    if (name in attrs) continue;
    attrs[name] = decodeOmpFormEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

/** 把 HTML 切成标签/文本 token；容错优先，坏片段按文本处理。 */
function tokenizeOmpForm(html: string): RawToken[] {
  const tokens: RawToken[] = [];
  const length = html.length;
  let cursor = 0;
  let textBuffer = '';
  const flushText = () => {
    if (textBuffer.length > 0) {
      tokens.push({ kind: 'text', text: decodeOmpFormEntities(textBuffer) });
      textBuffer = '';
    }
  };
  while (cursor < length) {
    const lt = html.indexOf('<', cursor);
    if (lt < 0) {
      textBuffer += html.slice(cursor);
      break;
    }
    if (lt > cursor) textBuffer += html.slice(cursor, lt);
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      cursor = end < 0 ? length : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2);
      cursor = end < 0 ? length : end + 1;
      continue;
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt < 0) {
      textBuffer += html.slice(lt);
      break;
    }
    const inner = html.slice(lt + 1, gt);
    const close = inner.startsWith('/');
    const body = close ? inner.slice(1) : inner;
    const selfClosing = !close && body.trimEnd().endsWith('/');
    const trimmed = (selfClosing ? body.trimEnd().slice(0, -1) : body).trim();
    const spaceAt = trimmed.search(/[\s/]/);
    const rawName = (spaceAt < 0 ? trimmed : trimmed.slice(0, spaceAt)).trim().toLowerCase();
    if (!/^[a-z][a-z0-9:-]*$/.test(rawName)) {
      // `<3` 之类不是标签，按文本保留。
      textBuffer += html.slice(lt, gt + 1);
      cursor = gt + 1;
      continue;
    }
    flushText();
    tokens.push({
      kind: 'tag',
      close,
      tag: { name: rawName, attrs: parseAttrs(spaceAt < 0 ? '' : trimmed.slice(spaceAt)), selfClosing },
    });
    cursor = gt + 1;
  }
  flushText();
  return tokens;
}

function collapseSpaces(text: string): string {
  return text.replace(/[\s\u00a0\u3000]+/g, ' ').trim();
}

function numberAttr(attrs: Record<string, string>, key: string): number | undefined {
  const raw = attrs[key];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** 字段名兜底文案：`sentry_dsn` → `sentry dsn`（与上游 `#nameLabel` 同口径）。 */
function nameLabel(name: string): string {
  return name.replace(/[_-]+/g, ' ').trim();
}

interface SectionState {
  /** `<legend>` 文本（章节标题）。 */
  title: string;
  /** 章节内的上下文块（含从外层带入的引导段）。 */
  context: string[];
}

interface SelectState {
  name: string;
  multi: boolean;
  required: boolean;
  options: OmpFormOption[];
  /** 正在吃的 `<option>`。 */
  pending?: { value: string | undefined; label: string; checked: boolean; disabled: boolean };
  /** 已落库的字段（`</select>` 后回填题干用）。 */
  field?: OmpFormChoiceField;
}

interface LabelFrame {
  text: string;
  /** 组内选项：`</label>` 时回填文案。 */
  optionPatches: OmpFormOption[];
  /** 文本/下拉字段：`</label>` 时回填题干。 */
  fieldPatches: Array<{ field: OmpFormTextField | OmpFormChoiceField; preferSectionTitle: boolean }>;
}

interface TextareaState {
  attrs: Record<string, string>;
  label: string;
  field?: OmpFormTextField;
}

const MERMAID_CLASS_RE = /(?:^|\s)(?:language-)?mermaid(?:\s|$)/i;
/** `<card>` 内归为非题干上下文的容器（与上游 `cardTitle` 一致：跳过 list/table/pre/mermaid，只拿文本块当题干）。 */
const CARD_NON_TEXT_TAGS = new Set(['ul', 'ol', 'table']);

interface DeckState {
  yes: string;
  no: string;
}

interface CardBlock {
  kind: 'text' | 'context' | 'alt';
  text: string;
}

interface CardPreState {
  text: string;
  mermaid: boolean;
}

interface CardState {
  name: string;
  yes: string;
  no: string;
  blocks: CardBlock[];
  nonTextStack: string[];
  pre?: CardPreState;
}

/**
 * 解析引擎下发的 HTML `<form>`。
 *
 * 永不抛错：无法识别的片段进入 `droppedBlocks` 计数或直接被跳过，
 * 由调用方决定提示/记账（禁静默吞掉结构性内容）。
 */
export function parseOmpFormHtml(html: string): ParsedOmpForm {
  const fields: OmpFormField[] = [];
  const cards: OmpFormCardField[] = [];
  const hidden: Array<[string, string]> = [];
  const groupIndex = new Map<string, number>();
  let droppedBlocks = 0;

  const rootSection: SectionState = { title: '', context: [] };
  const sections: SectionState[] = [rootSection];
  const currentSection = (): SectionState => sections[sections.length - 1] ?? rootSection;
  /** 未被字段消费的表单上下文/章节标题，在首张命名 `<card>` 上带出（与上游 `askFieldByField` 的 `intro` 同口径）。 */
  let pendingDeckIntro: string[] = [];

  const labels: LabelFrame[] = [];
  let legendDepth = 0;
  let legendText = '';
  let textarea: TextareaState | undefined;
  let textareaText = '';
  let select: SelectState | undefined;
  let droppedControls = 0;
  let skipDepth = 0;
  let skipTag = '';
  let blockBuffer = '';
  const deckStack: DeckState[] = [];
  let activeCard: CardState | undefined;

  const currentDeck = (): DeckState | undefined => deckStack[deckStack.length - 1];

  const pushCardBlock = (kind: CardBlock['kind'], text: string) => {
    if (!activeCard || !text) return;
    activeCard.blocks.push({ kind, text });
  };

  const flushBlockBuffer = () => {
    const raw = blockBuffer;
    blockBuffer = '';
    const clean = collapseSpaces(raw);
    if (!clean) return;
    if (activeCard) {
      pushCardBlock(activeCard.nonTextStack.length > 0 ? 'context' : 'text', clean);
      return;
    }
    // `<booldeck>` 内、`<card>` 之外的内容，上游只取 `querySelectorAll('card')`，其余静默丢弃。
    if (deckStack.length > 0) return;
    currentSection().context.push(clean);
    pendingDeckIntro.push(clean);
  };

  const finishCardPre = () => {
    if (!activeCard?.pre) return;
    const { text, mermaid } = activeCard.pre;
    activeCard.pre = undefined;
    const cleaned = mermaid ? text.trim() : text.replace(/^\r?\n/, '').trimEnd();
    if (cleaned) pushCardBlock('context', cleaned);
  };

  const finishCard = () => {
    if (!activeCard) return;
    finishCardPre();
    flushBlockBuffer();
    const card = activeCard;
    activeCard = undefined;
    labels.length = 0;
    if (!card.name) {
      droppedControls += 1;
      return;
    }
    let questionIndex = card.blocks.findIndex((block) => block.kind === 'text');
    if (questionIndex < 0) {
      questionIndex = card.blocks.findIndex((block) => block.kind === 'alt');
    }
    const question =
      (questionIndex >= 0 ? card.blocks[questionIndex]?.text : undefined) || nameLabel(card.name) || card.name;
    const intro = pendingDeckIntro.splice(0);
    const context = [
      ...intro,
      ...card.blocks.flatMap((block, index) => (index === questionIndex ? [] : [block.text])),
    ];
    cards.push({
      kind: 'card',
      name: card.name,
      question,
      context,
      required: false,
      yes: card.yes,
      no: card.no,
    });
  };

  const currentLabelText = (): string => collapseSpaces(labels.map((frame) => frame.text).join(' '));

  const rememberLabelOption = (option: OmpFormOption) => {
    const frame = labels[labels.length - 1];
    if (frame) frame.optionPatches.push(option);
  };

  const rememberLabelField = (
    field: OmpFormTextField | OmpFormChoiceField,
    preferSectionTitle: boolean,
  ) => {
    const frame = labels[labels.length - 1];
    if (frame) frame.fieldPatches.push({ field, preferSectionTitle });
  };

  const makeChoiceField = (input: {
    name: string;
    multi: boolean;
    select: boolean;
    options: OmpFormOption[];
    required: boolean;
    question: string;
  }): OmpFormChoiceField => ({
    kind: 'choice',
    name: input.name,
    multi: input.multi,
    select: input.select,
    options: input.options,
    // 整组收集完后再定性（上游 `build()` 同口径）。
    other: false,
    required: input.required,
    question: collapseSpaces(input.question) || nameLabel(input.name),
    context: [...currentSection().context],
  });

  const pushTextField = (input: {
    name: string;
    type: string;
    multiline: boolean;
    value: string;
    placeholder: string;
    required: boolean;
    label: string;
    min?: number | undefined;
    max?: number | undefined;
    minLength?: number | undefined;
    maxLength?: number | undefined;
    pattern?: string | undefined;
    rows: number;
  }): OmpFormTextField => {
    const question =
      collapseSpaces(input.label) || collapseSpaces(currentSection().title) || nameLabel(input.name);
    const field: OmpFormTextField = {
      kind: 'text',
      name: input.name,
      type: input.type,
      multiline: input.multiline,
      value: input.value,
      placeholder: input.placeholder,
      required: input.required,
      question,
      context: [...currentSection().context],
      rows: input.rows,
      ...(input.min === undefined ? {} : { min: input.min }),
      ...(input.max === undefined ? {} : { max: input.max }),
      ...(input.minLength === undefined ? {} : { minLength: input.minLength }),
      ...(input.maxLength === undefined ? {} : { maxLength: input.maxLength }),
      ...(input.pattern === undefined ? {} : { pattern: input.pattern }),
    };
    pendingDeckIntro = [];
    fields.push(field);
    return field;
  };

  const addChoiceOption = (attrs: Record<string, string>) => {
    const type = (attrs.type ?? '').toLowerCase();
    if (type !== 'radio' && type !== 'checkbox') return;
    const name = (attrs.name ?? '').trim();
    // 控件文案常在控件之后：先留空，`</label>` 收尾回填。
    const option: OmpFormOption = {
      value: attrs.value ?? 'on',
      label: '',
      checked: 'checked' in attrs,
      disabled: 'disabled' in attrs,
    };
    rememberLabelOption(option);
    if (!name) {
      // 无名控件不参与提交（引擎只认 named 字段），本端不出卡：单独记账。
      droppedControls += 1;
      return;
    }
    const key = `${type}\u0000${name}`;
    const existing = groupIndex.get(key);
    if (existing !== undefined) {
      const field = fields[existing];
      if (field && field.kind === 'choice') {
        field.options.push(option);
        field.required = field.required || 'required' in attrs;
      }
      return;
    }
    const field = makeChoiceField({
      name,
      multi: type === 'checkbox',
      select: false,
      options: [option],
      required: 'required' in attrs,
      question: currentSection().title,
    });
    groupIndex.set(key, fields.length);
    pendingDeckIntro = [];
    fields.push(field);
  };

  const finishSelect = () => {
    if (!select) return;
    const pending = select.pending;
    if (pending) select.options.push(finishOption(pending));
    select.pending = undefined;
    const state = select;
    select = undefined;
    if (!state.name) {
      droppedControls += 1;
      return;
    }
    const options = state.options;
    if (!state.multi && !options.some((option) => option.checked)) {
      const first = options.find((option) => !option.disabled);
      if (first) first.checked = true;
    }
    const field = makeChoiceField({
      name: state.name,
      multi: state.multi,
      select: true,
      options,
      required: state.required,
      question: currentSection().title || currentLabelText(),
    });
    state.field = field;
    pendingDeckIntro = [];
    fields.push(field);
    rememberLabelField(field, true);
  };

  const finishOption = (pending: NonNullable<SelectState['pending']>): OmpFormOption => {
    const label = collapseSpaces(pending.label);
    return {
      // 引擎口径：没有 `value` 时用选项文本。
      value: pending.value ?? label,
      label,
      checked: pending.checked,
      disabled: pending.disabled,
    };
  };

  const finishTextarea = () => {
    if (!textarea) return;
    const state = textarea;
    textarea = undefined;
    const value = textareaText.replace(/^\r?\n/, '');
    textareaText = '';
    if (!state.attrs.name) {
      droppedControls += 1;
      return;
    }
    const field = pushTextField({
      name: state.attrs.name,
      type: 'textarea',
      multiline: true,
      value,
      placeholder: state.attrs.placeholder ?? '',
      required: 'required' in state.attrs,
      label: state.label,
      minLength: numberAttr(state.attrs, 'minlength'),
      maxLength: numberAttr(state.attrs, 'maxlength'),
      rows: numberAttr(state.attrs, 'rows') ?? 4,
    });
    state.field = field;
    rememberLabelField(field, false);
  };

  const openInput = (attrs: Record<string, string>) => {
    const type = (attrs.type ?? 'text').toLowerCase();
    if (type === 'hidden') {
      const name = (attrs.name ?? '').trim();
      if (name) hidden.push([name, attrs.value ?? '']);
      return;
    }
    if (NON_FIELD_INPUT_TYPES.has(type)) return;
    if (type === 'radio' || type === 'checkbox') {
      addChoiceOption(attrs);
      return;
    }
    const name = (attrs.name ?? '').trim();
    if (!name) {
      droppedControls += 1;
      return;
    }
    const field = pushTextField({
      name,
      type,
      multiline: false,
      value: attrs.value ?? '',
      placeholder: attrs.placeholder ?? '',
      required: 'required' in attrs,
      label: currentLabelText(),
      min: numberAttr(attrs, 'min'),
      max: numberAttr(attrs, 'max'),
      minLength: numberAttr(attrs, 'minlength'),
      maxLength: numberAttr(attrs, 'maxlength'),
      pattern: attrs.pattern,
      rows: 1,
    });
    rememberLabelField(field, false);
  };

  const openFieldset = () => {
    flushBlockBuffer();
    // 外层（root）的引导段随第一个 fieldset 带入，避免"请选择："这类引导语丢失、
    // 也避免被同一层的后续 fieldset 重复继承。
    const carried = sections.length === 1 ? currentSection().context.splice(0) : [];
    sections.push({ title: '', context: carried });
  };

  const closeLabel = () => {
    const frame = labels.pop();
    if (!frame) return;
    const text = collapseSpaces(frame.text);
    if (!text) return;
    if (activeCard) {
      pushCardBlock(activeCard.nonTextStack.length > 0 ? 'context' : 'text', text);
      return;
    }
    for (const option of frame.optionPatches) {
      if (!option.label) option.label = text;
    }
    for (const patch of frame.fieldPatches) {
      if (patch.preferSectionTitle) {
        if (!currentSection().title) patch.field.question = text;
      } else {
        patch.field.question = text;
      }
    }
  };

  for (const token of tokenizeOmpForm(html)) {
    if (token.kind === 'text') {
      if (skipDepth > 0) continue;
      if (activeCard?.pre) {
        activeCard.pre.text += token.text;
        continue;
      }
      if (legendDepth > 0) {
        legendText += token.text;
        continue;
      }
      if (select?.pending) {
        select.pending.label += token.text;
        continue;
      }
      if (textarea) {
        textareaText += token.text;
        continue;
      }
      const frame = labels[labels.length - 1];
      if (frame) {
        frame.text += token.text;
        continue;
      }
      blockBuffer += token.text;
      continue;
    }

    const { name: tag, attrs, selfClosing } = token.tag;

    if (token.close) {
      if (skipDepth > 0) {
        if (tag === skipTag) skipDepth -= 1;
        continue;
      }
      if (activeCard) {
        if (tag === 'card') {
          finishCard();
          continue;
        }
        if (activeCard.pre) {
          if (tag === 'pre') finishCardPre();
          continue;
        }
        if (tag === 'label') {
          closeLabel();
          continue;
        }
        if (CARD_NON_TEXT_TAGS.has(tag)) {
          flushBlockBuffer();
          const top = activeCard.nonTextStack[activeCard.nonTextStack.length - 1];
          if (top === tag) activeCard.nonTextStack.pop();
          continue;
        }
        if (BLOCK_TAGS.has(tag) || tag === 'fieldset' || tag === 'legend') {
          flushBlockBuffer();
        }
        continue;
      }
      switch (tag) {
        case 'booldeck':
          if (deckStack.length > 0) deckStack.pop();
          break;
        case 'legend':
          if (legendDepth > 0) {
            legendDepth -= 1;
            const title = collapseSpaces(legendText);
            if (title) {
              if (!currentSection().title) currentSection().title = title;
              pendingDeckIntro.push(title);
            }
            legendText = '';
          }
          break;
        case 'fieldset':
          flushBlockBuffer();
          if (sections.length > 1) sections.pop();
          break;
        case 'label':
          closeLabel();
          break;
        case 'select':
          finishSelect();
          break;
        case 'option':
          if (select?.pending) {
            select.options.push(finishOption(select.pending));
            select.pending = undefined;
          }
          break;
        case 'textarea':
          finishTextarea();
          break;
        default:
          if (BLOCK_TAGS.has(tag)) flushBlockBuffer();
          break;
      }
      if (BLOCK_TAGS.has(tag)) flushBlockBuffer();
      continue;
    }

    if (skipDepth > 0) {
      if (!selfClosing && tag === skipTag) skipDepth += 1;
      continue;
    }
    if (SKIPPED_CONTENT_TAGS.has(tag)) {
      if (!selfClosing) {
        skipDepth += 1;
        skipTag = tag;
      }
      continue;
    }

    if (activeCard) {
      if (activeCard.pre) {
        if (tag === 'code' && !activeCard.pre.text.trim() && MERMAID_CLASS_RE.test(attrs.class ?? '')) {
          activeCard.pre.mermaid = true;
        } else if (tag === 'br') {
          activeCard.pre.text += '\n';
        }
        continue;
      }
      switch (tag) {
        case 'card':
        case 'booldeck':
        case 'select':
        case 'textarea':
          // `<card>` 内不许嵌套 `<card>`/`<booldeck>` 或出现控件（上游 `#inCard` 语义）。
          flushBlockBuffer();
          if (!selfClosing) {
            skipDepth += 1;
            skipTag = tag;
          }
          break;
        case 'input':
          flushBlockBuffer();
          break;
        case 'pre':
          flushBlockBuffer();
          if (!selfClosing) {
            activeCard.pre = {
              text: '',
              mermaid: MERMAID_CLASS_RE.test(attrs.class ?? ''),
            };
          }
          break;
        case 'label':
          flushBlockBuffer();
          labels.push({ text: '', optionPatches: [], fieldPatches: [] });
          break;
        case 'img': {
          flushBlockBuffer();
          const alt = collapseSpaces(attrs.alt ?? '');
          const frame = labels[labels.length - 1];
          if (frame) {
            frame.text += alt;
          } else {
            droppedBlocks += 1;
            if (alt) pushCardBlock('alt', alt);
          }
          break;
        }
        case 'svg': {
          flushBlockBuffer();
          droppedBlocks += 1;
          const alt = collapseSpaces(attrs['aria-label'] ?? attrs.alt ?? '');
          if (alt) pushCardBlock('alt', alt);
          if (!selfClosing) {
            skipDepth += 1;
            skipTag = tag;
          }
          break;
        }
        case 'br': {
          const frame = labels[labels.length - 1];
          if (frame) frame.text += ' ';
          else blockBuffer += ' ';
          break;
        }
        default:
          if (CARD_NON_TEXT_TAGS.has(tag)) {
            flushBlockBuffer();
            if (!selfClosing) activeCard.nonTextStack.push(tag);
          } else if (BLOCK_TAGS.has(tag) || tag === 'fieldset' || tag === 'legend') {
            flushBlockBuffer();
          }
          break;
      }
      continue;
    }

    switch (tag) {
      case 'booldeck':
        flushBlockBuffer();
        if (!selfClosing) {
          deckStack.push({
            yes: collapseSpaces(attrs.yes ?? '') || 'Yes',
            no: collapseSpaces(attrs.no ?? '') || 'No',
          });
        }
        break;
      case 'card':
        if (deckStack.length === 0) break;
        flushBlockBuffer();
        labels.length = 0;
        activeCard = {
          name: (attrs.name ?? '').trim(),
          yes: collapseSpaces(attrs.yes ?? '') || currentDeck()?.yes || 'Yes',
          no: collapseSpaces(attrs.no ?? '') || currentDeck()?.no || 'No',
          blocks: [],
          nonTextStack: [],
        };
        if (selfClosing) finishCard();
        break;
      case 'fieldset':
        if (deckStack.length > 0) break;
        openFieldset();
        break;
      case 'legend':
        if (deckStack.length > 0) break;
        legendDepth += 1;
        legendText = '';
        break;
      case 'label':
        if (deckStack.length > 0) break;
        flushBlockBuffer();
        labels.push({ text: '', optionPatches: [], fieldPatches: [] });
        break;
      case 'select':
        if (deckStack.length > 0) {
          if (!selfClosing) {
            skipDepth += 1;
            skipTag = tag;
          }
          break;
        }
        flushBlockBuffer();
        select = {
          name: (attrs.name ?? '').trim(),
          multi: 'multiple' in attrs,
          required: 'required' in attrs,
          options: [],
        };
        break;
      case 'option':
        if (select) {
          select.pending = {
            value: attrs.value,
            label: '',
            checked: 'selected' in attrs,
            disabled: 'disabled' in attrs,
          };
        }
        break;
      case 'textarea':
        if (deckStack.length > 0) {
          if (!selfClosing) {
            skipDepth += 1;
            skipTag = tag;
          }
          break;
        }
        flushBlockBuffer();
        textarea = { attrs, label: currentLabelText() };
        textareaText = '';
        break;
      case 'input':
        if (deckStack.length > 0) break;
        flushBlockBuffer();
        if (select) break;
        openInput(attrs);
        break;
      case 'img': {
        if (deckStack.length > 0) break;
        flushBlockBuffer();
        // `<label>` 内的图片按 alt 当文本；独立图片无法在卡面渲染 → 记账 + 保留 alt 提示。
        const alt = collapseSpaces(attrs.alt ?? '');
        const frame = labels[labels.length - 1];
        if (frame) {
          frame.text += alt;
        } else {
          droppedBlocks += 1;
          if (alt) {
            currentSection().context.push(alt);
            pendingDeckIntro.push(alt);
          }
        }
        break;
      }
      case 'svg':
        if (deckStack.length > 0) break;
        flushBlockBuffer();
        droppedBlocks += 1;
        break;
      case 'br': {
        if (deckStack.length > 0) break;
        const frame = labels[labels.length - 1];
        if (frame) frame.text += ' ';
        else blockBuffer += ' ';
        break;
      }
      default:
        if (BLOCK_TAGS.has(tag)) flushBlockBuffer();
        break;
    }
  }

  // 收尾：未闭合的 select/textarea/card 也要落字段（浏览器/DOM 解析同样会补全）。
  finishCard();
  finishSelect();
  finishTextarea();
  flushBlockBuffer();

  for (const field of fields) {
    if (field.kind !== 'choice') continue;
    if (field.select) {
      for (const option of field.options) {
        if (!option.label) option.label = option.value;
      }
      continue;
    }
    for (const option of field.options) {
      if (!option.label) option.label = option.value || field.name;
    }
    // 上游 `build()`：非 select、≥2 项、且没有任何一项自称 Other → 宿主补自由文本位。
    field.other =
      field.options.length >= 2 && !field.options.some((option) => /^other\b/i.test(option.label));
  }

  return { fields, cards, hidden, droppedBlocks, droppedControls };
}

/** 复选组 / 多选下拉 → 提交数组（与上游 `isArrayChoice` 同口径）。 */
export function isOmpFormArrayChoice(field: OmpFormChoiceField): boolean {
  return field.multi && field.options.length > 1;
}

/**
 * 一张字段卡的选择 → 提交值（与上游 `choiceValue` / `textValue` 同语义）。
 * `undefined` 表示该字段不贡献任何值（提交时整键省略）。
 */
export function ompFormFieldValue(
  field: OmpFormField,
  selection: OmpFormSelection,
): OmpFormValue | undefined {
  if (field.kind === 'card') {
    for (const picked of selection.options ?? []) {
      if (picked === 'true') return true;
      if (picked === 'false') return false;
    }
    return undefined;
  }
  if (field.kind === 'text') {
    const note = selection.note ?? '';
    if ((field.type === 'number' || field.type === 'range') && note.trim() !== '') {
      const parsed = Number(note);
      if (Number.isFinite(parsed)) return parsed;
    }
    return note;
  }
  const wanted = new Set(selection.options ?? []);
  const picked = field.options.filter((option) => wanted.has(option.value) && !option.disabled);
  const typed = field.other ? (selection.note ?? '').trim() : '';
  if (isOmpFormArrayChoice(field)) {
    const values = picked.map((option) => option.value);
    return typed ? [...values, typed] : values;
  }
  const single = typed || picked[0]?.value;
  return single === undefined || single === '' ? undefined : single;
}

/**
 * 无人值守（赛马角色会话）自动作答：回引擎**预选值**（与上游 `defaultFormData` 同口径），
 * 让表单按它自己的默认答案收口；`<booldeck>` 卡片没有默认选边，按跳过省略。
 */
export function ompFormDefaultData(form: ParsedOmpForm): Record<string, OmpFormValue> {
  const data: Record<string, OmpFormValue> = {};
  for (const [name, value] of form.hidden) data[name] = value;
  for (const field of form.fields) {
    if (!field.name) continue;
    if (field.kind === 'text') {
      const value = ompFormFieldValue(field, { note: field.value });
      if (value !== undefined) data[field.name] = value;
      continue;
    }
    if (field.kind !== 'choice') continue;
    const checked = field.options.filter((option) => option.checked).map((option) => option.value);
    const value = ompFormFieldValue(field, { options: checked });
    if (value !== undefined) data[field.name] = value;
  }
  return data;
}
