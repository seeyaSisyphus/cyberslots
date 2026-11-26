import {
  antigravityChannelForModel,
  antigravityEffectiveQuotaWindows,
  antigravityModelKey,
  antigravityRequiredQuotaWindows,
  type AntigravityAccountQuotaView,
  type AntigravityQuotaChannel as KnownQuotaChannel,
  type AntigravityQuotaModelChannel,
  type AntigravityQuotaWindowId,
  type AntigravityQuotaWindowView,
} from '@shared/antigravity';

import type { AntigravityHeadlessResult } from '../../engine/antigravity/antigravityHeadless';
import { isRecord, num, str } from '../../engine/antigravity/antigravityProtocol';
import type { AntigravityQuotaClassifier } from './ports';

export type AntigravityQuotaChannel = AntigravityQuotaModelChannel;
export type AntigravityQuotaWindow = AntigravityQuotaWindowId;

export { antigravityChannelForModel, antigravityRequiredQuotaWindows };

export class AntigravityUsageError extends Error {
  constructor(readonly kind: 'auth-required' | 'restricted' | 'protocol' | 'unavailable', message: string) {
    super(message);
    this.name = 'AntigravityUsageError';
  }
}

export function classifyAntigravityAccountError(message: string): 'auth-required' | 'restricted' | 'unavailable' {
  if (/authentication (?:required|failed)|not signed in|login required|invalid_grant/i.test(message)) return 'auth-required';
  if (/terms of service|\bToS\b|suspended|blocked account|\b403\b/i.test(message)) return 'restricted';
  return 'unavailable';
}

function channelForGroup(value: unknown): KnownQuotaChannel | undefined {
  const name = str(value)?.toLowerCase() ?? '';
  if (name.includes('claude') || name.includes('gpt')) return 'thirdParty';
  // Argon 已并入 Gemini 主池；若旧版响应仍附带独立 Argon 组则忽略，避免重复写入 gemini 窗口
  if (name.includes('argon')) return undefined;
  if (name.includes('gemini')) return 'gemini';
  return undefined;
}

export interface AntigravityUsageGroupMeta {
  /** `/usage` 各通道 `description` 列出的模型数（未运行 ACP 目录探测时的只读能力覆盖面信号）。 */
  groupModelCounts: Partial<Record<KnownQuotaChannel, number>>;
  /** `/usage` 各通道列出的去重模型显示名（供冷启动零硬编码确认单槽是否支持目标模型）。 */
  groupModels?: Partial<Record<KnownQuotaChannel, string[]>>;
  /** 通道与模型清单文本的归一化指纹；变化时说明账号权限/订阅或上游模型池发生变动，应作废旧目录缓存。 */
  signature: string;
}

const USAGE_GROUP_MODELS_PREFIX = /models\s+within\s+this\s+group\s*:\s*(.+)$/i;

/** 括号外按逗号拆分模型清单，并在句末英文句点（非版本号小数点）处截断尾注。 */
function parseGroupModelNames(description: string | undefined): string[] | undefined {
  if (!description) return undefined;
  const firstLine = description.split(/\r?\n/)[0]?.trim() ?? '';
  const match = USAGE_GROUP_MODELS_PREFIX.exec(firstLine);
  if (!match?.[1]) return undefined;
  // 只在句末句点或「句点+空格+非数字」处截断，保留 3.8 / 4.6 / 5.5 等版本号小数点。
  const listText = match[1].replace(/\.(?:\s+[^0-9].*)?$/, '').trim();
  if (!listText) return undefined;
  const items: string[] = [];
  let current = '';
  let depth = 0;
  for (const ch of listText) {
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (ch === ',' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) items.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) items.push(tail);
  return items.length > 0 ? items : undefined;
}

function normalizedModelTokens(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** 零硬编码：用词元比对判断 `/usage` 某通道的模型清单是否已明确列出目标模型（如 `"Gemini 4 Hydrogen"` ↔ `gemini-4-hydrogen`，`"Claude Opus 4.6"` ↔ `claude-opus-4-6-thinking`）。 */
export function antigravityUsageModelsInclude(
  groupModels: Partial<Record<KnownQuotaChannel, readonly string[]>> | undefined,
  channel: AntigravityQuotaModelChannel,
  modelId: string | undefined,
): boolean {
  if (!groupModels || channel === 'unknown' || !modelId) return false;
  const list = groupModels[channel];
  if (!list || list.length === 0) return false;
  const targetTokens = normalizedModelTokens(antigravityModelKey(modelId));
  if (targetTokens.length === 0) return false;
  const targetSet = new Set(targetTokens);
  for (const entry of list) {
    const entryTokens = normalizedModelTokens(entry);
    if (entryTokens.length < 2) continue;
    if (entryTokens.every((tok) => targetSet.has(tok))) return true;
  }
  return false;
}

/** 从 `agy -p /usage` 的结构化 `groups` 中提取通道模型数量、模型名列表与变更指纹（同通道多组累加不覆写，零硬编码模型名）。 */
export function extractAntigravityUsageGroupMeta(
  result: AntigravityHeadlessResult,
): AntigravityUsageGroupMeta | undefined {
  if (
    result.status !== 'SUCCESS' ||
    result.command?.name !== 'usage' ||
    !isRecord(result.command.data) ||
    !Array.isArray(result.command.data.groups)
  ) {
    return undefined;
  }
  const groupModelCounts: Partial<Record<KnownQuotaChannel, number>> = {};
  const groupModels: Partial<Record<KnownQuotaChannel, string[]>> = {};
  const seenModelKeys = new Map<KnownQuotaChannel, Set<string>>();
  const descriptionsByChannel = new Map<KnownQuotaChannel, string[]>();
  for (const group of result.command.data.groups) {
    if (!isRecord(group)) continue;
    const channel = channelForGroup(group.name);
    if (!channel) continue;
    const rawDesc = str(group.description) ?? '';
    const desc = rawDesc.trim().replace(/\s+/g, ' ');
    let descs = descriptionsByChannel.get(channel);
    if (!descs) {
      descs = [];
      descriptionsByChannel.set(channel, descs);
    }
    descs.push(desc);
    const names = parseGroupModelNames(rawDesc);
    if (names) {
      let seen = seenModelKeys.get(channel);
      if (!seen) {
        seen = new Set();
        seenModelKeys.set(channel, seen);
      }
      const list = groupModels[channel] ?? (groupModels[channel] = []);
      for (const name of names) {
        const key = name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          list.push(name);
        }
      }
      groupModelCounts[channel] = list.length;
    }
  }
  if (descriptionsByChannel.size === 0) return undefined;
  const signature = [...descriptionsByChannel.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([channel, descs]) => `${channel}:${descs.join(';')}`)
    .join('|');
  const hasGroupModels = Object.keys(groupModels).length > 0;
  return {
    groupModelCounts,
    ...(hasGroupModels ? { groupModels } : {}),
    signature,
  };
}

export function parseAntigravityUsage(result: AntigravityHeadlessResult, queriedAt: number): AntigravityAccountQuotaView {
  const errorText = result.error ?? result.response ?? result.status;
  if (result.status !== 'SUCCESS') throw new AntigravityUsageError(classifyAntigravityAccountError(errorText), errorText);
  if (result.command?.name !== 'usage' || !isRecord(result.command.data) || !Array.isArray(result.command.data.groups)) {
    throw new AntigravityUsageError('protocol', 'agy /usage 未返回结构化额度数据');
  }
  const windows: AntigravityQuotaWindowView[] = [];
  for (const group of result.command.data.groups) {
    if (!isRecord(group)) continue;
    const channel = channelForGroup(group.name);
    if (!channel || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      const window = bucket.window === '5h' || bucket.window === 'weekly' ? bucket.window : undefined;
      const fraction = num(bucket.remaining_fraction);
      if (!window) continue;
      if (fraction === undefined || fraction < 0 || fraction > 1) {
        throw new AntigravityUsageError('protocol', `agy /usage 的 ${channel} 额度桶格式不完整`);
      }
      const reset = str(bucket.reset_time) ? Date.parse(str(bucket.reset_time)!) : Number.NaN;
      windows.push({
        channel,
        window,
        remainingFraction: fraction,
        ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
      });
    }
  }
  if (!windows.length) throw new AntigravityUsageError('protocol', 'agy /usage 未返回任何已知额度通道');
  return { windows, queriedAt };
}

/** agy /usage 返回单精度浮点余量，偶现 0.0004–0.0008（UI 取整为 0%）却已拒收；仅吸收浮点底噪，不影响 1%+ 真余量。 */
const ANTIGRAVITY_QUOTA_EXHAUSTED_EPSILON = 0.001;
const QUOTA_NOTICE_DURATION_SOURCE =
  '(?=\\d+(?:\\.\\d+)?[dhms])(?:(\\d+)d)?(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+(?:\\.\\d+)?)s)?(?![0-9A-Za-z_])';
const QUOTA_NOTICE_HEAD_SOURCE = '(?:Individual|Third-party)\\s+quota\\s+reached';
const QUOTA_NOTICE_CORE_SOURCE =
  `${QUOTA_NOTICE_HEAD_SOURCE}\\.\\s+Please\\s+(?:switch\\s+to\\s+Gemini\\s+models\\s+or\\s+)?upgrade\\s+your\\s+subscription\\s+to\\s+increase\\s+your\\s+limits\\.\\s+Resets\\s+in\\s+${QUOTA_NOTICE_DURATION_SOURCE}`;

/** agy 1.5.3+ 会把硬额度耗尽作为普通 assistant 文本 + end_turn 返回（含标准 Individual 与第三方模型 Third-party 模板）。
 *  只认末尾独立的官方通知段；正文里提到 quota 或逐行分析通知时不误判。 */
const QUOTA_NOTICE_HEAD_PATTERN = new RegExp(QUOTA_NOTICE_HEAD_SOURCE, 'i');
const QUOTA_NOTICE_PATTERN = new RegExp(`(?:^|\\n)\\s*⚠?\\s*${QUOTA_NOTICE_CORE_SOURCE}\\.?\\s*$`, 'i');
const QUOTA_RESET_DETAIL_PATTERN = new RegExp(`${QUOTA_NOTICE_CORE_SOURCE}\\.?`, 'i');

export function isAntigravityQuotaFractionExhausted(remainingFraction: number): boolean {
  return remainingFraction <= ANTIGRAVITY_QUOTA_EXHAUSTED_EPSILON;
}

/** 是否包含 Antigravity 官方硬额度提示头（`Individual quota reached` / `Third-party quota reached`）。 */
export function hasAntigravityQuotaReachedHeader(text: string): boolean {
  return QUOTA_NOTICE_HEAD_PATTERN.test(text);
}

/** 从官方 `Individual/Third-party quota reached ... Resets in ...` 错误原文提取重置剩余毫秒数；非官方额度原文返回 undefined。 */
export function parseAntigravityQuotaResetMs(text: string): number | undefined {
  const match = QUOTA_RESET_DETAIL_PATTERN.exec(text);
  if (!match) return undefined;
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const minutes = match[3] ? Number(match[3]) : 0;
  const seconds = match[4] ? Number(match[4]) : 0;
  const totalMs = Math.round((((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000);
  return Number.isFinite(totalMs) && totalMs >= 0 ? totalMs : undefined;
}

export function antigravityQuotaNotice(text: string): string | undefined {
  return QUOTA_NOTICE_PATTERN.exec(text)?.[0].trim();
}

export function isAntigravityQuotaNoticeText(text: string): boolean {
  return antigravityQuotaNotice(text) !== undefined;
}

export function antigravityQuotaStatus(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaChannel,
): 'available' | 'exhausted' | 'unknown' {
  if (!quota || channel === 'unknown') return 'unknown';
  const required = antigravityEffectiveQuotaWindows(quota, channel);
  const windows = required.map((window) => quota.windows.find((item) => item.channel === channel && item.window === window));
  if (windows.some((item) => !item)) return 'unknown';
  return windows.some((item) => isAntigravityQuotaFractionExhausted(item!.remainingFraction)) ? 'exhausted' : 'available';
}

export function antigravityQuotaResetAt(quota: AntigravityAccountQuotaView, channel: KnownQuotaChannel): number | undefined {
  const required = antigravityEffectiveQuotaWindows(quota, channel);
  const matching = quota.windows.filter((item) => item.channel === channel && required.includes(item.window));
  const exhausted = matching.filter((item) => isAntigravityQuotaFractionExhausted(item.remainingFraction));
  // 哪个窗口归零就只等哪个窗口重置：5h 耗尽而 weekly 仍有余额时，绝不能把 weekly 的几天重置时间当成冷却期。
  const source = exhausted.length > 0 ? exhausted : matching;
  const times = source
    .map((item) => item.resetsAt)
    .filter((value): value is number => value !== undefined);
  return times.length ? Math.max(...times) : undefined;
}

export const DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER: AntigravityQuotaClassifier = {
  quotaNotice: antigravityQuotaNotice,
  classifyAccountError: classifyAntigravityAccountError,
};
