/**
 * browser use 策略层单测：动作分级（schema 元数据）、navigate 域名白名单、
 * 敏感字段识别、摘要防泄漏（输入文本绝不进摘要）、截断预算。
 */

import { describe, expect, it } from 'vitest';

import { setMainLang } from '../i18n';

import {
  BROWSER_TOOLS,
  BUDGET,
  GRANT_MEMORY_MAX,
  GrantMemory,
  approvalSummary,
  decideGate,
  grantKey,
  hostMatchesWhitelist,
  isAutoApproveMode,
  isDevtoolsWhitelisted,
  isSensitiveStorageKey,
  isSensitiveTarget,
  maskSensitiveInlineText,
  maskSensitiveStorageValue,
  redactErrorEntry,
  redactHeaders,
  redactPostDataLike,
  redactUrlForTool,
  requiresPerCallApproval,
  stripUrlSensitive,
  summarizeArgs,
  toolDef,
  truncate,
  validateArgs,
} from './policy';

describe('工具清单与分级元数据', () => {
  it('五十二个原语齐备且每个都带 tier', () => {
    const names = BROWSER_TOOLS.map((t) => t.name).sort();
    expect(names).toEqual([
      'audit_page',
      'clear_console',
      'clear_mocks',
      'click',
      'click_at',
      'close_page',
      'code_coverage',
      'downloads',
      'drag',
      'emulate',
      'evaluate_script',
      'extract_content',
      'fill',
      'fill_form',
      'find',
      'get_capabilities',
      'get_console',
      'get_console_errors',
      'get_css_styles',
      'get_issues',
      'get_network',
      'get_network_errors',
      'get_storage',
      'go_back',
      'go_forward',
      'handle_dialog',
      'hover',
      'list_mocks',
      'list_pages',
      'memory_snapshot',
      'mock_route',
      'navigate_page',
      'new_page',
      'performance_analyze_insight',
      'performance_start_trace',
      'performance_stop_trace',
      'press_key',
      'reload',
      'screencast_start',
      'screencast_stop',
      'scroll_page',
      'scroll_to_text',
      'select_page',
      'set_mock_enabled',
      'set_viewport',
      'show_page',
      'snapshot',
      'take_screenshot',
      'upload_file',
      'verify_page',
      'visual_compare',
      'wait_for',
    ]);
      for (const t of BROWSER_TOOLS) expect(['read', 'navigate', 'inspect', 'write']).toContain(t.tier);
  });

    it('分级符合方案：read/inspect/navigate/write 四档', () => {
    expect(toolDef('snapshot')!.tier).toBe('read');
    expect(toolDef('find')!.tier).toBe('read');
    expect(toolDef('take_screenshot')!.tier).toBe('read');
    expect(toolDef('visual_compare')!.tier).toBe('read');
    expect(toolDef('verify_page')!.tier).toBe('read');
    expect(toolDef('get_css_styles')!.tier).toBe('read');
    expect(toolDef('list_pages')!.tier).toBe('read');
    expect(toolDef('get_capabilities')!.tier).toBe('read');
    expect(toolDef('downloads')!.tier).toBe('read');
    expect(toolDef('list_mocks')!.tier).toBe('read');
    expect(toolDef('select_page')!.tier).toBe('read');
    expect(toolDef('show_page')!.tier).toBe('read');
    expect(toolDef('set_viewport')!.tier).toBe('read');
    expect(toolDef('clear_console')!.tier).toBe('read');
    expect(toolDef('audit_page')!.tier).toBe('read');
    expect(toolDef('get_issues')!.tier).toBe('read');
    expect(toolDef('performance_analyze_insight')!.tier).toBe('read');
    expect(toolDef('navigate_page')!.tier).toBe('navigate');
    expect(toolDef('hover')!.tier).toBe('read');
    expect(toolDef('wait_for')!.tier).toBe('read');
    expect(toolDef('extract_content')!.tier).toBe('read');
      expect(toolDef('get_console_errors')!.tier).toBe('read');
      expect(toolDef('get_network_errors')!.tier).toBe('read');
      for (const n of ['get_console', 'get_network', 'get_storage', 'memory_snapshot', 'code_coverage']) expect(toolDef(n)!.tier).toBe('inspect');
    for (const n of ['click', 'click_at', 'drag', 'emulate', 'handle_dialog', 'fill', 'fill_form', 'scroll_page', 'scroll_to_text', 'evaluate_script', 'go_back', 'go_forward', 'reload', 'new_page', 'close_page', 'press_key', 'upload_file', 'mock_route', 'clear_mocks', 'set_mock_enabled', 'screencast_start', 'screencast_stop', 'performance_start_trace', 'performance_stop_trace']) {
      expect(toolDef(n)!.tier).toBe('write');
    }
  });

  it('动作类工具带可选 includeSnapshot（默认不回灌快照）', () => {
    for (const n of ['click', 'fill', 'fill_form', 'scroll_page', 'evaluate_script']) {
      const props = (toolDef(n)!.inputSchema as { properties: Record<string, unknown> }).properties;
      expect(props.includeSnapshot).toBeDefined();
      expect(toolDef(n)!.inputSchema.required ?? []).not.toContain('includeSnapshot');
    }
  });

  it('click/fill/fill_form 支持 uid 参数且不再强制 selector', () => {
    for (const n of ['click', 'fill']) {
      const schema = toolDef(n)!.inputSchema as { properties: Record<string, unknown>; required?: string[] };
      expect(schema.properties.uid).toBeDefined();
      expect(schema.required ?? []).not.toContain('selector');
    }
    const items = (toolDef('fill_form')!.inputSchema as { properties: { fields: { items: { properties: Record<string, unknown> } } } })
      .properties.fields.items.properties;
    expect(items.uid).toBeDefined();
  });
});

  it('get_storage values=true 必须显式 keys；keys 必须为非空字符串数组', () => {
    expect(validateArgs(toolDef('get_storage')!, { values: true })).toContain('keys');
    expect(validateArgs(toolDef('get_storage')!, { values: true, keys: [] })).toContain('keys');
    expect(validateArgs(toolDef('get_storage')!, { values: true, keys: ['token'] })).toBeUndefined();
    expect(validateArgs(toolDef('get_storage')!, { keys: ['token'] })).toBeUndefined();
  });


describe('网络 Mock 工具策略', () => {
  it('mock_route 默认档逐次审批且无会话记忆；免审批档只放行静态改写', () => {
    // 变异点：requiresPerCallApproval 不带 mode（退回「恒审批」）→ 后两条 allow 断言红；
    // 反过来无条件放行 → 前两条 approve 断言红；删掉 AnyTier 门 → 凭据级断言红。
    for (const mode of [undefined, 'default'] as const) {
      expect(decideGate(toolDef('mock_route')!, { urlPattern: '*' }, [], mode)).toEqual({
        decision: 'approve',
        reason: '拦截并改写网络响应必须经用户逐次审批；未传 unmatchedPolicy：隐式 block-writes（未命中写请求默认以 499 本地阻断）',
      });
    }
    for (const mode of ['auto', 'yolo'] as const) {
      // 免审批档：纯静态改写（body/status/sequence/二进制）直通
      expect(decideGate(toolDef('mock_route')!, { urlPattern: '*' }, [], mode)).toEqual({
        decision: 'allow',
      });
      expect(
        decideGate(toolDef('mock_route')!, { urlPattern: '*', statusCode: 500, body: 'x' }, [], mode)
          .decision,
      ).toBe('allow');
      expect(
        decideGate(
          toolDef('mock_route')!,
          { urlPattern: '*', sequence: [{ statusCode: 401 }, { statusCode: 200 }] },
          [],
          mode,
        ).decision,
      ).toBe('allow');
      // 但「携带浏览器 Cookie 重放真实请求」与「写 Set-Cookie」超出页面 JS 能力面，
      // 任何档位都逐次审批（Playwright 会补 ACAO/ACAC，页面因此能读跨域真实响应）
      expect(
        decideGate(toolDef('mock_route')!, { urlPattern: '*', fetchReal: true }, [], mode).decision,
      ).toBe('approve');
      expect(
        decideGate(toolDef('mock_route')!, { urlPattern: '*', headers: { 'Set-Cookie': 'a=1' } }, [], mode)
          .decision,
      ).toBe('approve');
      expect(
        decideGate(
          toolDef('mock_route')!,
          { urlPattern: '*', sequence: [{ statusCode: 200 }, { headers: { 'set-cookie': 'a=1' } }] },
          [],
          mode,
        ).decision,
      ).toBe('approve');
    }
    // plan 期间不直通：即使 yolo 也回落到逐次审批
    expect(decideGate(toolDef('mock_route')!, { urlPattern: '*' }, [], 'yolo', true).decision).toBe(
      'approve',
    );
    // 读出方向的安全底线不受档位影响：yolo 下 localStorage 值仍逐次审批
    expect(
      decideGate(toolDef('get_storage')!, { values: true, keys: ['token'] }, [], 'yolo').decision,
    ).toBe('approve');
    expect(grantKey('s1', toolDef('mock_route')!, { urlPattern: '*' })).toBeUndefined();
    expect(grantKey('s1', toolDef('mock_route')!, { urlPattern: '*', fetchReal: true })).toBeUndefined();
    expect(grantKey('s1', toolDef('clear_mocks')!, {})).toBe('s1|tool:clear_mocks');
    expect(decideGate(toolDef('list_mocks')!, {}, []).decision).toBe('allow');
  });

  it('参数预校验拒绝无效失败码与响应冲突，接受合法规则', () => {
    expect(validateArgs(toolDef('mock_route')!, { urlPattern: '*', fail: 'cancelled' })).toContain('fail');
    expect(validateArgs(toolDef('mock_route')!, { urlPattern: '*', fail: 'failed', body: 'x' })).toContain('不能');
    expect(validateArgs(toolDef('mock_route')!, { urlPattern: '*', statusCode: 199 })).toContain('200-599');
    expect(validateArgs(toolDef('mock_route')!, { urlPattern: 'https://example.com/*', body: '{}' })).toBeUndefined();
  });

  it('ruleId 管理、序列参数校验与摘要', () => {
    expect(validateArgs(toolDef('set_mock_enabled')!, { ruleId: 'bad id', enabled: true })).toContain('ruleId');
    expect(validateArgs(toolDef('set_mock_enabled')!, { ruleId: 'ok', enabled: 'yes' })).toContain('布尔');
    expect(validateArgs(toolDef('clear_mocks')!, { ruleId: 'bad id' })).toContain('ruleId');
    expect(validateArgs(toolDef('clear_mocks')!, { ruleId: 'ok' })).toBeUndefined();
    const sequence = summarizeArgs('mock_route', {
      urlPattern: '/auth',
      method: 'post',
      sequence: [{ statusCode: 401 }, { statusCode: 200 }],
      fetchReal: true,
    });
    expect(sequence).toContain('POST');
    expect(sequence).toContain('2 步响应');
    // fetchReal 的 sequence 也必须披露「真实请求会被重发一次」（审批面知情同意的硬要求）
    expect(sequence).toContain('真实响应改写');
    expect(sequence).toContain('重发一次真实请求');
    // 失败步数如实计数：fail 步骤不是「200 成功响应」
    expect(
      summarizeArgs('mock_route', {
        urlPattern: '/auth',
        sequence: [{ fail: 'timedout' }, { statusCode: 200 }],
      }),
    ).toContain('其中 1 步为失败');
    expect(summarizeArgs('set_mock_enabled', { ruleId: 'r', enabled: false })).toBe('暂停 Mock 规则 r');
    expect(summarizeArgs('clear_mocks', { ruleId: 'r' })).toBe('删除 Mock 规则 r');
  });

  it('审批与审计摘要披露规则/状态/正文长度，但不泄漏正文或 URL 密钥', () => {
    const summary = approvalSummary('mock_route', {
      urlPattern: 'https://example.com/api?token=secret-query',
      statusCode: 503,
      headers: { 'content-type': 'application/json' },
      body: '{"password":"secret-body"}',
      delayMs: 20,
    });
    expect(summary).toContain('503');
    expect(summary).toContain('body 26 字符');
    expect(summary).toContain('延迟 20ms');
    expect(summary).toContain('headers: content-type');
    expect(summary).not.toContain('secret-body');
    expect(summary).not.toContain('secret-query');
    const failed = summarizeArgs('mock_route', { urlPattern: '/api/\\d+/i', fail: 'timedout' });
    expect(failed).toContain('/api/');
    expect(failed).toContain('timedout');
    const wildcard = summarizeArgs('mock_route', { urlPattern: '*.example.com/api?token=secret-wild' });
    expect(wildcard).not.toContain('secret-wild');
    expect(summarizeArgs('list_mocks', {})).toBe('列出 Mock 路由');
    expect(summarizeArgs('clear_mocks', {})).toBe('清除全部 Mock 路由');
  });

  it('mock_route 的 urlPattern 描述明示新文法：完整 URL / /路径 / *通配，regex 已不支持', () => {
    // 变异点：描述退回「regex/glob supported」或删掉非法 pattern 拒绝口径 → 本用例红。
    const props = (toolDef('mock_route')!.inputSchema as {
      properties: Record<string, { description?: string }>;
    }).properties;
    const description = props.urlPattern?.description ?? '';
    expect(description).toMatch(/starting with \*/);
    expect(description).toMatch(/no longer supported/i);
    expect(description).toMatch(/rejected/i);
    // 执行面与描述同源：`/api/i` 现在是路径（合法），`api*` 不再被当作 glob 放行。
    expect(validateArgs(toolDef('mock_route')!, { urlPattern: '/api/i' })).toBeUndefined();
    expect(validateArgs(toolDef('mock_route')!, { urlPattern: 'api*' })).toContain('urlPattern');
  });

  it('fetchReal 审批理由披露「重发一次」的方法与次数（GET 也有副作用，不再限制 method）', () => {
    // 变异点：mockGateReason 对 fetchReal 仍返回无重发披露的旧文案 → 本用例红。
    const gate = decideGate(
      toolDef('mock_route')!,
      { urlPattern: '/api', fetchReal: true, method: 'post', times: 3 },
      [],
      'default',
    );
    expect(gate.decision).toBe('approve'); // 默认档逐次审批
    if (gate.decision !== 'approve') throw new Error('expected approve');
    expect(gate.reason).toContain('POST');
    expect(gate.reason).toContain('3 次');
    expect(gate.reason).toContain('重发');

    const bare = decideGate(toolDef('mock_route')!, { urlPattern: '*', fetchReal: true }, [], 'default');
    expect(bare.decision).toBe('approve');
    if (bare.decision !== 'approve') throw new Error('expected approve');
    expect(bare.reason).toContain('任意方法');
    expect(bare.reason).toContain('不限次数');

    // 免审批档也照样逐次审批：route.fetch 由主进程带浏览器 Cookie 重放真实请求，
    // Playwright 又自动补 ACAO/ACAC，页面因此能读跨域真实响应 —— 这是
    // evaluate_script/navigate 不可达的数据外带路径。
    const yolo = decideGate(toolDef('mock_route')!, { urlPattern: '*', fetchReal: true }, [], 'yolo');
    expect(yolo.decision).toBe('approve');
    if (yolo.decision !== 'approve') throw new Error('expected approve');
    expect(yolo.reason).toContain('携带浏览器 Cookie');
  });

  it('Set-Cookie 规则任何档位都逐次审批，审批理由披露可覆盖真实 Cookie', () => {
    // 变异点：删掉 mockRouteRequiresApprovalAnyTier 里的 set-cookie 分支 → allow 断言红；
    // 理由退回通用文案 → 「Set-Cookie」断言红。
    for (const mode of [undefined, 'default', 'auto', 'yolo'] as const) {
      const gate = decideGate(
        toolDef('mock_route')!,
        { urlPattern: '*', headers: { 'set-cookie': 'sid=1; HttpOnly' } },
        [],
        mode,
      );
      expect(gate.decision).toBe('approve');
      if (gate.decision !== 'approve') throw new Error('expected approve');
      expect(gate.reason).toContain('Set-Cookie');
      expect(gate.reason).toContain('真实站点的 Cookie');
    }
    // 大小写不敏感，且 sequence 步内的 set-cookie 同样生效
    expect(
      decideGate(
        toolDef('mock_route')!,
        { urlPattern: '*', sequence: [{ statusCode: 200 }, { headers: { 'Set-Cookie': 'a=1' } }] },
        [],
        'yolo',
      ).decision,
    ).toBe('approve');
  });

  it('fetchReal 摘要用「真实状态/真实正文」口径，不假装 200 / 0 字符；显式覆盖时回到显式值', () => {
    // 变异点：statusCode 缺省默认回 200、body 缺省回 0 字符 → 前两条断言红。
    const real = summarizeArgs('mock_route', { urlPattern: '/api', fetchReal: true });
    expect(real).toContain('真实状态');
    expect(real).toContain('真实正文');
    expect(real).not.toContain('→ 200');
    expect(real).not.toContain('body 0 字符');

    const patched = summarizeArgs('mock_route', {
      urlPattern: '/api',
      fetchReal: true,
      statusCode: 201,
      body: 'x',
    });
    expect(patched).toContain('201');
    expect(patched).toContain('body 1 字符');
    expect(patched).not.toContain('真实状态');
  });

  it('sequence 摘要：fetchReal 披露重发；失败步数如实计数且不虚报', () => {
    // 变异点：sequence 分支漏掉 real / failText → 对应用例红。
    const withReal = summarizeArgs('mock_route', {
      urlPattern: '/auth',
      sequence: [{ statusCode: 401 }, { statusCode: 200 }],
      fetchReal: true,
    });
    expect(withReal).toContain('2 步响应');
    expect(withReal).toContain('真实响应改写');
    expect(withReal).toContain('重发一次真实请求');
    expect(withReal).not.toContain('失败');

    const withFail = summarizeArgs('mock_route', {
      urlPattern: '/auth',
      sequence: [{ fail: 'timedout' }, { statusCode: 200 }],
    });
    expect(withFail).toContain('其中 1 步为失败');
    expect(withFail).not.toContain('真实响应改写');
  });

  it('list_mocks 的未知参数在 validateArgs 预校验阶段被拒（与 schema additionalProperties=false 同源）', () => {
    // 变异点：validateArgs 漏接 validateMockListArgs → 未知键一路带到执行面 → 本用例红。
    expect(validateArgs(toolDef('list_mocks')!, {})).toBeUndefined();
    expect(validateArgs(toolDef('list_mocks')!, { limit: 10 })).toContain('未知');
    expect(validateArgs(toolDef('list_mocks')!, { ruleId: 'r' })).toContain('未知');
  });
});

describe('navigate 域名白名单', () => {
  const wl = ['example.com', '*.foo.bar'];

  it('精确命中与 *.后缀 命中', () => {
    expect(hostMatchesWhitelist('example.com', wl)).toBe(true);
    expect(hostMatchesWhitelist('a.foo.bar', wl)).toBe(true);
    expect(hostMatchesWhitelist('foo.bar', wl)).toBe(true); // *.foo.bar 覆盖裸域
    expect(hostMatchesWhitelist('deep.a.foo.bar', wl)).toBe(true);
  });

  it('未命中：邻近域/大小写混杂/后缀拼接欺骗', () => {
    expect(hostMatchesWhitelist('evil-example.com', wl)).toBe(false);
    expect(hostMatchesWhitelist('example.com.evil.cn', wl)).toBe(false);
    expect(hostMatchesWhitelist('notfoo.bar', wl)).toBe(false);
    expect(hostMatchesWhitelist('EXAMPLE.COM', wl)).toBe(true); // 大小写不敏感
  });
});

describe('数据采集域名白名单（devtoolsWhitelist）', () => {
  const wl = ['example.com', '*.foo.bar'];

  it('get_network / get_storage 命中白名单（含子域通配）→ 豁免', () => {
    expect(isDevtoolsWhitelisted(toolDef('get_network')!, 'example.com', wl)).toBe(true);
    expect(isDevtoolsWhitelisted(toolDef('get_storage')!, 'a.foo.bar', wl)).toBe(true);
  });

  it('get_console / get_console_errors 不参与豁免（console 回显不按域预授权）', () => {
    expect(isDevtoolsWhitelisted(toolDef('get_console')!, 'example.com', wl)).toBe(false);
    expect(isDevtoolsWhitelisted(toolDef('get_console_errors')!, 'example.com', wl)).toBe(false);
  });

  it('白名单外 / 空 host / write 工具不豁免', () => {
    expect(isDevtoolsWhitelisted(toolDef('get_network')!, 'other.net', wl)).toBe(false);
    expect(isDevtoolsWhitelisted(toolDef('get_storage')!, '', wl)).toBe(false);
    expect(isDevtoolsWhitelisted(toolDef('click')!, 'example.com', wl)).toBe(false);
    expect(isDevtoolsWhitelisted(toolDef('navigate_page')!, 'example.com', wl)).toBe(false);
  });
});

describe('出口闸口 decideGate', () => {
  it('read 无条件放行', () => {
    for (const n of ['take_screenshot', 'list_pages', 'snapshot', 'find']) {
      expect(decideGate(toolDef(n)!, {}, []).decision).toBe('allow');
    }
  });

    it('inspect 档：default/plan 审批，auto/yolo 放行', () => {
      for (const mode of ['default', undefined] as const) {
        expect(decideGate(toolDef('get_console')!, {}, [], mode).decision).toBe('approve');
        expect(decideGate(toolDef('get_network')!, {}, [], mode).decision).toBe('approve');
        expect(decideGate(toolDef('get_storage')!, {}, [], mode).decision).toBe('approve');
      }
      expect(decideGate(toolDef('get_console')!, {}, [], 'auto').decision).toBe('allow');
      expect(decideGate(toolDef('get_console')!, {}, [], 'yolo').decision).toBe('allow');
      expect(decideGate(toolDef('get_console')!, {}, [], 'auto', true).decision).toBe('approve');
    });

    it('inspect(storage values) 恒审批：不吃 auto/yolo 直通', () => {
      for (const mode of ['default', 'auto', 'yolo', undefined] as const) {
        expect(decideGate(toolDef('get_storage')!, { values: true }, [], mode).decision).toBe('approve');
      }
    });

    it('inspect(network includeBody) 恒审批：不吃 auto/yolo 直通', () => {
      for (const mode of ['default', 'auto', 'yolo', undefined] as const) {
        expect(decideGate(toolDef('get_network')!, { includeBody: true }, [], mode).decision).toBe('approve');
      }
    });


    it('write 在 auto/yolo 下由 decideGate 放行（敏感目标由执行层拉回审批）', () => {
      expect(decideGate(toolDef('click')!, {}, [], 'default').decision).toBe('approve');
      expect(decideGate(toolDef('click')!, {}, [], 'auto').decision).toBe('allow');
      expect(decideGate(toolDef('click')!, {}, [], 'yolo').decision).toBe('allow');
      expect(decideGate(toolDef('click')!, {}, [], 'auto', true).decision).toBe('approve');
    });


  it('write 必须审批', () => {
    expect(decideGate(toolDef('fill_form')!, { fields: [{ selector: '#a', value: 'x' }] }, ['example.com']).decision).toBe('approve');
    for (const n of ['click', 'fill', 'scroll_page', 'evaluate_script']) {
      expect(decideGate(toolDef(n)!, { selector: '#a' }, ['example.com']).decision).toBe('approve');
    }
  });

  it('navigate：白名单内放行、白名单外审批、非法 URL 审批', () => {
    expect(decideGate(toolDef('navigate_page')!, { url: 'https://example.com/x' }, ['example.com']).decision).toBe('allow');
    expect(decideGate(toolDef('navigate_page')!, { url: 'https://sub.example.com/x' }, ['*.example.com']).decision).toBe('allow');
    expect(decideGate(toolDef('navigate_page')!, { url: 'https://phish.cn/x' }, ['example.com']).decision).toBe('approve');
    expect(decideGate(toolDef('navigate_page')!, { url: 'not-a-url' }, ['example.com']).decision).toBe('approve');
  });
});

describe('敏感字段识别（password/支付）', () => {
  it('type=password 直接命中', () => {
    expect(isSensitiveTarget({ type: 'password' })).toBe(true);
  });

  it('name/id/autocomplete/placeholder 语义命中', () => {
    expect(isSensitiveTarget({ type: 'text', name: 'card_cvv' })).toBe(true);
    expect(isSensitiveTarget({ type: 'text', id: 'alipay-account' })).toBe(true);
    expect(isSensitiveTarget({ type: 'text', autocomplete: 'cc-number' })).toBe(true);
    expect(isSensitiveTarget({ type: 'text', placeholder: '请输入支付密码' })).toBe(true);
  });

  it('普通字段不误报', () => {
    expect(isSensitiveTarget({ type: 'text', name: 'username', id: 'search' })).toBe(false);
    expect(isSensitiveTarget({ type: 'email', name: 'email' })).toBe(false);
  });
});

describe('数据出口脱敏（先于授权的硬约束）', () => {
  it('错误摘要 URL 剥 query/hash；inspect URL 只对敏感 query 打码', () => {
    expect(stripUrlSensitive('https://a.example/x?a=1&token=s#frag')).toBe('https://a.example/x');
    expect(redactUrlForTool('https://a.example/x?token=s&q=1')).toContain('token=***');
    expect(redactUrlForTool('https://a.example/x?token=s&q=1')).toContain('q=1');
  });

  it('Authorization/Cookie/Set-Cookie header 恒打码', () => {
    expect(redactHeaders({ Authorization: 'Bearer x', Cookie: 'a=b', 'X-Trace': 'ok' })).toEqual({
      Authorization: '***',
      Cookie: '***',
      'X-Trace': 'ok',
    });
  });

  it('敏感头名扩展：X-Api-Key / Proxy-Authorization / X-Auth-Token / X-CSRF-Token 整值打码，普通头不误伤', () => {
    // 变异点：头名判据退回 `^(authorization|cookie|set-cookie)$` → 前四条断言全红
    // （真机实测 X-Api-Key 是最高频的凭据载体）。
    const redacted = redactHeaders({
      'X-Api-Key': 'sk-live-abcdefghij',
      'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
      'X-Auth-Token': 'tok-1234567890',
      'X-CSRF-Token': 'csrf-1234567890',
      'X-Request-Id': 'req-1',
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Credentials': 'true',
    });
    expect(redacted['X-Api-Key']).toBe('***');
    expect(redacted['Proxy-Authorization']).toBe('***');
    expect(redacted['X-Auth-Token']).toBe('***');
    expect(redacted['X-CSRF-Token']).toBe('***');
    // 普通头（含名字里带 credentials 的 CORS 布尔开关）不得被误伤成 `***`
    expect(redacted['X-Request-Id']).toBe('req-1');
    expect(redacted['Content-Type']).toBe('application/json; charset=utf-8');
    expect(redacted['Access-Control-Allow-Credentials']).toBe('true');
  });

  it('普通头的值仍做行内凭据掩码与 URL 敏感 query 脱敏（凭据常藏在自定义头/Referer）', () => {
    // 变异点：只按头名白名单打码、其余值原样透传 → Bearer 全量 / REFSECRET 出现 → 预期红。
    const redacted = redactHeaders({
      'X-Note': 'Authorization: Bearer abcdefghijkl',
      Referer: 'https://a.example/from?token=REFSECRET&q=1#frag',
      Accept: '*/*',
    });
    expect(redacted['X-Note']).not.toContain('Bearer abcdefghijkl');
    expect(redacted['X-Note']).toContain('Bearer abcd'); // 首四位保留（可辨认是哪把 key）
    expect(redacted.Referer).not.toContain('REFSECRET');
    expect(redacted.Referer).not.toContain('#frag');
    expect(redacted.Referer).toContain('token=***');
    expect(redacted.Referer).toContain('q=1');
    expect(redacted.Accept).toBe('*/*');
  });

  it('redactPostDataLike：结构化分支按键名打码且保持载荷结构', () => {
    // 变异点：删掉 JSON 分支的 walk → hunter2 原样透出 → 预期红；
    // 变异点：删掉 urlencoded 分支 → 第二段 hunter2 断言红。
    const json = redactPostDataLike(JSON.stringify({ password: 'hunter2', q: '1' }));
    expect(json).toContain('"password":"***"');
    expect(json).toContain('"q":"1"');
    expect(json).not.toContain('hunter2');
    const form = redactPostDataLike('password=hunter2&q=1');
    expect(form).toContain('password=***');
    expect(form).toContain('q=1');
    expect(form).not.toContain('hunter2');
  });

  it('redactPostDataLike 行内兜底：裸 Bearer / sk- / ghp_ / Authorization / URL 敏感 query 都不漏', () => {
    // 变异点：结构化分支之后不再过 maskSensitiveInlineText + redactTextUrls
    // → 纯文本 postData 的凭据与 URL query 原样透出 → 预期红。
    const raw = redactPostDataLike(
      'sent Bearer abcdefghijkl key=sk-live-abcdefghij ghp_abcdefghij ' +
        'Authorization: Bearer zzzzzzzzzz https://a.example/p?token=URLSECRET&q=1#frag',
    )!;
    expect(raw).not.toContain('Bearer abcdefghijkl');
    expect(raw).not.toContain('sk-live-abcdefghij');
    expect(raw).not.toContain('ghp_abcdefghij');
    expect(raw).not.toContain('Bearer zzzzzzzzzz');
    expect(raw).not.toContain('URLSECRET');
    expect(raw).not.toContain('#frag');
    expect(raw).toContain('token=***');
    expect(raw).toContain('q=1');

    // JSON 里的「值形态」凭据（键名不含敏感词，结构化分支覆盖不到）同样由兜底收口
    const nested = redactPostDataLike(
      JSON.stringify({ note: 'Authorization: Bearer abcdefghijkl', n: 1 }),
    )!;
    expect(nested).not.toContain('Bearer abcdefghijkl');
    expect(nested).toContain('"n":1');
    expect(() => JSON.parse(nested)).not.toThrow(); // 兜底不得破坏 JSON 结构
  });

  it('敏感 localStorage key 命中并掩码（保留长度 + 首四位）', () => {
    expect(isSensitiveStorageKey('accessToken')).toBe(true);
    expect(isSensitiveStorageKey('user_name')).toBe(false);
    expect(maskSensitiveStorageValue('sessionKey', 'abcdefghij')).toBe('abcd******');
  });

  it('错误条目出口截断并剥 URL 敏感信息', () => {
    const s = redactErrorEntry('boom https://a.example/x?token=s&q=1');
    expect(s).not.toContain('token=s');
    expect(s).toContain('https://a.example/x');
    expect(s.length).toBeLessThanOrEqual(500);
  });

  it('行内敏感值 ≤8 全遮，更长值只保留首四位', () => {
    const s = maskSensitiveInlineText('error token=abcdefghij session: xyzw123 Bearer ABCDEFGH');
    expect(s).toBe('error token=abcd****** session: ******* Bearer ********');
    expect(s).not.toContain('abcdefghij');
  });

});


describe('摘要防泄漏与预算', () => {
  it('fill 摘要只带字符数，绝不携带输入内容', () => {
    const value = 'S3cret-不要乱传';
    const s = summarizeArgs('fill', { selector: '#pwd', value });
    expect(s).toContain('#pwd');
    expect(s).toContain(String(value.length)); // 只带字符数
    expect(s).not.toContain('S3cret');
    expect(s).not.toContain('乱传');
  });

  it('uid 目标优先于 selector 进摘要', () => {
    expect(summarizeArgs('click', { uid: 7, selector: '#a' })).toContain('uid=7');
    expect(summarizeArgs('click', { uid: 7, selector: '#a' })).not.toContain('#a');
  });

  it('fill_form 摘要只带字段数与目标，绝不携带任何输入内容', () => {
    const s = summarizeArgs('fill_form', {
      fields: [
        { selector: '#user', value: 'admin-xyz' },
        { uid: 3, value: 'P@ss-不要乱传' },
        { selector: '#mail', value: 'a@b.c' },
        { selector: '#note', value: 'hello' },
      ],
    });
    expect(s).toContain('4 个字段');
    expect(s).toContain('#user');
    expect(s).toContain('uid=3');
    expect(s).not.toContain('admin-xyz');
    expect(s).not.toContain('乱传');
    expect(s).not.toContain('a@b.c');
  });

  it('find/snapshot 摘要不携带查询与页面内容', () => {
    const q = '登录取件码 123456';
    const s = summarizeArgs('find', { query: q, regex: true });
    expect(s).toContain(String(q.length));
    expect(s).not.toContain('取件码');
    expect(summarizeArgs('snapshot', { depth: 2, target: 9 })).toBe('快照（depth=2 target=uid9）');
  });

  it('evaluate_script 摘要只带脚本长度', () => {
    const s = summarizeArgs('evaluate_script', { script: 'document.title' });
    expect(s).not.toContain('document.title');
  });

  it('truncate 超预算截断并标注', () => {
    const long = 'x'.repeat(BUDGET.evalResultMaxChars + 100);
    const t = truncate(long, BUDGET.evalResultMaxChars);
    expect(t.length).toBeLessThan(long.length);
    expect(t).toContain('已截断');
  });
});

// S5-WD 上传准入：审计面（summarizeArgs）路径无关，审批面（approvalSummary）
// 只多一个 basename —— 完整路径不出主进程（手机端 browserAction.summary 是
// 第二条外发通道，title 与 summary 必须同源脱敏）。
describe('上传面文案：审计面路径无关 / 审批面只露 basename', () => {
  const POSIX_PATH = '/home/alice/secret-workspace/private/证件-2026.pdf';
  const WIN_PATH = 'C:\\Users\\alice\\secret-workspace\\证件-2026.pdf';

  it('summarizeArgs(upload_file) 只带路径长度与目标，不含任何路径片段（变异点：把 path 拼回摘要 → 本用例红）', () => {
    const s = summarizeArgs('upload_file', { selector: '#file', path: POSIX_PATH });
    expect(s).toContain(String(POSIX_PATH.length));
    expect(s).toContain('#file');
    expect(s).not.toContain('alice');
    expect(s).not.toContain('secret-workspace');
    expect(s).not.toContain('证件-2026.pdf');
  });

  it('approvalSummary(upload_file) 给 basename + 长度，完整路径不下发（变异点：退回含路径的摘要 → 本用例红）', () => {
    const s = approvalSummary('upload_file', { selector: '#file', path: POSIX_PATH });
    expect(s).toContain('证件-2026.pdf');
    expect(s).toContain(String(POSIX_PATH.length));
    expect(s).toContain('#file');
    expect(s).not.toContain('/home/alice');
    expect(s).not.toContain('secret-workspace');
  });

  it('approvalSummary 的 basename 跨平台（Windows 反斜杠路径在 POSIX 侧也只露文件名；变异点：改用 node:path.basename → 本用例红）', () => {
    const s = approvalSummary('upload_file', { selector: '#file', path: WIN_PATH });
    expect(s).toContain('证件-2026.pdf');
    expect(s).not.toContain('Users');
    expect(s).not.toContain('secret-workspace');
  });

  it('approvalSummary 对非 upload 工具与审计面完全同源（pageId 文案不漂移；变异点：另写一套文案 → 本用例红）', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['click', { selector: '#a' }],
      ['fill', { selector: '#a', value: 'secret-value' }],
      ['select_page', { pageId: 'pab12-3' }],
      ['close_page', { pageId: 'pab12-3' }],
      ['get_network', { limit: 5 }],
      ['navigate_page', { url: 'https://example.com/x' }],
    ];
    for (const [name, args] of cases) {
      expect(approvalSummary(name, args)).toBe(summarizeArgs(name, args));
    }
  });

  it('upload_file schema 明示授权范围与「仅普通文件」（变异点：删掉描述里的约束 → 本用例红）', () => {
    const def = toolDef('upload_file')!;
    expect(def.description).toMatch(/workspace/i);
    expect(def.description).toMatch(/downloads/i);
    expect(def.description).toMatch(/symbolic link/i);
    const props = def.inputSchema.properties as Record<string, { description?: string }>;
    expect(props.path?.description).toMatch(/absolute/i);
    expect(props.path?.description).toMatch(/workspace/i);
  });
});

describe('本会话允许：记忆键 grantKey', () => {
  it('write 工具按 `${sessionId}|tool:${name}` 归键（工具粒度，互不覆盖）', () => {
    expect(grantKey('s1', toolDef('click')!, {})).toBe('s1|tool:click');
    expect(grantKey('s1', toolDef('evaluate_script')!, { script: '1' })).toBe('s1|tool:evaluate_script');
    expect(grantKey('s1', toolDef('click')!, {})).not.toBe(grantKey('s1', toolDef('fill')!, { value: 'x' }));
    expect(grantKey('s2', toolDef('click')!, {})).toBe('s2|tool:click');
  });

  it('navigate 白名单外按 `${sessionId}|nav:${host}` 归键（小写主机名，忽略路径/端口）', () => {
    expect(grantKey('s1', toolDef('navigate_page')!, { url: 'https://Example.COM/path?q=1' })).toBe('s1|nav:example.com');
    expect(grantKey('s1', toolDef('navigate_page')!, { url: 'https://sub.example.com:8443/' })).toBe('s1|nav:sub.example.com');
  });

  it('inspect 按 `${sessionId}|inspect:${tool}:${host}` 精确归键；values 不可归键；network includeBody 单独归键', () => {
    expect(grantKey('s1', toolDef('get_console')!, {}, 'Example.COM')).toBe('s1|inspect:get_console:example.com');
    expect(grantKey('s1', toolDef('get_network')!, {}, 'api.example.com')).toBe('s1|inspect:get_network:api.example.com');
    expect(grantKey('s1', toolDef('get_storage')!, { values: true, keys: ['token'] }, 'a.example.com')).toBeUndefined();
    expect(grantKey('s1', toolDef('get_network')!, { includeBody: true }, 'a.example.com')).toBe('s1|inspect:get_network_body:a.example.com');
    expect(grantKey('s1', toolDef('get_console')!, {})).toBeUndefined();
  });

    it('非法 URL / read 工具不可归键（永不记忆，逐次审批）', () => {
      expect(grantKey('s1', toolDef('navigate_page')!, { url: 'not-a-url' })).toBeUndefined();
      expect(grantKey('s1', toolDef('navigate_page')!, {})).toBeUndefined();
      expect(grantKey('s1', toolDef('snapshot')!, {})).toBeUndefined();
    });
});

describe('免审批档判定 isAutoApproveMode', () => {
  it('仅 auto/yolo 明确的免审批档且非 plan 期间通透；default/plan/缺省照旧审批', () => {
    expect(isAutoApproveMode('yolo')).toBe(true);
    expect(isAutoApproveMode('auto')).toBe(true);
    expect(isAutoApproveMode('default')).toBe(false);
    expect(isAutoApproveMode(undefined)).toBe(false);
    // plan 已拆为独立开关：plan 期间即使 auto/yolo 也照旧审批（只读意图）。
    expect(isAutoApproveMode('auto', true)).toBe(false);
    expect(isAutoApproveMode('yolo', true)).toBe(false);
    expect(isAutoApproveMode('default', true)).toBe(false);
    expect(isAutoApproveMode('auto', false)).toBe(true);
  });
});

describe('授权记忆 GrantMemory（内存 Map，cap 500 FIFO）', () => {
  it('add/has/clear 基本语义', () => {
    const m = new GrantMemory();
    m.add('s1|tool:click');
    expect(m.has('s1|tool:click')).toBe(true);
    expect(m.has('s1|tool:fill')).toBe(false);
    m.clear();
    expect(m.has('s1|tool:click')).toBe(false);
    expect(m.size).toBe(0);
  });

  it('重复 add 不膨胀', () => {
    const m = new GrantMemory();
    m.add('a');
    m.add('a');
    expect(m.size).toBe(1);
  });

  it('超出 500 条 FIFO 淘汰最旧键', () => {
    const m = new GrantMemory();
    for (let i = 0; i < GRANT_MEMORY_MAX + 10; i++) m.add(`s1|tool:t${i}`);
    expect(m.size).toBe(GRANT_MEMORY_MAX);
    expect(m.has('s1|tool:t0')).toBe(false);
    expect(m.has('s1|tool:t9')).toBe(false);
    expect(m.has('s1|tool:t10')).toBe(true);
    expect(m.has(`s1|tool:t${GRANT_MEMORY_MAX + 9}`)).toBe(true);
  });

  it('deletePrefix 按 sessionId 前缀清键：只清目标会话、不误伤同前缀会话', () => {
    const m = new GrantMemory();
    m.add('s1|tool:click');
    m.add('s1|nav:example.com');
    m.add('s2|tool:click');
    // 前缀陷阱：s1 的 deletePrefix 不得清掉 s10 的键
    m.add('s10|tool:click');
    expect(m.deletePrefix('s1|')).toBe(2);
    expect(m.has('s1|tool:click')).toBe(false);
    expect(m.has('s1|nav:example.com')).toBe(false);
    expect(m.has('s2|tool:click')).toBe(true);
    expect(m.has('s10|tool:click')).toBe(true);
    expect(m.deletePrefix('s1|')).toBe(0);
    expect(m.size).toBe(2);
  });
});

describe('新增能力策略校验与摘要（P0/P1/P2）', () => {
  it('get_storage 支持 prefix 且与 keys 等价满足 values=true 约束', () => {
    expect(validateArgs(toolDef('get_storage')!, { values: true, prefix: 'pmd.' })).toBeUndefined();
    expect(validateArgs(toolDef('get_storage')!, { values: true, prefix: '   ' })).toContain('prefix');
    expect(summarizeArgs('get_storage', { values: true, prefix: 'pmd.' })).toBe('读取 localStorage 前缀 pmd. 的键值');
    expect(summarizeArgs('get_storage', { prefix: 'pmd.' })).toBe('读取 localStorage 键清单（前缀 pmd.）');
  });

  it('click_at 支持 selector+offset 锚点，拒绝缺坐标且缺 selector 的调用', () => {
    expect(validateArgs(toolDef('click_at')!, { selector: '#canvas' })).toBeUndefined();
    expect(validateArgs(toolDef('click_at')!, { selector: '#canvas', offsetX: 12, offsetY: 24 })).toBeUndefined();
    expect(validateArgs(toolDef('click_at')!, { offsetX: 10 })).toContain('selector');
    expect(validateArgs(toolDef('click_at')!, {})).toBeDefined();
    expect(summarizeArgs('click_at', { selector: '#canvas', offsetX: 10, offsetY: 20 })).toBe('元素坐标点击 #canvas');
  });

  it('set_viewport / show_page / clear_console / mock_route 新增参数校验与摘要', () => {
    expect(validateArgs(toolDef('set_viewport')!, { width: 1280, height: 800, deviceScaleFactor: 2, mobile: true })).toBeUndefined();
    expect(validateArgs(toolDef('set_viewport')!, { width: 0, height: 800 })).toBeDefined();
    expect(validateArgs(toolDef('set_viewport')!, { width: 1280, height: 800, deviceScaleFactor: 9 })).toBeDefined();
    expect(validateArgs(toolDef('new_page')!, { width: 8192, height: 800 })).toBeDefined();
    expect(validateArgs(toolDef('new_page')!, { deviceScaleFactor: 0 })).toBeDefined();
    expect(validateArgs(toolDef('take_screenshot')!, { clip: { x: 0, y: 0, width: 10, height: 10, scale: 0 } })).toBeDefined();
    expect(validateArgs(toolDef('hover')!, { offsetX: 5 })).toContain('selector');
    expect(summarizeArgs('set_viewport', { width: 390, height: 844, mobile: true })).toBe('设置视口 390x844 (mobile)');
    expect(summarizeArgs('show_page', { pageId: 'p1' })).toBe('置前台标签页 pageId=p1');
    expect(summarizeArgs('clear_console', { target: 'network' })).toBe('清空调试缓冲（network）');
    expect(validateArgs(toolDef('mock_route')!, { urlPattern: '/api/*', scope: 'session', waitForHit: true, timeoutMs: 2000 })).toBeUndefined();
  });

  it('Batch 2 新增参数（ignoreCache / initScript / evaluate args / resourceTypes / storageType / isolatedContext）校验、摘要与审批分级', () => {
    expect(validateArgs(toolDef('navigate_page')!, { url: 'https://a.example/', ignoreCache: true, initScript: 'window.x=1;' })).toBeUndefined();
    expect(validateArgs(toolDef('navigate_page')!, { url: 'https://a.example/', ignoreCache: 'yes' })).toMatch(/ignoreCache/);
    expect(validateArgs(toolDef('navigate_page')!, { url: 'https://a.example/', initScript: '' })).toMatch(/initScript/);

    expect(validateArgs(toolDef('reload')!, { ignoreCache: true })).toBeUndefined();
    expect(validateArgs(toolDef('reload')!, { ignoreCache: 1 })).toMatch(/ignoreCache/);
    expect(validateArgs(toolDef('reload')!, { initScript: 'window.__reloaded=1;' })).toBeUndefined();
    expect(validateArgs(toolDef('reload')!, { initScript: '' })).toMatch(/initScript/);

    expect(validateArgs(toolDef('evaluate_script')!, { script: '(a, b) => a', args: [{ uid: 1 }, 'x', 2, true, null] })).toBeUndefined();
    expect(validateArgs(toolDef('evaluate_script')!, { script: '1', args: [{ uid: 0 }] })).toMatch(/args/);
    expect(validateArgs(toolDef('evaluate_script')!, { script: '1', args: [{ uid: 1, extra: 2 }] })).toMatch(/args/);

    expect(validateArgs(toolDef('get_network')!, { resourceTypes: ['xhr', 'fetch'] })).toBeUndefined();
    expect(validateArgs(toolDef('get_network')!, { resourceTypes: [] })).toMatch(/resourceTypes/);

    expect(validateArgs(toolDef('get_storage')!, { storageType: 'cookies' })).toBeUndefined();
    expect(validateArgs(toolDef('get_storage')!, { storageType: 'indexeddb' })).toBeUndefined();
    expect(validateArgs(toolDef('get_storage')!, { storageType: 'cache' })).toMatch(/storageType/);
    expect(validateArgs(toolDef('get_storage')!, { storageType: 'indexeddb', values: true, keys: ['k1'] })).toMatch(/dbName/);
    expect(validateArgs(toolDef('get_storage')!, { storageType: 'indexeddb', values: true, dbName: 'app', storeName: 'kv', keys: ['k1'] })).toBeUndefined();
    expect(requiresPerCallApproval(toolDef('get_storage')!, { storageType: 'indexeddb', values: true, dbName: 'app', storeName: 'kv', keys: ['k1'] }, 'yolo')).toBe(true);
    expect(requiresPerCallApproval(toolDef('get_storage')!, { storageType: 'cookies', values: true, keys: ['sid'] }, 'yolo')).toBe(true);
    expect(summarizeArgs('get_storage', { storageType: 'cookies', values: true, keys: ['sid'] })).toBe('读取 Cookies 指定 1 个键值');
    expect(summarizeArgs('get_storage', { storageType: 'session' })).toBe('读取 sessionStorage 键清单');
    expect(summarizeArgs('get_storage', { storageType: 'indexeddb', dbName: 'app', storeName: 'kv' })).toContain('IndexedDB');

    expect(validateArgs(toolDef('new_page')!, { isolatedContext: true })).toBeUndefined();
    expect(validateArgs(toolDef('new_page')!, { isolatedContext: 'userA' })).toBeUndefined();
    expect(validateArgs(toolDef('new_page')!, { isolatedContext: '' })).toMatch(/isolatedContext/);

    // Batch 3：录像 / 性能 Trace / 页面审计 / 高级诊断（契约 203 变异锚点）
    expect(validateArgs(toolDef('get_console')!, { resolveSourceMaps: true })).toBeUndefined();
    expect(validateArgs(toolDef('get_console')!, { resolveSourceMaps: 'yes' })).toMatch(/resolveSourceMaps/);

    expect(validateArgs(toolDef('screencast_start')!, { format: 'html', maxWidth: 1280, quality: 70 })).toBeUndefined();
    expect(validateArgs(toolDef('screencast_start')!, { format: 'avi' })).toMatch(/format/);
    expect(validateArgs(toolDef('screencast_start')!, { maxWidth: 100 })).toMatch(/maxWidth/);
    expect(validateArgs(toolDef('screencast_stop')!, { format: 'mjpeg', filePath: 'out/rec.mjpeg' })).toBeUndefined();
    expect(validateArgs(toolDef('screencast_stop')!, { filePath: '' })).toMatch(/filePath/);
    expect(summarizeArgs('screencast_stop', { format: 'html', filePath: '/secret/dir/clip.html' })).toBe(
      '停止录制并导出视频（html file=clip.html +首末帧）',
    );

    expect(validateArgs(toolDef('performance_start_trace')!, { reload: true, autoStop: true, ignoreCache: true })).toBeUndefined();
    expect(validateArgs(toolDef('performance_start_trace')!, { waitMs: -1 })).toMatch(/waitMs/);
    expect(validateArgs(toolDef('performance_stop_trace')!, { saveRawTrace: true, filePath: 'traces/run.json' })).toBeUndefined();
    expect(validateArgs(toolDef('performance_stop_trace')!, { saveRawTrace: 1 })).toMatch(/saveRawTrace/);
    expect(summarizeArgs('performance_stop_trace', { filePath: '/abs/path/trace.json' })).toBe(
      '停止性能 Trace 并保存（file=trace.json）',
    );
    expect(validateArgs(toolDef('performance_analyze_insight')!, { section: 'cwv', limit: 10 })).toBeUndefined();
    expect(validateArgs(toolDef('performance_analyze_insight')!, { section: 'unknown' })).toMatch(/section/);

    expect(validateArgs(toolDef('audit_page')!, { categories: ['accessibility', 'contrast'], maxNodes: 5 })).toBeUndefined();
    expect(validateArgs(toolDef('audit_page')!, { categories: [] })).toMatch(/categories/);
    expect(validateArgs(toolDef('audit_page')!, { categories: ['bogus'] })).toMatch(/categories/);

    expect(validateArgs(toolDef('get_issues')!, { limit: 20, code: 'Cookie', clear: true })).toBeUndefined();
    expect(validateArgs(toolDef('get_issues')!, { limit: 0 })).toMatch(/limit/);
    expect(validateArgs(toolDef('memory_snapshot')!, { mode: 'heap', filePath: 'dumps/h.heapsnapshot' })).toBeUndefined();
    expect(validateArgs(toolDef('memory_snapshot')!, { mode: 'metrics', filePath: 'dumps/h.heapsnapshot' })).toMatch(/heap/);
    expect(validateArgs(toolDef('memory_snapshot')!, { mode: 'sampling', durationMs: 500 })).toBeUndefined();
    expect(validateArgs(toolDef('memory_snapshot')!, { mode: 'bogus' })).toMatch(/mode/);

    // memory_snapshot(mode='heap') 与 get_storage(values=true) 同口径：任何档位都恒逐次审批，永不进会话记忆
    expect(requiresPerCallApproval(toolDef('memory_snapshot')!, { mode: 'heap' }, 'yolo')).toBe(true);
    expect(requiresPerCallApproval(toolDef('memory_snapshot')!, { mode: 'metrics' }, 'yolo')).toBe(false);
    expect(decideGate(toolDef('memory_snapshot')!, { mode: 'heap' }, [], 'yolo').decision).toBe('approve');
    expect(grantKey('s1', toolDef('memory_snapshot')!, { mode: 'heap' }, 'example.com')).toBeUndefined();
    expect(grantKey('s1', toolDef('memory_snapshot')!, { mode: 'metrics' }, 'example.com')).toBe(
      's1|inspect:memory_snapshot:example.com',
    );
    expect(summarizeArgs('memory_snapshot', { mode: 'heap', filePath: '/abs/secret/h.heapsnapshot' })).toBe(
      '导出 V8 堆快照（file=h.heapsnapshot）',
    );
    expect(validateArgs(toolDef('code_coverage')!, { action: 'snapshot', js: true, css: true })).toBeUndefined();
    expect(validateArgs(toolDef('code_coverage')!, { js: false, css: false })).toMatch(/false/);
    expect(summarizeArgs('code_coverage', { action: 'start', reload: true })).toContain('覆盖率');
  });
});


describe("可视化测试新原语与参数", () => {
  it("visual_compare 校验基线/diff/阈值，本地基线读取按档位审批", () => {
    expect(validateArgs(toolDef("visual_compare")!, {})).toContain("baselinePath");
    expect(validateArgs(toolDef("visual_compare")!, { baselinePath: "base.png", threshold: 0.1, maxDiffRatio: 0.01 })).toBeUndefined();
    expect(decideGate(toolDef("visual_compare")!, { baselinePath: "base.png" }, [], "default").decision).toBe("approve");
    expect(decideGate(toolDef("visual_compare")!, { baselinePath: "base.png" }, [], "auto").decision).toBe("allow");
    expect(decideGate(toolDef("visual_compare")!, { baselinePath: "base.png" }, [], "yolo").decision).toBe("allow");
    expect(decideGate(toolDef("visual_compare")!, { baselinePath: "base.png", filePath: "diff.png" }, [], "default").decision).toBe("approve");
    expect(summarizeArgs("visual_compare", { baselinePath: "/tmp/base.png", filePath: "/tmp/diff.png" })).toContain("base.png");
  });

  it("dom-probe 不强制自定义 script，scroll_page 暴露内层 selector", () => {
    expect(validateArgs(toolDef("evaluate_script")!, { mode: "dom-probe", selector: ".it-page", maxElements: 20 })).toBeUndefined();
    expect(validateArgs(toolDef("evaluate_script")!, { mode: "other" })).toContain("dom-probe");
    expect(validateArgs(toolDef("evaluate_script")!, {})).toContain("script");
    expect(validateArgs(toolDef("evaluate_script")!, { mode: "dom-probe", script: "1" })).toContain("同时提供");
    expect(validateArgs(toolDef("evaluate_script")!, { mode: "dom-probe", args: [1] })).toContain("不支持 args");
    expect(validateArgs(toolDef("scroll_page")!, { direction: "diagonal" })).toContain("direction");
    expect(validateArgs(toolDef("scroll_page")!, { direction: "down", amount: -1 })).toContain("amount");
    const props = (toolDef("scroll_page")!.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(props.selector).toBeDefined();
  });

  it("Mock batch/hold/release 与导航历史参数同源校验", () => {
    expect(validateArgs(toolDef("mock_route")!, { batch: [{ ruleId: "a", urlPattern: "/a", hold: true, body: "ok" }] })).toBeUndefined();
    expect(validateArgs(toolDef("mock_route")!, { batch: [{ urlPattern: "/a", waitForHit: true }] })).toContain("waitForHit");
    expect(validateArgs(toolDef("set_mock_enabled")!, { ruleId: "a", releasePending: true })).toBeUndefined();
    expect(validateArgs(toolDef("set_mock_enabled")!, { ruleId: "a" })).toContain("enabled");
    expect(validateArgs(toolDef("get_console")!, { includePreviousDocument: "yes" })).toContain("布尔值");
    expect(validateArgs(toolDef("get_network")!, { includePreviousDocument: false })).toBeUndefined();
    expect(validateArgs(toolDef("get_console_errors")!, { includePreviousDocument: "yes" })).toContain("布尔值");
    expect(validateArgs(toolDef("get_network_errors")!, { includePreviousDocument: true })).toBeUndefined();

    const batchArgs = { batch: [{ urlPattern: "/api/secret", method: "post", fetchReal: true, times: 2 }] };
    const gate = decideGate(toolDef("mock_route")!, batchArgs, [], "default");
    expect(gate.decision).toBe("approve");
    if (gate.decision !== "approve") throw new Error("expected approve");
    expect(gate.reason).toContain("第 1 条");
    expect(gate.reason).toContain("POST");
    expect(gate.reason).toContain("2 次");
    const summary = summarizeArgs("mock_route", batchArgs);
    expect(summary).toContain("/api/secret");
    expect(summary).toContain("fetchReal");
  });

  it("顶层布尔 schema 统一拒绝字符串布尔；includeSnapshot 仅额外允许 diff（变异点：恢复 ===true 静默忽略字符串 → 本用例红）", () => {
    expect(validateArgs(toolDef("find")!, { query: "x", regex: "true" })).toContain("布尔值");
    expect(validateArgs(toolDef("click")!, { uid: 1, includeSnapshot: "false" })).toContain("includeSnapshot");
    expect(validateArgs(toolDef("click")!, { uid: 1, includeSnapshot: "true" })).toContain("includeSnapshot");
    expect(validateArgs(toolDef("click")!, { uid: 1, includeSnapshot: "diff" })).toBeUndefined();
    expect(validateArgs(toolDef("click")!, { uid: 1, includeSnapshot: true })).toBeUndefined();
    expect(validateArgs(toolDef("find")!, { query: "x", pageId: "pdeadbeef-1" })).toBeUndefined();
    expect(validateArgs(toolDef("go_back")!, { initScript: "globalThis.x=1", persistInitScript: true, waitUntil: "commit" })).toBeUndefined();
    expect(validateArgs(toolDef("go_forward")!, { initScript: "x=1", initScriptPath: "/tmp/x.js" })).toContain("不能同时提供");
    expect(validateArgs(toolDef("new_page")!, { url: "https://a.example", html: "<p>x</p>" })).toContain("不能同时提供");
  });

  it("自签证书指纹只在 https 下可用且所有权限档逐次审批（变异点：auto/yolo 直通或丢失指纹 → 红）", () => {
    const args = { url: "https://localhost:9531/app?token=secret", certificateFingerprint: "sha256/fp-current" };
    expect(validateArgs(toolDef("navigate_page")!, args)).toBeUndefined();
    expect(validateArgs(toolDef("navigate_page")!, { ...args, url: "http://localhost:9531/app" })).toContain("https");
    for (const mode of ["default", "auto", "yolo"] as const) {
      const gate = decideGate(toolDef("navigate_page")!, args, ["localhost"], mode);
      expect(gate.decision).toBe("approve");
      if (gate.decision !== "approve") throw new Error("expected approval");
      expect(gate.reason).toContain("https://localhost:9531");
      expect(gate.reason).toContain("sha256/fp-current");
      expect(gate.reason).not.toContain("token=secret");
    }
    expect(grantKey("s1", toolDef("navigate_page")!, args)).toBe("s1|cert:https://localhost:9531|sha256/fp-current");
    expect(approvalSummary("navigate_page", args)).toContain("[信任自签证书]");
    expect(approvalSummary("new_page", args)).toContain("[信任自签证书]");
    expect(approvalSummary("click", { selector: "#go", repeat: 3 })).toContain("[连点 ×3]");
    expect(
      approvalSummary("get_network", { requestId: "r1", responseFilePath: "/ws/out.json" }, {
        canonicalRealPath: "/ws/out.json",
        isolated: false,
        exists: false,
      }),
    ).toContain("[写入工作区]");
    expect(
      approvalSummary("get_network", { requestId: "r1", responseFilePath: "/ws/out.json" }, {
        canonicalRealPath: "/ws/out.json",
        isolated: false,
        exists: true,
      }),
    ).toContain("[覆盖已有文件]");
    expect(
      approvalSummary("take_screenshot", { filePath: "/iso/a.png" }, {
        canonicalRealPath: "/iso/a.png",
        isolated: true,
        exists: false,
      }),
    ).toContain("[写入隔离目录]");
    expect(
      approvalSummary("take_screenshot", { filePath: "/dl/CyberSlots/a.png" }, {
        canonicalRealPath: "/dl/CyberSlots/a.png",
        isolated: false,
        exists: false,
        rootKind: "downloads",
      }),
    ).toContain("[写入下载目录]");
    expect(
      approvalSummary("evaluate_script", { script: "1+1", saveToFile: true }),
    ).toContain("[写入本地文件]");
    expect(approvalSummary("take_screenshot", {})).not.toMatch(/\[写入|\[覆盖/);
    expect(approvalSummary("take_screenshot", { filePath: "   " })).not.toMatch(/\[写入|\[覆盖/);
  });

  it("verify_page 校验断言规范、matrix 边界与安全摘要", () => {
    const def = toolDef("verify_page")!;
    expect(validateArgs(def, {})).toContain("checks");
    expect(validateArgs(def, { checks: [{ kind: "text_present" }] })).toContain("text");
    expect(
      validateArgs(def, {
        checks: [{ kind: "text_present", text: "OK" }, { kind: "console_clean" }],
        matrix: [{ width: 390, height: 844, mobile: true, name: "mobile" }],
      }),
    ).toBeUndefined();
    expect(decideGate(def, { checks: [{ kind: "console_clean" }] }, [], "default").decision).toBe("allow");
    expect(
      summarizeArgs("verify_page", {
        checks: [{ kind: "text_present", text: "Bearer super-secret-value" }, { kind: "no_horizontal_overflow" }],
        matrix: [{ width: 390, height: 844 }, { width: 1280, height: 800 }],
      }),
    ).toContain("2 项");
  });
});


describe('browser policy & approvalGate (English localization)', () => {
  it('returns English approval reasons when mainLang is en', () => {
    setMainLang('en');
    try {
      const visual = decideGate(toolDef('visual_compare')!, { baselinePath: 'base.png' }, [], 'default');
      expect(visual).toEqual({
        decision: 'approve',
        reason: 'Reading a local baseline image from the workspace or downloads directory for pixel comparison requires user approval (auto-approved in auto/yolo modes)',
      });

      const heap = decideGate(toolDef('memory_snapshot')!, { mode: 'heap' }, [], 'yolo');
      expect(heap).toEqual({
        decision: 'approve',
        reason: 'Full V8 heap snapshot export (.heapsnapshot, containing all objects in page memory) requires per-call user approval',
      });

      const nav = decideGate(toolDef('navigate_page')!, { url: 'https://blocked.example.com/path' }, [], 'default');
      expect(nav).toEqual({
        decision: 'approve',
        reason: 'Navigation target blocked.example.com is not in the domain allowlist',
      });

      expect(validateArgs(toolDef('snapshot')!, { target: 0 })).toBe('snapshot target must be a positive integer uid');
      expect(validateArgs(toolDef('snapshot')!, { depth: -1 })).toContain('non-negative integer');
      expect(validateArgs(toolDef('snapshot')!, { offset: 0, maxChars: 80_000 })).toBeUndefined();
      expect(validateArgs(toolDef('snapshot')!, { offset: -1 })).toContain('non-negative integer');
      expect(validateArgs(toolDef('snapshot')!, { maxChars: 500 })).toContain('maxChars');
      expect(validateArgs(toolDef('snapshot')!, { maxChars: 150_000 })).toContain('maxChars');
      expect(validateArgs(toolDef('snapshot')!, { boxes: 'yes' })).toBe('snapshot boxes must be a boolean');
      expect(validateArgs(toolDef('evaluate_script')!, { mode: 'dom-probe', allowNavigation: 'yes' })).toBe(
        'evaluate_script allowNavigation must be a boolean',
      );
    } finally {
      setMainLang('zh');
    }
  });

  it('PR-15 / P1-2：validateArgs 拒绝序列化数组 pageId 与 shortAlias，approvalDenial 区分 denialReason', async () => {
    expect(validateArgs(toolDef('snapshot')!, { pageId: '["pabc-1","pabc-2"]' })).toContain('数组');
    expect(validateArgs(toolDef('select_page')!, { pageId: '["pabc-1","pabc-2"]' })).toContain('数组');
    expect(validateArgs(toolDef('select_page')!, { pageId: 'p7' })).toContain('shortAlias');
    expect(validateArgs(toolDef('snapshot')!, { pageId: 'p7' })).toContain('shortAlias');
    expect(validateArgs(toolDef('snapshot')!, { pageId: '['.repeat(5000) })).toContain('数组');
    expect(validateArgs(toolDef('snapshot')!, { pageId: 'pdeadbeef-7' })).toBeUndefined();

    const { approvalDenial } = await import('./approvalText');
    expect(approvalDenial('x', true, undefined, 'unavailable').error).toContain('无可用审批通道');
    expect(approvalDenial('x', true, undefined, 'timeout').error).toContain('超时');
    expect(approvalDenial('x', true, undefined, 'cancelled').error).toContain('取消');
    expect(approvalDenial('x', true, undefined, 'denied').error).toContain('拒绝');
  });
});
