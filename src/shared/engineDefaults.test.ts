import { describe, expect, it } from 'vitest';

import { mergeEngineDefaultsPatch } from './engineDefaults';

/**
 * 「手机端改引擎默认模型/思考深度设置失败」的根因回归：
 * 手机端曾用 `modelId: x || undefined` 表达「跟随引擎默认」，undefined 键在
 * JSON.stringify 时被丢弃，服务端把它当「未提供」保留旧值 → UI 乐观更新后回弹。
 */
describe('mergeEngineDefaultsPatch — 引擎默认配置的显式清空语义', () => {
  it('未提供的字段保持原值，且不影响其它引擎', () => {
    const cur = { codex: { modelId: 'x', effort: 'ultra' }, kimi: { modelId: 'k' } };
    expect(mergeEngineDefaultsPatch(cur, { codex: { effort: 'high' } })).toEqual({
      codex: { modelId: 'x', effort: 'high' },
      kimi: { modelId: 'k' },
    });
  });

  it('空串 / null / 纯空白串 = 显式清空该字段', () => {
    const cur = { codex: { modelId: 'x', effort: 'ultra', systemPrompt: 'sys' } };
    expect(mergeEngineDefaultsPatch(cur, { codex: { modelId: '' } })).toEqual({
      codex: { effort: 'ultra', systemPrompt: 'sys' },
    });
    expect(mergeEngineDefaultsPatch(cur, { codex: { effort: null } })).toEqual({
      codex: { modelId: 'x', systemPrompt: 'sys' },
    });
    expect(mergeEngineDefaultsPatch(cur, { codex: { systemPrompt: '   ' } })).toEqual({
      codex: { modelId: 'x', effort: 'ultra' },
    });
  });

  it('字段键整体缺失（JSON 丢弃 undefined 后的 wire 形态）不改任何东西', () => {
    const cur = { codex: { modelId: 'x', effort: 'ultra' } };
    expect(mergeEngineDefaultsPatch(cur, { codex: {} })).toEqual(cur);
  });

  it('条目清空后整条移除；全空回 undefined', () => {
    expect(mergeEngineDefaultsPatch({ codex: { modelId: 'x' } }, { codex: { modelId: '' } })).toBeUndefined();
    expect(
      mergeEngineDefaultsPatch({ codex: { modelId: 'x' }, kimi: { modelId: 'k' } }, { codex: { modelId: '' } }),
    ).toEqual({ kimi: { modelId: 'k' } });
  });

  it('非法引擎 id / 非对象条目被忽略，超长字段截断', () => {
    const cur = { codex: { modelId: 'x' } };
    expect(mergeEngineDefaultsPatch(cur, { gemini: { modelId: 'g' }, kimi: 'nope' })).toEqual(cur);
    expect(mergeEngineDefaultsPatch(undefined, { codex: { modelId: 'y'.repeat(300) } })).toEqual({
      codex: { modelId: 'y'.repeat(200) },
    });
  });

  it('非法 patch 保持原值（不整表清空）', () => {
    const cur = { codex: { modelId: 'x' } };
    expect(mergeEngineDefaultsPatch(cur, null)).toEqual(cur);
    expect(mergeEngineDefaultsPatch(cur, [])).toEqual(cur);
    expect(mergeEngineDefaultsPatch(cur, 'nope')).toEqual(cur);
    expect(mergeEngineDefaultsPatch(undefined, null)).toBeUndefined();
  });
});
