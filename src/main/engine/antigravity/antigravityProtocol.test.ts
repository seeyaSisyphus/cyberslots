import { describe, expect, it } from 'vitest';

import {
  AntigravityProtocolError,
  antigravityDiagnostic,
  extractAntigravitySessionTier,
  isAntigravityAuthRequired,
  parseAntigravityInitialize,
} from './antigravityProtocol';

const realInitialize = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    load_session: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: {
      resume: {},
      close: {},
      load: {},
      list: {},
      additionalDirectories: {},
    },
    session_capabilities: {
      resume: {},
      close: {},
      load: {},
      list: {},
      additionalDirectories: {},
    },
    auth: { logout: {} },
    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
  },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
  authMethods: [
    { id: 'oauth-personal', name: 'Log in with Google', description: 'Log in with your Google account' },
    { id: 'oauth-business', name: 'Log in with Gemini Enterprise', description: 'Log in with your Gemini Enterprise account' },
    { id: 'gemini-api-key', name: 'Gemini API key', description: 'Use an API key with Gemini Developer API' },
    { id: 'agent-platform', name: 'Gemini Enterprise Agent Platform', description: 'Use Application Default Credentials' },
  ],
};

describe('antigravityProtocol', () => {
  it('归一 agy 1.5.3 真实 initialize 帧，不把未广告能力补成支持', () => {
    const parsed = parseAntigravityInitialize(realInitialize);
    expect(parsed).toMatchObject({
      protocolVersion: 1,
      agentName: 'Antigravity ACP Server',
      agentVersion: '1.5.3',
      capabilities: {
        loadSession: true,
        prompt: { image: true, audio: false, embeddedContext: true },
        sessions: {
          resume: true,
          close: true,
          load: true,
          list: true,
          additionalDirectories: true,
          fork: false,
          delete: false,
        },
        tier: true,
        systemPromptAppend: true,
        mcpHttp: false,
        autoReview: false,
        turnUsage: false,
      },
    });
    expect(parsed.authMethods.map((method) => method.id)).toEqual([
      'oauth-personal',
      'oauth-business',
      'gemini-api-key',
      'agent-platform',
    ]);
  });

  it('agy >= 1.5.25~1.5.30 initialize 识别 mcpCapabilities.http / autoReview / turnUsage', () => {
    const parsed = parseAntigravityInitialize({
      ...realInitialize,
      agentCapabilities: {
        ...realInitialize.agentCapabilities,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        mcpCapabilities: { http: true },
        _meta: {
          antigravity: {
            tier: true,
            systemPrompt: { append: true },
            autoReview: true,
            turnUsage: true,
          },
        },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
    });
    expect(parsed.capabilities).toMatchObject({
      prompt: { image: true, audio: true, embeddedContext: true },
      mcpHttp: true,
      autoReview: true,
      turnUsage: true,
    });
  });

  it('agy >= 1.5.22 initialize 广告 sessionCapabilities.fork 时识别 native fork', () => {
    const parsed = parseAntigravityInitialize({
      ...realInitialize,
      agentCapabilities: {
        ...realInitialize.agentCapabilities,
        sessionCapabilities: { ...realInitialize.agentCapabilities.sessionCapabilities, fork: {} },
        session_capabilities: { ...realInitialize.agentCapabilities.session_capabilities, fork: {} },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.23' },
    });
    expect(parsed.agentVersion).toBe('1.5.23');
    expect(parsed.capabilities.sessions.fork).toBe(true);
  });

  it('snake_case 能力别名与 camelCase 同义', () => {
    const parsed = parseAntigravityInitialize({
      protocolVersion: 1,
      agentCapabilities: {
        load_session: true,
        session_capabilities: { resume: {}, close: {} },
      },
    });
    expect(parsed.capabilities.loadSession).toBe(true);
    expect(parsed.capabilities.tier).toBe(false);
    expect(parsed.capabilities.sessions).toMatchObject({ resume: true, close: true, load: false });

    // 上游若将 _meta.antigravity.tier 从 boolean 演进为能力对象（如 {} / { version: 2 }），应平稳视作支持不抛错
    const objectTier = parseAntigravityInitialize({
      protocolVersion: 1,
      agentCapabilities: { _meta: { antigravity: { tier: { version: 2 } } } },
    });
    expect(objectTier.capabilities.tier).toBe(true);
  });

  it('协议字段畸形时显式报错，不静默降级为不支持', () => {
    expect(() => parseAntigravityInitialize({ agentCapabilities: {} })).toThrow(AntigravityProtocolError);
    expect(() => parseAntigravityInitialize({ protocolVersion: 1, authMethods: 'oauth' })).toThrow('authMethods must be an array');
    expect(() => parseAntigravityInitialize({
      protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: 'yes' } },
    })).toThrow('image must be a boolean');
  });

  it('诊断文本不泄露授权 URL、授权码或 token', () => {
    const text = antigravityDiagnostic(new Error('https://localhost:8123/callback?code=FAKE_CODE_1234567890 4/FAKE_AUTHORIZATION_CODE_123456 access_token=FAKE_TOKEN'));
    expect(text).not.toContain('FAKE_CODE_1234567890');
    expect(text).not.toContain('FAKE_AUTHORIZATION_CODE_123456');
    expect(text).not.toContain('FAKE_TOKEN');
    expect(text).toContain('<authorization-code>');
  });

  it('只把专用错误码与精确文案的组合识别为未登录', () => {
    expect(isAntigravityAuthRequired({ code: -32000, message: 'Authentication required' })).toBe(true);
    expect(isAntigravityAuthRequired({ code: -32000, message: 'Caller does not have permission' })).toBe(false);
    expect(isAntigravityAuthRequired({ code: -32601, message: 'Authentication required' })).toBe(false);
    expect(isAntigravityAuthRequired(new Error('Authentication required'))).toBe(false);
  });

  it('extractAntigravitySessionTier 提取官方 _meta.antigravity.tier 并忽略畸形/空白载荷', () => {
    expect(
      extractAntigravitySessionTier({
        sessionId: 's1',
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://antigravity.google/g1-upgrade' },
          },
        },
      }),
    ).toEqual({ id: 'g1-pro-tier', name: 'Google AI Pro' });
    expect(
      extractAntigravitySessionTier({ _meta: { antigravity: { tier: { id: 'g1-ultra-tier' } } } }),
    ).toEqual({ id: 'g1-ultra-tier' });
    expect(extractAntigravitySessionTier({ _meta: { antigravity: { tier: { id: '  ', name: '' } } } })).toBeUndefined();
    expect(extractAntigravitySessionTier({ _meta: { antigravity: { tier: null } } })).toBeUndefined();
    expect(extractAntigravitySessionTier({ _meta: { antigravity: { tier: true } } })).toBeUndefined();
    expect(extractAntigravitySessionTier({ _meta: { antigravity: { tier: [] } } })).toBeUndefined();
    expect(extractAntigravitySessionTier({ _meta: { antigravity: { tier: { id: 123 } } } })).toBeUndefined();
    expect(extractAntigravitySessionTier({})).toBeUndefined();
  });
});
