/**
 * omp 19.1.0 HTML `<form>` 提问帧解析与作答值组装单测。
 *
 * 帧样本是 **omp 19.1.0 真机原文**（探针对 `ask` 工具抓到的原生 `method:"form"` 帧，
 * 逐字节照抄，未做改写）：`question` / `question-multi` / `question-choice-free-text` /
 * `question-free-text` 四个录制场景各自产出的表单。
 *
 * 钉住的契约（权威=引擎 `packages/tui/src/html-form/{parse,data}.ts`）：
 *   · 共享 name 的 radio/checkbox 合并成一个选择字段；`<select>` 是独立字段；
 *   · `other` 只在「非 select、≥2 项、无自带 Other 项」时为真 —— 凭空多给一个自由文本
 *     会让引擎 `parseFormChoice` 抛错、整次作答失败；
 *   · 提交值语义：单选 → 字符串；复选组/多选下拉 → 字符串数组；文本 → 文本；
 *   · 单选 `<select>` 未标 selected 时默认选第一项（引擎同口径）；
 *   · 坏 HTML 只降级不抛错（`droppedBlocks` 记账，禁静默）。
 */
import { describe, expect, it } from 'vitest';

import {
  isOmpFormArrayChoice,
  ompFormDefaultData,
  ompFormFieldValue,
  parseOmpFormHtml,
  type OmpFormChoiceField,
  type OmpFormTextField,
} from './ompHtmlForm';

/** 真机样本 1：`question` 场景（单组三选项 + checked 默认项）。 */
const SINGLE_CHOICE_FORM = `<form>
  <fieldset>
    <legend>Which code review mode do you prefer?</legend>
    <label><input type="radio" name="mode" value="strict" checked> Strict: every issue must be fixed</label>
    <label><input type="radio" name="mode" value="balanced"> Balanced: block only critical issues</label>
    <label><input type="radio" name="mode" value="suggestions"> Suggestions only: no blocking</label>
  </fieldset>
</form>`;

/** 真机样本 2：`question-multi` 场景（两个 fieldset 各自成问）。 */
const MULTI_CHOICE_FORM = `<form>
  <fieldset>
    <legend>Which color do you prefer?</legend>
    <label><input type="radio" name="color" value="red" checked> red</label>
    <label><input type="radio" name="color" value="blue"> blue</label>
  </fieldset>
  <fieldset>
    <legend>Which size do you prefer?</legend>
    <label><input type="radio" name="size" value="small" checked> small</label>
    <label><input type="radio" name="size" value="large"> large</label>
  </fieldset>
</form>`;

/** 真机样本 3：`question-choice-free-text` 场景（`<p>` 上下文 + legend 题干）。 */
const CONTEXT_CHOICE_FORM = `<form>
  <p>Please choose one:</p>
  <fieldset>
    <legend>Choice</legend>
    <label><input type="radio" name="choice" value="Option A" checked> Option A</label>
    <label><input type="radio" name="choice" value="Option B"> Option B</label>
  </fieldset>
</form>`;

/** 真机样本 4：`question-free-text` 场景（无 fieldset，题干在 `<label>` 里）。 */
const FREE_TEXT_FORM = `<form>
  <label>What is the most recent thing you have been working on? <input type="text" name="recent_work" placeholder="Type your answer here"></label>
</form>`;

function choiceField(html: string, name: string): OmpFormChoiceField {
  const field = parseOmpFormHtml(html).fields.find((item) => item.name === name);
  expect(field, `字段 ${name} 未解析出来`).toBeDefined();
  expect(field!.kind).toBe('choice');
  return field as OmpFormChoiceField;
}

function textField(html: string, name: string): OmpFormTextField {
  const field = parseOmpFormHtml(html).fields.find((item) => item.name === name);
  expect(field, `字段 ${name} 未解析出来`).toBeDefined();
  expect(field!.kind).toBe('text');
  return field as OmpFormTextField;
}

describe('parseOmpFormHtml：真机表单', () => {
  it('单选组：共享 name 合并成一个字段，legend 成为题干，checked 默认项保真', () => {
    const form = parseOmpFormHtml(SINGLE_CHOICE_FORM);
    expect(form.fields).toHaveLength(1);
    const field = choiceField(SINGLE_CHOICE_FORM, 'mode');
    expect(field.question).toBe('Which code review mode do you prefer?');
    expect(field.multi).toBe(false);
    expect(field.select).toBe(false);
    expect(field.options.map((option) => option.value)).toEqual(['strict', 'balanced', 'suggestions']);
    expect(field.options.map((option) => option.checked)).toEqual([true, false, false]);
    expect(field.options[0]!.label).toBe('Strict: every issue must be fixed');
    // ≥2 项且没有自带 Other → 引擎会给自由文本位。
    expect(field.other).toBe(true);
    expect(field.required).toBe(false);
  });

  it('两个 fieldset：每个 fieldset 各自成问，名字/默认值互不串味', () => {
    const form = parseOmpFormHtml(MULTI_CHOICE_FORM);
    expect(form.fields.map((field) => field.name)).toEqual(['color', 'size']);
    const color = choiceField(MULTI_CHOICE_FORM, 'color');
    const size = choiceField(MULTI_CHOICE_FORM, 'size');
    expect(color.question).toBe('Which color do you prefer?');
    expect(size.question).toBe('Which size do you prefer?');
    expect(color.options.filter((option) => option.checked).map((option) => option.value)).toEqual(['red']);
    expect(size.options.filter((option) => option.checked).map((option) => option.value)).toEqual(['small']);
  });

  it('`<p>` 上下文进字段 context，legend 仍是题干', () => {
    const field = choiceField(CONTEXT_CHOICE_FORM, 'choice');
    expect(field.question).toBe('Choice');
    expect(field.context).toEqual(['Please choose one:']);
  });

  it('文本字段：题干取包裹 `<label>` 文本，placeholder 保真', () => {
    const form = parseOmpFormHtml(FREE_TEXT_FORM);
    expect(form.fields).toHaveLength(1);
    const field = textField(FREE_TEXT_FORM, 'recent_work');
    expect(field.question).toBe('What is the most recent thing you have been working on?');
    expect(field.type).toBe('text');
    expect(field.multiline).toBe(false);
    expect(field.placeholder).toBe('Type your answer here');
    expect(field.required).toBe(false);
  });
});

describe('parseOmpFormHtml：字段形态', () => {
  it('复选组共享 name → multi=true，提交数组；单复选（只 1 项）不提交数组', () => {
    const grouped = `<form><fieldset><legend>Pick</legend>
      <label><input type="checkbox" name="f" value="a" checked> A</label>
      <label><input type="checkbox" name="f" value="b"> B</label>
      </fieldset></form>`;
    const field = choiceField(grouped, 'f');
    expect(field.multi).toBe(true);
    expect(isOmpFormArrayChoice(field)).toBe(true);

    const lone = `<form><label><input type="checkbox" name="agree"> I agree</label></form>`;
    const single = choiceField(lone, 'agree');
    expect(single.multi).toBe(true);
    // 引擎 `isArrayChoice` = multi && options.length > 1 → 单项复选提交单值。
    expect(isOmpFormArrayChoice(single)).toBe(false);
  });

  it('单选 `<select>` 未标 selected 时默认第一项；`multiple` 提交数组', () => {
    const single = `<form><label>Size <select name="size"><option value="s">S</option><option value="m">M</option></select></label></form>`;
    const size = choiceField(single, 'size');
    expect(size.select).toBe(true);
    expect(size.multi).toBe(false);
    expect(size.options.map((option) => option.checked)).toEqual([true, false]);
    // 下拉没有自由文本位。
    expect(size.other).toBe(false);

    const multi = `<form><label>Tags <select name="tags" multiple><option value="a">A</option><option value="b" selected>B</option></select></label></form>`;
    const tags = choiceField(multi, 'tags');
    expect(tags.multi).toBe(true);
    expect(isOmpFormArrayChoice(tags)).toBe(true);
    expect(tags.options.map((option) => option.checked)).toEqual([false, true]);
  });

  it('`<option>` 没有 value 时回落到选项文本（引擎同口径）', () => {
    const html = `<form><label>Pick <select name="pick"><option>Alpha</option></select></label></form>`;
    const field = choiceField(html, 'pick');
    expect(field.options[0]!.value).toBe('Alpha');
  });

  it('textarea：多行、保留预填、rows 默认 4', () => {
    const html = `<form><label>Notes <textarea name="notes" placeholder="why">prefill</textarea></label></form>`;
    const field = textField(html, 'notes');
    expect(field.multiline).toBe(true);
    expect(field.type).toBe('textarea');
    expect(field.value).toBe('prefill');
    expect(field.placeholder).toBe('why');
    expect(field.rows).toBe(4);
    expect(field.question).toBe('Notes');
  });

  it('number 字段带上 min/max/required', () => {
    const html = `<form><label>Days <input type="number" name="ttl" value="30" min="1" max="365" required></label></form>`;
    const field = textField(html, 'ttl');
    expect(field.type).toBe('number');
    expect(field.value).toBe('30');
    expect(field.min).toBe(1);
    expect(field.max).toBe(365);
    expect(field.required).toBe(true);
  });

  it('hidden 进 hidden 目录、不当字段；按钮类 input 被忽略', () => {
    const html = `<form><input type="hidden" name="token" value="abc">
      <input type="submit" value="Go"><label><input type="text" name="q"></label></form>`;
    const form = parseOmpFormHtml(html);
    expect(form.hidden).toEqual([['token', 'abc']]);
    expect(form.fields.map((field) => field.name)).toEqual(['q']);
  });

  it('自带 Other 选项时不再追加自由文本位（否则引擎判未匹配值抛错）', () => {
    const html = `<form><fieldset><legend>Pick</legend>
      <label><input type="radio" name="x" value="a"> A</label>
      <label><input type="radio" name="x" value="other"> Other</label>
      </fieldset></form>`;
    expect(choiceField(html, 'x').other).toBe(false);
  });

  it('字段名兜底题干：`sentry_dsn` → `sentry dsn`', () => {
    const html = `<form><input type="text" name="sentry_dsn"></form>`;
    expect(textField(html, 'sentry_dsn').question).toBe('sentry dsn');
  });

  it('图片/图示无法在卡面渲染 → droppedBlocks 记账，不静默吞', () => {
    const html = `<form><p>before</p><img src="https://example.test/a.png" alt="diagram">
      <svg><title>t</title></svg><label><input type="text" name="q"></label></form>`;
    const form = parseOmpFormHtml(html);
    expect(form.droppedBlocks).toBe(2);
    expect(form.fields.map((field) => field.name)).toEqual(['q']);
    // alt 文本进上下文，用户至少知道少了什么。
    expect(textField(html, 'q').context).toEqual(['before', 'diagram']);
  });
});

describe('parseOmpFormHtml：容错', () => {
  it('坏 HTML 不抛错（未闭合标签/裸尖括号/注释）', () => {
    const html = `<form><fieldset><legend>Q<!-- note --></legend>
      <label><input type="radio" name="a" value="1" checked> one</label>
      <label><input type="radio" name="a" value="2"> 3 < 4</label>
      <textarea name="t">unclosed`;
    const form = parseOmpFormHtml(html);
    expect(form.fields.map((field) => field.name)).toEqual(['a', 't']);
    const field = form.fields[0] as OmpFormChoiceField;
    expect(field.question).toBe('Q');
    expect(field.options.map((option) => option.value)).toEqual(['1', '2']);
    expect((form.fields[1] as OmpFormTextField).kind).toBe('text');
  });

  it('空串/非表单文本 → 零字段，不抛错', () => {
    expect(parseOmpFormHtml('').fields).toEqual([]);
    expect(parseOmpFormHtml('no form here').fields).toEqual([]);
    expect(parseOmpFormHtml('<form></form>').fields).toEqual([]);
  });

  it('无名控件单独计数（不冒充图片块），hidden 原样保留', () => {
    const html = `<form><input type="hidden" name="h" value="1">
      <label><input type="text" name="named"></label>
      <label><input type="text"></label>
      <label><input type="radio" value="x"></label>
      <textarea>unclosed unnamed</textarea>
      <img src="a.png" alt="pic"></form>`;
    const form = parseOmpFormHtml(html);
    expect(form.fields.map((field) => field.name)).toEqual(['named']);
    expect(form.hidden).toEqual([['h', '1']]);
    // 无名：text + radio + textarea = 3；img = 1 个渲染块。两类不得混计。
    expect(form.droppedControls).toBe(3);
    expect(form.droppedBlocks).toBe(1);
  });

  it('实体解码', () => {
    const html = `<form><label>A &amp; B<input type="text" name="q"></label></form>`;
    expect(textField(html, 'q').question).toBe('A & B');
  });
});

describe('ompFormFieldValue：提交值语义', () => {
  it('单选组 → 单个字符串；复选组 → 数组', () => {
    const radio = choiceField(SINGLE_CHOICE_FORM, 'mode');
    expect(ompFormFieldValue(radio, { options: ['balanced'] })).toBe('balanced');
    const checkbox = choiceField(
      `<form><label><input type="checkbox" name="f" value="a" checked> A</label>
       <label><input type="checkbox" name="f" value="b"> B</label></form>`,
      'f',
    );
    expect(ompFormFieldValue(checkbox, { options: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(ompFormFieldValue(checkbox, { options: [] })).toEqual([]);
  });

  it('自由文本只在 other 为真时作为 Other 值；否则被忽略', () => {
    const field = choiceField(CONTEXT_CHOICE_FORM, 'choice');
    expect(ompFormFieldValue(field, { note: 'typed' })).toBe('typed');
    // 单选下 free text 取代选项（引擎 `choiceValue` 同语义）。
    expect(ompFormFieldValue(field, { options: ['Option A'], note: 'typed' })).toBe('typed');

    const noOther = choiceField(
      `<form><fieldset><legend>Pick</legend><label><input type="radio" name="x" value="a"> A</label>
       <label><input type="radio" name="x" value="other"> Other</label></fieldset></form>`,
      'x',
    );
    expect(ompFormFieldValue(noOther, { note: 'typed' })).toBeUndefined();
  });

  it('未选中的单选 → undefined（整键省略）', () => {
    const field = choiceField(
      `<form><fieldset><legend>Pick</legend><label><input type="radio" name="x" value="a"> A</label></fieldset></form>`,
      'x',
    );
    expect(ompFormFieldValue(field, {})).toBeUndefined();
  });

  it('文本字段 → 文本；number 字段数值化（引擎 `textValue` 同语义）', () => {
    const text = textField(FREE_TEXT_FORM, 'recent_work');
    expect(ompFormFieldValue(text, { note: 'hello' })).toBe('hello');
    const number = textField(
      `<form><label>Days <input type="number" name="ttl"></label></form>`,
      'ttl',
    );
    expect(ompFormFieldValue(number, { note: '30' })).toBe(30);
    expect(ompFormFieldValue(number, { note: 'abc' })).toBe('abc');
  });
});

describe('ompFormDefaultData：无人值守取引擎预选值', () => {
  it('checked 选项 + 预填文本 + hidden 一起构成默认提交数据', () => {
    const html = `<form><input type="hidden" name="h" value="1">
      <fieldset><legend>Mode</legend>
        <label><input type="radio" name="mode" value="a" checked> A</label>
        <label><input type="radio" name="mode" value="b"> B</label>
      </fieldset>
      <label>Name <input type="text" name="name" value="pre"></label></form>`;
    expect(ompFormDefaultData(parseOmpFormHtml(html))).toEqual({
      h: '1',
      mode: 'a',
      name: 'pre',
    });
  });

  it('零预选时不必产生空键（引擎自己按 required 判）', () => {
    const html = `<form><label>Name <input type="text" name="name"></label></form>`;
    // 空文本仍按引擎口径给空串（`textValue(field,'')`）。
    expect(ompFormDefaultData(parseOmpFormHtml(html))).toEqual({ name: '' });
  });
});

describe('parseOmpFormHtml：<booldeck> 卡片组（omp 19.4.0）', () => {
  it('解析 <booldeck>/<card> 继承与覆写 yes/no，并忽略内嵌控件与嵌套卡片', () => {
    const html = `<form>
      <p>Review before deploy</p>
      <input type="hidden" name="rev" value="42">
      <booldeck yes="Ship" no="Hold">
        <card name="run_migrations">
          <p>Run DB migrations now?</p>
          <p>Applies 2 pending scripts.</p>
          <input type="text" name="sneaky" value="x">
          <select><option>ignored</option></select>
          <textarea>ignored text</textarea>
          <card name="nested"><p>nested text</p></card>
        </card>
        <card name="keep_cache" yes="Keep" no="Purge">
          <h3>Keep Redis warm?</h3>
        </card>
        <card><p>Unnamed card should be skipped</p></card>
      </booldeck>
    </form>`;
    const parsed = parseOmpFormHtml(html);
    expect(parsed.fields).toEqual([]);
    expect(parsed.hidden).toEqual([['rev', '42']]);
    expect(parsed.droppedControls).toBe(1);
    expect(parsed.cards).toEqual([
      {
        kind: 'card',
        name: 'run_migrations',
        question: 'Run DB migrations now?',
        context: ['Review before deploy', 'Applies 2 pending scripts.'],
        required: false,
        yes: 'Ship',
        no: 'Hold',
      },
      {
        kind: 'card',
        name: 'keep_cache',
        question: 'Keep Redis warm?',
        context: [],
        required: false,
        yes: 'Keep',
        no: 'Purge',
      },
    ]);
  });

  it('<card> 内 <pre class="mermaid"> 与列表/表格不抢题干，并保留换行上下文', () => {
    const html = `<form><booldeck>
      <card name="auth_flow">
        <pre class="mermaid">graph TD
  A --> B</pre>
        <ul><li>Step one</li><li>Step two</li></ul>
        <p>Approve this auth flow?</p>
      </card>
      <card name="img_only">
        <img src="https://example.test/arch.png" alt="Architecture diagram">
      </card>
      <card name="empty_card"></card>
    </booldeck></form>`;
    const parsed = parseOmpFormHtml(html);
    expect(parsed.droppedBlocks).toBe(1);
    expect(parsed.cards.map((card) => ({ name: card.name, question: card.question, context: card.context }))).toEqual([
      {
        name: 'auth_flow',
        question: 'Approve this auth flow?',
        context: ['graph TD\n  A --> B', 'Step one', 'Step two'],
      },
      {
        name: 'img_only',
        question: 'Architecture diagram',
        context: [],
      },
      {
        name: 'empty_card',
        question: 'empty card',
        context: [],
      },
    ]);
  });

  it('ompFormFieldValue 与 ompFormDefaultData 对 card 按布尔值 / 跳过处理', () => {
    const parsed = parseOmpFormHtml(
      `<form><input type="hidden" name="h" value="1"><booldeck><card name="ok"><p>Proceed?</p></card></booldeck></form>`,
    );
    const card = parsed.cards[0]!;
    expect(ompFormFieldValue(card, { options: ['true'] })).toBe(true);
    expect(ompFormFieldValue(card, { options: ['false'] })).toBe(false);
    expect(ompFormFieldValue(card, { options: ['skip'] })).toBeUndefined();
    expect(ompFormFieldValue(card, {})).toBeUndefined();
    expect(ompFormDefaultData(parsed)).toEqual({ h: '1' });
  });
});
