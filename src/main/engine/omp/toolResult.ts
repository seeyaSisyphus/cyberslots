import { isPlainRecord as isRecord, optStr as str } from '@shared/jsonNarrow';

export function resultText(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (!isRecord(value)) return undefined;
  const content = value.content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    const text = str(item.text);
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function toolResultLocationsFor(toolName: string, value: unknown): string[] | undefined {
  if (toolName !== 'edit' && toolName !== 'write') return undefined;
  if (!isRecord(value) || !isRecord(value.details)) return undefined;
  const path = str(value.details.path) ?? str(value.details.file_path);
  return path ? [path] : undefined;
}
