import {
  antigravityChannelForModel,
  antigravityEffectiveQuotaChannel,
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
  if (name.includes('argon')) return 'argon';
  if (name.includes('claude') || name.includes('gpt')) return 'thirdParty';
  if (name.includes('gemini')) return 'gemini';
  return undefined;
}

export function parseAntigravityUsage(result: AntigravityHeadlessResult, queriedAt: number): AntigravityAccountQuotaView {
  const errorText = result.error ?? result.response ?? result.status;
  if (result.status !== 'SUCCESS') throw new AntigravityUsageError(classifyAntigravityAccountError(errorText), errorText);
  if (result.command?.name !== 'usage' || !isRecord(result.command.data) || !Array.isArray(result.command.data.groups)) {
    throw new AntigravityUsageError('protocol', 'agy /usage 未返回结构化额度数据');
  }
  const windows: AntigravityQuotaWindowView[] = [];
  let geminiDescIncludesArgon = false;
  for (const group of result.command.data.groups) {
    if (!isRecord(group)) continue;
    const channel = channelForGroup(group.name);
    if (!channel || !Array.isArray(group.buckets)) continue;
    if (channel === 'gemini' && str(group.description)?.toLowerCase().includes('argon')) {
      geminiDescIncludesArgon = true;
    }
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
  const argonInGemini =
    geminiDescIncludesArgon &&
    windows.some((w) => w.channel === 'gemini') &&
    !windows.some((w) => w.channel === 'argon');
  return { windows, queriedAt, ...(argonInGemini ? { argonInGemini: true } : {}) };
}

/** agy /usage 返回单精度浮点余量，偶现 0.0004–0.0008（UI 取整为 0%）却已拒收；仅吸收浮点底噪，不影响 1%+ 真余量。 */
const ANTIGRAVITY_QUOTA_EXHAUSTED_EPSILON = 0.001;
const QUOTA_NOTICE_DURATION_SOURCE =
  '(?=\\d+(?:\\.\\d+)?[dhms])(?:(\\d+)d)?(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+(?:\\.\\d+)?)s)?(?![0-9A-Za-z_])';
const QUOTA_NOTICE_CORE_SOURCE =
  `Individual\\s+quota\\s+reached\\.\\s+Please\\s+upgrade\\s+your\\s+subscription\\s+to\\s+increase\\s+your\\s+limits\\.\\s+Resets\\s+in\\s+${QUOTA_NOTICE_DURATION_SOURCE}`;

/** agy 1.5.3 会把硬额度耗尽作为普通 assistant 文本 + end_turn 返回。
 *  只认末尾独立的官方通知段；正文里提到 quota 或逐行分析通知时不误判。 */
const QUOTA_NOTICE_PATTERN = new RegExp(`(?:^|\\n)\\s*⚠?\\s*${QUOTA_NOTICE_CORE_SOURCE}\\.\\s*$`);
const QUOTA_RESET_DETAIL_PATTERN = new RegExp(`${QUOTA_NOTICE_CORE_SOURCE}\\.?`, 'i');

export function isAntigravityQuotaFractionExhausted(remainingFraction: number): boolean {
  return remainingFraction <= ANTIGRAVITY_QUOTA_EXHAUSTED_EPSILON;
}

/** 从官方 `Individual quota reached ... Resets in ...` 错误原文提取重置剩余毫秒数；非官方额度原文返回 undefined。 */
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
  const effective = antigravityEffectiveQuotaChannel(quota, channel);
  const required = antigravityRequiredQuotaWindows(effective);
  const windows = required.map((window) => quota.windows.find((item) => item.channel === effective && item.window === window));
  if (windows.some((item) => !item)) return 'unknown';
  return windows.some((item) => isAntigravityQuotaFractionExhausted(item!.remainingFraction)) ? 'exhausted' : 'available';
}

export function antigravityQuotaResetAt(quota: AntigravityAccountQuotaView, channel: KnownQuotaChannel): number | undefined {
  const effective = antigravityEffectiveQuotaChannel(quota, channel);
  const required = antigravityRequiredQuotaWindows(effective);
  const matching = quota.windows.filter((item) => item.channel === effective && required.includes(item.window));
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
