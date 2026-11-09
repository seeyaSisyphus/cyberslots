import type { CreateElicitationRequest, ElicitationContentValue, ElicitationPropertySchema } from '@agentclientprotocol/sdk';

import type { PermissionOptionView } from '@shared/types';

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
  if (field.multiSelect) return Array.isArray(optionId) ? optionId : optionId ? [optionId] : [];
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
