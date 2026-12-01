/**
 * VertexAuth.test.ts — Vertex AI Service Account 鉴权单测。
 *
 * 覆盖：SA JSON 解析校验、RS256 JWT assertion 结构、OAuth2 换取与缓存。
 * 私钥一律用运行时生成的临时密钥，绝不使用真实凭据。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setMainLang } from '../../i18n';
import { generateKeyPairSync } from 'node:crypto';

vi.mock('electron', () => ({ net: {} }));

import {
  parseVertexServiceAccountJson,
  createVertexJwtAssertion,
  getVertexAccessToken,
  clearVertexTokenCache,
  normalizePrivateKeyPem,
  VERTEX_OAUTH_TOKEN_URL,
} from './VertexAuth';

/** 生成一对临时 RSA 私钥（测试专用，非真实凭据）。 */
function makeTestPrivateKey(): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey;
}

const TEST_KEY = makeTestPrivateKey();

const VALID_SA = JSON.stringify({
  type: 'service_account',
  project_id: 'test-project',
  private_key: TEST_KEY,
  client_email: 'test@test-project.iam.gserviceaccount.com',
});

describe('parseVertexServiceAccountJson', () => {
  it('应当正确解析合法的 Service Account JSON', () => {
    const r = parseVertexServiceAccountJson(VALID_SA);
    expect(r.projectId).toBe('test-project');
    expect(r.clientEmail).toBe('test@test-project.iam.gserviceaccount.com');
    expect(r.privateKey).toContain('PRIVATE KEY');
  });

  it('非法 JSON 应当抛错', () => {
    expect(() => parseVertexServiceAccountJson('{not json')).toThrow('无效的 JSON 格式');
  });

  it('缺少 project_id 应当抛错', () => {
    const sa = JSON.stringify({ private_key: TEST_KEY, client_email: 'a@b.c' });
    expect(() => parseVertexServiceAccountJson(sa)).toThrow('缺少 project_id');
  });

  it('缺少 client_email 应当抛错', () => {
    const sa = JSON.stringify({ project_id: 'p', private_key: TEST_KEY });
    expect(() => parseVertexServiceAccountJson(sa)).toThrow('缺少 client_email');
  });

  it('private_key 非 PEM 私钥应当抛错', () => {
    const sa = JSON.stringify({ project_id: 'p', client_email: 'a@b.c', private_key: 'not-a-key' });
    expect(() => parseVertexServiceAccountJson(sa)).toThrow('缺少有效的 private_key');
  });
});

describe('createVertexJwtAssertion', () => {
  const creds = { clientEmail: 'svc@proj.iam.gserviceaccount.com', privateKey: TEST_KEY };

  it('应当生成三段式 JWT，且 header 声明 RS256', () => {
    const jwt = createVertexJwtAssertion(creds);
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    expect(header.alg).toBe('RS256');
    expect(header.typ).toBe('JWT');
  });

  it('payload 应当含 iss / scope / aud 且 aud 指向 OAuth2 token 端点', () => {
    const jwt = createVertexJwtAssertion(creds);
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8'));
    expect(payload.iss).toBe(creds.clientEmail);
    expect(payload.scope).toBe('https://www.googleapis.com/auth/cloud-platform');
    expect(payload.aud).toBe(VERTEX_OAUTH_TOKEN_URL);
    expect(payload.exp).toBeGreaterThan(payload.iat);
  });

  it('签名必须是 base64url（不含 + / = 字符）', () => {
    const sig = createVertexJwtAssertion(creds).split('.')[2]!;
    expect(sig).not.toMatch(/[+/=]/);
  });

  it('私钥无效时应当抛出可读错误', () => {
    expect(() => createVertexJwtAssertion({ clientEmail: 'a@b.c', privateKey: 'garbage' })).toThrow(
      /私钥签名失败/,
    );
  });
});

describe('normalizePrivateKeyPem（字面 \\n 归一化）', () => {
  // 用码点构造反斜杠，杜绝源码转义歧义
  const BS = String.fromCharCode(92);

  it('应当把字面 \\n 还原为真换行', () => {
    const literal = `-----BEGIN PRIVATE KEY-----${BS}nMIIfake${BS}n-----END PRIVATE KEY-----`;
    const out = normalizePrivateKeyPem(literal);
    expect(out).toContain('\n');
    expect(out).not.toContain(BS + 'n');
  });

  it('对已是真换行的 PEM 应当幂等（不误伤）', () => {
    const real = '-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----\n';
    expect(normalizePrivateKeyPem(real)).toBe(real);
  });

  it('空串应当原样返回', () => {
    expect(normalizePrivateKeyPem('')).toBe('');
  });
});

describe('字面 \\n 私钥端到端可签名（用户从 SA JSON 复制的形态）', () => {
  const BS = String.fromCharCode(92);

  it('未经归一化的字面 \\n 私钥直接签名会失败（锁住这个前提，防止将来误以为无害）', () => {
    const literal = TEST_KEY.split('\n').join(BS + 'n');
    // 关键：它含 'PRIVATE KEY' 字样，能通过存在性校验——所以必须在签名前归一化
    expect(literal).toContain('PRIVATE KEY');
    expect(() => createVertexJwtAssertion({ clientEmail: 'a@b.c', privateKey: literal })).not.toThrow();
    // 上面不抛是因为 createVertexJwtAssertion 内部已归一化；用裸 createSign 验证原始形态确实会炸
    const { createSign } = require('node:crypto') as typeof import('node:crypto');
    const s = createSign('RSA-SHA256');
    s.update('x');
    expect(() => s.sign(literal)).toThrow();
  });

  it('整段 SA JSON 粘贴（含字面 \\n 私钥）应当解析出可真签名的私钥', () => {
    const saJson = JSON.stringify({
      type: 'service_account',
      project_id: 'p',
      client_email: 'a@b.c',
      // JSON.stringify 会把真换行转成字面 \n —— 与用户从文件复制到的形态一致
      private_key: TEST_KEY,
    });
    expect(saJson).toContain(BS + 'n'); // 确认构造出了字面形态
    const parsed = parseVertexServiceAccountJson(saJson);
    expect(parsed.privateKey).toContain('\n');
    expect(() => createVertexJwtAssertion(parsed)).not.toThrow();
  });
});

describe('getVertexAccessToken', () => {
  const creds = {
    projectId: 'test-project',
    location: 'global',
    clientEmail: 'svc@proj.iam.gserviceaccount.com',
    privateKey: TEST_KEY,
  };

  beforeEach(() => {
    clearVertexTokenCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearVertexTokenCache();
  });

  it('应当向 OAuth2 换取 token 并返回', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ access_token: 'ya29.test-token', expires_in: 3599 }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const token = await getVertexAccessToken(creds);
    expect(token).toBe('ya29.test-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(VERTEX_OAUTH_TOKEN_URL);
    expect(init.method).toBe('POST');
    expect(String(init.body)).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer');
  });

  it('命中缓存时不应重复请求', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ access_token: 'ya29.cached', expires_in: 3599 }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    await getVertexAccessToken(creds);
    await getVertexAccessToken(creds);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('HTTP 失败应当抛出含状态码的错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 400,
        text: async () => '{"error":"invalid_grant"}',
      })),
    );

    await expect(getVertexAccessToken(creds)).rejects.toThrow(/400/);
  });

  it('返回体缺少 access_token 应当抛错', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ expires_in: 3600 }) })),
    );

    await expect(getVertexAccessToken(creds)).rejects.toThrow('缺少 access_token');
  });
});


describe('VertexAuth & parseVertexServiceAccountJson (English localization)', () => {
  it('returns English validation errors when lang is en and English OAuth2 error when mainLang is en', async () => {
    expect(() => parseVertexServiceAccountJson('{not json', 'en')).toThrow('Invalid JSON format');
    expect(() => parseVertexServiceAccountJson(JSON.stringify({ private_key: TEST_KEY, client_email: 'a@b.c' }), 'en')).toThrow(
      'Service Account JSON is missing project_id',
    );
    expect(() => parseVertexServiceAccountJson(JSON.stringify({ project_id: 'p', private_key: TEST_KEY }), 'en')).toThrow(
      'Service Account JSON is missing client_email',
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ expires_in: 3600 }) })),
    );
    clearVertexTokenCache();
    setMainLang('en');
    try {
      await expect(
        getVertexAccessToken({
          projectId: 'test-project-en',
          location: 'global',
          clientEmail: 'svc@proj.iam.gserviceaccount.com',
          privateKey: TEST_KEY,
        }),
      ).rejects.toThrow('Google OAuth2 response is missing access_token');
    } finally {
      setMainLang('zh');
      vi.unstubAllGlobals();
      clearVertexTokenCache();
    }
  });
});
