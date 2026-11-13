import type { CreateElicitationRequest, ElicitationContentValue, ElicitationPropertySchema } from '@agentclientprotocol/sdk';

import type { EngineEvent, PermissionOptionView } from '@shared/types';

import { L } from '../../i18n';

import { isRecord, str } from './antigravityProtocol';

export interface ElicitationField {
  key: string;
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

function enumOptions(schema: ElicitationPropertySchema): PermissionOptionView[] {
  const out: PermissionOptionView[] = [];
  if ('enum' in schema && Array.isArray(schema.enum)) {
    for (const value of schema.enum) out.push({ optionId: value, name: value, kind: 'allow_once' });
  }
  if ('oneOf' in schema && Array.isArray(schema.oneOf)) {
    for (const option of schema.oneOf) {
      if (!isRecord(option) || typeof option.const !== 'string') continue;
      out.push({ optionId: option.const, name: str(option.title) ?? option.const, kind: 'allow_once' });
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

export function parseElicitationForm(request: CreateElicitationRequest): ElicitationForm | undefined {
  if (request.mode !== 'form' || !isRecord(request.requestedSchema)) return undefined;
  const schema = request.requestedSchema;
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const fields: ElicitationField[] = [];
  for (const [key, raw] of Object.entries(properties)) {
    if (!isRecord(raw)) continue;
    const property = raw as ElicitationPropertySchema;
    const title = str(property.title) ?? key;
    const description = str(property.description);
    const options = enumOptions(property);
    const prefill = 'default' in property && property.default != null ? String(property.default) : undefined;
    fields.push({
      key,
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

export function elicitationValue(
  field: ElicitationField,
  optionId: string | string[] | undefined,
  note: string | undefined,
): ElicitationContentValue | undefined {
  if (field.multiSelect) {
    const picked = Array.isArray(optionId) ? optionId.filter(Boolean) : optionId ? [optionId] : [];
    // 多选 + 自定义自由文本（契约 243 / 333）：note 非空白时逐字并入数组，避免多选下丢失用户输入。
    if (note !== undefined && note.trim()) {
      return picked.includes(note) ? picked : [...picked, note];
    }
    return picked;
  }
  if (note !== undefined && note.trim()) {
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
      event: Extract<EngineEvent, { type: 'permission.request' }>;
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
    event: {
      type: 'permission.request',
      turnId: input.turnId,
      requestId,
      isQuestion: true,
      multiSelect: field.multiSelect || undefined,
      canBack: input.index > 0,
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
