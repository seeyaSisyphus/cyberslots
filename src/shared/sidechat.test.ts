/**
 * sidechat 共享件单测：隔离形态三态钉板 + 双端消费点源码断言。
 *
 * 两个谓词分工（guard 态刻意重叠，不得互并）：
 *  - `sidechatIsolation` 判**路由**（plan / guard / none）；
 *  - `sidechatNeedsGuard` 判**拼文**（发送侧是否前置 `SIDECHAT_GUARD`）。
 * `none` 组（claude / dsh / omp / antigravity）是已登记的隔离缺口（既不进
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
    // （`applySidechatDefaults`）。e5dc05cf 起渲染层不再自行判路由。
    '/src/main/engine/SessionManager.ts',
    '/src/main/remote/rpcHandler.ts',
    '/src/renderer/src/components/SideChatPanel.tsx',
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

  it('★ 负样本：dsh / omp / antigravity / undefined = none（已登记缺口，不得静默改判）', () => {
    for (const engine of ['dsh', 'omp', 'antigravity'] as const) {
      expect(sidechatIsolation(engine), engine).toBe('none');
    }
    expect(sidechatIsolation(undefined)).toBe('none');
    expect(sidechatIsolation('newbie')).toBe('none');
  });

  it('★ 两谓词口径对账：guard 态必须同时判需要拼文；plan/none 态不拼', () => {
    expect(sidechatNeedsGuard('kimi')).toBe(true);
    expect(sidechatNeedsGuard('opencode')).toBe(true);
    for (const engine of ['codex', 'dsh', 'omp', 'antigravity', 'newbie'] as const) {
      expect(sidechatNeedsGuard(engine), engine).toBe(false);
    }
    expect(SIDECHAT_GUARD.length).toBeGreaterThan(0);
  });
});

describe('双端消费点源码断言（保留的 4 处源码断言之一）', () => {
  it('★ 主进程 SessionManager 判路由调用 sidechatIsolation（改回硬编码即红）', () => {
    // 「路由」谓词的真实消费点：e5dc05cf 把 plan 隔离收口到分支创建期
    // （`SessionManager.applySidechatDefaults`）。chatStore / rpcHandler 不再自行判
    // 路由 —— 断言跟着搬，避免钉住已删除的旧消费点（那是假红，不是护栏）。
    expect(Object.keys(SIDECHAT_CONSUMERS).length, '?raw 源码导入失败').toBe(3);
    for (const rel of ['/src/main/engine/SessionManager.ts']) {
      const src = SIDECHAT_CONSUMERS[rel];
      if (src === undefined) throw new Error(`?raw 源码导入失败：${rel}`);
      expect(src, `${rel} 未调用 sidechatIsolation`).toContain('sidechatIsolation(');
      // 可失败性自检：换掉调用名后同一判据必须不再命中（证明断言不是恒真）。
      expect(src.replaceAll('sidechatIsolation(', 'legacySidechatMode('), '可失败性自检失效').not.toContain(
        'sidechatIsolation(',
      );
    }
  });

  it('★ 桌面 SideChatPanel 与主进程 rpcHandler 都调用 sidechatNeedsGuard（改回硬编码即红）', () => {
    // 「拼文」谓词的两个真实消费点：桌面输入框前置拼 guard；主进程发送前
    // 前置拼 guard（手机端同走该链路）。任一改回 `engine === 'kimi' ||
    // engine === 'opencode'` 硬编码，本条即红。
    for (const rel of ['/src/renderer/src/components/SideChatPanel.tsx', '/src/main/remote/rpcHandler.ts']) {
      const src = SIDECHAT_CONSUMERS[rel];
      if (src === undefined) throw new Error(`?raw 源码导入失败：${rel}`);
      expect(src, `${rel} 未调用 sidechatNeedsGuard`).toContain('sidechatNeedsGuard(');
      // 可失败性自检：换掉调用名后同一判据必须不再命中（证明断言不是恒真）。
      expect(src.replaceAll('sidechatNeedsGuard(', 'legacyNeedsGuard('), '可失败性自检失效').not.toContain(
        'sidechatNeedsGuard(',
      );
    }
  });
});
