import { describe, expect, it } from 'vitest';
import { deriveTurnStatsViewModel } from './turnStatsViewModel';
import { fmtDurationShort } from './format';

describe('deriveTurnStatsViewModel', () => {
  it('归一 input + cached 并计算缓存率与输出 t/s 速率', () => {
    const vm = deriveTurnStatsViewModel({
      usage: { inputTokens: 8669, cachedInputTokens: 88320, outputTokens: 200 },
      outputDurationMs: 2000,
      durationMs: 12_300,
      turnCost: { cost: 0.42, currency: 'usd' },
      stoppedLabel: '已停止',
      includeCostInInline: true,
    });
    // omp/codex 原始语义归一：8669 + 88320 = 96989 -> 97k
    expect(vm.tokenParts).toEqual(['↑ 97k (91.1%)', '↓ 200', '100.0 t/s']);
    expect(vm.hintKind).toBe('tokens');
    expect(vm.inlineParts).toEqual(['↑ 97k (91.1%)', '↓ 200', '100.0 t/s', '12.3s', '$0.42']);
    expect(vm.metaParts).toEqual(['12.3s']);
  });

  it('t/s 在速率耗时 <= 500ms 时不渲染，无 input 时回退 contextUsed 且切 hintKind=ctx', () => {
    const vm = deriveTurnStatsViewModel({
      usage: { contextUsed: 4096, outputTokens: 50 },
      durationMs: 500,
      stoppedLabel: '已停止',
      formatDuration: fmtDurationShort,
    });
    expect(vm.tokenParts).toEqual(['↑ 4.1k', '↓ 50']);
    expect(vm.hintKind).toBe('ctx');
    expect(vm.metaParts).toEqual(['0.5s']);
  });

  it('用户中止把 stoppedLabel 放到行首，kimi approx 隐藏 token 只留用时与中止态', () => {
    const vm = deriveTurnStatsViewModel({
      engine: 'kimi',
      usage: { inputTokens: 1000, outputTokens: 100, contextUsed: 500, approx: true },
      durationMs: 3000,
      stopReason: 'cancelled',
      stoppedLabel: '已停止',
    });
    expect(vm.tokenParts).toEqual([]);
    expect(vm.hintKind).toBeUndefined();
    expect(vm.inlineParts).toEqual(['已停止', '3s']);
    expect(vm.metaParts).toEqual(['已停止', '3s']);
  });

  it('allowApproxContext=false 时 approx 模式下始终不展示 contextUsed', () => {
    const vm = deriveTurnStatsViewModel({
      engine: 'codex',
      usage: { contextUsed: 2048, approx: true },
      stoppedLabel: '已停止',
      allowApproxContext: false,
    });
    expect(vm.tokenParts).toEqual([]);
    expect(vm.hintKind).toBeUndefined();
  });

  it('outputDurationMs 与 apiDurationMs 均缺省时不得回退墙钟 durationMs 冒算 t/s（契约 412）', () => {
    const vm = deriveTurnStatsViewModel({
      usage: { inputTokens: 100, outputTokens: 200 },
      durationMs: 20_000,
      stoppedLabel: '已停止',
    });
    expect(vm.tokenParts).toEqual(['↑ 100', '↓ 200']);
    expect(vm.inlineParts).toEqual(['↑ 100', '↓ 200', '20s']);
  });

  it('outputDurationMs 缺省但 apiDurationMs > 500 时回退 apiDurationMs 计算 t/s', () => {
    const vm = deriveTurnStatsViewModel({
      usage: { inputTokens: 100, outputTokens: 200 },
      apiDurationMs: 4_000,
      durationMs: 20_000,
      stoppedLabel: '已停止',
    });
    expect(vm.tokenParts).toEqual(['↑ 100', '↓ 200', '50.0 t/s']);
  });

  it('outputDurationMs=0 时不回退 apiDurationMs 或 durationMs', () => {
    const vm = deriveTurnStatsViewModel({
      usage: { inputTokens: 100, outputTokens: 200 },
      outputDurationMs: 0,
      apiDurationMs: 4_000,
      durationMs: 20_000,
      stoppedLabel: '已停止',
    });
    expect(vm.tokenParts).toEqual(['↑ 100', '↓ 200']);
  });

  it('t/s 排除未计时下行 token 并拦截 Infinity 等非有限耗时', () => {
    // 1. apiDurationMs 路径排除全部 untimedOutputTokens（200 - 150 = 50 -> 50 / 2s = 25.0 t/s）
    const apiVm = deriveTurnStatsViewModel({
      usage: { inputTokens: 100, outputTokens: 200, untimedOutputTokens: 150 },
      apiDurationMs: 2_000,
      durationMs: 10_000,
      stoppedLabel: '已停止',
    });
    expect(apiVm.tokenParts).toEqual(['↑ 100', '↓ 200', '25.0 t/s']);

    // 2. outputDurationMs 路径只排除未计时的 subagent 子集（200 - 50 = 150 -> 150 / 2s = 75.0 t/s）
    const outVm = deriveTurnStatsViewModel({
      usage: {
        inputTokens: 100,
        outputTokens: 200,
        untimedOutputTokens: 120,
        untimedSubagentOutputTokens: 50,
      },
      outputDurationMs: 2_000,
      apiDurationMs: 4_000,
      durationMs: 10_000,
      stoppedLabel: '已停止',
    });
    expect(outVm.tokenParts).toEqual(['↑ 100', '↓ 200', '75.0 t/s']);

    // 3. Infinity rateMs 不渲染 t/s
    const infVm = deriveTurnStatsViewModel({
      usage: { inputTokens: 100, outputTokens: 200 },
      apiDurationMs: Number.POSITIVE_INFINITY,
      durationMs: 10_000,
      stoppedLabel: '已停止',
    });
    expect(infVm.tokenParts).toEqual(['↑ 100', '↓ 200']);
  });
});
