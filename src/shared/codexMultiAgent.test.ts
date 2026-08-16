import { describe, expect, it } from 'vitest';
import { normalizeCodexMultiAgentVersion, resolveCodexMultiAgentVersion } from './codexMultiAgent';
import type { CodexMultiAgentVersion } from './types';

const base = { config: {}, modelId: '', catalogModels: [] };

describe('resolveCodexMultiAgentVersion', () => {
  it('默认 v1（codex Collab feature 默认开）', () => {
    expect(resolveCodexMultiAgentVersion(base)).toBe('v1');
  });

  it('features.multi_agent_v2=true 强开 v2，压过模型声明与会话粘性', () => {
    expect(resolveCodexMultiAgentVersion({
      config: { multiAgentV2: true, agentsEnabled: false },
      modelId: 'm',
      catalogModels: [{ slug: 'm', multiAgentVersion: 'v1' }],
      sessionVersion: 'off',
    })).toBe('v2');
  });

  it('agents.enabled=false 关闭，压过模型 v2', () => {
    expect(resolveCodexMultiAgentVersion({
      config: { agentsEnabled: false },
      modelId: 'm',
      catalogModels: [{ slug: 'm', multiAgentVersion: 'v2' }],
    })).toBe('off');
  });

  it('会话粘性优先于模型声明', () => {
    const sessionVersion: CodexMultiAgentVersion = 'v2';
    expect(resolveCodexMultiAgentVersion({
      config: {},
      modelId: 'm',
      catalogModels: [{ slug: 'm', multiAgentVersion: 'v1' }],
      sessionVersion,
    })).toBe('v2');
  });

  it('模型目录声明 v2/v1/off 分别生效', () => {
    for (const mav of ['v2', 'v1', 'off'] as const) {
      expect(resolveCodexMultiAgentVersion({
        config: {},
        modelId: 'm',
        catalogModels: [{ slug: 'm', multiAgentVersion: mav }],
      })).toBe(mav);
    }
  });

  it('features.multi_agent=false 且无模型声明 → off', () => {
    expect(resolveCodexMultiAgentVersion({ config: { multiAgent: false } })).toBe('off');
  });

  it('normalizeCodexMultiAgentVersion 归一化大小写与 disabled 别名', () => {
    expect(normalizeCodexMultiAgentVersion('V2')).toBe('v2');
    expect(normalizeCodexMultiAgentVersion('v1')).toBe('v1');
    expect(normalizeCodexMultiAgentVersion('disabled')).toBe('off');
    expect(normalizeCodexMultiAgentVersion('off')).toBe('off');
    expect(normalizeCodexMultiAgentVersion('future')).toBeUndefined();
    expect(normalizeCodexMultiAgentVersion(2)).toBeUndefined();
  });
});
