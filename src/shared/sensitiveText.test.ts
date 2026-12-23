import { describe, expect, it } from 'vitest';

import { maskSensitiveInlineText } from './sensitiveText';

describe('maskSensitiveInlineText', () => {
  it('Authorization 与 Bearer 按正确次序打码，方案词不遮且 token 不漏', () => {
    expect(maskSensitiveInlineText('Authorization: abcdefghij')).toBe('Authorization: abcd******');
    expect(maskSensitiveInlineText('Authorization: Bearer abc')).toBe('Authorization: Bearer ***');
    expect(maskSensitiveInlineText('Authorization: Bearer abcdefghij')).toBe('Authorization: Bearer abcd******');
  });

  it('复合键名与前缀修饰键同样打码', () => {
    const cases = [
      ['db_password=abcdefghij', 'db_password=abcd******'],
      ['proxy-authorization: abcdefghij', 'proxy-authorization: abcd******'],
      ['{"ocp-apim-subscription-key":"abcdefghij"}', '{"ocp-apim-subscription-key":"abcd******"}'],
      ['{"my_api_key":"abcdefghij"}', '{"my_api_key":"abcd******"}'],
      ['CODEBUDDY_AUTH_TOKEN=abcdefghij', 'CODEBUDDY_AUTH_TOKEN=abcd******'],
      ['OPENAI_API_KEY: abcdefghij', 'OPENAI_API_KEY: abcd******'],
    ] as const;
    for (const [input, expected] of cases) {
      expect(maskSensitiveInlineText(input), input).toBe(expected);
    }
  });

  it('双引号、单引号与 JSON 引号值完整打码', () => {
    expect(maskSensitiveInlineText('token: "abc def ghi"')).toBe('token: "abc *******"');
    expect(maskSensitiveInlineText("password='abcdefghij'")).toBe("password='abcd******'");
    expect(maskSensitiveInlineText('{"api_key":"abcdefghij"}')).toBe('{"api_key":"abcd******"}');
  });

  it.each([
    ['a', '*'],
    ['abcd', '****'],
    ['abcde', '*****'],
    ['abcdefgh', '********'],
  ])('不超过 8 字符的短值全遮：%s', (value, masked) => {
    expect(maskSensitiveInlineText(`token=${value}`)).toBe(`token=${masked}`);
  });

  it('超过 8 字符只保留首四位，其余等长打码', () => {
    expect(maskSensitiveInlineText('token=abcdefghi')).toBe('token=abcd*****');
    expect(maskSensitiveInlineText('token=abcdefghij')).toBe('token=abcd******');
  });

  it('裸 JWT 无键名或 Bearer 前缀也不泄露', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop';
    expect(maskSensitiveInlineText(`token rejected: ${jwt}`)).toBe(
      `token rejected: eyJh${'*'.repeat(jwt.length - 4)}`,
    );
  });

  it('常见凭据前缀的裸 token 同样打码', () => {
    const secrets = [
      'sk-live-AAAA1111',
      'pk-live-AAAA1111',
      'rk-live-AAAA1111',
      'ghp_BBBB2222',
      'xoxb-CCCC3333',
      'AKIAIOSFODNN7EXAMPLE',
      'AIzaSyA1234567890abcdefghijklmnop',
    ];
    for (const secret of secrets) {
      expect(maskSensitiveInlineText(`bad key ${secret}`), secret).toBe(
        `bad key ${secret.slice(0, 4)}${'*'.repeat(secret.length - 4)}`,
      );
    }
  });

  it('普通诊断正文原样保留，不误伤非敏感字段', () => {
    const body = '{"error":{"message":"Invalid parameter: temperature must be <= 2","type":"invalid_request_error"}}';
    expect(maskSensitiveInlineText(body)).toBe(body);
  });

  it('Basic/Digest 的 base64 凭据也要遮（含短 payload，不只长串）', () => {
    const out = maskSensitiveInlineText('Authorization: Basic dXNlcjpwYXNzd29yZA==');
    expect(out).not.toContain('dXNlcjpwYXNzd29yZA==');
    const short = maskSensitiveInlineText('Authorization: Basic QTo=');
    expect(short).not.toContain('QTo=');
    expect(short).toContain('****');
  });

  it('中文键名与 session_id 命中', () => {
    expect(maskSensitiveInlineText('{"密码":"Passw0rd!"}')).not.toContain('Passw0rd!');
    expect(maskSensitiveInlineText('session_id=SESS-abc123')).not.toContain('SESS-abc123');
    expect(maskSensitiveInlineText('jsessionid=ABC123XYZ')).not.toContain('ABC123XYZ');
    // 负对照：业务词不能被误伤
    expect(maskSensitiveInlineText('countryCode=CN')).toContain('CN');
  });

  it('B2 截断残尾无闭合引号时仍脱敏敏感键对应值', () => {
    const jsonCut = '{"access_token":"my_secret_prefix_cut_midway';
    const maskedJson = maskSensitiveInlineText(jsonCut);
    expect(maskedJson).not.toContain('my_secret_prefix_cut_midway');
    expect(maskedJson).toBe('{"access_token":"my_s***********************');

    const attrCut = "password='very_secret_password_tail";
    const maskedAttr = maskSensitiveInlineText(attrCut);
    expect(maskedAttr).not.toContain('very_secret_password_tail');

    const safeCut = '{"message":"normal diagnostic message truncated';
    expect(maskSensitiveInlineText(safeCut)).toBe(safeCut);
  });
});
