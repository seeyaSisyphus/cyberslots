/**
 * systemPromptSeed 纯函数测试：引擎系统提示词的合并与 contextSeed 降级组装。
 * 覆盖三档行为：真注入引擎（claude/omp/codex）不入 contextSeed；无注入面引擎
 * （kimi/opencode）降级前缀；多根工作区提示**只在冻结引擎**（antigravity）生成
 * （其余引擎由每发工作区事实块承载，一次性 seed 会失忆）。
 */

import { describe, expect, it } from 'vitest';

import { CONTEXT_SEED_SYSTEM_PROMPT_ENGINES, buildInitialContextSeed, mergeSystemPrompt } from './systemPromptSeed';

const WS = { id: 'w1', name: '工作区A', folders: ['D:/a', 'D:/b'], createdAt: 0 };

/** 冻结引擎（antigravity）的多根提示：升级前逐字文案，不得漂移。 */
const MULTI_ROOT_TEXT =
  '本会话绑定多根工作区「工作区A」，包含以下根目录（当前工作目录是第一个，其余目录也属于本项目范围，可用绝对路径访问）：\nD:/a\nD:/b';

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

describe('buildInitialContextSeed（冻结引擎多根提示 + 无注入面引擎系统提示词降级）', () => {
  it('真注入引擎（claude）→ 即使配了 systemPrompt 也不塞 contextSeed（防双份）', () => {
    const seed = buildInitialContextSeed(WS, { claude: { systemPrompt: 'Claude 指令' } }, 'claude');
    // 多根提示已移出非冻结引擎（改由每发事实块承载）→ 无系统提示词降级、无多根 = undefined。
    expect(seed).toBeUndefined();
  });

  it('无注入面引擎（kimi）→ 只剩系统提示词，不再拼多根提示', () => {
    const seed = buildInitialContextSeed(WS, { kimi: { systemPrompt: 'Kimi 指令' } }, 'kimi');
    expect(seed).toBe('Kimi 指令');
    expect(seed).not.toContain('本会话绑定多根工作区');
  });

  it('无注入面引擎 + 无多根 → 只有系统提示词', () => {
    expect(buildInitialContextSeed(undefined, { opencode: { systemPrompt: '  OpenCode 指令  ' } }, 'opencode')).toBe('OpenCode 指令');
  });

  it('无注入面引擎 + 未配 systemPrompt → undefined（多根提示不再由 seed 承载）', () => {
    expect(buildInitialContextSeed(WS, { kimi: { modelId: 'kimi/k3' } }, 'kimi')).toBeUndefined();
    expect(buildInitialContextSeed(undefined, {}, 'kimi')).toBeUndefined();
  });

  it('冻结引擎（antigravity）多根 → 逐字旧文案（含两个根目录）', () => {
    const seed = buildInitialContextSeed(WS, undefined, 'antigravity');
    expect(seed).toBe(MULTI_ROOT_TEXT);
    expect(seed).toContain('D:/a');
    expect(seed).toContain('D:/b');
  });

  it('冻结引擎（antigravity）+ 单根 → undefined（单根不拼提示）', () => {
    expect(buildInitialContextSeed({ name: '单根', folders: ['D:/a'] }, undefined, 'antigravity')).toBeUndefined();
  });

  it('冻结引擎（antigravity）不吃 engineDefaults.systemPrompt（不在降级集合内）', () => {
    const withPrompt = buildInitialContextSeed(WS, { antigravity: { systemPrompt: 'AG 指令' } }, 'antigravity');
    expect(withPrompt).toBe(MULTI_ROOT_TEXT); // 系统提示词既不前置也不追加
    expect(withPrompt).not.toContain('AG 指令');
    expect(buildInitialContextSeed({ name: '单根', folders: ['D:/a'] }, { antigravity: { systemPrompt: 'AG 指令' } }, 'antigravity')).toBeUndefined();
  });
});

describe('CONTEXT_SEED_SYSTEM_PROMPT_ENGINES 集合', () => {
  it('仅 kimi / opencode / dsh（claude/omp/codex/antigravity 不在）', () => {
    expect([...CONTEXT_SEED_SYSTEM_PROMPT_ENGINES].sort()).toEqual(['dsh', 'kimi', 'opencode']);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('claude')).toBe(false);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('omp')).toBe(false);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('codex')).toBe(false);
    expect(CONTEXT_SEED_SYSTEM_PROMPT_ENGINES.has('antigravity')).toBe(false);
  });
});
