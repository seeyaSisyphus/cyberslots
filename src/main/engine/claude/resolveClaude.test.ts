import { describe, expect, it } from 'vitest';
import { resolveClaudeActualModelId, resolveClaudeCustomModelId } from './resolveClaude';

describe('resolveClaudeActualModelId', () => {
  it('非别名（裸模型 ID）原样返回', () => {
    expect(resolveClaudeActualModelId('deepseek-v4-pro')).toBe('deepseek-v4-pro');
    expect(resolveClaudeActualModelId('')).toBe('');
  });

  it('别名槽位解析为实际模型名（读 ~/.claude/settings.json env 段）', () => {
    // 真实配置：sonnet→deepseek-v4-pro[1M]、haiku→deepseek-v4-flash（用户已映射）
    const sonnet = resolveClaudeActualModelId('sonnet');
    const haiku = resolveClaudeActualModelId('haiku');
    // 解析后应命中 deepseek 系列（验证别名→实际模型名解析生效，而非停留在 'sonnet'）
    expect(sonnet.toLowerCase()).toContain('deepseek');
    expect(haiku.toLowerCase()).toContain('deepseek');
    expect(sonnet.toLowerCase()).not.toBe('sonnet');
  });

  it('default 走 ANTHROPIC_MODEL', () => {
    const def = resolveClaudeActualModelId('default');
    // 真实配置 default→kimi-k3-256k[1M]，不应是 'default' 别名本身
    expect(def.toLowerCase()).not.toBe('default');
  });

  it('custom 走 ANTHROPIC_CUSTOM_MODEL_OPTION', () => {
    const custom = resolveClaudeActualModelId('custom');
    const opt = resolveClaudeCustomModelId();
    expect(custom).toBe(opt ?? 'custom');
  });
});
