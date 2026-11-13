/**
 * opencodeFormSteps — 多问表单的逐问出卡与答案回包（纯逻辑，P3 第十一刀）。
 *
 * 搬出 `OpenCodeAdapter` 的两段判定：
 *   · `formStepOptions`：第 idx 问 → requestId + 选项列表（选项 `allow_once`，
 *     末尾追加 `skip`（`reject_once`）—— 缺它则多问流程中途没有任何整单放弃入口；
 *     kind 写错会让「跳过」掉进选项列表变成一行假答案）；
 *   · `buildFormAnswer`：从 registry 里逐问答案拼服务端 `Form.Answer`：
 *     自由文本独占答案（多选回数组）、显式跳过 = 整键缺席、多选拷贝数组、单选取首项。
 *
 * 状态（`QuestionRegistry.open/answer`、`formSteps` 表）仍留在适配器。
 */
import type { PermissionOptionView } from '@shared/types';

import { L } from '../../i18n';

export const FORM_SKIP_OPTION_ID = 'skip';

export interface FormFieldView {
  /** 服务端字段 key —— **`Form.Answer` 的键就是它**（question 工具给 `q0/q1/…`）。 */
  key: string;
  /** `fields[].title` = question 工具的 header（短标签）。 */
  title?: string;
  /** `fields[].description` = **真实题干**（question 工具的 `question.question`）。 */
  description?: string;
  /** `type === 'multiselect'` → 渲染层出复选卡，应答回 optionId 数组。 */
  multiSelect: boolean;
  options: Array<{ value: string; label: string; description?: string }>;
  /** 服务端 `validateAnswer` 对 `required` 且缺席的字段报 400（question 工具从不设）。 */
  required: boolean;
}

/** 解析服务端 `form.fields[]`：optionId **必须**取 `value`（服务端白名单就是它）。 */
export function parseFormFields(form: Record<string, unknown>): FormFieldView[] {
  const raw = Array.isArray(form.fields) ? (form.fields as Record<string, unknown>[]) : [];
  const questions: FormFieldView[] = [];
  for (const field of raw) {
    const key = firstString(field.key);
    if (!key) continue;
    const opts = Array.isArray(field.options) ? (field.options as Record<string, unknown>[]) : [];
    questions.push({
      key,
      title: firstString(field.title),
      description: firstString(field.description),
      // 只有 `multiselect` 收字符串数组（服务端 `validateField` 对非数组直接报
      // `Expected string array`）；question 工具按 `multiple:true` 给该类型。
      multiSelect: field.type === 'multiselect',
      options: opts
        .map((option) => {
          const value = firstString(option.value);
          return value
            ? { value, label: firstString(option.label) ?? value, description: firstString(option.description) }
            : undefined;
        })
        .filter((option): option is { value: string; label: string; description: string | undefined } => !!option),
      required: field.required === true,
    });
  }
  return questions;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

export interface FormFieldLike {
  key: string;
  multiSelect: boolean;
  options: Array<{ value: string; label: string }>;
}

export interface FormFlowLike {
  formId: string;
  questions: FormFieldLike[];
}

/** 卡 requestId：`frm_x#0`（服务端表单 id + 下标；与旧持久化卡片兼容）。 */
export function formStepId(formId: string, idx: number): string {
  return `${formId}#${idx}`;
}

export function formStepOptions(
  flow: FormFlowLike,
  idx: number,
): { requestId: string; options: PermissionOptionView[] } | undefined {
  const question = flow.questions[idx];
  if (!question) return undefined;
  const options: PermissionOptionView[] = question.options.map((option) => ({
    optionId: option.value,
    name: option.label,
    kind: 'allow_once',
  }));
  options.push({ optionId: FORM_SKIP_OPTION_ID, name: L('跳过', 'Skip'), kind: 'reject_once' });
  return { requestId: formStepId(flow.formId, idx), options };
}

export interface AnsweredStep {
  /** 只读数组即可（registry 的快照是只读的；回包时拷贝）。 */
  selected: readonly string[];
  custom?: string;
}

/**
 * 逐问答案 → 服务端 `Form.Answer`（键 = 服务端字段 key）。
 * `answerOf` 返回 `undefined` 表示该问没有作答记录（不写键）。
 */
export function buildFormAnswer(
  flow: FormFlowLike,
  answerOf: (requestId: string) => AnsweredStep | undefined,
): Record<string, string | string[]> {
  const answer: Record<string, string | string[]> = {};
  flow.questions.forEach((question, idx) => {
    const picked = answerOf(formStepId(flow.formId, idx));
    if (picked === undefined) return;
    if (picked.custom !== undefined) {
      // 自由文本独占答案；multiselect 字段的 Value 类型是字符串数组。
      answer[question.key] = question.multiSelect ? [picked.custom] : picked.custom;
      return;
    }
    if (picked.selected.length === 0) return; // 显式跳过 = 整键缺席
    answer[question.key] = question.multiSelect ? [...picked.selected] : picked.selected[0]!;
  });
  return answer;
}
