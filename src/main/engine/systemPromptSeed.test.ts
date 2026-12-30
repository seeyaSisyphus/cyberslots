/**
 * systemPromptSeed 纯函数测试：引擎系统提示词的合并与 contextSeed 降级组装。
 * 覆盖三档行为：真注入引擎（claude/omp/codex）不入 contextSeed；无注入面引擎
 * （kimi/opencode/dsh/acp）降级前缀。多根工作区认知由每发工作区事实块承载（一次性 seed
 * 会失忆），本文件不再断言 seed 内的多根提示。
 */

import { describe, expect, it } from 'vitest';

import { CONTEXT_SEED_SYSTEM_PROMPT_ENGINES, buildInitialContextSeed, mergeSystemPrompt } from './systemPromptSeed';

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

describe('buildInitialContextSeed（无注入面引擎系统提示词降级）', () => {
  it('真注入引擎（claude）→ 即使配了 systemPrompt 也不塞 contextSeed（防双份）', () => {
    expect(buildInitialContextSeed({ claude: { systemPrompt: 'Claude 指令' } }, 'claude')).toBeUndefined();
  });

  it('无注入面引擎（kimi）→ 只剩系统提示词', () => {
    const seed = buildInitialContextSeed({ kimi: { systemPrompt: 'Kimi 指令' } }, 'kimi');
    expect(seed).toBe('Kimi 指令');
    expect(seed).not.toContain('本会话绑定多根工作区');
  });

  it('无注入面引擎 + 空提示词 → undefined', () => {
    expect(buildInitialContextSeed({ opencode: { systemPrompt: '  OpenCode 指令  ' } }, 'opencode')).toBe('OpenCode 指令');
    expect(buildInitialContextSeed({ kimi: { modelId: 'kimi/k3' } }, 'kimi')).toBeUndefined();
    expect(buildInitialContextSeed({}, 'kimi')).toBeUndefined();
  });
});

describe('CONTEXT_SEED_SYSTEM_PROMPT_ENGINES 集合', () => {
  it('仅 kimi / opencode / dsh / acp（真注入面引擎不在）', () => {
    expect([...CONTEXT_SEED_SYSTEM_PROMPT_ENGINES].sort()).toEqual(['acp', 'dsh', 'kimi', 'opencode']);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('claude')).toBe(false);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('omp')).toBe(false);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('codex')).toBe(false);
  });
});
