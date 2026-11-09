import { describe, expect, it } from 'vitest';

import {
  AntigravityProtocolError,
  antigravityDiagnostic,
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
        systemPromptAppend: true,
      },
    });
    expect(parsed.authMethods.map((method) => method.id)).toEqual([
      'oauth-personal',
      'oauth-business',
      'gemini-api-key',
      'agent-platform',
    ]);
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
    expect(parsed.capabilities.sessions).toMatchObject({ resume: true, close: true, load: false });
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
});
