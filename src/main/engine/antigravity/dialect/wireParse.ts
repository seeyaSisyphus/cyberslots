/**
 * antigravity/dialect/wireParse — Antigravity ACP / headless JSONL / catalog / warmup 纯解析边界。
 *
 * 将非 dialect 文件中的 `JSON.parse(...)` 与 raw-wire 对象断言收敛进 `dialect/`，
 * 保持 `antigravityProtocol.isRecord` 同源导出兼容，同时确保主适配层与子模块满足
 * `raw-wire-outside-dialect` 门禁。
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function agyRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** 从 `usage_update._meta.antigravity.turnUsage` 提取累计回合用量载荷（agy 1.5.29+，边界收敛在 dialect/）。 */
export function extractAntigravityTurnUsageRaw(update: unknown): Record<string, unknown> | undefined {
  const meta = agyRecord(update)?.['_meta'];
  const agy = agyRecord(meta)?.['antigravity'];
  return agyRecord(agyRecord(agy)?.['turnUsage']);
}

export function parseAgyJsonUnknown(raw: string): unknown {
  return JSON.parse(raw) as unknown;
}

export function parseAgyJsonRecord(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

/** 从 ACP request_permission 提取命令/描述摘要或 diff 预览，收敛在 dialect 边界内。 */
export function extractAcpPermissionBody(rawInput: unknown, content?: unknown): string | undefined {
  if (isRecord(rawInput)) {
    for (const key of ['CommandLine', 'command', 'description'] as const) {
      const v = rawInput[key];
      if (typeof v === 'string' && v.length > 0) return v;
    }
  }
  if (!Array.isArray(content)) return undefined;
  const previews: string[] = [];
  for (const item of content) {
    if (!isRecord(item) || item.type !== 'diff') continue;
    const path = typeof item.path === 'string' ? item.path : '';
    const oldText = typeof item.oldText === 'string' ? item.oldText : '';
    const newText = typeof item.newText === 'string' ? item.newText : '';
    if (!path && !oldText && !newText) continue;
    const header = path ? `${path}\n` : '';
    const body = oldText ? `- ${oldText}\n+ ${newText}` : `+ ${newText}`;
    previews.push(`${header}${body}`);
  }
  return previews.length > 0 ? previews.join('\n---\n') : undefined;
}
