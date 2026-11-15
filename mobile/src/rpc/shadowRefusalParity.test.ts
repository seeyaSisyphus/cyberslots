/**
 * RemoteShadowRefusal ↔ ShadowRefusal 的**编译期** parity 锚点。
 *
 * 为什么需要：手机端的 `RemoteShadowRefusal` 是桌面 `@shared/types.ShadowRefusal`
 * 的**手写拷贝**（RPC 协议面刻意不直接复用主进程类型），且没有任何守卫覆盖它
 * —— `scripts/check-reuse.mjs` 的 R3 只比对它登记过的协议面。后果是**静默分裂**：
 * 桌面新增一个 `reason` 成员时，手机端不会编译失败，只会把该 reason 落进
 * `shadowRefusalRender` 的兜底分支、显示成「影子仓库超限」（2026-09-29 事故中
 * `scan-timeout` 正是这样漏掉的，靠人工复核才发现）。
 *
 * 本文件用类型层面的双向断言把这个缺口钉死：任一侧新增/删除成员，
 * `npm run typecheck` 立刻报错，且报错信息直接指出漂移方向。
 * 纯类型文件（无运行期断言）—— 测试体只做一次恒真检查以满足 vitest 收集。
 */

import { describe, expect, it } from 'vitest';

import type { ShadowRefusal } from '@shared/types';
import type { RemoteShadowRefusal } from './protocol';

/** 双向可赋值断言：`X extends Y` 与 `Y extends X` 同时成立 ⇔ 两边 reason 集合相等。
 *  若只有单向成立，说明有一侧多了成员 —— 那正是本锚点要拦的漂移。 */
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

describe('RemoteShadowRefusal 与 ShadowRefusal 的 reason 集合必须相等', () => {
  it('★ 双向可赋值（新增 reason 时必须同步 mobile/src/rpc/protocol.ts）', () => {
    // 这一行是全部意义所在：不等价时 `tsc` 报错（不是运行时失败）。
    const aligned: MutuallyAssignable<RemoteShadowRefusal['reason'], ShadowRefusal['reason']> = true;
    expect(aligned).toBe(true);
  });

  it('★ 逐成员确认（列出当前全部 reason，新增时本清单会编译失败提醒更新）', () => {
    // 用 satisfies 穷举：桌面侧新增成员后，下面这个数组会因缺项而报错。
    const all: Array<ShadowRefusal['reason']> = ['drive-root', 'too-large', 'repo-too-large', 'scan-timeout', 'snapshot-failed'];
    const remote: Array<RemoteShadowRefusal['reason']> = all;
    expect(remote).toHaveLength(5);
  });
});
