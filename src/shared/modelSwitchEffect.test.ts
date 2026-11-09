/**
 * modelSwitchEffect — 切模型生效方式单一真源的自检。
 *
 * 这条用例是**契约 311 的机器化锚点**：它把「哪些引擎热切」钉死在共享表上，
 * 并把「未知引擎保守兜底」显式化。渲染层（桌面 `SettingEffectToast` / 手机端
 * `SessionToolbar`）必须只消费本表，不得再就地硬编码引擎名列表 —— 那一半断言在
 * `src/renderer/src/components/SettingEffectToast.engineCopy.test.tsx`（源码扫描）。
 */
import { describe, expect, it } from 'vitest';

import { MODEL_SWITCH_EFFECT, modelSwitchEffect, modelSwitchIsHot } from './modelSwitchEffect';
import { ENGINE_LABELS, type EngineId } from './types';

const ENGINES = Object.keys(ENGINE_LABELS) as EngineId[];

describe('modelSwitchEffect · 逐引擎生效方式', () => {
  it('★ 表覆盖全部引擎（新引擎漏填 = 这里红；编译期由 Record<EngineId,…> 兜底）', () => {
    expect(Object.keys(MODEL_SWITCH_EFFECT).sort()).toEqual([...ENGINES].sort());
  });

  it('★ 热切引擎清单与适配器实现一致（claude / kimi / omp / pi）', () => {
    // omp 的 `set_model` 是会话级 RPC 请求（有回执、立即刷新目录与上下文水位）
    // → hot（见 MODEL_SWITCH_EFFECT 的同款注释）。pi 同理（1.4.0 默认 persist:false）。
    const hot = ENGINES.filter((e) => MODEL_SWITCH_EFFECT[e] === 'hot');
    expect(hot.sort()).toEqual(['antigravity', 'claude', 'kimi', 'omp', 'pi', 'qoder']);
  });

  it('★ dsh 保守登记 next-turn（有 selectModel 端点，但生效条件受限、失败不阻断）', () => {
    expect(MODEL_SWITCH_EFFECT.dsh).toBe('next-turn');
    expect(modelSwitchIsHot('dsh')).toBe(false);
  });

  it('★ 未知引擎 / 空值一律 next-turn（绝不谎报「已热切」）', () => {
    expect(modelSwitchEffect(undefined)).toBe('next-turn');
    expect(modelSwitchEffect('')).toBe('next-turn');
    expect(modelSwitchEffect('brand-new-engine')).toBe('next-turn');
    expect(modelSwitchIsHot('brand-new-engine')).toBe(false);
  });

  it('★ 两态穷举：每个引擎取值都是 hot 或 next-turn（无第三种、无缺省空洞）', () => {
    for (const e of ENGINES) {
      expect(['hot', 'next-turn'], e).toContain(MODEL_SWITCH_EFFECT[e]);
    }
  });
});
