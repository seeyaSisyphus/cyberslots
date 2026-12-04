import { describe, expect, it } from 'vitest';
import { setMainLang } from '../i18n';
import { TURN_RETRY_TEXT, classifyTurnError, retryDelayMs, turnRetryText } from './turnRetry';

describe('classifyTurnError', () => {
  it('retries the opencode console endpoint outage signature', () => {
    expect(
      classifyTurnError('provider', 'Error from provider (Console): Upstream request failed: Endpoint is unavailable.'),
    ).toMatchObject({ retryable: true, reason: 'provider-transient' });
  });

  it('retries common transient provider/network signatures', () => {
    for (const message of [
      '429 Too Many Requests',
      '503 Service Unavailable',
      'request timeout',
      'ECONNRESET',
      'socket hang up',
      'fetch failed',
      'Provider is overloaded',
      'Internal server error',
      '上游请求失败：端点不可用',
    ]) {
      expect(classifyTurnError('provider', message).retryable).toBe(true);
    }
  });

  it('retries malformed/unexpected tool-call generation failures', () => {
    expect(
      classifyTurnError('engine', 'Generation failed with finish reason: MALFORMED_FUNCTION_CALL'),
    ).toMatchObject({ retryable: true, reason: 'engine-transient' });
    expect(
      classifyTurnError('provider', 'Generation failed with finish reason: UNEXPECTED_TOOL_CALL').retryable,
    ).toBe(true);
  });

  it('does not retry auth/quota/context/policy failures', () => {
    for (const message of [
      '401 Unauthorized',
      'Invalid API key',
      'Usage limit exceeded',
      'context window exceeded',
      'Permission denied',
      'Model not found',
      'Request was aborted',
    ]) {
      expect(classifyTurnError('provider', message).retryable).toBe(false);
    }
  });

  it('treats quotaExhausted flag as terminal even with a retryable message', () => {
    expect(classifyTurnError('provider', '503 Service Unavailable', true).retryable).toBe(false);
  });
});

describe('retryDelayMs', () => {
  it('honors initial, exponential cap, and jitter bounds', () => {
    for (let i = 0; i < 50; i++) {
      const first = retryDelayMs(1, 5000, 300_000, 0.25);
      expect(first).toBeGreaterThanOrEqual(3750);
      expect(first).toBeLessThanOrEqual(6250);
      const capped = retryDelayMs(20, 5000, 300_000, 0.25);
      expect(capped).toBeGreaterThanOrEqual(225_000);
      expect(capped).toBeLessThanOrEqual(375_000);
    }
  });
});

/**
 * 两条**系统性缺陷**的回归锚点（原本全仓 0 例覆盖：既无「语言相关性」用例，
 * 也无 `classifyError` 的 source 断言）。
 *
 * 共同根因：`NEVER_RETRY_RE` / `RETRYABLE_RE` 是**纯文本**正则，而喂进来的
 * `message` 是 `L(zh,en)` **本地化之后**的文案（只返回界面语言那一种）。
 */
describe('turnRetry 语言无关分类（⑤.1）', () => {
  it('同一故障在中文界面判不重试、英文界面判重试 —— 文本嗅探的真实后果', () => {
    // 生产原文：CodexAdapter.ts:450 `${L('codex 进程意外退出', 'codex process exited unexpectedly')} …`
    const zh = 'codex 进程意外退出 (code=1 signal=none)';
    const en = 'codex process exited unexpectedly (code=1 signal=none)';
    // 中文文案既不含英文 `process exited`，也不含中文表里的 `进程退出` 子串（中间夹了「意外」）
    expect(classifyTurnError('engine', zh).retryable).toBe(false);
    expect(classifyTurnError('engine', en).retryable).toBe(true);
  });

  it('带 code（语言无关原文/错误码）后中英文判定一致', () => {
    for (const msg of ['codex 进程意外退出 (code=1)', 'codex process exited unexpectedly (code=1)']) {
      const d = classifyTurnError('engine', msg, { code: 'process exited unexpectedly' });
      expect(d.retryable, msg).toBe(true);
      expect(d.reason).toBe('engine-transient');
    }
  });

  it('code 未命中表时，本地化 message 仍兜一次', () => {
    // code 是引擎错误码（不含特征词），真正的瞬时信号在文案里
    expect(classifyTurnError('engine', 'engine timed out', { code: 'E_UNKNOWN' }).retryable).toBe(true);
  });

  it('code 命中 NEVER 表时优先于 message 的重试词', () => {
    const d = classifyTurnError('engine', 'timeout', { code: 'invalid api key' });
    expect(d.retryable).toBe(false);
  });
});

/**
 * 结构化错误码的语义必须取自协议枚举，而不是码名里的字面单词（契约 496）：
 * codex `CodexErrorInfo.policyCapacityUnavailable` 的 `policy` 指「路由策略」，
 * 该码随附 `retry_after`、属容量瞬时受限；而 `NEVER_RETRY_RE` 的 `policy` 子串
 * 会把整码判成终态。白名单放在文本表之前，且只做整码全等。
 */
describe('turnRetry 结构化错误码语义（契约 496）', () => {
  it('Antigravity 账号受限在 provider 默认重试之前短路', () => {
    expect(classifyTurnError('provider', 'provider request failed', {
      code: 'antigravity-account-restricted',
    }).retryable).toBe(false);
  });

  it('Antigravity 地区限制在中英文界面都不自动重试', () => {
    for (const message of [
      'Antigravity 被 Google 拒绝：当前网络位置（CN）不受支持。请切换到官方支持地区的网络出口；切换账号不会解决。',
      'Google rejected Antigravity: the current network location（CN） is not supported. Use a supported-region network exit; switching accounts will not help.',
      'Antigravity upstream execution terminated',
    ]) {
      expect(classifyTurnError('provider', message, { code: 'antigravity-location-unsupported' }), message).toMatchObject({
        retryable: false,
        reason: 'not-retryable',
      });
    }
  });

  it('policyCapacityUnavailable 按容量瞬时受限重试，不被码名里的 policy 判成终态', () => {
    // codex-rs app-server-protocol v2 shared.rs：CodexErrorInfo::PolicyCapacityUnavailable
    // 注释原文「Capacity is unavailable on a route restricted by server policy」。
    expect(
      classifyTurnError('provider', 'Policy capacity unavailable on this route', {
        code: 'policyCapacityUnavailable',
      }),
    ).toMatchObject({ retryable: true, reason: 'provider-transient' });
  });

  it('白名单只认整码 —— 其余含 policy 的终态码不受影响', () => {
    for (const code of ['CyberPolicy', 'MisalignmentPolicyViolation', 'policyCapacityUnavailableExtra']) {
      expect(classifyTurnError('provider', '', { code }).retryable, code).toBe(false);
    }
  });

  it('CONTENT_REFUSED 内容安全拒答走结构化终态码不重试', () => {
    expect(
      classifyTurnError('provider', 'DeepSeek refused to answer under its content safety review.', {
        code: 'CONTENT_REFUSED',
      }),
    ).toMatchObject({ retryable: false, reason: 'not-retryable' });
  });

  it('Codex 0.172.0+ 费用/预算/超窗/拒绝结构化 CodexErrorInfo 走终态码不重试（即使提示词泛化且不含限额词）', () => {
    for (const code of [
      'apiKeySpendLimitExceeded',
      'projectSpendLimitExceeded',
      'organizationSpendLimitExceeded',
      'sessionBudgetExceeded',
      'usageLimitExceeded',
      'contextWindowExceeded',
      'tooManyDenials',
      'inferenceHookDenied',
    ]) {
      expect(classifyTurnError('provider', 'Upstream request failed.', { code }), code).toMatchObject({
        retryable: false,
        reason: 'not-retryable',
      });
    }
    // 对照：Codex 瞬时容量/限流错误仍保持可重试，不因白名单误伤。
    for (const code of ['rateLimitExceeded', 'serverOverloaded', 'flexUnavailable', 'policyCapacityUnavailable']) {
      expect(classifyTurnError('provider', 'Upstream temporary failure.', { code }).retryable, code).toBe(true);
    }
  });

  it('显式 transient:false 与 quotaExhausted 仍压过码白名单', () => {
    expect(
      classifyTurnError('provider', '', { code: 'policyCapacityUnavailable', transient: false }).retryable,
    ).toBe(false);
    expect(
      classifyTurnError('provider', '', { code: 'policyCapacityUnavailable', quotaExhausted: true }).retryable,
    ).toBe(false);
  });
});

describe('turnRetry 显式瞬时声明（⑤.2）', () => {
  it('看门狗中止文案必含「中断」→ 文本嗅探永远判不可重试（与代码注释意图相反）', () => {
    // 生产原文：各适配器 onTurnWatchdogFire 的 `L(\`X 回合无响应（N 分钟无活动），已发送中断信号\`, …)`
    const zh = 'claude 回合无响应（30 分钟无活动），已发送中断信号';
    const en = 'claude turn unresponsive (no activity for 30 min) — interrupt sent';
    expect(classifyTurnError('client', zh).retryable).toBe(false); // 命中 NEVER 的「中断」
    expect(classifyTurnError('client', en).retryable).toBe(false); // 英文也不在 RETRYABLE 表里
  });

  it('transient: true 压过文本表 —— 看门狗/server 崩溃按代码注释的意图可自动重试', () => {
    for (const msg of ['claude 回合无响应（30 分钟无活动），已发送中断信号', 'codex interrupt ineffective — engine killed']) {
      const d = classifyTurnError('client', msg, { transient: true });
      expect(d.retryable, msg).toBe(true);
      expect(d.reason).toBe('network-transient');
    }
  });

  it('transient: false 压过文本表 —— 明确非瞬时的不重试', () => {
    expect(classifyTurnError('engine', 'connection reset by peer', { transient: false }).retryable).toBe(false);
  });

  it('transient 缺省时文本嗅探照旧（provider 侧黑名单外仍重试一次）', () => {
    expect(classifyTurnError('provider', 'unexpected upstream state').retryable).toBe(true);
    expect(classifyTurnError('client', 'unexpected local state').retryable).toBe(false);
  });

  it('OpenCode v2 认证/订阅/预算/路由终态错误码不触发盲重试，瞬时错误码与常规上游波动保持可重试', () => {
    const terminalCodes = [
      'provider.auth',
      'provider.no-route',
      'provider.unsupported-operation',
      'provider.invalid-request',
      'provider.chatgpt-limit',
      'provider.go-limit',
      'provider.free-limit',
      'provider.budget-limit',
      'provider.model-budget-limit',
      'provider.quota',
      'provider.content-filter',
      'permission.rejected',
    ];
    for (const code of terminalCodes) {
      expect(classifyTurnError('provider', '上游返回错误，请稍后再试', { code })).toEqual({
        retryable: false,
        reason: 'not-retryable',
      });
    }

    expect(classifyTurnError('provider', 'Rate limit exceeded', { code: 'provider.rate-limit' })).toEqual({
      retryable: true,
      reason: 'provider-transient',
    });
    expect(
      classifyTurnError('provider', 'Model unavailable, please retry', { code: 'provider.transport' }),
    ).toEqual({
      retryable: true,
      reason: 'provider-transient',
    });
    expect(classifyTurnError('provider', 'ChatGPT service unavailable, try again')).toEqual({
      retryable: true,
      reason: 'provider-transient',
    });
  });

  it('OpenCode v2 OAuth/订阅终态英文兜底短语即使无结构化 code 也不触发盲重试', () => {
    const fatalMessages = [
      'Organization spend limit exceeded for this period',
      "Token sharing doesn't support requested endpoint",
      "Token sharing isn't available for this account",
      'This ChatGPT connection is no longer valid. Reconnect to ChatGPT.',
      'Model unavailable: openai/gpt-5',
    ];
    for (const msg of fatalMessages) {
      expect(classifyTurnError('provider', msg)).toEqual({
        retryable: false,
        reason: 'not-retryable',
      });
    }
  });

  it('provider.unknown 按可重试处理（与上游 opencode v2 UnknownProvider.isRetryable === true 对齐）', () => {
    expect(
      classifyTurnError('provider', 'Provider not found in registry', { code: 'provider.unknown' }),
    ).toEqual({
      retryable: true,
      reason: 'provider-transient',
    });
  });
});


describe('turnRetryText (zh/en)', () => {
  it('preserves default Chinese retry cue and returns English cue for en', () => {
    expect(TURN_RETRY_TEXT).toBe('继续');
    expect(turnRetryText('zh')).toBe('继续');
    const en = turnRetryText('en');
    expect(en).not.toMatch(/[\u4e00-\u9fff]/);
    expect(en.length).toBeGreaterThan(0);
    setMainLang('en');
    try {
      expect(turnRetryText()).toBe(en);
    } finally {
      setMainLang('zh');
    }
  });
});
