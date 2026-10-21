/**
 * 验收 7 的**可自动验证半边**：`compat-audit` 指纹对账。
 *
 * 方案的验收 7 原文是「7 引擎各一轮冒烟后，`compat-audit.jsonl` 无新增未登记
 * rejected-method 指纹」—— 真机冒烟需要引擎凭据与配额，本环境无法执行。
 * 但它**依赖的前提**可以机械验证，且那才是本任务会引入回归的地方：
 *
 *   · 本任务新增的**唯一**审计写入点是 `engineCapabilityAudit` 的
 *     `capability-decl-drift:*` 指纹（在声明↔实况不一致时落账）；
 *   · 若声明与实况一致（本仓现状），该指纹**永不产生** → 对 7 引擎冒烟零增量。
 *
 * 故这里断言：对**全部 7 引擎的真实适配器实例**跑一遍能力审计，产出的违规为 0
 * （即不写任何 `capability-decl-drift` 指纹）。这等价于「冒烟不会因本任务多出
 * 未登记 rejected-method 指纹」。
 *
 * 另一半（真机冒烟本身）在汇报中如实标注为**未验证**，不假装已过。
 */

import { describe, expect, it } from 'vitest';

import { auditAdapterCapabilities, VERSION_GATED } from '../src/main/engine/engineCapabilityAudit';
import { ENGINE_CAPABILITIES } from '../src/shared/engineCapabilities';
import { buildStubAdapters } from './stubAdapters';
import type { EngineId } from '@shared/types';

/** 引擎清单**从声明表派生**（防手写清单漏引擎时本文件静默跳过它 —— `test/` 不在
 *  任何 tsconfig include，编译期穷举在测试面不触发）。
 *
 */
const ENGINES = Object.keys(ENGINE_CAPABILITIES) as EngineId[];

describe('验收 7 · compat-audit 指纹零增量（可自动验证半边）', () => {
  it('★ 7 引擎实例跑能力审计 → 零违规（即不写任何 capability-decl-drift 指纹）', () => {
    const stubs = buildStubAdapters();
    const recorded: string[] = [];
    const notified: string[] = [];
    for (const engine of ENGINES) {
      auditAdapterCapabilities(engine, stubs[engine]!(), {
        record: (e, kind, detail) => recorded.push(`${e}|${kind}|${detail}`),
        notify: (title) => notified.push(title),
        seen: () => false, // 关掉去重，确保「本该报的」不会被掩盖
        markSeen: () => undefined,
      });
    }
    expect(recorded, `本任务会新增审计指纹：\n${recorded.join('\n')}`).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('★ 审计的**唯一**写入点是声明漂移指纹（无其它 compatAudit.record 调用）', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/main/engine/engineCapabilityAudit.ts', 'utf8');
    const calls = src.match(/compatAudit\.record\(|record\(f\.engine/g) ?? [];
    // 允许「取默认 record」+「唯一一次调用」两种形态各一处。
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(src).toMatch(/capability-decl-drift/);
  });

  it('★ 版本门引擎（claude/antigravity）不因「native 无实现」误报', () => {
    // 这两家的 adapter 会在旧 CLI 下主动摘方法 —— 审计必须知道这是预期降级。
    expect(VERSION_GATED.has('claude')).toBe(true);
    expect(VERSION_GATED.has('antigravity')).toBe(true);
    const stubs = buildStubAdapters();
    const recorded: string[] = [];
    for (const engine of ['claude', 'antigravity'] as const) {
      const a = stubs[engine]();
      // 模拟版本门：摘掉 goal 相关方法。
      const rec = a as unknown as Record<string, unknown>;
      rec.setGoal = undefined;
      rec.controlGoal = undefined;
      auditAdapterCapabilities(engine, a, {
        record: (e, k, d) => recorded.push(`${e}|${k}|${d}`),
        seen: () => false,
        markSeen: () => undefined,
      });
    }
    expect(recorded, recorded.join('\n')).toEqual([]);
  });
});
