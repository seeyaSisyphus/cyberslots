/**
 * rpcClientMock ↔ 真实 RpcClient 的**公开面 parity** 守卫。
 *
 * 替身存在的理由是把 37 份逐字节重复的工厂收敛成一份（见 rpcClientMock.ts 头注）。
 * 但一份**没有校验**的替身只是把漂移源从 37 个变成一个 —— 真实类加一个公开成员时
 * 没有任何机制提醒同步它。本文件就是那个机制：从 `mobile/src/rpc/client.ts` 抽出
 * 公开面，断言替身一个不缺。
 *
 * 为什么在源码上抽而不是运行期反射：TS 的 `private` 是**编译期**概念，emit 后与
 * 公开字段毫无差别，反射会把 21 个内部字段/私有方法一并算进来。抽源码能干净地
 * 区分（`private`/`protected`/`#` 前缀一律跳过）。
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { RpcClientMockClass } from './rpcClientMock';

const SRC = 'mobile/src/rpc/client.ts';

/** 抽 `export class RpcClient` 类体的公开成员名（内部成员一律跳过）。 */
function realPublicMembers(): string[] {
  const lines = readFileSync(SRC, 'utf8').split('\n');
  const start = lines.findIndex((l) => /^export class RpcClient\b/.test(l));
  expect(start, `未找到 export class RpcClient（${SRC} 改名或移走了？）`).toBeGreaterThan(-1);
  // 类体结束 = 其后第一个顶格 `}`（类体内不可能出现顶格花括号）。
  const end = lines.findIndex((l, i) => i > start && l === '}');
  expect(end, '未找到类体结束的顶格 `}`').toBeGreaterThan(start);

  const out: string[] = [];
  for (const line of lines.slice(start + 1, end)) {
    // 终止符含 `<`：真实 `call` 是泛型方法（`call<T = unknown>(…)`）。
    const m = /^ {2}(private |protected |#)?(?:readonly )?(?:async )?([A-Za-z_$][\w$]*)\s*[(=:?<]/.exec(line);
    if (!m || m[2] === 'constructor' || m[1]) continue;
    out.push(m[2]);
  }
  return out;
}

describe('rpcClientMock ↔ 真实 RpcClient 公开面 parity', () => {
  it('抽取本身有效（防守卫空转）', () => {
    const names = realPublicMembers();
    expect(names.length).toBeGreaterThanOrEqual(20);
    expect(names).toContain('call');
    expect(names).toContain('isConnected');
    expect(names).toContain('latencyMs');
    // 内部成员不得混进来
    expect(names).not.toContain('pingFailures');
    expect(names).not.toContain('pairWithAuthToken');
  });

  it('真实类的每个公开成员在替身上都存在（缺一个即红）', () => {
    const mock = new (RpcClientMockClass())();
    const missing = realPublicMembers().filter((n) => !(n in mock));
    expect(missing, `替身缺这些公开成员，补上或说明为何不需要：${missing.join(', ')}`).toEqual([]);
  });
});
