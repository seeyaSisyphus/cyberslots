/**
 * browser use 策略层单测：动作分级（schema 元数据）、navigate 域名白名单、
 * 敏感字段识别、摘要防泄漏（输入文本绝不进摘要）、截断预算。
 */

import { describe, expect, it } from 'vitest';

import {
  BROWSER_TOOLS,
  BUDGET,
  GRANT_MEMORY_MAX,
  GrantMemory,
  decideGate,
  grantKey,
  hostMatchesWhitelist,
  isAutoApproveMode,
  isSensitiveTarget,
  summarizeArgs,
  toolDef,
  truncate,
} from './policy';

describe('工具清单与分级元数据', () => {
  it('二十二个原语齐备且每个都带 tier', () => {
    const names = BROWSER_TOOLS.map((t) => t.name).sort();
    expect(names).toEqual([
      'click',
      'click_at',
      'close_page',
      'evaluate_script',
      'extract_content',
      'fill',
      'fill_form',
      'find',
      'go_back',
      'go_forward',
      'hover',
      'list_pages',
      'navigate_page',
      'new_page',
      'press_key',
      'reload',
      'scroll_page',
      'scroll_to_text',
      'select_page',
      'snapshot',
      'take_screenshot',
      'upload_file',
      'wait_for',
    ]);
    for (const t of BROWSER_TOOLS) expect(['read', 'navigate', 'write']).toContain(t.tier);
  });

  it('分级符合方案：只读=快照/查找/截图/列表，navigate 单列，其余为写', () => {
    expect(toolDef('snapshot')!.tier).toBe('read');
    expect(toolDef('find')!.tier).toBe('read');
    expect(toolDef('take_screenshot')!.tier).toBe('read');
    expect(toolDef('list_pages')!.tier).toBe('read');
    expect(toolDef('select_page')!.tier).toBe('read');
    expect(toolDef('navigate_page')!.tier).toBe('navigate');
    expect(toolDef('hover')!.tier).toBe('read');
    expect(toolDef('wait_for')!.tier).toBe('read');
    expect(toolDef('extract_content')!.tier).toBe('read');
    for (const n of ['click', 'click_at', 'fill', 'fill_form', 'scroll_page', 'scroll_to_text', 'evaluate_script', 'go_back', 'go_forward', 'reload', 'new_page', 'close_page', 'press_key', 'upload_file']) {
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

describe('出口闸口 decideGate', () => {
  it('read 无条件放行', () => {
    for (const n of ['take_screenshot', 'list_pages', 'snapshot', 'find']) {
      expect(decideGate(toolDef(n)!, {}, []).decision).toBe('allow');
    }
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
