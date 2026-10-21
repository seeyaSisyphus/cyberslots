/**
 * systemPromptSeed 纯函数测试：引擎系统提示词的合并与 contextSeed 降级组装。
 * 覆盖三档行为：真注入引擎（claude/omp/codex）不入 contextSeed；无注入面引擎
 * （kimi/opencode）降级前缀；多根工作区提示与系统提示词的拼接顺序。
 */

import { describe, expect, it } from 'vitest';

import { CONTEXT_SEED_SYSTEM_PROMPT_ENGINES, buildInitialContextSeed, mergeSystemPrompt } from './systemPromptSeed';

const WS = { id: 'w1', name: '工作区A', folders: ['D:/a', 'D:/b'], createdAt: 0 };

describe('mergeSystemPrompt（claude/omp/codex 真注入合并）', () => {
  it('只有用户提示词 → 原样返回（trim）', () => {
    expect(mergeSystemPrompt('  你是专注的助手  ', '')).toBe('你是专注的助手');
  });

  it('只有工具提示 → 返回工具提示', () => {
    expect(mergeSystemPrompt(undefined, '【工具提示】hint')).toBe('【工具提示】hint');
  });

  it('两段都有 → 用户提示词在前，工具提示在后，\\n\\n 分隔', () => {
    expect(mergeSystemPrompt('你擅长 Rust', '【工具提示】hint')).toBe('你擅长 Rust\n\n【工具提示】hint');
  });

  it('两段全空 → undefined（不注入）', () => {
    expect(mergeSystemPrompt(undefined, '')).toBeUndefined();
    expect(mergeSystemPrompt('', '')).toBeUndefined();
    expect(mergeSystemPrompt('  ', '  ')).toBeUndefined();
  });
});

describe('buildInitialContextSeed（kimi/opencode 降级 contextSeed 前缀）', () => {
  it('真注入引擎（claude）→ 即使配了 systemPrompt 也不塞 contextSeed（防双份）', () => {
    const seed = buildInitialContextSeed(WS, { claude: { systemPrompt: 'Claude 指令' } }, 'claude');
    expect(seed).toContain('本会话绑定多根工作区');
    expect(seed).not.toContain('Claude 指令');
  });

  it('无注入面引擎（kimi）→ 系统提示词置最前，多根提示在后', () => {
    const seed = buildInitialContextSeed(WS, { kimi: { systemPrompt: 'Kimi 指令' } }, 'kimi');
    expect(seed).toMatch(/^Kimi 指令\n\n本会话绑定多根工作区/);
  });

  it('无注入面引擎 + 无多根 → 只有系统提示词', () => {
    expect(buildInitialContextSeed(undefined, { opencode: { systemPrompt: '  OpenCode 指令  ' } }, 'opencode')).toBe('OpenCode 指令');
  });

  it('无注入面引擎 + 未配 systemPrompt → 退回多根提示（或 undefined）', () => {
    const withWs = buildInitialContextSeed(WS, { kimi: { modelId: 'kimi/k3' } }, 'kimi');
    expect(withWs).toContain('本会话绑定多根工作区');
    expect(buildInitialContextSeed(undefined, {}, 'kimi')).toBeUndefined();
  });

  it('多根提示文案含两个根目录', () => {
    const seed = buildInitialContextSeed(WS, { kimi: { systemPrompt: 'X' } }, 'kimi');
    expect(seed).toContain('D:/a');
    expect(seed).toContain('D:/b');
  });
});

describe('CONTEXT_SEED_SYSTEM_PROMPT_ENGINES 集合', () => {
  it('仅 kimi / opencode / dsh（claude/omp-rpc/codex/antigravity 不在）', () => {
    expect([...CONTEXT_SEED_SYSTEM_PROMPT_ENGINES].sort()).toEqual(['dsh', 'kimi', 'opencode']);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('claude')).toBe(false);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('omp-rpc')).toBe(false);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('codex')).toBe(false);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('antigravity')).toBe(false);
  });
});
