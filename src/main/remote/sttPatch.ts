/**
 * sttPatch — 远程控制 `settings.update` 的 STT 子对象白名单消毒。
 *
 * 从 `rpcHandler.ts` 抽出以维持 AST 体量棘轮预算。
 */

import type { AppSettings } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';
import { resolveVertexCredentialsPatch, type STTProviderType } from '@shared/stt';

/** 校验并与现有凭据合并 `stt` 补丁，保留未重填的密钥。 */
export function sanitizeRemoteSttPatch(
  raw: unknown,
  curStt: AppSettings['stt'] | undefined,
): SettingsWritePatch['stt'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rawStt = raw as Record<string, unknown>;
  const curTencent = curStt?.tencentAsr;
  const curVertex = curStt?.vertex;

  let nextTencent = curTencent;
  if (rawStt.tencentAsr && typeof rawStt.tencentAsr === 'object' && !Array.isArray(rawStt.tencentAsr)) {
    const t = rawStt.tencentAsr as Record<string, unknown>;
    nextTencent = {
      secretId: typeof t.secretId === 'string' ? t.secretId.trim() : (curTencent?.secretId ?? ''),
      secretKey: typeof t.secretKey === 'string' && t.secretKey.trim().length > 0 ? t.secretKey : (curTencent?.secretKey ?? ''),
      appId: typeof t.appId === 'string' ? t.appId.trim() : curTencent?.appId,
      engineModelType:
        typeof t.engineModelType === 'string' && t.engineModelType.trim()
          ? t.engineModelType.trim()
          : (curTencent?.engineModelType ?? '16k_zh'),
      voiceFormat: typeof t.voiceFormat === 'number' ? t.voiceFormat : (curTencent?.voiceFormat ?? 1),
      filterDirty: typeof t.filterDirty === 'number' ? t.filterDirty : (curTencent?.filterDirty ?? 0),
      filterModal: typeof t.filterModal === 'number' ? t.filterModal : (curTencent?.filterModal ?? 0),
      filterPunc: typeof t.filterPunc === 'number' ? t.filterPunc : (curTencent?.filterPunc ?? 0),
      convertNumMode: typeof t.convertNumMode === 'number' ? t.convertNumMode : (curTencent?.convertNumMode ?? 1),
      hotwordId: typeof t.hotwordId === 'string' ? t.hotwordId.trim() : curTencent?.hotwordId,
      customizationId: typeof t.customizationId === 'string' ? t.customizationId.trim() : curTencent?.customizationId,
    };
  }

  let nextVertex = curVertex;
  if (rawStt.vertex && typeof rawStt.vertex === 'object' && !Array.isArray(rawStt.vertex)) {
    const resolved = resolveVertexCredentialsPatch(rawStt.vertex as Record<string, unknown>, curVertex);
    if (resolved) nextVertex = resolved;
  }

  const rawProvider = rawStt.provider;
  const provider: STTProviderType =
    rawProvider === 'tencent-asr' || rawProvider === 'gemini-vertex'
      ? rawProvider
      : (curStt?.provider ?? 'tencent-asr');

  return {
    enabled: typeof rawStt.enabled === 'boolean' ? rawStt.enabled : (curStt?.enabled ?? false),
    provider,
    languageCodes: Array.isArray(rawStt.languageCodes)
      ? rawStt.languageCodes.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
      : (curStt?.languageCodes ?? []),
    customVocabulary: Array.isArray(rawStt.customVocabulary)
      ? rawStt.customVocabulary
          .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
          .map((c) => c.trim())
          .slice(0, 1000)
      : (curStt?.customVocabulary ?? []),
    ...(nextVertex ? { vertex: nextVertex } : {}),
    ...(nextTencent ? { tencentAsr: nextTencent } : {}),
  };
}
