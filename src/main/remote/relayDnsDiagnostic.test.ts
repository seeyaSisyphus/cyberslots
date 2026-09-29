/**
 * 中继域名解析体检的判定面。
 *
 * 全部用例注入 lookup，不发真实 DNS 查询：被测语义是「拿到地址/错误码之后怎么判」，
 * 真解析只会把用例变成依赖本机 DNS 与代理环境的碰运气测试。
 */
import { describe, expect, it } from 'vitest';

import {
  classifyRelayAddress,
  classifyRelayLookupError,
  diagnoseRelayDns,
  isFakeIpAddress,
} from './relayDnsDiagnostic';

describe('isFakeIpAddress', () => {
  it('认得 mihomo/clash 的 fake-ip 段（198.18.0.0/15）', () => {
    expect(isFakeIpAddress('198.18.0.17')).toBe(true);
    expect(isFakeIpAddress('198.18.255.254')).toBe(true);
    expect(isFakeIpAddress('198.19.0.1')).toBe(true); // /15 的另一半
  });

  it('真实地址与相邻段不误判', () => {
    expect(isFakeIpAddress('203.0.113.10')).toBe(false); // 线上真实中继 IP
    expect(isFakeIpAddress('192.168.1.1')).toBe(false);
    expect(isFakeIpAddress('198.20.0.1')).toBe(false); // 只差一段
    expect(isFakeIpAddress('1198.18.0.1')).toBe(false);
    expect(isFakeIpAddress('')).toBe(false);
  });

  it('IPv6 地址不误判（fake-ip 的 IPv6 段刻意不在覆盖内）', () => {
    expect(isFakeIpAddress('fdfe:dcba:9876::1')).toBe(false);
  });
});

describe('classifyRelayAddress', () => {
  it('fake-ip：结论里带上假地址与域名，便于直接照做', () => {
    const verdict = classifyRelayAddress('relay-hk.example.com', '198.18.0.17');
    expect(verdict.kind).toBe('fake-ip');
    expect(verdict.message).toContain('198.18.0.17');
    expect(verdict.message).toContain('relay-hk.example.com');
  });

  it('真实地址：不给 message（不覆盖 ws 的原始错误）', () => {
    expect(classifyRelayAddress('relay-hk.example.com', '203.0.113.10')).toEqual({ kind: 'ok' });
  });
});

describe('classifyRelayLookupError', () => {
  it('解析失败也给出可行动说明', () => {
    const verdict = classifyRelayLookupError('relay.example.com', 'ENOTFOUND');
    expect(verdict.kind).toBe('unresolved');
    expect(verdict.message).toContain('ENOTFOUND');
    expect(verdict.message).toContain('relay.example.com');
  });
});

describe('diagnoseRelayDns', () => {
  it('解析到 fake-ip → 判定 fake-ip', async () => {
    const verdict = await diagnoseRelayDns('r.example.com', async () => '198.18.0.17');
    expect(verdict.kind).toBe('fake-ip');
  });

  it('解析到真实地址 → ok', async () => {
    expect(await diagnoseRelayDns('r.example.com', async () => '203.0.113.10')).toEqual({ kind: 'ok' });
  });

  it('解析抛错 → 收敛成 unresolved，不向外抛', async () => {
    const verdict = await diagnoseRelayDns('r.example.com', async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND r.example.com'), { code: 'ENOTFOUND' });
    });
    expect(verdict.kind).toBe('unresolved');
    expect(verdict.message).toContain('ENOTFOUND');
  });

  it('非 errno 异常（没有 code）也收敛', async () => {
    const verdict = await diagnoseRelayDns('r.example.com', async () => {
      throw new Error('boom');
    });
    expect(verdict.message).toContain('lookup failed');
  });

  it('解析永不 settle → 超时按「无结论」返回（不把用户往 DNS 上引）', async () => {
    const started = Date.now();
    const verdict = await diagnoseRelayDns('r.example.com', () => new Promise<string>(() => undefined), 20);
    expect(verdict).toEqual({ kind: 'ok' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
