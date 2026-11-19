/**
 * sidechat 共享件单测：隔离形态三态钉板 + 双端消费点源码断言。
 *
 * 两个谓词分工（guard 态刻意重叠，不得互并）：
 *  - `sidechatIsolation` 判**路由**（plan / guard / none）；
 *  - `sidechatNeedsGuard` 判**拼文**（发送侧是否前置 `SIDECHAT_GUARD`）。
 * `none` 组（claude / dsh / omp）是已登记的隔离缺口（既不进
 * plan 也不挂 guard），收紧属行为变更、需产品裁决 —— 本测试只把现状逐字钉死。
 */
import { describe, expect, it } from 'vitest';

import { SIDECHAT_GUARD, sidechatIsolation, sidechatNeedsGuard } from './sidechat';

/** 双端消费点源码（`?raw` 导入）。shared 纯净性门禁禁止 node:fs，故走 vitest/Vite 的
 *  `import.meta.glob`；类型由本文件的 `@ts-expect-error` 局部说明（vite/client 类型
 *  不在 tsconfig.node 的 `types` 里，但运行时由 vitest 提供）。 */
// @ts-expect-error vite/client 类型不在 tsconfig.node 的 types 中；vitest 运行时提供 import.meta.glob
const SIDECHAT_CONSUMERS = import.meta.glob(
  [
    // 路由（plan/guard/none）的唯一判点：分支创建期在主进程收口
    // （`SessionManager` 委托 `applySidechatSessionDefaults`）。
    '/src/main/engine/SessionManager.ts',
    '/src/main/engine/session/sessionRuntimeFacadeHelpers.ts',
    // 拼文（SIDECHAT_GUARD）的唯一判点：Phase 2 起桌面与手机端统一在
    // 主进程 `SessionDispatchAppService` 前置（渲染层与 RPC 壳不再重复拼文）。
    '/src/main/app/sessionDispatch.ts',
  ],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

describe('sidechatIsolation（引擎级三态，判路由）', () => {
  it('★ codex = plan（分支以 plan 模式硬隔离）', () => {
    expect(sidechatIsolation('codex')).toBe('plan');
  });

  it('★ kimi / opencode = guard（无只读沙箱，靠逐条消息前置护栏）', () => {
    expect(sidechatIsolation('kimi')).toBe('guard');
    expect(sidechatIsolation('opencode')).toBe('guard');
  });

  it('★ 负样本：dsh / omp / undefined = none（已登记缺口，不得静默改判）', () => {
    for (const engine of ['dsh', 'omp'] as const) {
      expect(sidechatIsolation(engine), engine).toBe('none');
    }
    expect(sidechatIsolation(undefined)).toBe('none');
    expect(sidechatIsolation('newbie')).toBe('none');
  });

  it('★ 两谓词口径对账：guard 态必须同时判需要拼文；plan/none 态不拼', () => {
    expect(sidechatNeedsGuard('kimi')).toBe(true);
    expect(sidechatNeedsGuard('opencode')).toBe(true);
    for (const engine of ['codex', 'dsh', 'omp', 'newbie'] as const) {
      expect(sidechatNeedsGuard(engine), engine).toBe(false);
    }
    expect(SIDECHAT_GUARD.length).toBeGreaterThan(0);
  });
});

describe('双端消费点源码断言（保留的 4 处源码断言之一）', () => {
  it('★ 主进程 SessionManager 判路由委托到 sidechatIsolation（改回硬编码即红）', () => {
    // 「路由」谓词的真实消费点：分支创建期经 `SessionManager` 委托
    // `applySidechatSessionDefaults` 调用 `sidechatIsolation` 收口。
    expect(Object.keys(SIDECHAT_CONSUMERS).length, '?raw 源码导入失败').toBe(3);
    const managerSrc = SIDECHAT_CONSUMERS['/src/main/engine/SessionManager.ts'];
    if (managerSrc === undefined) throw new Error('?raw 源码导入失败：/src/main/engine/SessionManager.ts');
    expect(managerSrc, 'SessionManager 未委托 applySidechatSessionDefaults').toContain('applySidechatSessionDefaults(');

    const helperRel = '/src/main/engine/session/sessionRuntimeFacadeHelpers.ts';
    const src = SIDECHAT_CONSUMERS[helperRel];
    if (src === undefined) throw new Error(`?raw 源码导入失败：${helperRel}`);
    expect(src, `${helperRel} 未调用 sidechatIsolation`).toContain('sidechatIsolation(');
    // 可失败性自检：换掉调用名后同一判据必须不再命中（证明断言不是恒真）。
    expect(src.replaceAll('sidechatIsolation(', 'legacySidechatMode('), '可失败性自检失效').not.toContain(
      'sidechatIsolation(',
    );
  });

  it('★ 主进程统一分发入口 sessionDispatch 调用 sidechatNeedsGuard（改回硬编码即红）', () => {
    // 「拼文」谓词的唯一真实消费点：桌面与手机端发送统一经由 `SessionDispatchAppService`
    // 在发送前前置 `SIDECHAT_GUARD`。若改回 `engine === 'kimi' || engine === 'opencode'`
    // 硬编码，本条即红。
    const rel = '/src/main/app/sessionDispatch.ts';
    const src = SIDECHAT_CONSUMERS[rel];
    if (src === undefined) throw new Error(`?raw 源码导入失败：${rel}`);
    expect(src, `${rel} 未调用 sidechatNeedsGuard`).toContain('sidechatNeedsGuard(');
    // 可失败性自检：换掉调用名后同一判据必须不再命中（证明断言不是恒真）。
    expect(src.replaceAll('sidechatNeedsGuard(', 'legacyNeedsGuard('), '可失败性自检失效').not.toContain(
      'sidechatNeedsGuard(',
    );
  });
});
