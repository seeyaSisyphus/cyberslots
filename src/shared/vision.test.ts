/**
 * vision 共享纯函数单测：baseUrl 归一、模型名单匹配、运行时判定。
 */

import { describe, expect, it } from 'vitest';
import { defaultVisionSettings, effectiveVisionDeadlineMs, isVisionTarget, matchVisionModel, normalizeVisionBaseUrl } from './vision';

describe('normalizeVisionBaseUrl', () => {
  it('保留已带 /v1 的地址', () => {
    expect(normalizeVisionBaseUrl('https://api.minimaxi.com/v1')).toBe('https://api.minimaxi.com/v1');
  });

  it('缺 /v1 自动补齐，去尾部斜杠', () => {
    expect(normalizeVisionBaseUrl('https://api.minimaxi.com/')).toBe('https://api.minimaxi.com/v1');
    expect(normalizeVisionBaseUrl('https://gateway.example.com')).toBe('https://gateway.example.com/v1');
  });

  it('空串返回空（不写死任何默认端点，调用方报「未配置」）', () => {
    expect(normalizeVisionBaseUrl('')).toBe('');
    expect(normalizeVisionBaseUrl('  ')).toBe('');
  });
});

describe('defaultVisionSettings', () => {
  it('不写死厂商：baseUrl/model 默认为空，必须由用户显式配置', () => {
    const d = defaultVisionSettings();
    expect(d.baseUrl).toBe('');
    expect(d.model).toBe('');
    expect(d.enabled).toBe(false);
  });

  it('带宽/压缩/并发默认值与上限范围', () => {
    const d = defaultVisionSettings();
    expect(d.maxTokens).toBe(8192);
    expect(d.maxSide).toBe(2048);
    expect(d.maxConcurrent).toBe(2);
    expect(d.timeoutMs).toBe(30_000);
    // 发送等待上限默认必须 ≥ 2×timeoutMs（单次超时 + 重试 1 次的完整重试链），
    // 否则重试还没跑完就被 deadline 降级 —— 默认值自相矛盾的历史 bug。
    expect(d.deadlineMs).toBe(90_000);
    expect(d.deadlineMs).toBeGreaterThanOrEqual(d.timeoutMs * 2);
  });
});

describe('effectiveVisionDeadlineMs', () => {
  it('生效值 = max(deadlineMs, 2×timeoutMs)，抬底保证重试链跑完', () => {
    expect(effectiveVisionDeadlineMs({ deadlineMs: 90_000, timeoutMs: 30_000 })).toBe(90_000);
    expect(effectiveVisionDeadlineMs({ deadlineMs: 45_000, timeoutMs: 30_000 })).toBe(60_000);
    expect(effectiveVisionDeadlineMs({ deadlineMs: 10_000, timeoutMs: 60_000 })).toBe(120_000);
  });
});

describe('matchVisionModel', () => {
  it('无通配按子串包含匹配（大小写不敏感）', () => {
    expect(matchVisionModel('deepseek-v4-flash', 'deepseek-v4-flash')).toBe(true);
    expect(matchVisionModel('DEEPSEEK-V4', 'deepseek-v4-flash')).toBe(true);
    expect(matchVisionModel('minimax', 'MiniMax-M3')).toBe(true);
    expect(matchVisionModel('k3', 'deepseek-v4-flash')).toBe(false);
  });

  it('* 通配整段匹配', () => {
    expect(matchVisionModel('deepseek-v4-*', 'deepseek-v4-flash')).toBe(true);
    expect(matchVisionModel('deepseek-v4-*', 'deepseek-v4-pro')).toBe(true);
    expect(matchVisionModel('*', 'anything')).toBe(true);
    expect(matchVisionModel('deepseek-*', 'glm-4-flash')).toBe(false);
  });

  it('providerID 前缀不参与匹配（opencode/omp/kimi 类 gateway/deepseek-v4）', () => {
    expect(matchVisionModel('deepseek-*', 'gateway/deepseek-v4')).toBe(true);
    expect(matchVisionModel('deepseek-*', 'trae/DeepSeek-V4-Flash')).toBe(true);
    expect(matchVisionModel('glm-*', 'trae/glm-5.2')).toBe(true);
    expect(matchVisionModel('deepseek-*', 'kimi/k3-256k')).toBe(false);
    expect(matchVisionModel('glm-*', 'google-antigravity/claude-opus-4-6')).toBe(false);
  });

  it('无通配对带前缀 ID 裸名子串同样命中', () => {
    expect(matchVisionModel('k3', 'kimi/k3-256k')).toBe(true);
    expect(matchVisionModel('deepseek-chat', 'deepseek/deepseek-chat')).toBe(true);
  });

  it('空模式或空模型永不命中', () => {
    expect(matchVisionModel('', 'deepseek-v4-flash')).toBe(false);
    expect(matchVisionModel('deepseek', '')).toBe(false);
    expect(matchVisionModel('  ', 'deepseek')).toBe(false);
  });
});

describe('isVisionTarget', () => {
  const cfg = defaultVisionSettings();

  it('总开关关 = 一律不生效', () => {
    expect(isVisionTarget(cfg, 'codex', 'deepseek-v4-flash')).toBe(false);
  });

  it('开关开 + 空名单 = 该引擎全部模型生效', () => {
    const on = { ...cfg, enabled: true };
    expect(isVisionTarget(on, 'codex', 'deepseek-v4-flash')).toBe(true);
    expect(isVisionTarget(on, 'claude', 'deepseek-v4-flash')).toBe(true);
    expect(isVisionTarget(on, 'omp', 'any-model')).toBe(true);
  });

  it('未配置的引擎不生效（antigravity 天然排除）', () => {
    const on = { ...cfg, enabled: true };
    expect(isVisionTarget(on, 'antigravity', 'deepseek-v4-flash')).toBe(false);
    expect(isVisionTarget(on, 'kimi', 'kimi-k3')).toBe(false);
  });

  it('模型名单命中才生效，未命中原样透传', () => {
    const on = {
      ...cfg,
      enabled: true,
      targets: [{ engine: 'codex' as const, models: ['deepseek-v4-*'], onError: 'note' as const }],
    };
    expect(isVisionTarget(on, 'codex', 'deepseek-v4-flash')).toBe(true);
    expect(isVisionTarget(on, 'codex', 'gpt-4o')).toBe(false);
  });

  it('带 provider 前缀的模型 ID 命中通配名单（opencode 实测场景）', () => {
    const on = {
      ...cfg,
      enabled: true,
      targets: [
        { engine: 'opencode' as const, models: ['deepseek-*'], onError: 'note' as const },
        { engine: 'omp' as const, models: ['glm-*'], onError: 'note' as const },
      ],
    };
    expect(isVisionTarget(on, 'opencode', 'gateway/deepseek-v4')).toBe(true);
    expect(isVisionTarget(on, 'omp', 'trae/glm-5.2')).toBe(true);
    expect(isVisionTarget(on, 'opencode', 'gateway/glm-5.2')).toBe(false);
  });
});
