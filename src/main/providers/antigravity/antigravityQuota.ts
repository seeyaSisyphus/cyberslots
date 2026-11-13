import type {
  AntigravityAccountQuotaView,
  AntigravityQuotaChannel as KnownQuotaChannel,
  AntigravityQuotaWindowId,
  AntigravityQuotaWindowView,
} from '@shared/antigravity';

import type { AntigravityHeadlessResult } from '../../engine/antigravity/antigravityHeadless';
import { isRecord, num, str } from '../../engine/antigravity/antigravityProtocol';
import type { AntigravityQuotaClassifier } from './ports';

export type AntigravityQuotaChannel = KnownQuotaChannel | 'unknown';
export type AntigravityQuotaWindow = AntigravityQuotaWindowId;

export function antigravityChannelForModel(modelId: string): AntigravityQuotaChannel {
  const id = modelId.trim().toLowerCase().split('/').at(-1) ?? '';
  if (!id) return 'unknown';
  if (id.includes('argon')) return 'argon';
  if (id.includes('claude') || id.includes('gpt-oss') || /^gpt(?:-|$)/.test(id)) return 'thirdParty';
  if (id.startsWith('gemini-') || id.startsWith('gemma-')) return 'gemini';
  return 'unknown';
}

export function antigravityRequiredQuotaWindows(channel: KnownQuotaChannel): readonly AntigravityQuotaWindow[] {
  return channel === 'argon' ? ['weekly'] : ['5h', 'weekly'];
}

export class AntigravityUsageError extends Error {
  constructor(readonly kind: 'auth-required' | 'restricted' | 'protocol' | 'unavailable', message: string) {
    super(message);
    this.name = 'AntigravityUsageError';
  }
}

export function classifyAntigravityAccountError(message: string): 'auth-required' | 'restricted' | 'unavailable' {
  if (/authentication required|not signed in|login required/i.test(message)) return 'auth-required';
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

/** agy 1.5.3 会把硬额度耗尽作为普通 assistant 文本 + end_turn 返回。
 *  只认末尾独立的官方通知段；正文里提到 quota 或逐行分析通知时不误判。 */
const QUOTA_NOTICE_PATTERN = /(?:^|\n)\s*⚠?\s*Individual\s+quota\s+reached\.\s+Please\s+upgrade\s+your\s+subscription\s+to\s+increase\s+your\s+limits\.\s+Resets\s+in\s+(?:\d+d)?(?:\d+h)?(?:\d+m)?\d+(?:\.\d+)?s\.\s*$/;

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
  const required = antigravityRequiredQuotaWindows(channel);
  const windows = required.map((window) => quota.windows.find((item) => item.channel === channel && item.window === window));
  if (windows.some((item) => !item)) return 'unknown';
  return windows.some((item) => item!.remainingFraction <= 0) ? 'exhausted' : 'available';
}

export function antigravityQuotaResetAt(quota: AntigravityAccountQuotaView, channel: KnownQuotaChannel): number | undefined {
  const required = antigravityRequiredQuotaWindows(channel);
  const matching = quota.windows.filter((item) => item.channel === channel && required.includes(item.window));
  const exhausted = matching.filter((item) => item.remainingFraction <= 0);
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
