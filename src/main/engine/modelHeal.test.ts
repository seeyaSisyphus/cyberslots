/**
 * 模型失效自愈的纯判据（2026-10-17 实机事故）。
 *
 * 事故：`models.yml` 改过后 9 个 omp 会话的 `modelId` 变成不存在的 slug，
 * 引擎启动时 `Model "…" not found` → exit 1，ACP 层只报 `ACP connection closed`，
 * 会话永久打不开。自愈判据必须**只认引擎原文**、回退顺序必须**可预测**——
 * 猜错一个 slug 会把「打不开」变成「打开成别的模型」，两者都难受。
 */
import { describe, expect, it } from 'vitest';

import { isModelNotFoundError, pickReplacementModel } from './modelHeal';

describe('isModelNotFoundError — 只认引擎原文', () => {
  it('★ 命中 omp 的原文（模型已下线的唯一判据）', () => {
    expect(
      isModelNotFoundError(
        'Model "wb/global:deepseek-v4.1-flash" not found. Run "omp models" to see available models.',
      ),
    ).toBe(true);
  });

  it('其它失败不认（握手 / 鉴权 / 无关文本）', () => {
    expect(isModelNotFoundError('ACP connection closed')).toBe(false);
    expect(isModelNotFoundError('401 unauthorized')).toBe(false);
    expect(isModelNotFoundError('Model "x" rejected by provider')).toBe(false);
  });
});

describe('pickReplacementModel — 回退顺序', () => {
  const slugs = ['wb/deepseek-flash', 'wb/g:deepseek-flash', 'wb/glm-5.3'];

  it('★ 优先引擎默认（且必须在目录里）', () => {
    expect(pickReplacementModel('wb/old', 'wb/glm-5.3', slugs)).toBe('wb/glm-5.3');
  });

  it('默认缺失或不在目录 → 目录首项', () => {
    expect(pickReplacementModel('wb/old', undefined, slugs)).toBe('wb/deepseek-flash');
    expect(pickReplacementModel('wb/old', 'wb/gone', slugs)).toBe('wb/deepseek-flash');
  });

  it('★ 绝不选回当前（失效）值', () => {
    // 默认与目录首项恰好等于当前值时，必须跳到下一个可用项。
    expect(pickReplacementModel('wb/glm-5.3', 'wb/glm-5.3', slugs)).toBe('wb/deepseek-flash');
  });

  it('目录为空 → undefined（不自愈，由调用方照常报失败）', () => {
    expect(pickReplacementModel('wb/old', 'wb/x', [])).toBeUndefined();
  });
});
