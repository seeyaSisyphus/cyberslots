/**
 * sidechat 共享件单测：隔离形态钉板 + 双端消费点源码断言。
 *
 * 全引擎已取消 sidechat 只读限制（全部落 `none`，继承父会话权限并可在输入框内切换）：
 *  - `sidechatIsolation` 判**路由**（当前全引擎 `none`）；
 *  - `sidechatNeedsGuard` 判**拼文**（当前全引擎 `false`）；
 *  - `SIDECHAT_GUARD` 保留供历史落盘消息加载期剥离（契约 309）。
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

describe('sidechatIsolation（引擎级隔离态，当前全引擎 none）', () => {
  it('★ 全部内置引擎统一无只读隔离（none），不再强切 plan 或注入护栏', () => {
    for (const engine of ['codex', 'kimi', 'opencode', 'claude', 'antigravity', 'dsh', 'omp', 'pi'] as const) {
      expect(sidechatIsolation(engine), engine).toBe('none');
      expect(sidechatNeedsGuard(engine), engine).toBe(false);
    }
    expect(sidechatIsolation(undefined)).toBe('none');
    expect(sidechatIsolation('newbie')).toBe('none');
    expect(sidechatNeedsGuard('newbie')).toBe(false);
  });

  it('★ SIDECHAT_GUARD 常量仍非空保留，供历史落盘消息加载期剥离', () => {
    expect(SIDECHAT_GUARD.length).toBeGreaterThan(0);
    expect(SIDECHAT_GUARD).toContain('只读');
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
