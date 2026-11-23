import { describe, expect, it } from 'vitest';

import { RELAY_MAX_PAYLOAD_MIB, TAILSCALE_RELAY_PORT, VPS_RELAY_DEFAULT_PORT } from './remote';
import { buildRemoteSetupPrompt, sanitizePromptContextLine } from './remoteSetupPrompt';

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff01-\uff60]/;

describe('remoteSetupPrompt · 脱敏、防破坏护栏与源码同口径守卫', () => {
  it('绝不泄露模拟密钥/令牌/hostId，同时保留有效诊断关键词', () => {
    const raw =
      'Error: Bearer super-secret-bearer-token-999 RELAY_HOST_SECRET=my_top_secret_value_123456 ' +
      'hostId=b1ee489f-60a4-4670-82ef-2f341d21f032 ?token=abc123def456 \n\t tailscaled down';
    const cleaned = sanitizePromptContextLine(raw)!;
    expect(cleaned).not.toContain('super-secret-bearer-token-999');
    expect(cleaned).not.toContain('my_top_secret_value_123456');
    expect(cleaned).not.toContain('b1ee489f-60a4-4670-82ef-2f341d21f032');
    expect(cleaned).not.toContain('abc123def456');
    expect(cleaned).toContain('[REDACTED]');
    expect(cleaned).toContain('tailscaled down');

    const prompt = buildRemoteSetupPrompt({
      channel: 'tailscale',
      lang: 'zh',
      platform: 'linux',
      state: 'error',
      errorSummary: raw,
    });
    expect(prompt).not.toContain('super-secret-bearer-token-999');
    expect(prompt).not.toContain('my_top_secret_value_123456');
  });

  it('VPS 提示词与环境变量、端口、32MiB 单帧及安全红线同口径对齐', () => {
    const zh = buildRemoteSetupPrompt({ channel: 'vps', lang: 'zh', platform: 'win32' });
    const en = buildRemoteSetupPrompt({ channel: 'vps', lang: 'en', platform: 'win32' });

    for (const envName of ['RELAY_HOST', 'RELAY_PORT', 'RELAY_TRUST_PROXY_IP', 'RELAY_STATIC_DIR', 'RELAY_HOST_SECRET']) {
      expect(zh).toContain(envName);
      expect(en).toContain(envName);
    }
    expect(zh).toContain(String(VPS_RELAY_DEFAULT_PORT));
    expect(zh).toContain(`${RELAY_MAX_PAYLOAD_MIB}MiB`);
    expect(zh).toContain('<YOUR_HOST_SECRET>');
    expect(zh).toContain('deploy-standalone.sh');
    expect(zh).toContain('install.sh');
    expect(zh).toContain('index.html');
    expect(zh).toContain('curl -k');
    expect(CJK.test(en)).toBe(false);
    expect(en).toContain('<YOUR_HOST_SECRET>');
    expect(en).toContain(`${RELAY_MAX_PAYLOAD_MIB}MiB`);
  });

  it('Tailscale 排障提示词锁定防误伤护栏且 en 版零中文', () => {
    const zh = buildRemoteSetupPrompt({
      channel: 'tailscale',
      lang: 'zh',
      platform: 'linux',
      state: 'permission_denied',
      errorSummary: 'Access denied: --operator',
    });
    const en = buildRemoteSetupPrompt({
      channel: 'tailscale',
      lang: 'en',
      platform: 'darwin',
      state: 'not_running',
      errorSummary: 'Tailscale daemon is not running',
    });

    expect(zh).toContain(String(TAILSCALE_RELAY_PORT));
    expect(zh).toContain('tailscale serve reset');
    expect(zh).toContain('tailscale funnel');
    expect(zh).toContain('sudo tailscale set --operator=$USER');
    expect(CJK.test(en)).toBe(false);
    expect(en).toContain(String(TAILSCALE_RELAY_PORT));
    expect(en).toContain('tailscale serve reset');
    expect(en).toContain('tailscale funnel');
  });
});
