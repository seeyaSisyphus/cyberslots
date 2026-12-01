/**
 * VertexAuth.ts — Google Cloud Vertex AI Service Account OAuth2 鉴权与 Token 管理。
 *
 * 纯原生 Node.js crypto 实现（RS256 JWT 签名），不引入重量级 Google Cloud SDK。
 * 内置 Token 缓存（提前 5 分钟刷新）。
 *
 * 安全边界：本模块只在桌面主进程运行。私钥永不返回给渲染层或手机端——
 * 对外只暴露 access_token（1 小时有效期），手机端凭它直连 Vertex Live，
 * 音频不过桌面（见 mobile/src/services/stt/VertexLiveClient.ts）。
 */

import { createSign } from 'node:crypto';
import type { VertexCredentials } from '@shared/stt';
import { normalizePrivateKeyPem } from '@shared/stt';
import { net } from 'electron';
import { log } from '../../log/logger';
import { L } from '../../i18n';

// 解析与归一化是平台无关纯逻辑，单一实现放在 @shared/stt（桌面渲染层也要用）。
// 此处 re-export 保持既有调用点（rpcHandler / settings / 测试）不变。
export { normalizePrivateKeyPem, parseVertexServiceAccountJson } from '@shared/stt';

const SCOPE = 'stt.vertex.auth';

interface CachedToken {
  accessToken: string;
  expiresAt: number; // 毫秒时间戳
}

const tokenCache = new Map<string, CachedToken>();

/**
 * 在 Electron 主进程中走 Chromium 网络栈（net.fetch，跟随系统代理）；
 * 在纯 Node/测试环境回退到全局 fetch，便于单测 mock。
 */
async function oauthFetch(url: string, init: RequestInit): Promise<Response> {
  const electronNet = net as unknown as { fetch?: typeof fetch } | undefined;
  if (electronNet?.fetch) {
    return electronNet.fetch(url, init);
  }
  return fetch(url, init);
}

function base64UrlEncode(data: string | Buffer): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export const VERTEX_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const VERTEX_CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

/** 仅签发 JWT Assertion，不访问网络（可单测）。 */
export function createVertexJwtAssertion(
  creds: Pick<VertexCredentials, 'clientEmail' | 'privateKey'>,
  scope = VERTEX_CLOUD_PLATFORM_SCOPE,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + 3600;

  const header = {
    alg: 'RS256',
    typ: 'JWT',
  };

  const payload = {
    iss: creds.clientEmail,
    scope,
    aud: VERTEX_OAUTH_TOKEN_URL,
    exp: expSec,
    iat: nowSec,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const unsignedToken = `${encodedHeader}.${encodedPayload}`;

  try {
    const signer = createSign('RSA-SHA256');
    signer.update(unsignedToken);
    // 归一化兜底：即便调用方传来的是含字面 \n 的串（用户从 JSON 复制的形态）也能签成
    const signature = signer.sign(normalizePrivateKeyPem(creds.privateKey));
    return `${unsignedToken}.${base64UrlEncode(signature)}`;
  } catch (err) {
    log.error(SCOPE, 'RSA-SHA256 JWT 签名失败，请检查 private_key 是否正确', {}, err);
    throw new Error(L(`私钥签名失败: ${(err as Error).message}`, `Private key signing failed: ${(err as Error).message}`));
  }
}

/** 生成 RS256 签名的 JWT Assertion 并向 Google OAuth2 交换 access_token。 */
export async function getVertexAccessToken(
  creds: VertexCredentials,
  scope = VERTEX_CLOUD_PLATFORM_SCOPE,
): Promise<string> {
  const cacheKey = `${creds.projectId}:${creds.clientEmail}:${scope}`;
  const now = Date.now();
  const cached = tokenCache.get(cacheKey);

  // 提前 300 秒（5 分钟）视为过期
  if (cached && cached.expiresAt > now + 300_000) {
    return cached.accessToken;
  }

  const assertion = createVertexJwtAssertion(creds, scope);

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  log.debug(SCOPE, '正在向 Google OAuth2 请求 access_token', { clientEmail: creds.clientEmail });

  // Google OAuth2 必须走 Chromium 网络栈（net.fetch），跟随系统代理；
  // Node 原生 fetch 默认直连，在需代理访问 Google 的网络下会报 fetch failed / 超时。
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let res: Response;
  try {
    res = await oauthFetch(VERTEX_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(
        L(
          'Google OAuth2 Token 请求超时，请检查网络连接',
          'Google OAuth2 token request timed out; check your network connection',
        ),
      );
    }
    throw new Error(
      L(
        `Google OAuth2 Token 请求失败: ${(err as Error).message}`,
        `Google OAuth2 token request failed: ${(err as Error).message}`,
      ),
    );
  }
  clearTimeout(timeout);

  if (!res.ok) {
    const errText = await res.text();
    log.error(SCOPE, 'Google OAuth2 Token 交换失败', { status: res.status, errText });
    throw new Error(
      L(
        `Google OAuth2 Token 交换失败 (${res.status}): ${errText}`,
        `Google OAuth2 token exchange failed (${res.status}): ${errText}`,
      ),
    );
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error(
      L(
        'Google OAuth2 返回数据中缺少 access_token',
        'Google OAuth2 response is missing access_token',
      ),
    );
  }

  const expiresInMs = (data.expires_in ?? 3600) * 1000;
  tokenCache.set(cacheKey, {
    accessToken: data.access_token,
    expiresAt: now + expiresInMs,
  });

  log.info(SCOPE, 'Google OAuth2 access_token 获取并缓存成功', {
    clientEmail: creds.clientEmail,
    expiresIn: data.expires_in,
  });

  return data.access_token;
}

/** 清空 token 缓存（凭据变更或测试用）。 */
export function clearVertexTokenCache(): void {
  tokenCache.clear();
}

/**
 * 签发供手机端直连用的短期凭据。
 *
 * 返回 token 与过期时刻；手机端把它放进 `?access_token=` 直连 Vertex Live。
 * 注意：token 出现在 URL 中，会进入中间设备日志，因此绝不落盘、绝不复用过期 token。
 */
export async function issueVertexClientToken(
  creds: VertexCredentials,
): Promise<{ accessToken: string; expiresInSec: number; projectId: string; location: string }> {
  const accessToken = await getVertexAccessToken(creds);
  return {
    accessToken,
    expiresInSec: 3600,
    projectId: creds.projectId,
    location: creds.location || 'global',
  };
}
