import { afterEach, describe, expect, it } from 'vitest';

import { setMainLang } from '../i18n';
import { mcpDegradedNotice, mcpInjectedToolHint } from './mcpToolHints';

describe('mcpToolHints 文案组装', () => {
  afterEach(() => setMainLang('zh'));

  it('opencode/antigravity 降级提示带引擎名与可替代引擎清单', () => {
    expect(mcpDegradedNotice('opencode')).toContain('（opencode）');
    expect(mcpDegradedNotice('antigravity')).toContain('（antigravity）');
    expect(mcpDegradedNotice('opencode')).toContain('claude / codex / kimi / omp');
    expect(mcpDegradedNotice('opencode')).toContain('已降级');
  });

  it('kimi-KAP 降级提示指向 kimiPreferKap 开关与 ACP 通道', () => {
    const text = mcpDegradedNotice('kimi-kap');
    expect(text).toContain('KAP');
    expect(text).toContain('kimiPreferKap');
    expect(text).toContain('ACP');
  });

  it('英文界面走英文文案', () => {
    setMainLang('en');
    expect(mcpDegradedNotice('opencode')).toContain('(opencode)');
    expect(mcpDegradedNotice('antigravity')).toContain('(antigravity)');
    expect(mcpDegradedNotice('kimi-kap')).toContain('kimiPreferKap');
    expect(mcpInjectedToolHint({ browser: true, computer: false })).toContain('[Tool notice]');
  });

  it('注入提示按实际注入列出 MCP server', () => {
    const both = mcpInjectedToolHint({ browser: true, computer: true });
    expect(both).toContain('【工具提示】');
    expect(both).toContain('browser use（cyberslots-browser）');
    expect(both).toContain('computer use（cyberslots-computer）');
    // 反探测锚点：给出可直接试调的工具名 + 点名 list_mcp_resources 不可作判定
    expect(both).toContain('mcp__cyberslots-computer__screenshot');
    expect(both).toContain('mcp__cyberslots-browser__navigate_page');
    expect(both).toContain('list_mcp_resources');
    const browserOnly = mcpInjectedToolHint({ browser: true, computer: false });
    expect(browserOnly).toContain('cyberslots-browser');
    expect(browserOnly).not.toContain('cyberslots-computer');
    const computerOnly = mcpInjectedToolHint({ browser: false, computer: true });
    expect(computerOnly).not.toContain('cyberslots-browser');
    expect(computerOnly).toContain('cyberslots-computer');
  });

  it('两者均未注入返回空串（调用方跳过追加）', () => {
    expect(mcpInjectedToolHint({ browser: false, computer: false })).toBe('');
  });
});
