/**
 * pickResumeContextUsage 单测 —— resume 后补推上下文水位（P3 第十刀）。
 *
 * 事故锚点（2026-10-03「45.15M 已超出 1M 窗口」）：只能吃 message 行的 tokens，
 * 严禁回落到会话累计计费字段。判定的三条硬语义：
 *   · 遇 completed 压缩即停（旧上下文绝不贴回环上）；
 *   · 非 completed 压缩不停车（failed 压缩下旧上下文原样保留）；
 *   · 零输出 assistant（夭折）跳过，继续找更旧一条。
 */
import { describe, expect, it } from 'vitest';

import { pickResumeContextUsage } from './opencodeResumeUsage';

const assistant = (tokens: Record<string, unknown>) => ({ type: 'assistant', tokens });

describe('pickResumeContextUsage', () => {
  it('命中最近一条 assistant：used = 五桶之和，tokens 原样返回', () => {
    const picked = pickResumeContextUsage([
      assistant({ input: 100, output: 20, reasoning: 5, cache: { read: 7, write: 3 } }),
    ]);
    expect(picked).toEqual({
      kind: 'hit',
      tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 7, cacheWrite: 3 },
      used: 135,
    });
  });

  it('★ 最近一次 completed 压缩之后没有 assistant → 压缩边界即停，不贴旧水位', () => {
    // 列表是 newest-first：首行就是压缩边界 ⇒ 边界之后的 assistant 不存在。
    const picked = pickResumeContextUsage([
      { type: 'compaction', status: 'completed' },
      assistant({ input: 100, output: 5 }),
    ]);
    expect(picked.kind).toBe('stopped-at-compaction');
  });

  it('★ 非 completed 压缩（running/failed）不停车：继续取压缩后的 assistant', () => {
    for (const status of ['running', 'failed']) {
      const picked = pickResumeContextUsage([
        { type: 'compaction', status },
        assistant({ input: 50, output: 5 }),
      ]);
      expect(picked.kind).toBe('hit');
      if (picked.kind === 'hit') expect(picked.used).toBe(55);
    }
  });

  it('★ 零输出（夭折）assistant 跳过，取更旧一条（与 TUI 的已标注分叉）', () => {
    const picked = pickResumeContextUsage([
      assistant({ input: 30, output: 0 }),
      assistant({ input: 200, output: 10 }),
    ]);
    expect(picked.kind).toBe('hit');
    if (picked.kind === 'hit') expect(picked.used).toBe(210);
  });

  it('无可用行 / 全零水位 / 非 assistant → none（不发帧，绝不编造）', () => {
    expect(pickResumeContextUsage([]).kind).toBe('none');
    expect(pickResumeContextUsage([assistant({ input: 0, output: 0 })]).kind).toBe('none');
    expect(pickResumeContextUsage([{ type: 'user', tokens: { input: 9 } }]).kind).toBe('none');
    expect(pickResumeContextUsage([{ type: 'assistant' }]).kind).toBe('none');
  });
});
