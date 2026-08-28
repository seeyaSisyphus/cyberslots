/**
 * VertexAuth.ts — Google Cloud Vertex AI Service Account OAuth2 鉴权与 Token 管理。
 *
 * 纯原生 Node.js crypto 实现（RS256 JWT 签名），不引入重量级 Google Cloud SDK。
 * 内置 Token 缓存（提前 5 分钟刷新）。
 */

import { createSign } from 'node:crypto';
import type { VertexCredentials } from '@shared/stt';
import { net } from 'electron';
import { log } from '../../log/logger';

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

/** 解析并校验 Service Account JSON 内容。 */
export function parseVertexServiceAccountJson(jsonStr: string): {
  projectId: string;
  clientEmail: string;
  privateKey: string;
} {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    throw new Error('无效的 JSON 格式');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Service Account 证书必须是 JSON 对象');
  }

  const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : '';
  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key : '';

  if (!projectId) throw new Error('Service Account JSON 缺少 project_id 字段');
  if (!clientEmail) throw new Error('Service Account JSON 缺少 client_email 字段');
  if (!privateKey || !privateKey.includes('PRIVATE KEY')) {
    throw new Error('Service Account JSON 缺少有效的 private_key 字段');
  }

  return { projectId, clientEmail, privateKey };
}

/**
 * 仅签发 JWT Assertion，不访问网络。
 * 移动端拿到 assertion 后可自行向 Google OAuth2 换取 access_token，
 * 从而实现手机直连且不依赖桌面的网络/代理。
 */
export const VERTEX_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const VERTEX_CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

export function createVertexJwtAssertion(
  creds: VertexCredentials,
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
    const signature = signer.sign(creds.privateKey);
    return `${unsignedToken}.${base64UrlEncode(signature)}`;
  } catch (err) {
    log.error(SCOPE, 'RSA-SHA256 JWT 签名失败，请检查 private_key 是否正确', {}, err);
    throw new Error(`私钥签名失败: ${(err as Error).message}`);
  }
}


/** 生成 RS256 签名的 JWT Assertion 并向 Google OAuth2 交换 access_token。 */
export async function getVertexAccessToken(creds: VertexCredentials, scope = 'https://www.googleapis.com/auth/cloud-platform'): Promise<string> {
  const cacheKey = `${creds.projectId}:${creds.clientEmail}:${scope}`;
  const now = Date.now();
  const cached = tokenCache.get(cacheKey);

  // 提前 300 秒（5 分钟）视为过期
  if (cached && cached.expiresAt > now + 300_000) {
    return cached.accessToken;
  }

    const assertion = createVertexJwtAssertion(creds, scope);

  // 请求 Google OAuth2 Token 接口
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  log.debug(SCOPE, '正在向 Google OAuth2 请求 access_token', { clientEmail: creds.clientEmail });

    // Google OAuth2 必须走 Chromium 网络栈（net.fetch），跟随系统代理；
    // Node 原生 fetch 默认直连，在需代理访问 Google 的网络下会报 fetch failed / 超时，
    // 这正是 stt.getToken 返回 stt_token_failed: fetch failed 的根因。
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let res: Response;
    try {
      res = await oauthFetch('https://oauth2.googleapis.com/token', {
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
        throw new Error('Google OAuth2 Token 请求超时，请检查网络连接');
      }
      throw new Error(`Google OAuth2 Token 请求失败: ${(err as Error).message}`);
    }
    clearTimeout(timeout);

  if (!res.ok) {
    const errText = await res.text();
    log.error(SCOPE, 'Google OAuth2 Token 交换失败', { status: res.status, errText });
    throw new Error(`Google OAuth2 Token 交换失败 (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error('Google OAuth2 返回数据中缺少 access_token');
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

