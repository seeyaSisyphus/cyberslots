/**
 * TencentAsrAuth.ts — 腾讯云实时语音识别（WebSocket API v2）鉴权与 URL 组装。
 *
 * 协议规范：
 * 接口地址：wss://asr.cloud.tencent.com/asr/v2/{appid}
 * 签名算法：HMAC-SHA1 + Base64
 * 签名原文字符串：asr.cloud.tencent.com/asr/v2/{appid}?{按字典序排序的 query string}
 */

import { createHmac, randomBytes } from 'node:crypto';
import type { TencentASRCredentials } from '@shared/stt';
import { L } from '../../i18n';

export const TENCENT_ASR_HOST = 'asr.cloud.tencent.com';
export const TENCENT_ASR_DEFAULT_ENGINE = '16k_zh_large';

/**
 * 计算腾讯云 ASR WebSocket 鉴权签名（HMAC-SHA1）。
 * @param params 除了 signature 之外的所有 query 参数对象
 * @param secretKey 腾讯云 SecretKey
 * @param appId 腾讯云 AppId（可选）
 */
export function createTencentAsrSignature(
  params: Record<string, string | number>,
  secretKey: string,
  appId?: string,
): string {
  if (!secretKey.trim()) {
    throw new Error(L('缺少腾讯云 SecretKey', 'Missing Tencent Cloud SecretKey'));
  }

  // 1. 过滤掉 undefined/null/空字符串，并排除 signature 本身
  const entries: Array<[string, string | number]> = [];
  for (const [k, v] of Object.entries(params)) {
    if (k === 'signature') continue;
    if (v !== undefined && v !== null && v !== '') {
      entries.push([k, v]);
    }
  }

  // 2. 按照 ASCII 字典序对参数名称进行升序排序
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  // 3. 拼接成 query 字符串：k1=v1&k2=v2
  const queryString = entries.map(([k, v]) => `${k}=${v}`).join('&');

  // 4. 拼接签名原文：asr.cloud.tencent.com/asr/v2/{appid}?{queryString}
  const rawPath = appId && appId.trim() ? `asr.cloud.tencent.com/asr/v2/${appId.trim()}` : 'asr.cloud.tencent.com/asr/v2';
  const signSource = `${rawPath}?${queryString}`;

  // 5. 计算 HMAC-SHA1 签名并进行 Base64 编码
  return createHmac('sha1', secretKey).update(signSource, 'utf8').digest('base64');
}

/**
 * 组装腾讯云 ASR WebSocket 连接 URL。
 * APPID 必填（官方接口地址为 /asr/v2/{appid}，SDK 端同样强制校验）。
 */
export function buildTencentAsrWsUrl(
  creds: TencentASRCredentials,
  voiceId: string,
): string {
  if (!creds.secretId.trim()) {
    throw new Error(L('缺少腾讯云 SecretId', 'Missing Tencent Cloud SecretId'));
  }
  if (!creds.secretKey.trim()) {
    throw new Error(L('缺少腾讯云 SecretKey', 'Missing Tencent Cloud SecretKey'));
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const expired = timestamp + 86400; // 24小时有效
  const nonce = Math.floor(Math.random() * 1000000);

  const appId = creds.appId?.trim();
  if (!appId) {
    throw new Error(
      L(
        '缺少腾讯云 APPID（实时语音识别必填，请在腾讯云控制台「账号信息」页获取）',
        'Missing Tencent Cloud APPID (required for real-time ASR; copy it from Tencent Cloud Console -> Account Info)',
      ),
    );
  }
  const engineModelType = creds.engineModelType?.trim() || TENCENT_ASR_DEFAULT_ENGINE;

  const params: Record<string, string | number> = {
    secretid: creds.secretId.trim(),
    timestamp,
    expired,
    nonce,
    engine_model_type: engineModelType,
    voice_id: voiceId,
    voice_format: creds.voiceFormat ?? 1,
    needvad: 1,
    filter_dirty: creds.filterDirty ?? 0,
    filter_modal: creds.filterModal ?? 0,
    filter_punc: creds.filterPunc ?? 0,
    convert_num_mode: creds.convertNumMode ?? 1,
    word_info: 0,
  };

  if (creds.hotwordId && creds.hotwordId.trim()) {
    params.hotword_id = creds.hotwordId.trim();
  }
  if (creds.customizationId && creds.customizationId.trim()) {
    params.customization_id = creds.customizationId.trim();
  }

  const signature = createTencentAsrSignature(params, creds.secretKey, appId);

  // 组装最终查询参数并 URL 编码
  const queryParts = Object.entries(params).map(
    ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`,
  );
  queryParts.push(`signature=${encodeURIComponent(signature)}`);

  return `wss://${TENCENT_ASR_HOST}/asr/v2/${appId}?${queryParts.join('&')}`;
}

/**
 * 生成唯一的语音流标识（voice_id）。
 */
export function generateTencentVoiceId(): string {
  return `cs_${Date.now()}_${randomBytes(4).toString('hex')}`;
}
