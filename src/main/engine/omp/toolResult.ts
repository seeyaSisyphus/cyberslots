function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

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
