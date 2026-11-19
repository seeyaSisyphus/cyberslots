import type { CreateElicitationRequest, ElicitationContentValue, ElicitationPropertySchema } from '@agentclientprotocol/sdk';

import type { PermissionOptionView } from '@shared/types';

import { L } from '../../i18n';
import type { CanonicalFrame } from '../ir';
import { str } from './antigravityProtocol';
import { agyRecord } from './dialect/wireParse';

export interface ElicitationField {
  key: string;
  /** 伴生自由文本键（如 agy `ask_question` 为选项题配的 `q{n}_other`），与主卡合并作答。 */
  otherKey?: string;
  title: string;
  description?: string;
  options: PermissionOptionView[];
  multiSelect: boolean;
  number: boolean;
  prefill?: string;
}

export interface ElicitationForm {
  title: string;
  body?: string;
  fields: ElicitationField[];
}

function appendEnumStrings(out: PermissionOptionView[], values: unknown): void {
  if (!Array.isArray(values)) return;
  for (const value of values) {
    if (typeof value === 'string') out.push({ optionId: value, name: value, kind: 'allow_once' });
  }
}

function appendConstOptions(out: PermissionOptionView[], options: unknown): void {
  if (!Array.isArray(options)) return;
  for (const rawOption of options) {
    const option = agyRecord(rawOption);
    if (!option || typeof option.const !== 'string') continue;
    out.push({ optionId: option.const, name: str(option.title) ?? option.const, kind: 'allow_once' });
  }
}

function enumOptions(schema: ElicitationPropertySchema): PermissionOptionView[] {
  const out: PermissionOptionView[] = [];
  if ('enum' in schema) appendEnumStrings(out, schema.enum);
  if ('oneOf' in schema) appendConstOptions(out, schema.oneOf);
  if (schema.type === 'array' && 'items' in schema) {
    const items = agyRecord(schema.items);
    if (items) {
      if ('enum' in items) appendEnumStrings(out, items.enum);
      if ('anyOf' in items) appendConstOptions(out, items.anyOf);
      if ('oneOf' in items) appendConstOptions(out, items.oneOf);
    }
  }
  if (schema.type === 'boolean') {
    out.push(
      { optionId: 'true', name: 'Yes', kind: 'allow_once' },
      { optionId: 'false', name: 'No', kind: 'reject_once' },
    );
  }
  return out;
}

/** 识别 agy `ask_question` 等协议为选项题配对下发的可选 `*_other` 自由文本伴生字段。 */
function isCompanionOtherProperty(
  baseKey: string,
  baseProperty: ElicitationPropertySchema,
  baseOptionsCount: number,
  otherRawValue: unknown,
  otherRequired: boolean,
): boolean {
  if (baseKey.endsWith('_other') || otherRequired) return false;
  if (baseOptionsCount === 0 && baseProperty.type !== 'array') return false;
  const otherRaw = agyRecord(otherRawValue);
  if (!otherRaw || otherRaw.type !== 'string') return false;
  if ('enum' in otherRaw || 'oneOf' in otherRaw || 'items' in otherRaw) return false;
  const title = str(otherRaw.title);
  const desc = str(otherRaw.description);
  if (title === 'Other' || desc?.startsWith('Optional free-form answer to:') === true) return true;
  // 回放脱敏夹具将 title 统一改写为 `<text:length=N>`，按 `q{n}` + `q{n}_other` 协议配对兜底识别。
  return /^q\d+$/.test(baseKey) && (title === undefined || /^<text:length=\d+>$/.test(title));
}

export function parseElicitationForm(request: CreateElicitationRequest): ElicitationForm | undefined {
  if (request.mode !== 'form') return undefined;
  const schema = agyRecord(request.requestedSchema);
  if (!schema) return undefined;
  const properties = agyRecord(schema.properties) ?? {};
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : [],
  );
  const otherByPrimary = new Map<string, string>();
  const foldedOthers = new Set<string>();
  for (const [key, rawValue] of Object.entries(properties)) {
    const raw = agyRecord(rawValue);
    if (!raw) continue;
    const property = raw as ElicitationPropertySchema;
    const otherKey = `${key}_other`;
    if (isCompanionOtherProperty(key, property, enumOptions(property).length, properties[otherKey], required.has(otherKey))) {
      otherByPrimary.set(key, otherKey);
      foldedOthers.add(otherKey);
    }
  }
  const fields: ElicitationField[] = [];
  for (const [key, rawValue] of Object.entries(properties)) {
    if (foldedOthers.has(key)) continue;
    const raw = agyRecord(rawValue);
    if (!raw) continue;
    const property = raw as ElicitationPropertySchema;
    const title = str(property.title) ?? key;
    const description = str(property.description);
    const options = enumOptions(property);
    const prefill = 'default' in property && property.default != null ? String(property.default) : undefined;
    const otherKey = otherByPrimary.get(key);
    fields.push({
      key,
      ...(otherKey ? { otherKey } : {}),
      title,
      ...(description ? { description } : {}),
      options,
      multiSelect: property.type === 'array',
      number: property.type === 'number' || property.type === 'integer',
      ...(prefill !== undefined ? { prefill } : {}),
    });
  }
  if (!fields.length) return undefined;
  const title = str(schema.title) ?? request.message;
  const body = [request.message !== title ? request.message : '', str(schema.description) ?? '']
    .filter(Boolean)
    .join('\n\n');
  return { title, ...(body ? { body } : {}), fields };
}

export function elicitationFieldAllowsFreeText(
  field: Pick<ElicitationField, 'otherKey' | 'options'>,
): boolean {
  return field.otherKey !== undefined || field.options.length === 0;
}

export function elicitationValue(
  field: ElicitationField,
  optionId: string | string[] | undefined,
  note: string | undefined,
): ElicitationContentValue | undefined {
  const allowsFreeText = elicitationFieldAllowsFreeText(field);
  if (field.multiSelect) {
    const picked = Array.isArray(optionId) ? optionId.filter(Boolean) : optionId ? [optionId] : [];
    // 多选 + 自定义自由文本（契约 243 / 333）：仅当字段允许自由文本时逐字并入数组，
    // 无伴生 otherKey 的严格枚举数组绝不塞入自由文本。
    if (allowsFreeText && note !== undefined && note.trim()) {
      return picked.includes(note) ? picked : [...picked, note];
    }
    return picked;
  }
  if (allowsFreeText && note !== undefined && note.trim()) {
    if (field.number) {
      const value = Number(note);
      return Number.isFinite(value) ? value : note;
    }
    if (field.options.some((option) => option.optionId === 'true' || option.optionId === 'false')) {
      return !/^(false|no|n|0|否|不)$/i.test(note.trim());
    }
    return note;
  }
  const selected = Array.isArray(optionId) ? optionId[0] : optionId;
  if (selected === undefined) return undefined;
  if (selected === 'true') return true;
  if (selected === 'false') return false;
  if (field.number) {
    const value = Number(selected);
    return Number.isFinite(value) ? value : selected;
  }
  return selected;
}

/**
 * 逐问出卡的**载荷构造**（P3 第四刀）：从 `AntigravityAdapter.presentElicitationField` 搬出。
 *
 * 纯映射：表单 + 当前下标 + 回合号 → 一张提问卡的 requestId / options / 事件载荷。
 * 有状态的部分（`QuestionRegistry.open` 入账、`session.status` 广播）留在适配器。
 *
 * 语义细节（都有历史形态）：
 *   · 题干字段耗尽（下标越界）→ `exhausted`，调用方按「整单取消」收尾；
 *   · 多字段表单标题带 `(n/N)` 进度；单字段不加前缀（避免噪音）；
 *   · body 由「表单说明 + 字段说明」拼成，空段不占行；
 *   · 每个字段都追加一个 `skip`（reject_once）—— 跳过是显式结论，不是取消；
 *   · `prefill` 只在字段声明了才下发（不写显式 undefined）。
 */
export type ElicitationStep =
  | { kind: 'exhausted' }
  | {
      kind: 'field';
      requestId: string;
      options: PermissionOptionView[];
      multi: boolean;
      frame: Extract<CanonicalFrame, { kind: 'permission.request' }>;
    };

export function buildElicitationStep(input: {
  /** 表单流 id（`pending.id`）：requestId 的前缀，保证同表单单号唯一。 */
  flowId: string;
  form: ElicitationForm;
  index: number;
  turnId: number;
}): ElicitationStep {
  const field = input.form.fields[input.index];
  if (!field) return { kind: 'exhausted' };
  const requestId = `${input.flowId}:${input.index}`;
  const options: PermissionOptionView[] = [
    ...field.options,
    { optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' },
  ];
  const body = [input.form.body, field.description].filter(Boolean).join('\n\n');
  return {
    kind: 'field',
    requestId,
    options,
    multi: field.multiSelect,
    frame: {
      kind: 'permission.request',
      turnId: input.turnId,
      requestId,
      isQuestion: true,
      multiSelect: field.multiSelect || undefined,
      canBack: input.index > 0,
      allowFreeText: elicitationFieldAllowsFreeText(field),
      title:
        input.form.fields.length > 1
          ? `(${input.index + 1}/${input.form.fields.length}) ${field.title}`
          : field.title,
      ...(body ? { body } : {}),
      ...(field.prefill !== undefined ? { prefill: field.prefill } : {}),
      options,
    },
  };
}
