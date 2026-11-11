/**
 * acpWire — ACP 线网纯映射的唯一实现（基座共享，零状态、零 IO）。
 *
 * 为什么集中：antigravity 与 qoder 各自把 `usage_update` / 权限选项 / 命令目录 /
 * plan / tool status+locations 抄了一遍（两份逐字同形的实现）。映射错一处，两个引擎
 * 同时错；改一处又要改两份。这里只放**两家已实证同形**的映射，各自的语义差异
 * （工具词表、错误分类、回合状态机）仍留在各自适配器。
 *
 * 形状并集原则：调用方各自的入参形状有差异时，这里取**并集**而不是二选一
 * （例如 `configValues` 同时认 SDK 的 `options` 与 qoder 归一后的 `values`），
 * 保证迁移前后每个引擎的输出逐字段不变。
 */

import type { SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk';

import type { PermissionOptionView, PlanEntry, SlashCommandInfo, ToolCallStatus } from '@shared/types';

import { bucketsToBreakdown, type UsageBreakdown } from '../turnUsage';

export function isAcpRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function acpStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function acpNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 从 ACP 内容块取可显示文本；非文本块返回 undefined（不伪造正文）。
 *  两家并集：string / `{type:'text'}` / `{type:'resource', resource.text}`。 */
export function acpText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!isAcpRecord(content)) return undefined;
  if (content.type === 'text') return acpStr(content.text);
  if (content.type === 'resource' && isAcpRecord(content.resource)) return acpStr(content.resource.text);
  return undefined;
}

/** 严格内容块取文本：只认 string 与 `{type:'text'}`（qoder 的既有口径）。
 *  `acpText` 会额外取 resource 文本；是否放宽由分发器按引擎选择。 */
export function acpTextBlock(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!isAcpRecord(content)) return undefined;
  if (content.type === 'text') return acpStr(content.text);
  return undefined;
}

/** ACP ToolCallStatus → 本端 ToolCallStatus（缺省 undefined = 本帧不改状态）。 */
export function acpToolStatus(status: unknown): ToolCallStatus | undefined {
  switch (status) {
    case 'pending':
      return 'pending';
    case 'in_progress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return undefined;
  }
}

export function acpToolLocations(update: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(update.locations)) return undefined;
  const locations = update.locations
    .map((location) => (isAcpRecord(location) ? acpStr(location.path) : undefined))
    .filter((path): path is string => Boolean(path));
  return locations.length ? locations : undefined;
}

/** ACP plan 条目 → PlanEntry[]。`withPriority` 由引擎声明（antigravity 带 priority，
 *  qoder 没有该字段）；不传时保持 qoder 的既有输出。 */
export function acpPlanEntries(
  entries: unknown,
  options: { withPriority?: boolean } = {},
): PlanEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: PlanEntry[] = [];
  for (const entry of entries) {
    if (!isAcpRecord(entry)) continue;
    const content = acpStr(entry.content);
    if (!content) continue;
    const priority = options.withPriority === true ? acpStr(entry.priority) : undefined;
    out.push({
      content,
      status: entry.status === 'completed' ? 'completed' : entry.status === 'in_progress' ? 'in_progress' : 'pending',
      ...(priority ? { priority } : {}),
    });
  }
  return out;
}

export function acpCommandCatalog(update: Record<string, unknown>): SlashCommandInfo[] {
  if (!Array.isArray(update.availableCommands)) return [];
  const out: SlashCommandInfo[] = [];
  for (const command of update.availableCommands) {
    if (!isAcpRecord(command)) continue;
    const name = acpStr(command.name);
    if (!name) continue;
    const hint = isAcpRecord(command.input) ? acpStr(command.input.hint) : undefined;
    out.push({
      name,
      ...(acpStr(command.description) ? { description: acpStr(command.description) } : {}),
      ...(hint ? { hint } : {}),
    });
  }
  return out;
}

export function acpPermissionOptions(options: unknown): PermissionOptionView[] {
  if (!Array.isArray(options)) return [];
  const out: PermissionOptionView[] = [];
  for (const option of options) {
    if (!isAcpRecord(option)) continue;
    const optionId = acpStr(option.optionId);
    const name = acpStr(option.name);
    if (!optionId || !name) continue;
    out.push({
      optionId,
      name,
      kind: acpStr(option.kind) ?? 'allow_once',
      ...(acpStr(option.description) ? { description: acpStr(option.description) } : {}),
    });
  }
  return out;
}

/** ACP `usage_update` → 上下文水位 / 会话累计费用（**不是**回合 token 账）。 */
export function acpUsageUpdate(update: Record<string, unknown>): { used: number; size: number; costUsd?: number } | undefined {
  const used = acpNum(update.used);
  const size = acpNum(update.size);
  if (used === undefined && size === undefined) return undefined;
  const cost = isAcpRecord(update.cost) ? acpNum(update.cost.amount) : undefined;
  const currency = isAcpRecord(update.cost) ? acpStr(update.cost.currency) : undefined;
  return {
    used: Math.max(0, Math.round(used ?? 0)),
    size: Math.max(0, Math.round(size ?? 0)),
    // 只把 USD 当 costUsd；credits/其他币种不冒充美元（宁可缺省，不谎报）。
    ...(cost !== undefined && (!currency || currency === 'USD') ? { costUsd: cost } : {}),
  };
}

/** ACP `PromptResponse.usage` → 分桶（input/output/cache）。两家逐字同形；
 *  `apiCalls` 口径由调用方包装（antigravity 估算 / qoder 固定 1）。 */
export function acpCumulativeBreakdown(
  response: Record<string, unknown> | { usage?: unknown },
): UsageBreakdown | undefined {
  const usage = isAcpRecord((response as Record<string, unknown>).usage)
    ? ((response as Record<string, unknown>).usage as Record<string, unknown>)
    : undefined;
  if (!usage) return undefined;
  const input = Math.max(0, Math.round(acpNum(usage.inputTokens) ?? 0));
  const output = Math.max(0, Math.round(acpNum(usage.outputTokens) ?? 0));
  const cacheRead = Math.max(0, Math.round(acpNum(usage.cachedReadTokens) ?? 0));
  const cacheWrite = Math.max(0, Math.round(acpNum(usage.cachedWriteTokens) ?? 0));
  const total = acpNum(usage.totalTokens);
  const cached = cacheRead + cacheWrite;
  const excludesCache = total === undefined || Math.abs(total - (input + output + cached)) <= 1;
  const rawInput = excludesCache ? input : Math.max(0, input - cached);
  return bucketsToBreakdown({ input: rawInput, cacheRead, cacheWrite, output });
}

/** config 选项的两种形状：SDK 原始（`options`，可能是分组）与 qoder 归一（`values`）。 */
export interface AcpConfigOptionLike {
  id?: string;
  name?: string;
  category?: string | null;
  currentValue?: unknown;
  options?: unknown;
  values?: unknown;
}

/** 按 id 或 category 找配置项（两家原实现逐字同形）。 */
export function acpConfigOption<T extends AcpConfigOptionLike>(
  options: readonly T[],
  id: string,
): T | undefined {
  return options.find((option) => option.id === id || option.category === id);
}

/** 取某配置项的值域：优先 `values`（qoder 归一后），否则展平 `options`
 *  （SDK 平铺 `{value}` 或分组 `{group, options:[{value}]}`）。 */
export function acpConfigValues(option: AcpConfigOptionLike | undefined): string[] {
  if (!option) return [];
  // qoder 归一形态：已是字符串数组。
  if (Array.isArray(option.values)) {
    return option.values.filter((value): value is string => typeof value === 'string' && value.length > 0);
  }
  // SDK/antigravity 形态：只展平平铺 `{ value }`（分组选项不在既有协议里，不猜）。
  if (!Array.isArray(option.options)) return [];
  return option.options
    .map((item) => (isAcpRecord(item) ? acpStr(item.value) : undefined))
    .filter((value): value is string => Boolean(value));
}

/** SDK 风格配置项取值域（保留旧调用点的类型签名）。 */
export function configOption(
  options: readonly SessionConfigOption[],
  id: 'model' | 'thought_level' | 'mode',
): SessionConfigOption | undefined {
  return acpConfigOption(options as readonly AcpConfigOptionLike[], id) as SessionConfigOption | undefined;
}

export function configValues(option: SessionConfigOption | undefined): string[] {
  return acpConfigValues(option as AcpConfigOptionLike | undefined);
}

export function sessionUpdateOf(notification: SessionNotification): Record<string, unknown> | undefined {
  return isAcpRecord(notification.update) ? notification.update : undefined;
}
